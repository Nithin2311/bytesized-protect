import * as path from 'node:path';

/** Workspace-relative posix path, '' for the root, null when `abs` is outside `root`. */
export function toRel(root: string, abs: string): string | null {
  const r = path.resolve(root);
  const a = path.resolve(abs);
  if (a === r) return '';
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  if (!a.startsWith(prefix)) return null;
  return a.slice(prefix.length).split(path.sep).join('/');
}

/** True when rel path `a` is a strict ancestor of rel path `b`. '' is the root. */
export function isAncestor(a: string, b: string): boolean {
  if (a === b) return false;
  if (a === '') return true;
  return b.startsWith(a + '/');
}

export function parentOf(rel: string): string | null {
  if (rel === '') return null;
  const i = rel.lastIndexOf('/');
  return i === -1 ? '' : rel.slice(0, i);
}
