import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRoot, send, readMessages, hashLine, GENESIS_HASH, LineTooLargeError, ValidationError, listChannels } from '../src/index.js';

function tmpRoot() {
  return ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-test-')));
}

test('roundtrip verbatim: payload survives byte-for-byte', () => {
  const root = tmpRoot();
  const payload = { text: '梭子带线过河 🚀\n第二行 "引号" \\ 反斜杠', artifacts: [{ inline: { diff: '--- a\n+++ b\n@@ -1 +1 @@\n-旧\n+新' } }] };
  const sent = send(root, 'loom-split', { from: 'qoder-desktop@yu', act: 'status', payload });
  const back = readMessages(root, 'loom-split');
  assert.equal(back.length, 1);
  assert.deepEqual(back[0].payload, payload);
  assert.equal(back[0].id, sent.id);
  assert.equal(back[0].from, 'qoder-desktop@yu');
});

test('seq starts at 1, monotonic; prevHash chains; genesis constant', () => {
  const root = tmpRoot();
  const m1 = send(root, 'c', { from: 'a@t', act: 'status', payload: { text: '1' } });
  const m2 = send(root, 'c', { from: 'b@t', act: 'status', payload: { text: '2' } });
  const m3 = send(root, 'c', { from: 'a@t', act: 'status', payload: { text: '3' } });
  assert.equal(m1.seq, 1);
  assert.equal(m1.prevHash, GENESIS_HASH);
  assert.equal(m2.seq, 2);
  assert.equal(m2.prevHash, hashLine(m1));
  assert.equal(m3.prevHash, hashLine(m2));
});

test('fromSeq filter', () => {
  const root = tmpRoot();
  for (let i = 0; i < 5; i++) send(root, 'c', { from: 'a@t', act: 'status', payload: { text: String(i) } });
  const back = readMessages(root, 'c', { fromSeq: 4 });
  assert.deepEqual(back.map(m => m.seq), [4, 5]);
});

test('line over 64KB rejected, channel unchanged', () => {
  const root = tmpRoot();
  send(root, 'c', { from: 'a@t', act: 'status', payload: { text: 'ok' } });
  assert.throws(() => send(root, 'c', { from: 'a@t', act: 'status', payload: { text: 'x'.repeat(70 * 1024) } }), LineTooLargeError);
  assert.equal(readMessages(root, 'c').length, 1);
});

test('invalid shape rejected before append', () => {
  const root = tmpRoot();
  assert.throws(() => send(root, 'c', { from: 'a@t', payload: {} }), ValidationError);
  assert.equal(readMessages(root, 'c').length, 0);
});

test('empty channel reads [] and listChannels works', () => {
  const root = tmpRoot();
  assert.deepEqual(readMessages(root, 'nope'), []);
  send(root, 'alpha', { from: 'a@t', act: 'status', payload: { text: 'x' } });
  send(root, 'beta', { from: 'a@t', act: 'status', payload: { text: 'x' } });
  assert.deepEqual(listChannels(root), ['alpha', 'beta']);
});

test('lock released after send (no .lock left behind)', () => {
  const root = tmpRoot();
  send(root, 'c', { from: 'a@t', act: 'status', payload: { text: 'x' } });
  assert.equal(fs.existsSync(path.join(root, 'channels', 'c.lock')), false);
});