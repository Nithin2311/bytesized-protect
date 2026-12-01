import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RefusalLog } from '../src/core/refusals';

const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'protect-log-'));
const sample = (over: Partial<Parameters<RefusalLog['add']>[0]> = {}) => ({
  tool: 'Bash', rel: '.env', rulePath: '.env', level: 'blocked' as const, detail: 'cat .env | grep KEY',
  description: 'Read env', source: 'hook' as const, ...over,
});

test('add appends a jsonl line and returns the record with id and time', () => {
  const root = mk();
  const log = new RefusalLog(root);
  const r = log.add(sample());
  assert.equal(r.id, 1);
  assert.equal(r.acknowledged, false);
  assert.ok(!Number.isNaN(Date.parse(r.time)));
  const lines = fs.readFileSync(path.join(root, '.vscode', 'agent-access-log.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).detail, 'cat .env | grep KEY');
  log.add(sample({ rel: 'data/raw/a.csv', rulePath: 'data/raw' }));
  assert.equal(fs.readFileSync(path.join(root, '.vscode', 'agent-access-log.jsonl'), 'utf8').trim().split('\n').length, 2);
});

test('list is newest first and count counts all', () => {
  const log = new RefusalLog(mk());
  log.add(sample({ detail: 'first', time: '2026-11-10T14:00:00.000Z' }));
  log.add(sample({ detail: 'second', time: '2026-11-10T14:01:00.000Z' }));
  assert.deepEqual(log.list().map((r) => r.detail), ['second', 'first']);
  assert.equal(log.count(), 2);
});

test('unacknowledgedFor matches the hit path, the rule path, and descendants of the rule path', () => {
  const log = new RefusalLog(mk());
  log.add(sample({ rel: 'data/raw/a.csv', rulePath: 'data/raw' }));
  assert.equal(log.unacknowledgedFor('data/raw/a.csv').length, 1);
  assert.equal(log.unacknowledgedFor('data/raw').length, 1);
  assert.equal(log.unacknowledgedFor('data/raw/b.csv').length, 1);
  assert.equal(log.unacknowledgedFor('data').length, 0);
  assert.equal(log.unacknowledgedFor('.env').length, 0);
});

test('acknowledge removes from unacknowledged but keeps in list', () => {
  const log = new RefusalLog(mk());
  const a = log.add(sample());
  log.add(sample({ rel: 'x', rulePath: 'x' }));
  log.acknowledge(a.id);
  assert.equal(log.unacknowledged().length, 1);
  assert.equal(log.list().length, 2);
  log.acknowledgeAll();
  assert.equal(log.unacknowledged().length, 0);
});

test('onChange fires on add and acknowledge', () => {
  const log = new RefusalLog(mk());
  let n = 0;
  const off = log.onChange(() => n++);
  const r = log.add(sample());
  log.acknowledge(r.id);
  off();
  log.add(sample());
  assert.equal(n, 2);
});
