import * as vscode from 'vscode';
import { RefusalLog } from './core/refusals';
import { RuleStore } from './core/rules';
import { HookServer } from './server';

function hhmm(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export class ProtectStatusBar {
  private readonly item: vscode.StatusBarItem;

  constructor(ctx: vscode.ExtensionContext, private readonly store: RuleStore, private readonly log: RefusalLog, private readonly server: HookServer) {
    this.item = vscode.window.createStatusBarItem('protect.status', vscode.StatusBarAlignment.Left, 50);
    this.item.name = 'Agent access';
    this.item.command = 'agentAccess.focus';
    ctx.subscriptions.push(this.item);
    this.refresh();
    this.item.show();
  }

  /** Current text and warning state (used by the integration tests). */
  get text(): string {
    return this.item.text;
  }

  get warning(): boolean {
    return this.item.backgroundColor !== undefined;
  }

  refresh(): void {
    const refused = this.log.count();
    const unack = this.log.unacknowledged().length;
    const prot = this.store.protectedCount();
    const online = this.server.port() !== null;
    this.item.text = online
      ? `$(shield) ${refused} refused · ${prot} protected`
      : `$(shield-x) hook offline · ${prot} protected`;
    this.item.backgroundColor = unack > 0 ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(online ? `**Agent access** · hook on port ${this.server.port()}\n\n` : '**Agent access** · hook offline, backstop rules only\n\n');
    const last = this.log.list().slice(0, 3);
    if (last.length === 0) md.appendMarkdown('No refused attempts this session.');
    else for (const r of last) md.appendMarkdown(`- ${hhmm(r.time)} \`${r.tool}\` ${r.detail.replace(/`/g, "'")} → ${r.rel}\n`);
    md.appendMarkdown('\n\nClick to open the Agent Access view.');
    this.item.tooltip = md;
  }
}
