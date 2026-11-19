import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRoot, send, readMessages, validate, channelPath, canonical } from '../src/index.js';

function tmpRoot() {
  return ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-test-')));
}

function seed(root, n = 3) {
  for (let i = 0; i < n; i++) send(root, 'c', { from: 'a@t', act: 'status', payload: { text: `m${i}` } });
}

test('clean chain validates', () => {
  const root = tmpRoot();
  seed(root);
  const r = validate(root, 'c');
  assert.equal(r.ok, true);
  assert.equal(r.count, 3);
  assert.equal(r.brokenAt, null);
});

test('tampered middle line detected', () => {
  const root = tmpRoot();
  seed(root);
  const file = channelPath(root, 'c');
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const m = JSON.parse(lines[1]);
  m.payload.text = 'rewritten';
  lines[1] = canonical(m);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  const r = validate(root, 'c');
  assert.equal(r.ok, false);
  assert.equal(r.brokenAt.reason, 'chain-break');
  assert.equal(r.brokenAt.seq, 3);
});

test('whole-file rewrite with re-chained hashes still breaks at genesis anchor only if seq/hash altered', () => {
  const root = tmpRoot();
  seed(root);
  const file = channelPath(root, 'c');
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const m = JSON.parse(lines[0]);
  m.payload.text = 'forged first';
  lines[0] = canonical(m);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  const r = validate(root, 'c');
  assert.equal(r.ok, false);
  assert.equal(r.brokenAt.seq, 2);
});

test('torn line reported as torn-json', () => {
  const root = tmpRoot();
  seed(root);
  fs.appendFileSync(channelPath(root, 'c'), '{"seq":4,"broken\n');
  const r = validate(root, 'c');
  assert.equal(r.ok, false);
  assert.equal(r.brokenAt.reason, 'torn-json');
});

test('KNOWN LIMITATION: tail truncation is NOT detected by chain alone (D5 边界)', () => {
  const root = tmpRoot();
  seed(root, 5);
  const file = channelPath(root, 'c');
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  fs.writeFileSync(file, lines.slice(0, 3).join('\n') + '\n');
  const r = validate(root, 'c');
  assert.equal(r.ok, true);
  assert.equal(r.count, 3);
});

test('critique without evidence → opinion mark (reader-side downgrade)', () => {
  const root = tmpRoot();
  send(root, 'c', { from: 'a@t', act: 'critique', payload: { text: 'I disagree' } });
  const r = validate(root, 'c');
  assert.equal(r.ok, true);
  assert.equal(r.marks.length, 1);
  assert.equal(r.marks[0].mark, 'opinion');
  assert.deepEqual(r.marks[0].reasons, ['critique-no-evidence']);
});

test('measure without repro → opinion; with repro → clean', () => {
  const root = tmpRoot();
  send(root, 'c', { from: 'a@t', act: 'measure', payload: { text: 'fast' }, evidence: [{ kind: 'measure', ref: 'x', value: '42' }] });
  send(root, 'c', {
    from: 'a@t', act: 'measure', payload: { text: 'fast' },
    evidence: [{ kind: 'measure', ref: 'x', value: '42', repro: { cmd: 'node m.mjs', cwd: '.', env: 'node 24' } }],
  });
  const r = validate(root, 'c');
  assert.equal(r.marks.length, 1);
  assert.equal(r.marks[0].seq, 1);
  assert.ok(r.marks[0].reasons.includes('measure-no-repro'));
});

test('agent approve → invalid; human approve (card kind) → valid', () => {
  const root = tmpRoot();
  send(root, 'c', { from: 'agent@t', act: 'approve', payload: { text: 'lgtm' } });
  send(root, 'c', { from: 'human@t', act: 'approve', payload: { text: 'approved' } });
  const identities = { 'agent@t': { kind: 'agent' }, 'human@t': { kind: 'human' } };
  const r = validate(root, 'c', { identities });
  assert.equal(r.marks.length, 1);
  assert.equal(r.marks[0].mark, 'invalid');
  assert.equal(r.marks[0].seq, 1);
});

test('approve with no card at all → invalid (unverifiable identity)', () => {
  const root = tmpRoot();
  send(root, 'c', { from: 'stranger@t', act: 'reject', payload: { text: 'no' } });
  const r = validate(root, 'c');
  assert.equal(r.marks[0].mark, 'invalid');
});

test('empty channel validates ok', () => {
  const root = tmpRoot();
  assert.deepEqual(validate(root, 'nothing'), { ok: true, count: 0, brokenAt: null, marks: [] });
});