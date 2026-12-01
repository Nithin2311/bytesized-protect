import * as fs from 'node:fs';
import * as path from 'node:path';
import { isAncestor, parentOf } from './paths';

export type Level = 'full' | 'readonly' | 'blocked';

export interface Effective {
  level: Level;
  /** rel path of the rule that applies, null when no rule applies */
  source: string | null;
}

const STORE_REL = path.join('.vscode', 'agent-access.json');

const RANK: Record<Level, number> = { full: 0, readonly: 1, blocked: 2 };

export class RuleStore {
  private map = new Map<string, Level>();
  private listeners = new Set<() => void>();

  constructor(private readonly root: string) {}

  filePath(): string {
    return path.join(this.root, STORE_REL);
  }

  load(): void {
    this.map = new Map();
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath(), 'utf8'));
      const rules = raw && typeof raw === 'object' ? raw.rules : undefined;
      if (rules && typeof rules === 'object') {
        for (const [k, v] of Object.entries(rules)) {
          if (v === 'full' || v === 'readonly' || v === 'blocked') this.map.set(k, v);
        }
      }
    } catch {
      // missing or invalid file: start empty
    }
    this.emit();
  }

  save(): void {
    const rules: Record<string, Level> = {};
    for (const k of [...this.map.keys()].sort()) rules[k] = this.map.get(k)!;
    fs.mkdirSync(path.dirname(this.filePath()), { recursive: true });
    fs.writeFileSync(this.filePath(), JSON.stringify({ version: 1, rules }, null, 2) + '\n');
  }

  rules(): Map<string, Level> {
    return new Map(this.map);
  }

  set(rel: string, level: Level): void {
    if (level === 'full' && this.ancestorRule(rel) === null) {
      this.map.delete(rel);
    } else {
      this.map.set(rel, level);
    }
    this.emit();
  }

  clear(rel: string): void {
    this.map.delete(rel);
    this.emit();
  }

  effective(rel: string): Effective {
    let cur: string | null = rel;
    while (cur !== null) {
      const lvl = this.map.get(cur);
      if (lvl !== undefined) return { level: lvl, source: cur };
      cur = parentOf(cur);
    }
    return { level: 'full', source: null };
  }

  protectedCount(): number {
    let n = 0;
    for (const v of this.map.values()) if (v !== 'full') n++;
    return n;
  }

  /** True when some descendant rule is more permissive than the level in force at `rel`. */
  hasPermissiveDescendant(rel: string): boolean {
    const own = this.effective(rel).level;
    for (const [k, v] of this.map) {
      if (isAncestor(rel, k) && RANK[v] < RANK[own]) return true;
    }
    return false;
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private ancestorRule(rel: string): string | null {
    const p = parentOf(rel);
    if (p === null) return null;
    const e = this.effective(p);
    return e.source;
  }

  private emit(): void {
    for (const cb of this.listeners) cb();
  }
}
