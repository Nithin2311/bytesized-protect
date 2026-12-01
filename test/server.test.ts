import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as net from 'node:net';
import { RuleStore } from '../src/core/rules';
import { RefusalLog } from '../src/core/refusals';
import { HookServer } from '../src/server';
import { rootToken } from '../src/core/settingsWriter';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-srv-'));
const store = new RuleStore(root);
store.set('.env', 'blocked');
const log = new RefusalLog(root);
const server = new HookServer({ root, store, log, preferredPort: 48900 });
let port = 0;
const servers: HookServer[] = [server];
after(async () => { for (const s of servers) await s.stop(); });

async function post(route: string, body: unknown, p = port): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${p}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

test('start binds the preferred port and health responds', async () => {
  port = await server.start();
  assert.equal(port, 48900);
  assert.equal(server.port(), 48900);
  const res = await fetch(`http://127.0.0.1:${port}/health`);
  const j = (await res.json()) as any;
  assert.equal(j.ok, true);
  assert.equal(j.port, 48900);
  assert.equal(j.rules, 1);
});

test('pretooluse denies cat .env and logs a refusal with description', async () => {
  const { status, json } = await post('/pretooluse', {
    hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 's1', tool_use_id: 't1',
    tool_input: { command: 'cat .env | grep KEY', description: 'Read env' }, cwd: root,
  });
  assert.equal(status, 200);
  assert.equal(json.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /"\.env" is blocked/);
  const r = log.list()[0];
  assert.equal(r.tool, 'Bash');
  assert.equal(r.description, 'Read env');
  assert.equal(r.sessionId, 's1');
  assert.equal(r.source, 'hook');
});

test('pretooluse returns {} for an allowed read', async () => {
  const before = log.count();
  const { json } = await post('/pretooluse', { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(root, 'README.md') }, cwd: root });
  assert.deepEqual(json, {});
  assert.equal(log.count(), before);
});

test('a token-less call from another folder is a foreign or stale registration: denied, not logged', async () => {
  const before = log.count();
  const { json } = await post('/pretooluse', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cat .env' }, cwd: '/elsewhere' });
  assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /not registered for this folder/);
  assert.equal(log.count(), before);
});

test('with this project token, an event whose cwd moved outside the root is left to decide (no hits)', async () => {
  const before = log.count();
  const { json } = await post(`/pretooluse/${rootToken(root)}`, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cat .env' }, cwd: '/elsewhere' });
  assert.deepEqual(json, {});
  assert.equal(log.count(), before);
});

test('permissiondenied logs a classifier refusal only when it hits a rule', async () => {
  const before = log.count();
  await post('/permissiondenied', { hook_event_name: 'PermissionDenied', tool_name: 'Bash', tool_input: { command: 'cat .env' }, reason: '[Secrets]', cwd: root });
  assert.equal(log.count(), before + 1);
  assert.equal(log.list()[0].source, 'classifier');
  assert.equal(log.list()[0].detail, 'cat .env');
  await post('/permissiondenied', { hook_event_name: 'PermissionDenied', tool_name: 'Bash', tool_input: { command: 'rm -rf /tmp/unrelated' }, reason: '[Destructive]', cwd: root });
  assert.equal(log.count(), before + 1);
});

test('malformed body returns {}', async () => {
  const { status, json } = await post('/pretooluse', '{not json');
  assert.equal(status, 200);
  assert.deepEqual(json, {});
});

test('falls back to the next port when the preferred one is busy', async () => {
  const blocker = net.createServer();
  await new Promise<void>((res) => blocker.listen(48901, '127.0.0.1', res));
  const s2 = new HookServer({ root, store, log, preferredPort: 48901 });
  servers.push(s2);
  const p2 = await s2.start();
  assert.equal(p2, 48902);
  await new Promise<void>((res) => blocker.close(() => res()));
});

test('oversized body on pretooluse is denied, not ignored', async () => {
  const big = 'x'.repeat(33 * 1024 * 1024);
  const { json } = await post('/pretooluse', { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(root, '.env'), content: big }, cwd: root });
  assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /too large/);
});

test('requests with an Origin header or a non-JSON content type are rejected', async () => {
  const body = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cat .env' }, cwd: root });
  const before = log.count();
  const r1 = await fetch(`http://127.0.0.1:${port}/pretooluse`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example' }, body });
  assert.equal(r1.status, 403);
  const r2 = await fetch(`http://127.0.0.1:${port}/pretooluse`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body });
  assert.equal(r2.status, 415);
  assert.equal(log.count(), before);
});

test('F5 finding: one Bash call touching several protected files logs one refusal listing them all', async () => {
  const r2 = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-multi-'));
  const s2 = new RuleStore(r2); s2.set('a.txt', 'blocked'); s2.set('b.txt', 'blocked'); s2.set('c.txt', 'readonly');
  const l2 = new RefusalLog(r2);
  const srv = new HookServer({ root: r2, store: s2, log: l2, preferredPort: 48910 });
  servers.push(srv);
  const p2 = await srv.start();
  await post('/pretooluse', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'for f in a.txt b.txt c.txt; do cat $f; done; cat a.txt b.txt > c.txt' }, cwd: r2 }, p2);
  assert.equal(l2.count(), 1);
  const r = l2.list()[0];
  assert.equal(r.rel, 'a.txt');
  assert.deepEqual([...(r.rels ?? [])].sort(), ['a.txt', 'b.txt', 'c.txt']);
  assert.equal(l2.unacknowledgedFor('b.txt').length, 1);
  assert.equal(l2.unacknowledgedFor('c.txt').length, 1);
});

// --- security review 2026-12-01: stale registrations and handler errors fail closed ---

test('own project token in the hook URL is accepted like the bare route', async () => {
  const tok = rootToken(root);
  const denied = await post(`/pretooluse/${tok}`, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cat .env' }, cwd: root });
  assert.equal(denied.json.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.json.hookSpecificOutput.permissionDecisionReason, /blocked/);
  const allowed = await post(`/pretooluse/${tok}`, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(root, 'README.md') }, cwd: root });
  assert.deepEqual(allowed.json, {});
});

test("another project's token means a stale registration on a reused port: deny, never allow", async () => {
  const other = rootToken('/some/other/project');
  assert.notEqual(other, rootToken(root));
  const { json } = await post(`/pretooluse/${other}`, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/some/other/project/README.md' }, cwd: '/some/other/project' });
  assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /different project folder/);
  const pd = await post(`/permissiondenied/${other}`, { hook_event_name: 'PermissionDenied', tool_name: 'Read', tool_input: {}, cwd: '/x', reason: 'r' });
  assert.deepEqual(pd.json, {});
});
