import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRoot, saveCard, loadCards, ValidationError, send, validate } from '../src/index.js';

function tmpRoot() {
  return ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-test-')));
}

test('card save/load roundtrip, kind defaults to agent', () => {
  const root = tmpRoot();
  const card = saveCard(root, { id: 'qoder-desktop@yu', name: 'yu', host: 'qoder', channels: ['loom-split'], capabilities: ['code'], workspaces: ['C:/yu'] });
  assert.equal(card.kind, 'agent');
  assert.equal(card.cardVersion, 1);
  const all = loadCards(root);
  assert.deepEqual(all['qoder-desktop@yu'], card);
});

test('human card enables valid approve in audit', () => {
  const root = tmpRoot();
  saveCard(root, { id: 'qyqy@human', name: 'qyqy', host: 'desktop', kind: 'human' });
  send(root, 'c', { from: 'qyqy@human', act: 'approve', payload: { text: 'approved' } });
  const r = validate(root, 'c', { identities: loadCards(root) });
  assert.equal(r.ok, true);
  assert.equal(r.marks.length, 0);
});

test('card id with path separator rejected', () => {
  const root = tmpRoot();
  assert.throws(() => saveCard(root, { id: 'a/b', name: 'x', host: 'h' }), ValidationError);
  assert.throws(() => saveCard(root, { id: '..\\evil', name: 'x', host: 'h' }), ValidationError);
});

test('unknown kind rejected', () => {
  const root = tmpRoot();
  assert.throws(() => saveCard(root, { id: 'a@t', name: 'x', host: 'h', kind: 'robot' }), ValidationError);
});