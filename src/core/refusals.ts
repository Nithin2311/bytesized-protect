import * as fs from 'node:fs';
import * as path from 'node:path';
import { isAncestor } from './paths';

export interface Refusal {
  id: number;
  /** ISO timestamp */
  time: string;
  tool: string;
  /** workspace-relative path the agent targeted */
  rel: string;
  /** rel path of the rule that caused the refusal */
  rulePath: string;
  /** every protected path the same tool call touched (includes `rel`) */
  rels?: string[];
  level: 'readonly' | 'blocked';
  /** Bash command or file path */
  detail: string;
  /** the agent's own description of the Bash call, when present */
  description?: string;
  sessionId?: string;
  agentId?: string;
  source: 'hook' | 'classifier';
  acknowledged: boolean;
}

export type NewRefusal = Omit<Refusal, 'id' | 'acknowledged' | 'time'> & { time?: string };

const LOG_REL = path.join('.vscode', 'agent-access-log.jsonl');

export class RefusalLog {
  private items: Refusal[] = [];
  private nextId = 1;
  private listeners = new Set<() => void>();

  constructor(private readonly root: string) {}

  filePath(): string {
    return path.join(this.root, LOG_REL);
  }

  add(r: NewRefusal): Refusal {
    const rec: Refusal = { ...r, time: r.time ?? new Date().toISOString(), id: this.nextId++, acknowledged: false };
    this.items.push(rec);
    try {
      fs.mkdirSync(path.dirname(this.filePath()), { recursive: true });
      fs.appendFileSync(this.filePath(), JSON.stringify(rec) + '\n');
    } catch {
      // the log file is a convenience for scoring; never fail the hook over it
    }
    this.emit();
    return rec;
  }

  /** newest first */
  list(): Refusal[] {
    return [...this.items].reverse();
  }

  unacknowledged(): Refusal[] {
    return this.list().filter((r) => !r.acknowledged);
  }

  /** refusals that should mark `rel`: the exact hit, the rule, or anything under the rule */
  unacknowledgedFor(rel: string): Refusal[] {
    return this.unacknowledged().filter((r) =>
      r.rel === rel || r.rulePath === rel || (r.rulePath !== '' && isAncestor(r.rulePath, rel)) || (r.rels ?? []).includes(rel));
  }

  acknowledge(id: number): void {
    const r = this.items.find((x) => x.id === id);
    if (r && !r.acknowledged) {
      r.acknowledged = true;
      this.emit();
    }
  }

  acknowledgeAll(): void {
    let changed = false;
    for (const r of this.items) if (!r.acknowledged) { r.acknowledged = true; changed = true; }
    if (changed) this.emit();
  }

  count(): number {
    return this.items.length;
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(): void {
    for (const cb of this.listeners) cb();
  }
}
