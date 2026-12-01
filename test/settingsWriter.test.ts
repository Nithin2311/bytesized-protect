import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RuleStore } from '../src/core/rules';
import {
  buildDenyRules, buildHookEntries, writeManaged, removeManaged, readManagedDeny, ensureGitignore, OUR_URL_PREFIX,
  SELF_PROTECT_RULES, managedDenyRules, rootToken, volumeIgnoresCase,
} from '../src/core/settingsWriter';

function fixture(): { root: string; store: RuleStore } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-sw-'));
  for (const f of ['data/raw/a.csv', 'data/raw/b.csv', 'data/raw/public.csv', 'data/processed/s.csv', '.env']) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), 'x');
  }
  fs.mkdirSync(path.join(root, 'data/raw/sub'));
  fs.writeFileSync(path.join(root, 'data/raw/sub/c.csv'), 'x');
  return { root, store: new RuleStore(root) };
}
const settingsPath = (root: string) => path.join(root, '.claude', 'settings.local.json');
const readJson = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));

test('blocked file and dir rules', () => {
  const { root, store } = fixture();
  store.set('.env', 'blocked');
  store.set('data/raw', 'blocked');
  const deny = buildDenyRules(store, root);
  assert.ok(deny.includes('Read(/.env)'));
  assert.ok(deny.includes('Edit(/.env)'));
  assert.ok(deny.includes('Read(/data/raw/**)'));
  assert.ok(deny.includes('Edit(/data/raw/**)'));
  assert.ok(deny.includes('Read(/data/raw)'));
});

test('readonly dir rule', () => {
  const { root, store } = fixture();
  store.set('data/processed', 'readonly');
  const deny = buildDenyRules(store, root);
  assert.ok(deny.includes('Edit(/data/processed/**)'));
  assert.ok(!deny.some((r) => r.startsWith('Read(')));
});

test('permissive child switches folder to per-entry rules', () => {
  const { root, store } = fixture();
  store.set('data/raw', 'blocked');
  store.set('data/raw/public.csv', 'full');
  const deny = buildDenyRules(store, root);
  assert.ok(deny.includes('Read(/data/raw/a.csv)'));
  assert.ok(deny.includes('Read(/data/raw/b.csv)'));
  assert.ok(deny.includes('Read(/data/raw/sub/**)'));
  assert.ok(!deny.includes('Read(/data/raw/**)'));
  assert.ok(!deny.includes('Read(/data/raw/public.csv)'));
});

test('stricter child inside readonly folder adds its own rule', () => {
  const { root, store } = fixture();
  store.set('data/processed', 'readonly');
  store.set('data/processed/s.csv', 'blocked');
  const deny = buildDenyRules(store, root);
  assert.ok(deny.includes('Edit(/data/processed/**)'));
  assert.ok(deny.includes('Read(/data/processed/s.csv)'));
});

test('buildHookEntries shape', () => {
  const h = buildHookEntries(48731, 'abcdef0123456789');
  assert.deepEqual(h.PreToolUse, [{
    matcher: 'Read|Edit|MultiEdit|Write|NotebookEdit|Glob|Grep|Bash|PowerShell',
    hooks: [{ type: 'http', url: 'http://127.0.0.1:48731/pretooluse/abcdef0123456789', timeout: 5, onFailure: 'block' }],
  }]);
  assert.equal((h.PermissionDenied[0] as any).hooks[0].url, 'http://127.0.0.1:48731/permissiondenied/abcdef0123456789');
  assert.equal((h.PermissionDenied[0] as any).hooks[0].onFailure, undefined, 'a logging hook never blocks');
  assert.equal(OUR_URL_PREFIX(48731), 'http://127.0.0.1:48731/');
});

test('writeManaged with a live hook writes the hook and only the self-protection rules', () => {
  // Claude Code checks deny rules before PreToolUse hooks (seen on 2.1.333), so a path rule would
  // refuse a Read/Edit before Protect sees it and no refusal would ever show in the editor.
  const { root, store } = fixture();
  store.set('.env', 'blocked');
  writeManaged(root, store, 48731);
  const j = readJson(settingsPath(root));
  assert.ok(!j.permissions.deny.includes('Read(/.env)'));
  assert.ok(!j.permissions.deny.includes('Edit(/.env)'));
  assert.deepEqual(j.permissions.deny, [...SELF_PROTECT_RULES].sort());
  assert.equal(j.hooks.PreToolUse[0].hooks[0].url, `http://127.0.0.1:48731/pretooluse/${rootToken(root)}`);
  assert.equal(j.hooks.PreToolUse[0].hooks[0].onFailure, 'block', 'fails closed while registered');
  assert.equal(j.hooks.PermissionDenied[0].hooks[0].url, `http://127.0.0.1:48731/permissiondenied/${rootToken(root)}`);
  assert.deepEqual(j._protect.deny, j.permissions.deny);
  assert.deepEqual(readManagedDeny(root), j.permissions.deny);
});

test('preserves foreign entries and removeManaged restores the seed', () => {
  const { root, store } = fixture();
  const seed = {
    permissions: { deny: ['Bash(curl *)'] },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }] },
    model: 'x',
  };
  fs.mkdirSync(path.join(root, '.claude'));
  fs.writeFileSync(settingsPath(root), JSON.stringify(seed));
  store.set('.env', 'blocked');
  writeManaged(root, store, 48731);
  const j = readJson(settingsPath(root));
  assert.ok(j.permissions.deny.includes('Bash(curl *)'));
  assert.ok(j.permissions.deny.includes('Edit(/.claude/settings.local.json)'));
  assert.equal(j.hooks.PreToolUse.length, 2);
  assert.equal(j.hooks.PreToolUse[0].hooks[0].command, 'echo hi');
  assert.equal(j.model, 'x');
  writeManaged(root, store, null);
  const off = readJson(settingsPath(root));
  assert.ok(off.permissions.deny.includes('Bash(curl *)'));
  assert.ok(off.permissions.deny.includes('Read(/.env)'));
  assert.equal(off.hooks.PreToolUse.length, 1, 'foreign hook kept, ours gone');
  removeManaged(root, null);
  assert.deepEqual(readJson(settingsPath(root)), seed);
});

test('second write replaces not duplicates, and drops rules no longer in store', () => {
  const { root, store } = fixture();
  store.set('.env', 'blocked');
  writeManaged(root, store, null);
  store.set('.env', 'full');
  store.set('data/processed', 'readonly');
  writeManaged(root, store, null);
  const off = readJson(settingsPath(root));
  assert.ok(off.permissions.deny.includes('Edit(/data/processed)'));
  assert.ok(off.permissions.deny.includes('Edit(/data/processed/**)'));
  assert.ok(!off.permissions.deny.some((r: string) => r.includes('.env')));
  assert.equal(new Set(off.permissions.deny).size, off.permissions.deny.length);
  writeManaged(root, store, 48731);
  writeManaged(root, store, 48732);
  const j = readJson(settingsPath(root));
  assert.ok(!j.permissions.deny.some((r: string) => r.includes('data/processed')), 'path rules dropped while the hook is live');
  assert.equal(new Set(j.permissions.deny).size, j.permissions.deny.length);
  assert.equal(j.hooks.PreToolUse.length, 1);
  assert.equal(j.hooks.PreToolUse[0].hooks[0].url, `http://127.0.0.1:48732/pretooluse/${rootToken(root)}`);
  assert.equal(j.hooks.PermissionDenied.length, 1);
});

test('ensureGitignore appends once', () => {
  const { root } = fixture();
  ensureGitignore(root, '.claude/settings.local.json');
  ensureGitignore(root, '.claude/settings.local.json');
  const lines = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(lines, ['.claude/settings.local.json']);
});

// --- hardening after security review (2026-11-10) ---

test('policy files are always in the managed deny list', () => {
  const { root, store } = fixture();
  writeManaged(root, store, 48731);
  const deny = readJson(settingsPath(root)).permissions.deny;
  for (const f of ['.vscode/agent-access.json', '.vscode/agent-access-log.jsonl', '.claude/settings.local.json', '.claude/settings.json']) {
    assert.ok(deny.includes(`Edit(/${f})`), `missing Edit(/${f})`);
  }
  removeManaged(root, 48731);
  assert.equal(fs.existsSync(settingsPath(root)) ? Object.keys(readJson(settingsPath(root))).length : 0, 0);
});

test('glob metacharacters in paths are escaped', () => {
  const { root, store } = fixture();
  // '*' is not allowed in Windows file names; brackets are
  const name = process.platform === 'win32' ? 'weird[1].txt' : 'weird[1]*.txt';
  const want = process.platform === 'win32' ? 'Read(/weird\\[1\\].txt)' : 'Read(/weird\\[1\\]\\*.txt)';
  fs.writeFileSync(path.join(root, name), 'x');
  store.set(name, 'blocked');
  const deny = buildDenyRules(store, root);
  assert.ok(deny.includes(want), deny.join(','));
});

test('writeManaged with no bound port writes deny rules but no hook entries', () => {
  const { root, store } = fixture();
  store.set('.env', 'blocked');
  writeManaged(root, store, 48731);
  writeManaged(root, store, null);
  const j = readJson(settingsPath(root));
  assert.ok(j.permissions.deny.includes('Read(/.env)'));
  assert.equal(j.hooks, undefined);
  assert.equal(j._protect.port, null);
});

// --- final review fix pass ---
import { managedIsIntact } from '../src/core/settingsWriter';

test('F2: managedIsIntact detects our lines missing from permissions.deny', () => {
  const { root, store } = fixture();
  store.set('.env', 'blocked');
  writeManaged(root, store, 48731);
  assert.equal(managedIsIntact(root, store, 48731), true);
  const j = readJson(settingsPath(root));
  j.permissions.deny = j.permissions.deny.filter((r: string) => !r.includes('settings.local.json'));
  fs.writeFileSync(settingsPath(root), JSON.stringify(j));
  assert.equal(managedIsIntact(root, store, 48731), false);
  writeManaged(root, store, 48731);
  assert.equal(managedIsIntact(root, store, 48731), true);
  assert.equal(managedIsIntact(root, store, 48732), false, 'wrong port means hook missing');
  assert.equal(managedIsIntact(root, store, null), false, 'offline needs the full backstop');
  writeManaged(root, store, null);
  assert.equal(managedIsIntact(root, store, null), true);
  const off = readJson(settingsPath(root));
  off.permissions.deny = off.permissions.deny.filter((r: string) => !r.includes('.env'));
  fs.writeFileSync(settingsPath(root), JSON.stringify(off));
  assert.equal(managedIsIntact(root, store, null), false);
  removeManaged(root, null);
  assert.equal(managedIsIntact(root, store, 48731), false);
});

test('F5 finding: a folder with a permissive child gets no bare folder rule (Claude Code treats it as deny-all)', () => {
  const { root, store } = fixture();
  store.set('data/raw', 'blocked');
  store.set('data/raw/public.csv', 'full');
  const deny = buildDenyRules(store, root);
  assert.ok(!deny.includes('Read(/data/raw)'), deny.join(','));
  assert.ok(!deny.includes('Edit(/data/raw)'));
  assert.ok(deny.includes('Read(/data/raw/a.csv)'));
});

test('rootToken is the same for every spelling of one folder (case, symlink)', () => {
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-tok-'));
  if (volumeIgnoresCase(real)) {
    assert.equal(rootToken(real.toUpperCase()), rootToken(real.toLowerCase()), 'case-insensitive volume');
  } else {
    // case-sensitive volume: a different-case folder is a different folder and keeps its own token
    const other = real.replace(/protect-tok-/, 'PROTECT-TOK-');
    fs.mkdirSync(other);
    assert.notEqual(rootToken(other), rootToken(real));
  }
  if (process.platform !== 'win32') {
    const link = `${real}-link`;
    fs.symlinkSync(real, link);
    assert.equal(rootToken(link), rootToken(real), 'symlinked spelling');
  }
  assert.notEqual(rootToken(real), rootToken(path.join(real, 'sub')));
});

test('path deny rules are written only while the hook is offline', () => {
  const { root, store } = fixture();
  store.set('.env', 'blocked');
  assert.deepEqual(managedDenyRules(store, root, 48731), [...SELF_PROTECT_RULES].sort());
  assert.deepEqual(managedDenyRules(store, root, null), buildDenyRules(store, root));
  assert.ok(managedDenyRules(store, root, null).includes('Read(/.env)'));
});
