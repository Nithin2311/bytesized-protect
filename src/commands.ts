import * as vscode from 'vscode';
import { toRel } from './core/paths';
import { RefusalLog } from './core/refusals';
import { Level, RuleStore } from './core/rules';
import { ensureGitignore, removeManaged, writeManaged } from './core/settingsWriter';
import { HookServer } from './server';
import { levelLabel } from './decorations';

export interface CommandDeps {
  root: string;
  store: RuleStore;
  log: RefusalLog;
  server: HookServer;
  preferredPort: number;
  output: vscode.OutputChannel;
  /** called after a level change with the first rel path touched */
  onLevelSet: (rel: string) => void;
  /** called when the user picks something in the Explorer so the view can follow */
  onContextTarget: (rel: string) => void;
  focusView: () => Promise<void>;
  /** Version A mode: stop writing the backstop/hook until the window reloads */
  setPaused: (paused: boolean) => void;
  isPaused: () => boolean;
}

export function syncBackstop(deps: Pick<CommandDeps, 'root' | 'store' | 'server' | 'preferredPort' | 'output'> & { isPaused?: () => boolean }): void {
  if (deps.isPaused?.()) return;
  const port = deps.server.port(); // null when offline: backstop rules only
  try {
    writeManaged(deps.root, deps.store, port);
    ensureGitignore(deps.root, '.claude/settings.local.json');
  } catch (e: any) {
    deps.output.appendLine(`could not write .claude/settings.local.json: ${e?.message ?? e}`);
  }
}

function targets(deps: CommandDeps, uri?: vscode.Uri | { fsPath?: string } | { rel?: string }, uris?: vscode.Uri[]): string[] {
  // Agent Access view items arrive as tree elements carrying `rel`
  if (uri && typeof (uri as any).rel === 'string') return [(uri as any).rel];
  const list = (uris && uris.length ? uris : uri ? [uri as vscode.Uri] : []).filter((u) => (u as vscode.Uri)?.fsPath);
  const rels: string[] = [];
  for (const u of list) {
    const rel = toRel(deps.root, (u as vscode.Uri).fsPath);
    if (rel !== null && rel !== '') rels.push(rel);
  }
  return rels;
}

export function registerCommands(ctx: vscode.ExtensionContext, deps: CommandDeps): void {
  const setLevel = (level: Level) => async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
    const rels = targets(deps, uri, uris);
    if (rels.length === 0) return; // no fallback to the open editor: a menu click on blank space must do nothing
    for (const rel of rels) deps.store.set(rel, level);
    deps.store.save();
    syncBackstop(deps);
    deps.onContextTarget(rels[0]);
    deps.onLevelSet(rels[0]);
    const what = rels.length === 1 ? rels[0] : `${rels.length} items`;
    vscode.window.setStatusBarMessage(`Agent access: ${what} → ${levelLabel(level)}`, 3000);
    deps.output.appendLine(`set ${what} → ${level}`);
  };

  ctx.subscriptions.push(
    vscode.commands.registerCommand('protect.setFull', setLevel('full')),
    vscode.commands.registerCommand('protect.setReadonly', setLevel('readonly')),
    vscode.commands.registerCommand('protect.setBlocked', setLevel('blocked')),

    vscode.commands.registerCommand('protect.showRefused', async (uri?: vscode.Uri) => {
      const rels = targets(deps, uri);
      if (rels[0]) deps.onContextTarget(rels[0]);
      await deps.focusView();
    }),

    vscode.commands.registerCommand('protect.revealPath', async (rel: string, refusalId?: number) => {
      const uri = vscode.Uri.joinPath(vscode.Uri.file(deps.root), ...rel.split('/'));
      try {
        await vscode.commands.executeCommand('revealInExplorer', uri);
      } catch {
        // path may no longer exist
      }
      if (typeof refusalId === 'number') deps.log.acknowledge(refusalId);
      deps.onContextTarget(rel);
    }),

    vscode.commands.registerCommand('protect.acknowledge', (arg?: number | { refusalId?: number; refusal?: { id: number } }) => {
      const id = typeof arg === 'number' ? arg : arg?.refusalId ?? arg?.refusal?.id;
      if (typeof id === 'number') deps.log.acknowledge(id);
    }),
    vscode.commands.registerCommand('protect.acknowledgeAll', () => deps.log.acknowledgeAll()),

    vscode.commands.registerCommand('protect.testHook', async () => {
      const port = deps.server.port();
      if (port === null) {
        vscode.window.showWarningMessage('Protect: hook server is offline (no free port). Reload the window.');
        return;
      }
      const blocked = [...deps.store.rules()].find(([, l]) => l === 'blocked')?.[0];
      const target = blocked ?? 'README.md';
      const body = {
        hook_event_name: 'PreToolUse', tool_name: 'Read', session_id: 'protect-selftest',
        tool_input: { file_path: `${deps.root}/${target}` }, cwd: deps.root,
      };
      try {
        const res = await fetch(`http://127.0.0.1:${port}/pretooluse`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        const json: any = await res.json();
        const verdict = json?.hookSpecificOutput?.permissionDecision ?? 'allow';
        vscode.window.showInformationMessage(`Hook OK on port ${port}: Read ${target} → ${verdict}`);
      } catch (e: any) {
        vscode.window.showErrorMessage(`Hook test failed: ${e?.message ?? e}`);
      }
    }),

    vscode.commands.registerCommand('protect.removeHookAndRules', () => {
      deps.setPaused(true);
      removeManaged(deps.root, deps.server.port());
      deps.output.appendLine('managed hook and deny rules removed (Version A mode)');
      vscode.window.showInformationMessage('Hook and backstop rules removed (Version A mode). Reload the window to re-enable.');
    }),
  );
}
