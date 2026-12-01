import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RuleStore } from '../src/core/rules';
import { toRel, isAncestor, parentOf } from '../src/core/paths';

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'protect-rules-'));
}

test('effective returns full with null source when no rules', () => {
  const s = new RuleStore(tmpRoot());
  assert.deepEqual(s.effective('src/app.py'), { level: 'full', source: null });
  assert.equal(s.protectedCount(), 0);
});

test('folder rule covers descendants', () => {
  const s = new RuleStore(tmpRoot());
  s.set('data/raw', 'blocked');
  assert.deepEqual(s.effective('data/raw/survey.csv'), { level: 'blocked', source: 'data/raw' });
  assert.deepEqual(s.effective('data/raw'), { level: 'blocked', source: 'data/raw' });
  assert.equal(s.effective('data/processed/x.csv').level, 'full');
});

test('child override wins', () => {
  const s = new RuleStore(tmpRoot());
  s.set('data/raw', 'blocked');
  s.set('data/raw/public.csv', 'full');
  assert.deepEqual(s.effective('data/raw/public.csv'), { level: 'full', source: 'data/raw/public.csv' });
  assert.equal(s.effective('data/raw/other.csv').level, 'blocked');
  assert.equal(s.hasPermissiveDescendant('data/raw'), true);
  assert.equal(s.hasPermissiveDescendant('data'), false); // unruled folder is Full already
  s.set('data/processed', 'readonly');
  s.set('data/processed/secret.csv', 'blocked');
  assert.equal(s.hasPermissiveDescendant('data/processed'), false);
});

test('set full without ruled ancestor removes rule', () => {
  const s = new RuleStore(tmpRoot());
  s.set('.env', 'blocked');
  assert.equal(s.rules().size, 1);
  s.set('.env', 'full');
  assert.equal(s.rules().size, 0);
  assert.equal(s.effective('.env').source, null);
});

test('protectedCount ignores full overrides', () => {
  const s = new RuleStore(tmpRoot());
  s.set('data/raw', 'blocked');
  s.set('data/raw/public.csv', 'full');
  s.set('.env', 'readonly');
  assert.equal(s.protectedCount(), 2);
});

test('save then load round-trips', () => {
  const root = tmpRoot();
  const s = new RuleStore(root);
  s.set('.env', 'blocked');
  s.set('data/processed', 'readonly');
  s.save();
  const raw = JSON.parse(fs.readFileSync(path.join(root, '.vscode', 'agent-access.json'), 'utf8'));
  assert.deepEqual(raw, { version: 1, rules: { '.env': 'blocked', 'data/processed': 'readonly' } });
  const t = new RuleStore(root);
  t.load();
  assert.equal(t.effective('data/processed/a.csv').level, 'readonly');
});

test('load tolerates invalid json', () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, '.vscode'));
  fs.writeFileSync(path.join(root, '.vscode', 'agent-access.json'), '{oops');
  const s = new RuleStore(root);
  assert.doesNotThrow(() => s.load());
  assert.equal(s.rules().size, 0);
});

test('onChange fires on set and clear and can unsubscribe', () => {
  const s = new RuleStore(tmpRoot());
  let n = 0;
  const off = s.onChange(() => n++);
  s.set('.env', 'blocked');
  s.clear('.env');
  off();
  s.set('.env', 'blocked');
  assert.equal(n, 2);
});

test('toRel returns null outside root and normalizes', () => {
  assert.equal(toRel('/w', '/w/data/raw/a.csv'), 'data/raw/a.csv');
  assert.equal(toRel('/w', '/w'), '');
  assert.equal(toRel('/w', '/w/./src/../data/x'), 'data/x');
  assert.equal(toRel('/w', '/elsewhere/x'), null);
  assert.equal(toRel('/w', '/wider/x'), null);
});

test('isAncestor and parentOf', () => {
  assert.equal(isAncestor('data', 'data/raw/a.csv'), true);
  assert.equal(isAncestor('', 'anything'), true);
  assert.equal(isAncestor('data/raw', 'data/rawer'), false);
  assert.equal(isAncestor('data/raw', 'data/raw'), false);
  assert.equal(parentOf('data/raw/a.csv'), 'data/raw');
  assert.equal(parentOf('data'), '');
  assert.equal(parentOf(''), null);
});
