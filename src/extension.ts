import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { toRel } from './core/paths';
import { RefusalLog } from './core/refusals';
import { RuleStore } from './core/rules';
import { managedIsIntact, writeManaged } from './core/settingsWriter';
import { registerCommands, syncBackstop } from './commands';
import { AgentAccessDecorations } from './decorations';
import { HookServer } from './server';
import { ProtectStatusBar } from './statusbar';
import { AgentAccessView } from './view';

let server: HookServer | null = null;
/** Writes the full deny-rule backstop when the window closes (unless in Version A mode). */
let writeBackstopOnExit: (() => void) | null = null;

/** What `activate` returns: read-only views of the running extension, used by the integration tests. */
export interface ProtectApi {
  root: string;
  port(): number | null;
  decorationFor(uri: vscode.Uri): vscode.FileDecoration | undefined;
  statusText(): string;
  statusWarning(): boolean;
  refusalCount(): number;
}

export async function activate(context: vscode.ExtensionContext): Promise<ProtectApi | undefined> {
  const output = vscode.window.createOutputChannel('Protect');
  context.subscriptions.push(output);
  output.appendLine('Protect activated');

  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder || folder.uri.scheme !== 'file') {
    output.appendLine('no workspace folder; Protect is idle');
    return undefined;
  }
  const root = folder.uri.fsPath;
  const preferredPort = vscode.workspace.getConfiguration('protect').get<number>('port', 48731);

  const store = new RuleStore(root);
  store.load();
  const log = new RefusalLog(root);

  server = new HookServer({ root, store, log, preferredPort, onLog: (l) => output.appendLine(l) });
  try {
    await server.start();
  } catch (e: any) {
    output.appendLine(`hook server failed to start: ${e?.message ?? e}`);
    vscode.window.setStatusBarMessage('Protect: hook offline (no free port). Backstop rules still apply.', 8000);
  }
  context.subscriptions.push({ dispose: () => { void server?.stop(); server = null; } });

  let paused = false; // Version A mode
  const isPaused = () => paused;
  writeBackstopOnExit = () => {
    if (paused) return;
    writeManaged(root, store, null);
    output.appendLine('window closing: full deny rules written, hook entries removed');
  };

  // Write the backstop + hook registration as soon as we know the port.
  syncBackstop({ root, store, server, preferredPort, output, isPaused });

  let selectedRel: string | null = null;
  let rulesHash = '';
  const pickSelected = () => {
    const active = vscode.window.activeTextEditor?.document.uri;
    if (active && active.scheme === 'file') {
      const rel = toRel(root, active.fsPath);
      if (rel !== null && rel !== '') selectedRel = rel;
    }
  };
  pickSelected();

  const decorations = new AgentAccessDecorations(root, store, log);
  context.subscriptions.push(vscode.window.registerFileDecorationProvider(decorations));
  const view = new AgentAccessView(context, { root, store, log, getSelected: () => selectedRel });
  const statusBar = new ProtectStatusBar(context, store, log, server);

  const refreshAll = () => { decorations.refresh(); view.refresh(); statusBar.refresh(); };

  registerCommands(context, {
    root, store, log, server, preferredPort, output,
    onLevelSet: () => { rulesHash = hashFile(store.filePath()); refreshAll(); },
    onContextTarget: (rel) => { selectedRel = rel; view.refresh(); },
    focusView: () => view.focus(),
    setPaused: (p) => { paused = p; output.appendLine(p ? 'paused (Version A mode)' : 'resumed'); statusBar.refresh(); },
    isPaused,
  });

  context.subscriptions.push(
    { dispose: store.onChange(() => refreshAll()) },
    { dispose: log.onChange(() => {
      refreshAll();
      if (log.unacknowledged().length === 1 && log.count() === 1) void view.revealOnce();
    }) },
    vscode.window.onDidChangeActiveTextEditor(() => { pickSelected(); view.refresh(); }),
  );

  // DP5: keep .claude/settings.local.json in agreement with the tree.
  const settingsRel = path.join('.claude', 'settings.local.json');
  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, settingsRel));
  context.subscriptions.push(watcher);
  let lastHash = hashFile(path.join(root, settingsRel));
  let timer: NodeJS.Timeout | undefined;
  const check = () => {
    const file = path.join(root, settingsRel);
    const h = hashFile(file);
    if (h === lastHash) return;
    if (paused) { lastHash = h; return; }
    if (managedIsIntact(root, store, server?.port() ?? null)) { lastHash = h; return; }
    syncBackstop({ root, store, server: server!, preferredPort, output, isPaused });
    lastHash = hashFile(file);
    output.appendLine('settings.local.json differed from the tree; restored');
    vscode.window.setStatusBarMessage('Agent access rules were changed outside the tree; restored from the tree.', 5000);
  };
  const schedule = () => { if (timer) clearTimeout(timer); timer = setTimeout(check, 500); };
  watcher.onDidChange(schedule); watcher.onDidCreate(schedule); watcher.onDidDelete(schedule);
  lastHash = hashFile(path.join(root, settingsRel));

  // Also pick up hand edits to the rules file.
  const rulesWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, path.join('.vscode', 'agent-access.json')));
  context.subscriptions.push(rulesWatcher);
  rulesHash = hashFile(store.filePath());
  const reloadRules = () => {
    const h = hashFile(store.filePath());
    if (h === rulesHash) return;
    rulesHash = h;
    if (paused) return;
    store.load();
    syncBackstop({ root, store, server: server!, preferredPort, output, isPaused });
    output.appendLine('agent-access.json changed on disk; reloaded');
  };
  rulesWatcher.onDidChange(reloadRules); rulesWatcher.onDidCreate(reloadRules); rulesWatcher.onDidDelete(reloadRules);

  // File-change events can be dropped (Linux inotify limits, network drives, CI). Re-check both
  // policy files every few seconds so self-repair never depends on an event arriving. Each check is
  // one hash of a small file and does nothing when the file is unchanged.
  const poll = setInterval(() => { check(); reloadRules(); }, 5000);
  context.subscriptions.push({ dispose: () => clearInterval(poll) });

  refreshAll();
  output.appendLine(`ready: ${store.protectedCount()} protected, hook port ${server?.port() ?? 'offline'}`);
  return {
    root,
    port: () => server?.port() ?? null,
    decorationFor: (uri) => decorations.provideFileDecoration(uri),
    statusText: () => statusBar.text,
    statusWarning: () => statusBar.warning,
    refusalCount: () => log.count(),
  };
}

export async function deactivate(): Promise<void> {
  // Backstop first and synchronously: VS Code gives deactivate only a few seconds.
  try {
    writeBackstopOnExit?.();
  } catch {
    // never block shutdown
  }
  writeBackstopOnExit = null;
  await server?.stop();
  server = null;
}

function hashFile(p: string): string {
  try {
    return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex');
  } catch {
    return '';
  }
}
