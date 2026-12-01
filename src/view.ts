import * as vscode from 'vscode';
import { Refusal, RefusalLog } from './core/refusals';
import { Level, RuleStore } from './core/rules';
import { levelLabel } from './decorations';

type Node =
  | { kind: 'group'; id: 'selected' | 'refused' | 'protected'; label: string }
  | { kind: 'selected'; rel: string; level: Level; source: string | null }
  | { kind: 'inherited'; source: string }
  | { kind: 'hint'; text: string }
  | { kind: 'refusal'; refusal: Refusal }
  | { kind: 'rule'; rel: string; level: Level };

function hhmm(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export interface ViewDeps {
  root: string;
  store: RuleStore;
  log: RefusalLog;
  getSelected: () => string | null;
}

export class AgentAccessView implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly view: vscode.TreeView<Node>;
  private revealed = false;

  constructor(ctx: vscode.ExtensionContext, private readonly deps: ViewDeps) {
    this.view = vscode.window.createTreeView('agentAccess', { treeDataProvider: this, showCollapseAll: false });
    ctx.subscriptions.push(this.view);
    this.refresh();
  }

  refresh(): void {
    const unack = this.deps.log.unacknowledged().length;
    this.view.badge = unack > 0 ? { value: unack, tooltip: `${unack} refused attempt${unack === 1 ? '' : 's'} not yet seen` } : undefined;
    this.view.message = this.deps.store.protectedCount() === 0 && this.deps.log.count() === 0
      ? 'Right-click a file or folder in the Explorer → Agent access.'
      : undefined;
    this.emitter.fire(undefined);
  }

  /** Bring the view into view once per session (first refusal). */
  async revealOnce(): Promise<void> {
    if (this.revealed) return;
    this.revealed = true;
    await this.focus();
  }

  async focus(): Promise<void> {
    try {
      await vscode.commands.executeCommand('agentAccess.focus');
    } catch {
      // view container may be hidden; nothing else to do
    }
  }

  getTreeItem(n: Node): vscode.TreeItem {
    switch (n.kind) {
      case 'group': {
        const item = new vscode.TreeItem(n.label, vscode.TreeItemCollapsibleState.Expanded);
        item.id = `group:${n.id}`;
        item.contextValue = `group-${n.id}`;
        return item;
      }
      case 'selected': {
        const item = new vscode.TreeItem(n.rel.split('/').pop() || n.rel);
        item.description = levelLabel(n.level);
        item.tooltip = `${n.rel}\n${levelLabel(n.level)} for the agent. Use the buttons to change it.`;
        item.contextValue = 'selected';
        item.iconPath = new vscode.ThemeIcon(n.level === 'blocked' ? 'lock' : n.level === 'readonly' ? 'eye' : 'unlock');
        item.resourceUri = vscode.Uri.joinPath(vscode.Uri.file(this.deps.root), ...n.rel.split('/'));
        return item;
      }
      case 'inherited': {
        const item = new vscode.TreeItem(`inherited from ${n.source}`);
        item.iconPath = new vscode.ThemeIcon('arrow-up');
        item.command = { command: 'protect.revealPath', title: 'Reveal', arguments: [n.source] };
        return item;
      }
      case 'hint': {
        const item = new vscode.TreeItem(n.text);
        item.iconPath = new vscode.ThemeIcon('info');
        return item;
      }
      case 'refusal': {
        const r = n.refusal;
        const count = r.rels?.length ?? 1;
        const item = new vscode.TreeItem(`${hhmm(r.time)}  ${r.tool}  ${r.detail}`);
        item.description = (r.description ?? (r.source === 'classifier' ? 'auto-mode classifier' : '')) + (count > 1 ? `  · ${count} files` : '');
        item.tooltip = [
          `${r.tool} on ${(r.rels ?? [r.rel]).join(', ')}`,
          `Rule: ${r.rulePath} (${levelLabel(r.level)})`,
          r.description ? `Agent said: ${r.description}` : undefined,
          `Refused by: ${r.source === 'hook' ? 'Protect hook' : 'Claude Code auto-mode classifier'}`,
          r.time,
        ].filter(Boolean).join('\n');
        item.contextValue = 'refusal';
        item.iconPath = new vscode.ThemeIcon(r.acknowledged ? 'check' : 'warning', r.acknowledged ? undefined : new vscode.ThemeColor(r.level === 'blocked' ? 'list.errorForeground' : 'list.warningForeground'));
        item.command = { command: 'protect.revealPath', title: 'Reveal', arguments: [r.rel, r.id] };
        return item;
      }
      case 'rule': {
        const item = new vscode.TreeItem(n.rel);
        item.description = levelLabel(n.level);
        item.iconPath = new vscode.ThemeIcon(n.level === 'blocked' ? 'lock' : n.level === 'readonly' ? 'eye' : 'unlock');
        item.command = { command: 'protect.revealPath', title: 'Reveal', arguments: [n.rel] };
        item.resourceUri = vscode.Uri.joinPath(vscode.Uri.file(this.deps.root), ...n.rel.split('/'));
        return item;
      }
    }
  }

  getChildren(n?: Node): Node[] {
    if (!n) {
      const refusedN = this.deps.log.count();
      const protN = this.deps.store.protectedCount();
      return [
        { kind: 'group', id: 'selected', label: 'Selected item' },
        { kind: 'group', id: 'refused', label: `Refused attempts (${refusedN})` },
        { kind: 'group', id: 'protected', label: `Protected items (${protN})` },
      ];
    }
    if (n.kind !== 'group') return [];
    if (n.id === 'selected') {
      const rel = this.deps.getSelected();
      if (rel === null) return [{ kind: 'hint', text: 'Open or right-click a file to see its access.' }];
      const e = this.deps.store.effective(rel);
      const out: Node[] = [{ kind: 'selected', rel, level: e.level, source: e.source }];
      if (e.source !== null && e.source !== rel) out.push({ kind: 'inherited', source: e.source });
      return out;
    }
    if (n.id === 'refused') {
      const list = this.deps.log.list();
      if (list.length === 0) return [{ kind: 'hint', text: 'Nothing refused yet.' }];
      return list.map((refusal) => ({ kind: 'refusal', refusal }));
    }
    const rules = [...this.deps.store.rules()].filter(([, l]) => l !== 'full').sort(([a], [b]) => a.localeCompare(b));
    if (rules.length === 0) return [{ kind: 'hint', text: 'No protected files. Right-click one in the Explorer.' }];
    return rules.map(([rel, level]) => ({ kind: 'rule', rel, level }));
  }

  getParent(): Node | undefined {
    return undefined;
  }
}
