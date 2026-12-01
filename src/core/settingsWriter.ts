import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Level, RuleStore } from './rules';

/** Every tool decide() has an opinion on; a tool missing here would bypass the hook entirely. */
export const MATCHER = 'Read|Edit|MultiEdit|Write|NotebookEdit|Glob|Grep|Bash|PowerShell';
export const HOOK_TIMEOUT = 5;

export function OUR_URL_PREFIX(port: number): string {
  return `http://127.0.0.1:${port}/`;
}

/**
 * Per-project token carried in the hook URL. If this project's window crashed and another
 * Protect instance later took the same port, that instance sees a token that is not its own and
 * refuses the call instead of answering "no opinion" for a project it does not know.
 */
export function rootToken(root: string): string {
  // One token per folder, however it is spelled: real path (symlinks, Windows 8.3 short names),
  // lowercased only when this volume demonstrably ignores case.
  let p = path.resolve(root);
  try {
    p = fs.realpathSync.native(p);
  } catch {
    // folder missing: hash the spelling we were given
  }
  if (volumeIgnoresCase(p)) p = p.toLowerCase();
  return crypto.createHash('sha256').update(p).digest('hex').slice(0, 16);
}

/** True when a case-swapped spelling of `p` is the same file (same device and inode). */
export function volumeIgnoresCase(p: string): boolean {
  const swapped = p.replace(/[A-Za-z]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
  if (swapped === p) return false;
  try {
    const a = fs.statSync(p, { bigint: true });
    const b = fs.statSync(swapped, { bigint: true });
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false; // the swapped spelling does not exist: case matters here (or p is missing)
  }
}

const OUR_URL_RE = /^http:\/\/127\.0\.0\.1:\d+\/(pretooluse|permissiondenied)(\/[0-9a-f]{16})?$/;

const RANK: Record<Level, number> = { full: 0, readonly: 1, blocked: 2 };

function opsFor(level: Level): Array<'Read' | 'Edit'> {
  return level === 'blocked' ? ['Read', 'Edit'] : ['Edit'];
}

/** Escape gitignore-style metacharacters so a literal path cannot widen a rule. */
export function escapeRulePath(rel: string): string {
  return rel.replace(/[\\*?[\]]/g, (m) => '\\' + m).replace(/^([!#])/, '\\$1');
}

/** Files the agent may never edit; mirrored in decide.ts SELF_PROTECTED. */
export const SELF_PROTECT_RULES = [
  'Edit(/.vscode/agent-access.json)',
  'Edit(/.vscode/agent-access-log.jsonl)',
  'Edit(/.claude/settings.local.json)',
  'Edit(/.claude/settings.json)',
];

function isDir(root: string, rel: string): boolean {
  try {
    return fs.statSync(path.join(root, rel)).isDirectory();
  } catch {
    return false;
  }
}

/** Deny rules that reproduce the store as closely as Claude Code's rule language allows. */
export function buildDenyRules(store: RuleStore, root: string): string[] {
  const out = new Set<string>();
  const emit = (rel: string, level: Level, recurse: boolean) => {
    const esc = escapeRulePath(rel);
    for (const op of opsFor(level)) {
      out.add(`${op}(/${esc})`);
      if (recurse) out.add(`${op}(/${esc}/**)`);
    }
  };
  const walk = (rel: string, level: Level) => {
    // `rel` is a directory whose level is `level` but which contains a more permissive descendant
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(path.join(root, rel));
    } catch {
      return;
    }
    for (const name of entries.sort()) {
      const childRel = rel === '' ? name : `${rel}/${name}`;
      const eff = store.effective(childRel);
      if (RANK[eff.level] < RANK[level]) continue; // the override itself (or something under it)
      if (eff.source === childRel && eff.level !== level) continue; // stricter own rule: emitted by its own entry
      if (isDir(root, childRel)) {
        if (store.hasPermissiveDescendant(childRel)) walk(childRel, level);
        else emit(childRel, level, true);
      } else {
        emit(childRel, level, false);
      }
    }
  };
  for (const [rel, level] of store.rules()) {
    if (level === 'full') continue;
    if (!isDir(root, rel)) {
      emit(rel, level, false);
    } else if (store.hasPermissiveDescendant(rel)) {
      // no bare folder rule: Claude Code reads Read(/dir) as "everything in dir", which would defeat the override
      walk(rel, level);
    } else {
      emit(rel, level, true);
    }
  }
  for (const r of SELF_PROTECT_RULES) out.add(r);
  return [...out].sort();
}

/**
 * The deny rules settings.local.json should carry right now.
 *
 * While the hook is live (`port !== null`) only the policy-file rules are written. Claude Code
 * checks deny rules before PreToolUse hooks (observed on 2.1.333; 2.1.318 ran the hook first), so a
 * path rule would refuse a Read or Edit before Protect sees it: the call is blocked, but no refusal
 * reaches the Explorer, the status bar or the Agent Access view. With the hook offline (no port, or
 * the window closing) the full rule set is written, so files stay protected while VS Code is closed.
 */
export function managedDenyRules(store: RuleStore, root: string, port: number | null): string[] {
  return port === null ? buildDenyRules(store, root) : [...SELF_PROTECT_RULES].sort();
}

/**
 * The PreToolUse entry fails closed (`onFailure: "block"`): while it is registered and the path
 * deny rules are left out, an unreachable or stalled Protect must refuse calls, not wave them
 * through. A clean window close removes the entry and writes the full deny rules instead.
 * PermissionDenied only logs, so it keeps Claude Code's default (continue on failure).
 */
export function buildHookEntries(port: number, token?: string): { PreToolUse: unknown[]; PermissionDenied: unknown[] } {
  const url = (route: string) => `${OUR_URL_PREFIX(port)}${route}${token ? `/${token}` : ''}`;
  return {
    PreToolUse: [{ matcher: MATCHER, hooks: [{ type: 'http', url: url('pretooluse'), timeout: HOOK_TIMEOUT, onFailure: 'block' }] }],
    PermissionDenied: [{ matcher: MATCHER, hooks: [{ type: 'http', url: url('permissiondenied'), timeout: HOOK_TIMEOUT }] }],
  };
}

type Json = Record<string, any>;

function settingsPath(root: string): string {
  return path.join(root, '.claude', 'settings.local.json');
}

function readSettings(root: string): Json {
  try {
    const j = JSON.parse(fs.readFileSync(settingsPath(root), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}

function isOurGroup(group: any): boolean {
  const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
  return hooks.some((h: any) => typeof h?.url === 'string' && OUR_URL_RE.test(h.url));
}

/** Remove everything we own from `j` (mutates). */
function stripManaged(j: Json): void {
  const prev: string[] = Array.isArray(j._protect?.deny) ? j._protect.deny : [];
  if (j.permissions && Array.isArray(j.permissions.deny)) {
    j.permissions.deny = j.permissions.deny.filter((r: string) => !prev.includes(r));
    if (j.permissions.deny.length === 0) delete j.permissions.deny;
    if (Object.keys(j.permissions).length === 0) delete j.permissions;
  }
  if (j.hooks && typeof j.hooks === 'object') {
    for (const ev of ['PreToolUse', 'PermissionDenied']) {
      if (Array.isArray(j.hooks[ev])) {
        j.hooks[ev] = j.hooks[ev].filter((g: any) => !isOurGroup(g));
        if (j.hooks[ev].length === 0) delete j.hooks[ev];
      }
    }
    if (Object.keys(j.hooks).length === 0) delete j.hooks;
  }
  delete j._protect;
}

function writeSettings(root: string, j: Json): void {
  fs.mkdirSync(path.dirname(settingsPath(root)), { recursive: true });
  fs.writeFileSync(settingsPath(root), JSON.stringify(j, null, 2) + '\n');
}

/**
 * `port !== null`: hook entries plus the policy-file rules (see managedDenyRules).
 * `port === null`: the hook server is offline or the window is closing: the full backstop rules, never a dangling hook URL.
 */
export function writeManaged(root: string, store: RuleStore, port: number | null): void {
  const j = readSettings(root);
  stripManaged(j);
  const deny = managedDenyRules(store, root, port);
  j.permissions = j.permissions ?? {};
  j.permissions.deny = [...(Array.isArray(j.permissions.deny) ? j.permissions.deny : []), ...deny];
  if (port !== null) {
    const hooks = buildHookEntries(port, rootToken(root));
    j.hooks = j.hooks ?? {};
    j.hooks.PreToolUse = [...(Array.isArray(j.hooks.PreToolUse) ? j.hooks.PreToolUse : []), ...hooks.PreToolUse];
    j.hooks.PermissionDenied = [...(Array.isArray(j.hooks.PermissionDenied) ? j.hooks.PermissionDenied : []), ...hooks.PermissionDenied];
  }
  j._protect = { deny, port };
  writeSettings(root, j);
}

export function removeManaged(root: string, _port: number | null): void {
  if (!fs.existsSync(settingsPath(root))) return;
  const j = readSettings(root);
  stripManaged(j);
  writeSettings(root, j);
}

export function readManagedDeny(root: string): string[] {
  const j = readSettings(root);
  return Array.isArray(j._protect?.deny) ? [...j._protect.deny] : [];
}

/** True when settings.local.json carries the rules managedDenyRules wants, our bookkeeping, and (if online) our hook. */
export function managedIsIntact(root: string, store: RuleStore, port: number | null): boolean {
  const j = readSettings(root);
  const want = managedDenyRules(store, root, port);
  const have: string[] = Array.isArray(j.permissions?.deny) ? j.permissions.deny : [];
  if (!want.every((r) => have.includes(r))) return false;
  const book: string[] = Array.isArray(j._protect?.deny) ? j._protect.deny : [];
  if (book.length !== want.length || !want.every((r) => book.includes(r))) return false;
  if (port !== null && !hasOurHook(root, port)) return false;
  return true;
}

export function hasOurHook(root: string, port: number): boolean {
  const j = readSettings(root);
  const want = `${OUR_URL_PREFIX(port)}pretooluse/${rootToken(root)}`;
  const groups = Array.isArray(j.hooks?.PreToolUse) ? j.hooks.PreToolUse : [];
  return groups.some((g: any) => (g?.hooks ?? []).some((h: any) => h?.url === want));
}

export function ensureGitignore(root: string, entry: string): void {
  const p = path.join(root, '.gitignore');
  let text = '';
  try {
    text = fs.readFileSync(p, 'utf8');
  } catch {
    // no file yet
  }
  const lines = text.split('\n').map((l) => l.trim());
  if (lines.includes(entry)) return;
  const sep = text.length === 0 || text.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(p, `${text}${sep}${entry}\n`);
}
