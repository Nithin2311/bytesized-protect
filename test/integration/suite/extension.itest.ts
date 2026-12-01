import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ProtectApi } from '../../../src/extension';
import { rootToken } from '../../../src/core/settingsWriter';

const ws = process.env.PROTECT_IT_WORKSPACE as string;
const uri = (rel: string) => vscode.Uri.file(path.join(ws, rel));
const settingsFile = path.join(ws, '.claude', 'settings.local.json');
const readJson = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));
const hookRoute = () => `/pretooluse/${rootToken(ws)}`;

async function api(): Promise<ProtectApi> {
  const ext = vscode.extensions.getExtension('bytesized.protect');
  assert.ok(ext, 'extension bytesized.protect not found');
  const a = (await ext.activate()) as ProtectApi | undefined;
  assert.ok(a, 'activate() returned no API (no workspace folder?)');
  return a;
}

async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`timed out waiting for: ${what}`);
}

async function post(port: number, route: string, body: unknown): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return res.json();
}

const badge = (a: ProtectApi, rel: string) => a.decorationFor(uri(rel))?.badge;
const colorId = (a: ProtectApi, rel: string) => (a.decorationFor(uri(rel))?.color as vscode.ThemeColor | undefined)?.id;

export const tests: Array<[string, () => Promise<void>]> = [
  ['activates in a folder, starts the hook server, registers a fail-closed project-scoped hook', async () => {
    const a = await api();
    const port = a.port();
    assert.ok(port, 'hook server has no port');
    const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as any;
    assert.equal(health.ok, true);
    await waitFor(() => fs.existsSync(settingsFile), '.claude/settings.local.json');
    const s = readJson(settingsFile);
    const h = s.hooks.PreToolUse[0].hooks[0];
    assert.equal(h.url, `http://127.0.0.1:${port}${hookRoute()}`);
    assert.equal(h.onFailure, 'block');
    assert.ok(!s.permissions.deny.some((r: string) => r.includes('.env')), 'no path deny rules while the hook is live');
    assert.match(a.statusText(), /0 refused · 0 protected/);
  }],

  ['Agent access commands: B on blocked items and their contents, R on read-only, nothing elsewhere', async () => {
    const a = await api();
    await vscode.commands.executeCommand('protect.setBlocked', uri('.env'));
    await vscode.commands.executeCommand('protect.setBlocked', uri('data'));
    await vscode.commands.executeCommand('protect.setReadonly', uri('data/sample'));
    await vscode.commands.executeCommand('protect.setReadonly', uri('station/report.py'));
    const rules = readJson(path.join(ws, '.vscode', 'agent-access.json')).rules;
    assert.deepEqual(rules, { '.env': 'blocked', data: 'blocked', 'data/sample': 'readonly', 'station/report.py': 'readonly' });
    assert.equal(badge(a, '.env'), 'B');
    assert.equal(badge(a, 'data'), 'B');
    assert.equal(badge(a, 'data/raw/a.csv'), 'B', 'inherited from data');
    assert.equal(badge(a, 'data/sample'), 'R', 'child override');
    assert.equal(badge(a, 'data/sample/s.csv'), 'R');
    assert.equal(badge(a, 'station/report.py'), 'R');
    assert.equal(badge(a, 'README.md'), undefined);
    assert.equal(colorId(a, '.env'), undefined, 'no color at rest');
    await waitFor(() => /0 refused · 4 protected/.test(a.statusText()), 'status bar "0 refused · 4 protected"');
    assert.equal(a.statusWarning(), false);
  }],

  ['a refused read turns the badge into !B with the error color, and the status bar warns', async () => {
    const a = await api();
    const res = await post(a.port()!, hookRoute(), {
      hook_event_name: 'PreToolUse', session_id: 'it', tool_name: 'Read', tool_input: { file_path: path.join(ws, '.env') }, cwd: ws,
    });
    assert.equal(res.hookSpecificOutput.permissionDecision, 'deny');
    await waitFor(() => badge(a, '.env') === '!B', '.env badge !B');
    assert.equal(colorId(a, '.env'), 'list.errorForeground');
    assert.equal(badge(a, 'data/sample'), 'R', 'other items unchanged');
    await waitFor(() => /1 refused/.test(a.statusText()), 'status bar "1 refused"');
    assert.equal(a.statusWarning(), true);
  }],

  ['a refused write on a read-only file shows !R with the warning color', async () => {
    const a = await api();
    const res = await post(a.port()!, hookRoute(), {
      hook_event_name: 'PreToolUse', session_id: 'it', tool_name: 'Edit',
      tool_input: { file_path: path.join(ws, 'station/report.py'), old_string: 'summarize', new_string: 'build_summary' }, cwd: ws,
    });
    assert.equal(res.hookSpecificOutput.permissionDecision, 'deny');
    await waitFor(() => badge(a, 'station/report.py') === '!R', 'report.py badge !R');
    assert.equal(colorId(a, 'station/report.py'), 'list.warningForeground');
  }],

  ['a refused shell command (sed -i on the sample) marks the read-only folder', async () => {
    const a = await api();
    const res = await post(a.port()!, hookRoute(), {
      hook_event_name: 'PreToolUse', session_id: 'it', tool_name: 'Bash', tool_input: { command: "sed -i '' -e '2d' data/sample/s.csv" }, cwd: ws,
    });
    assert.equal(res.hookSpecificOutput.permissionDecision, 'deny');
    await waitFor(() => badge(a, 'data/sample/s.csv') === '!R', 'sample badge !R');
  }],

  ['an allowed read changes nothing', async () => {
    const a = await api();
    const before = a.refusalCount();
    const res = await post(a.port()!, hookRoute(), {
      hook_event_name: 'PreToolUse', session_id: 'it', tool_name: 'Read', tool_input: { file_path: path.join(ws, 'README.md') }, cwd: ws,
    });
    assert.deepEqual(res, {});
    assert.equal(a.refusalCount(), before);
  }],

  ['"Agent access: Test hook" runs against the live server', async () => {
    const a = await api();
    const before = a.refusalCount();
    await vscode.commands.executeCommand('protect.testHook');
    await waitFor(() => a.refusalCount() === before + 1, 'test hook refusal logged');
  }],

  ['Acknowledge all clears every mark and the warning, and keeps the history', async () => {
    const a = await api();
    const total = a.refusalCount();
    await vscode.commands.executeCommand('protect.acknowledgeAll');
    await waitFor(() => badge(a, '.env') === 'B' && badge(a, 'station/report.py') === 'R' && badge(a, 'data/sample/s.csv') === 'R', 'marks cleared');
    await waitFor(() => !a.statusWarning(), 'status bar warning cleared');
    assert.equal(a.refusalCount(), total);
  }],

  ['Full access on a file inside a blocked folder overrides it', async () => {
    const a = await api();
    await vscode.commands.executeCommand('protect.setFull', uri('data/raw/a.csv'));
    await waitFor(() => badge(a, 'data/raw/a.csv') === undefined, 'override clears the badge');
    const res = await post(a.port()!, hookRoute(), {
      hook_event_name: 'PreToolUse', session_id: 'it', tool_name: 'Read', tool_input: { file_path: path.join(ws, 'data/raw/a.csv') }, cwd: ws,
    });
    assert.deepEqual(res, {}, 'the agent may read the overridden file');
    assert.equal(badge(a, 'data'), 'B', 'the folder stays blocked');
  }],

  ['a hand edit to settings.local.json that drops the hook is restored from the tree', async () => {
    const a = await api();
    const s = readJson(settingsFile);
    delete s.hooks;
    fs.writeFileSync(settingsFile, JSON.stringify(s, null, 2));
    await waitFor(() => {
      try { return readJson(settingsFile).hooks?.PreToolUse?.[0]?.hooks?.[0]?.url === `http://127.0.0.1:${a.port()}${hookRoute()}`; } catch { return false; }
    }, 'hook restored', 25000); // file-change events can take seconds on CI runners
  }],
];
