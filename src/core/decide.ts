import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { extractBashTargets } from './bash';
import { isAncestor, toRel } from './paths';
import { Level, RuleStore } from './rules';

export interface HookEvent {
  hook_event_name: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
  cwd: string;
  session_id?: string;
  tool_use_id?: string;
  agent_id?: string;
  reason?: string;
}

export type Access = 'read' | 'write';
export type ProtectedLevel = 'readonly' | 'blocked';

export interface Hit {
  /** workspace-relative path the agent targeted ('.' for the workspace root) */
  rel: string;
  /** rel path of the rule that caused the denial; never '' */
  rulePath: string;
  level: ProtectedLevel;
  access: Access;
  /** how the rule applies: directly, via an ancestor the agent targeted, or because the path is a policy file */
  via: 'direct' | 'ancestor' | 'self';
}

export const SELF_RULE = '.vscode/agent-access.json';

export interface Decision {
  deny: boolean;
  reason?: string;
  hits: Hit[];
}

/** Files the agent may never write, whatever the user's rules say. */
export const SELF_PROTECTED = ['.vscode/agent-access.json', '.vscode/agent-access-log.jsonl', '.claude/settings.local.json', '.claude/settings.json'];

export function selfProtectReason(rel: string): string {
  return `Protect: "${rel || '.'}" holds the agent-access rules and cannot be changed by the agent. Ask the user to change access in the Explorer (right-click > Agent access).`;
}

const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';

/** Resolve symlinks through the nearest existing ancestor so `link/x` maps to its real location. */
function canonical(abs: string): string {
  let cur = abs;
  const tail: string[] = [];
  for (let i = 0; i < 64; i++) {
    try {
      const real = fs.realpathSync.native(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
  return abs;
}

/** Like store.effective but tolerant of case differences on case-insensitive volumes. */
function effectiveCI(store: RuleStore, rel: string): ReturnType<RuleStore['effective']> {
  const exact = store.effective(rel);
  if (exact.source !== null || !CASE_INSENSITIVE) return exact;
  const lower = rel.toLowerCase();
  let best: { key: string; level: Level } | null = null;
  for (const [k, v] of store.rules()) {
    const kl = k.toLowerCase();
    if (kl === lower || lower.startsWith(kl + '/')) {
      if (!best || k.length > best.key.length) best = { key: k, level: v };
    }
  }
  return best ? { level: best.level, source: best.key } : exact;
}

/** Absolute paths outside the workspace the agent may never write: they could disable the hook. */
const SELF_PROTECTED_ABS = ['settings.json', 'settings.local.json'].map((f) => path.join(os.homedir(), '.claude', f));

function isSelfProtectedAbs(abs: string): boolean {
  const norm = (x: string) => (CASE_INSENSITIVE ? x.toLowerCase() : x);
  const a = norm(path.resolve(abs));
  return SELF_PROTECTED_ABS.some((p) => {
    const q = norm(p);
    return q === a || q.startsWith(a.endsWith(path.sep) ? a : a + path.sep);
  });
}

/** A write to the workspace root or any directory above it would take the policy files with it. */
function isRootOrAbove(abs: string, root: string): boolean {
  const a = path.resolve(abs);
  const r = path.resolve(root);
  const norm = (x: string) => (CASE_INSENSITIVE ? x.toLowerCase() : x);
  return norm(r) === norm(a) || norm(r).startsWith(norm(a).endsWith(path.sep) ? norm(a) : norm(a) + path.sep);
}

function isSelfProtected(rel: string): boolean {
  if (rel === '' || rel === '.vscode' || rel === '.claude') return true;
  const r = CASE_INSENSITIVE ? rel.toLowerCase() : rel;
  return SELF_PROTECTED.some((p) => (CASE_INSENSITIVE ? p.toLowerCase() : p) === r);
}

export function denyReason(rel: string, level: ProtectedLevel): string {
  const word = level === 'blocked' ? 'blocked' : 'read-only';
  return `Protect: "${rel}" is ${word} for the agent by the user. Do not retry or work around it. If you need it, tell the user to change its access in the Explorer (right-click > Agent access).`;
}

export function ancestorReason(rel: string, protectedPath: string, level: ProtectedLevel, access: Access): string {
  const word = level === 'blocked' ? 'blocked' : 'read-only';
  const shown = rel === '' ? '.' : rel;
  if (access === 'read') {
    return `Protect: searching "${shown}" recursively would read "${protectedPath}", which is ${word} for the agent by the user. Search a narrower folder or name files explicitly; do not try to read "${protectedPath}" another way.`;
  }
  return `Protect: "${shown}" contains "${protectedPath}", which is ${word} for the agent by the user. Act on specific files instead, and leave "${protectedPath}" alone; if you need it, tell the user to change its access in the Explorer (right-click > Agent access).`;
}

interface Candidate {
  abs: string;
  access: Access;
  recursive: boolean;
  /** a recursive read that exposes file contents (Grep, grep -r) rather than only names (Glob) */
  contents: boolean;
}

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit']);

function candidates(event: HookEvent): Candidate[] {
  const input = event.tool_input ?? {};
  const str = (k: string): string | undefined => (typeof input[k] === 'string' ? (input[k] as string) : undefined);
  const tool = event.tool_name;
  if (tool === 'Bash' || tool === 'PowerShell') {
    const cmd = str('command');
    if (!cmd) return [];
    const t = extractBashTargets(cmd, event.cwd, tool === 'PowerShell' ? 'powershell' : 'bash');
    return [
      ...t.reads.map((abs) => ({ abs, access: 'read' as Access, recursive: false, contents: true })),
      ...t.recursiveReads.map((abs) => ({ abs, access: 'read' as Access, recursive: true, contents: true })),
      ...t.writes.map((abs) => ({ abs, access: 'write' as Access, recursive: false, contents: false })),
    ];
  }
  if (READ_TOOLS.has(tool)) {
    if (tool === 'Read') {
      const fp = str('file_path');
      return fp ? [{ abs: path.resolve(event.cwd, fp), access: 'read', recursive: false, contents: true }] : [];
    }
    // Glob / Grep search a directory (default cwd) recursively; Glob exposes names only.
    // The pattern's static prefix narrows the directory actually searched (`data/raw/*` from the root).
    const base = path.resolve(event.cwd, str('path') ?? event.cwd);
    const out: Candidate[] = [{ abs: base, access: 'read', recursive: true, contents: tool === 'Grep' }];
    if (tool === 'Glob') {
      // a Glob pattern is a path pattern (a Grep pattern is a regex, never a path): add its static prefix dir
      const pattern = str('pattern') ?? '';
      const m = pattern.search(/[*?[{(|!@+]/);
      const staticPart = m === -1 ? pattern : pattern.slice(0, m);
      const prefixDir = staticPart.includes('/') ? staticPart.slice(0, staticPart.lastIndexOf('/')) : '';
      // always add it; toRel/canonical decide whether it is inside the workspace
      if (prefixDir) out.push({ abs: path.resolve(base, prefixDir), access: 'read', recursive: true, contents: false });
    }
    return out;
  }
  if (WRITE_TOOLS.has(tool)) {
    const fp = str('file_path') ?? str('notebook_path');
    return fp ? [{ abs: path.resolve(event.cwd, fp), access: 'write', recursive: false, contents: false }] : [];
  }
  return [];
}

const RANK: Record<Level, number> = { full: 0, readonly: 1, blocked: 2 };

function strictestDescendant(store: RuleStore, rel: string): { level: ProtectedLevel; rulePath: string } | null {
  let best: { level: ProtectedLevel; rulePath: string } | null = null;
  for (const [k, v] of store.rules()) {
    if (v === 'full' || !isAncestor(rel, k)) continue;
    if (!best || RANK[v] > RANK[best.level]) best = { level: v, rulePath: k };
  }
  return best;
}

export const OPAQUE_REASON = 'Protect could not check this command (it hides another command, for example an encoded, stdin-fed, variable-built or deeply nested one) and refused it. Run the command in a plain form, or ask the user.';

export function decide(event: HookEvent, store: RuleStore, root: string): Decision {
  // Opaque commands are refused even with no user rules: the policy files are always protected.
  if ((event.tool_name === 'Bash' || event.tool_name === 'PowerShell') && typeof event.tool_input?.command === 'string') {
    const t = extractBashTargets(event.tool_input.command as string, event.cwd, event.tool_name === 'PowerShell' ? 'powershell' : 'bash');
    if (t.opaque) {
      return { deny: true, reason: OPAQUE_REASON, hits: [{ rel: '.', rulePath: SELF_RULE, level: 'blocked', access: 'write', via: 'self' }] };
    }
  }
  const hits: Hit[] = [];
  const realRoot = canonical(root);
  for (const c of candidates(event)) {
    const real = canonical(c.abs);
    if (c.access === 'write' && (isSelfProtectedAbs(c.abs) || isSelfProtectedAbs(real) || isRootOrAbove(c.abs, root) || isRootOrAbove(real, realRoot))) {
      const r0 = toRel(root, c.abs);
      hits.push({ rel: r0 === '' ? '.' : (r0 ?? c.abs), rulePath: SELF_RULE, level: 'blocked', access: 'write', via: 'self' });
      continue;
    }
    // check the lexical path and the symlink-resolved path; either one can deny
    const rels = [...new Set([toRel(root, c.abs), toRel(realRoot, real)].filter((r): r is string => r !== null))];
    for (const rel of rels) {
      if (c.access === 'write' && isSelfProtected(rel)) {
        hits.push({ rel: rel === '' ? '.' : rel, rulePath: SELF_RULE, level: 'blocked', access: 'write', via: 'self' });
        break;
      }
      const e = effectiveCI(store, rel);
      if (e.level === 'blocked' || (e.level === 'readonly' && c.access === 'write')) {
        hits.push({ rel, rulePath: e.source!, level: e.level, access: c.access, via: 'direct' });
        break;
      }
      // the target itself is not protected; check whether it contains protected paths
      const desc = strictestDescendant(store, rel);
      if (!desc) continue;
      if (c.access === 'write') {
        hits.push({ rel, rulePath: desc.rulePath, level: desc.level, access: 'write', via: 'ancestor' });
        break;
      } else if (c.recursive && c.contents && desc.level === 'blocked') {
        hits.push({ rel, rulePath: desc.rulePath, level: 'blocked', access: 'read', via: 'ancestor' });
        break;
      }
    }
  }
  if (hits.length === 0) return { deny: false, hits };
  const first = hits[0];
  const reason = first.via === 'self'
    ? selfProtectReason(first.rel)
    : first.via === 'ancestor'
      ? ancestorReason(first.rel, first.rulePath, first.level, first.access)
      : denyReason(first.rel, first.level);
  return { deny: true, reason, hits };
}
