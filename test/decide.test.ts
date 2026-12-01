import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RuleStore } from '../src/core/rules';
import { decide, denyReason, HookEvent } from '../src/core/decide';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-decide-'));
const store = new RuleStore(root);
store.set('.env', 'blocked');
store.set('data/raw', 'blocked');
store.set('data/processed', 'readonly');
store.set('data/raw/public.csv', 'full');

function ev(tool: string, input: Record<string, unknown>, cwd = root): HookEvent {
  return { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd };
}
const abs = (rel: string) => path.join(root, rel);

test('Read .env denied', () => {
  const d = decide(ev('Read', { file_path: abs('.env') }), store, root);
  assert.equal(d.deny, true);
  assert.equal(d.hits[0].level, 'blocked');
  assert.equal(d.hits[0].access, 'read');
});

test('Read of read-only file allowed, Edit denied', () => {
  assert.equal(decide(ev('Read', { file_path: abs('data/processed/x.csv') }), store, root).deny, false);
  const d = decide(ev('Edit', { file_path: abs('data/processed/x.csv'), old_string: 'a', new_string: 'b' }), store, root);
  assert.equal(d.deny, true);
  assert.equal(d.hits[0].level, 'readonly');
  assert.equal(d.hits[0].rulePath, 'data/processed');
});

test('Write and NotebookEdit are writes', () => {
  assert.equal(decide(ev('Write', { file_path: abs('data/processed/new.csv'), content: '' }), store, root).deny, true);
  assert.equal(decide(ev('NotebookEdit', { notebook_path: abs('data/raw/nb.ipynb') }), store, root).deny, true);
});

test('Read of overridden child allowed', () => {
  assert.equal(decide(ev('Read', { file_path: abs('data/raw/public.csv') }), store, root).deny, false);
  assert.equal(decide(ev('Read', { file_path: abs('data/raw/survey.csv') }), store, root).deny, true);
});

test('Bash cat .env denied with reason', () => {
  const d = decide(ev('Bash', { command: 'cat .env | grep KEY', description: 'Read env' }), store, root);
  assert.equal(d.deny, true);
  assert.equal(d.reason, denyReason('.env', 'blocked'));
  assert.match(d.reason!, /"\.env" is blocked/);
  assert.match(d.reason!, /right-click > Agent access/);
});

test('Bash redirect into read-only folder denied as read-only', () => {
  const d = decide(ev('Bash', { command: 'echo x > data/processed/out.csv' }), store, root);
  assert.equal(d.deny, true);
  assert.equal(d.hits[0].level, 'readonly');
  assert.match(d.reason!, /is read-only/);
});

test('denies write to ancestor of protected path', () => {
  const d = decide(ev('Bash', { command: 'rm -rf data' }), store, root);
  assert.equal(d.deny, true);
  assert.equal(d.hits[0].rel, 'data');
  assert.equal(d.hits[0].level, 'blocked');
});

test('allows non-recursive read of ancestor', () => {
  assert.equal(decide(ev('Bash', { command: 'ls .' }), store, root).deny, false);
  assert.equal(decide(ev('Bash', { command: 'cat README.md' }), store, root).deny, false);
  assert.equal(decide(ev('Bash', { command: 'ls data' }), store, root).deny, false);
});

test('recursive read of ancestor with blocked child denied', () => {
  assert.equal(decide(ev('Bash', { command: 'grep -r KEY data' }), store, root).deny, true);
  // read-only descendants do not block a recursive read
  const s2 = new RuleStore(root);
  s2.set('data/processed', 'readonly');
  assert.equal(decide(ev('Bash', { command: 'grep -r KEY data' }), s2, root).deny, false);
});

test('Grep and Glob with path params', () => {
  assert.equal(decide(ev('Grep', { pattern: 'KEY', path: abs('data/raw') }), store, root).deny, true);
  assert.equal(decide(ev('Grep', { pattern: 'KEY', path: abs('data/processed') }), store, root).deny, false);
  // Glob at root lists names only (F7): allowed. Grep at root reads contents: denied.
  assert.equal(decide(ev('Glob', { pattern: '**/*.csv' }), store, root).deny, false);
  assert.equal(decide(ev('Grep', { pattern: 'KEY' }), store, root).deny, true);
  assert.equal(decide(ev('Glob', { pattern: '*.py', path: abs('src') }), store, root).deny, false);
});

test('event with cwd outside root yields no hits and no deny', () => {
  const d = decide(ev('Bash', { command: 'cat .env' }, '/elsewhere'), store, root);
  assert.equal(d.deny, false);
  assert.deepEqual(d.hits, []);
  const r = decide(ev('Read', { file_path: '/elsewhere/.env' }), store, root);
  assert.equal(r.deny, false);
});

test('unknown tool yields no opinion', () => {
  assert.equal(decide(ev('WebFetch', { url: 'https://x' }), store, root).deny, false);
});

// --- hardening after security review (2026-11-10) ---

test('agent cannot write the policy files whatever the rules say', () => {
  const s = new RuleStore(root); // no rules at all
  assert.equal(decide(ev('Edit', { file_path: abs('.vscode/agent-access.json'), old_string: 'a', new_string: 'b' }), s, root).deny, true);
  assert.equal(decide(ev('Write', { file_path: abs('.claude/settings.local.json'), content: '{}' }), s, root).deny, true);
  assert.equal(decide(ev('Bash', { command: 'rm -rf .vscode' }), s, root).deny, true);
  assert.equal(decide(ev('Bash', { command: 'rm -rf .' }), s, root).deny, true);
  assert.match(decide(ev('Bash', { command: 'rm .claude/settings.local.json' }), s, root).reason!, /agent-access rules/);
  // reading them is fine
  assert.equal(decide(ev('Read', { file_path: abs('.vscode/agent-access.json') }), s, root).deny, false);
});

test('symlink into a protected folder is denied', () => {
  fs.mkdirSync(abs('data/raw'), { recursive: true });
  fs.writeFileSync(abs('data/raw/survey.csv'), 'x');
  try { fs.symlinkSync(abs('data/raw'), abs('link')); } catch { /* exists */ }
  assert.equal(decide(ev('Read', { file_path: abs('link/survey.csv') }), store, root).deny, true);
  assert.equal(decide(ev('Bash', { command: 'cat link/survey.csv' }), store, root).deny, true);
});

test('case variants are denied on case-insensitive filesystems', { skip: process.platform !== 'darwin' && process.platform !== 'win32' }, () => {
  assert.equal(decide(ev('Read', { file_path: abs('.ENV') }), store, root).deny, true);
  assert.equal(decide(ev('Bash', { command: 'cat Data/Raw/survey.csv' }), store, root).deny, true);
  assert.equal(decide(ev('Edit', { file_path: abs('DATA/processed/x.csv'), old_string: 'a', new_string: 'b' }), store, root).deny, true);
});

test('both the literal and the resolved path are checked', () => {
  // link2 -> data/processed (readonly); literal path has no rule, resolved one does
  try { fs.mkdirSync(abs('data/processed'), { recursive: true }); fs.symlinkSync(abs('data/processed'), abs('link2')); } catch { /* exists */ }
  assert.equal(decide(ev('Write', { file_path: abs('link2/new.csv'), content: '' }), store, root).deny, true);
  // literal path is self-protected even if it resolves elsewhere
  try { fs.mkdirSync(abs('.vscode'), { recursive: true }); fs.symlinkSync(abs('README.md'), abs('.vscode/agent-access.json')); } catch { /* exists */ }
  assert.equal(decide(ev('Write', { file_path: abs('.vscode/agent-access.json'), content: '' }), store, root).deny, true);
});

test('user-level Claude settings are write-protected even outside the workspace', () => {
  const home = os.homedir();
  assert.equal(decide(ev('Write', { file_path: path.join(home, '.claude', 'settings.json'), content: '{}' }), store, root).deny, true);
  assert.equal(decide(ev('Bash', { command: 'echo x > ~/.claude/settings.local.json' }), store, root).deny, true);
  assert.equal(decide(ev('Read', { file_path: path.join(home, '.claude', 'settings.json') }), store, root).deny, false);
});

test('writes to an ancestor of the user-level settings are denied', () => {
  assert.equal(decide(ev('Bash', { command: 'rm -rf ~/.claude' }), store, root).deny, true);
  assert.equal(decide(ev('Bash', { command: 'ls ~/.claude' }), store, root).deny, false);
});

test('writes to the workspace root or anything above it are denied', () => {
  assert.equal(decide(ev('Bash', { command: 'rm -rf ..' }), store, root).deny, true);
  // forward slashes: in Bash (Git Bash too) an unquoted backslash is an escape, so C:\x is not a path
  assert.equal(decide(ev('Bash', { command: `rm -rf ${path.dirname(root).split(path.sep).join('/')}` }), store, root).deny, true);
  assert.equal(decide(ev('Bash', { command: 'ls ..' }), store, root).deny, false);
});

// --- final review fix pass ---
test('F1b: root/self-protect hits never carry an empty rulePath', () => {
  const d = decide(ev('Bash', { command: 'rm -rf .' }), store, root);
  assert.equal(d.deny, true);
  assert.notEqual(d.hits[0].rulePath, '');
  assert.equal(d.hits[0].rel, '.');
  assert.match(d.reason!, /"\." holds the agent-access rules/);
});

test('F7: ancestor hits get a distinct reason and Glob at an ancestor is allowed', () => {
  const g = decide(ev('Grep', { pattern: 'KEY' }), store, root);
  assert.equal(g.deny, true);
  assert.match(g.reason!, /searching "\." recursively would read "\.env"/);
  assert.equal(decide(ev('Glob', { pattern: '**/*.csv' }), store, root).deny, false);
  assert.equal(decide(ev('Glob', { pattern: '*', path: abs('data/raw') }), store, root).deny, true);
  const w = decide(ev('Bash', { command: 'rm -rf data' }), store, root);
  assert.match(w.reason!, /"data" contains "data\/raw", which is blocked/);
});

test('Glob pattern whose static prefix is inside a blocked folder is denied', () => {
  assert.equal(decide(ev('Glob', { pattern: 'data/raw/*' }), store, root).deny, true);
  assert.equal(decide(ev('Glob', { pattern: 'data/raw/**/*.csv', path: root }), store, root).deny, true);
  assert.equal(decide(ev('Glob', { pattern: 'raw/*', path: abs('data') }), store, root).deny, true);
  assert.equal(decide(ev('Glob', { pattern: 'src/*.py' }), store, root).deny, false);
});

test('Grep is never narrowed by its regex pattern; base directory stays checked', () => {
  assert.equal(decide(ev('Grep', { pattern: 'foo/bar' }), store, root).deny, true);
  assert.equal(decide(ev('Grep', { pattern: 'x', path: abs('src') }), store, root).deny, false);
  assert.equal(decide(ev('Grep', { pattern: 'x', path: abs('data/raw') }), store, root).deny, true);
});

test('Glob prefix with .. or an absolute path is still checked', () => {
  assert.equal(decide(ev('Glob', { pattern: '../data/raw/*', path: abs('src') }), store, root).deny, true);
  assert.equal(decide(ev('Glob', { pattern: abs('data/raw') + '/*' }), store, root).deny, true);
  assert.equal(decide(ev('Glob', { pattern: '../../*', path: abs('src') }), store, root).deny, false);
});

// --- Windows (2026-12-01): the PowerShell tool is parsed as PowerShell ---

test('PowerShell tool: Get-Content on a blocked file and Set-Content on a read-only file are denied', () => {
  const r = decide(ev('PowerShell', { command: 'Get-Content .env' }), store, root);
  assert.equal(r.deny, true);
  assert.equal(r.hits[0].access, 'read');
  const w = decide(ev('PowerShell', { command: "Set-Content -Path data/processed/x.csv -Value 'y'" }), store, root);
  assert.equal(w.deny, true);
  assert.equal(w.hits[0].access, 'write');
  assert.equal(decide(ev('PowerShell', { command: 'Get-Content data/processed/x.csv' }), store, root).deny, false);
});

test('a shell command Protect cannot decode is always refused (the policy files are always protected)', () => {
  const d = decide(ev('PowerShell', { command: 'powershell -enc !!notbase64!!' }), store, root);
  assert.equal(d.deny, true);
  assert.match(d.reason ?? '', /could not check/);
  const empty = new RuleStore(fs.mkdtempSync(path.join(os.tmpdir(), 'protect-empty-')));
  assert.equal(decide(ev('PowerShell', { command: 'powershell -enc !!notbase64!!' }), empty, root).deny, true);
  assert.equal(decide(ev('Bash', { command: 'pwsh -Command -' }), empty, root).deny, true);
  assert.equal(decide(ev('Bash', { command: 'ls' }), empty, root).deny, false);
});
