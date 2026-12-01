import * as vscode from 'vscode';
import { toRel } from './core/paths';
import { RefusalLog, Refusal } from './core/refusals';
import { Level, RuleStore } from './core/rules';

const LETTER: Record<Exclude<Level, 'full'>, string> = { readonly: 'R', blocked: 'B' };
const COLOR: Record<Exclude<Level, 'full'>, string> = { readonly: 'list.warningForeground', blocked: 'list.errorForeground' };

export function levelLabel(level: Level): string {
  return level === 'blocked' ? 'Blocked' : level === 'readonly' ? 'Read-only' : 'Full access';
}

function hhmm(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function tooltipFor(rel: string, level: Exclude<Level, 'full'>, source: string, refusals: Refusal[]): string {
  const name = rel.split('/').pop() || rel;
  const from = source !== rel ? ` (from ${source})` : '';
  const lines = [`${name} — ${levelLabel(level)} for the agent${from}`];
  if (source !== rel) lines.push('Change it on the folder, or right-click here to override.');
  const last = refusals[0];
  if (last) lines.push(`Refused ${hhmm(last.time)} · ${last.tool}: ${last.detail}`);
  lines.push(
    level === 'blocked'
      ? 'Covers: Read, Edit, Bash file commands and redirections, and our hook. Not covered: scripts that open the file themselves.'
      : 'Covers: Edit, Write, Bash writes and redirections, and our hook. The agent can still read it.',
  );
  return lines.join('\n');
}

export class AgentAccessDecorations implements vscode.FileDecorationProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.emitter.event;

  constructor(private readonly root: string, private readonly store: RuleStore, private readonly log: RefusalLog) {}

  refresh(): void {
    this.emitter.fire(undefined);
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== 'file') return undefined;
    const rel = toRel(this.root, uri.fsPath);
    if (rel === null || rel === '') return undefined;
    const e = this.store.effective(rel);
    if (e.level === 'full' || e.source === null) return undefined;
    const refusals = this.log.unacknowledgedFor(rel);
    const refused = refusals.length > 0;
    const d = new vscode.FileDecoration(
      refused ? `!${LETTER[e.level]}` : LETTER[e.level],
      tooltipFor(rel, e.level, e.source, refusals),
      refused ? new vscode.ThemeColor(COLOR[e.level]) : undefined,
    );
    d.propagate = false;
    return d;
  }
}
