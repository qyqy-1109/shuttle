import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureRoot, send, readMessages, activeClaims, pathsOverlap,
  rebuildClaims, ClaimConflictError, ValidationError,
} from '../src/index.js';

function tmpRoot() {
  return ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-test-')));
}

const claim = (from, paths, leaseMs = 60_000) => ({
  from, act: 'claim', payload: { paths, leaseMs, intent: 'edit' },
});

test('pathsOverlap: equal, directory prefix, boundary-safe', () => {
  assert.equal(pathsOverlap('src/a.js', 'src/a.js'), true);
  assert.equal(pathsOverlap('src', 'src/a.js'), true);
  assert.equal(pathsOverlap('src\\a.js', 'src/a.js'), true);
  assert.equal(pathsOverlap('./src/', 'src'), true);
  assert.equal(pathsOverlap('src/a.js', 'src/ab.js'), false);
  assert.equal(pathsOverlap('docs/x.md', 'src/a.js'), false);
});

test('overlapping claim rejected, both parties get conflict notice in stream', () => {
  const root = tmpRoot();
  const c1 = send(root, 'c', claim('a@t', ['src/a.js']));
  assert.throws(() => send(root, 'c', claim('b@t', ['src/a.js'])), ClaimConflictError);
  const msgs = readMessages(root, 'c');
  assert.equal(msgs.length, 2);
  const note = msgs[1];
  assert.equal(note.act, 'status');
  assert.equal(note.payload.conflict.active, c1.id);
  assert.equal(note.payload.conflict.activeFrom, 'a@t');
  assert.match(note.payload.text, /claim rejected/);
  assert.equal(activeClaims(msgs, Date.now()).length, 1);
});

test('directory-level claim blocks file-level claim from other agent', () => {
  const root = tmpRoot();
  send(root, 'c', claim('a@t', ['src']));
  assert.throws(() => send(root, 'c', claim('b@t', ['src/deep/a.js'])), ClaimConflictError);
});

test('non-overlapping claim accepted', () => {
  const root = tmpRoot();
  send(root, 'c', claim('a@t', ['src/a.js']));
  const c2 = send(root, 'c', claim('b@t', ['docs/x.md']));
  assert.equal(activeClaims(readMessages(root, 'c'), Date.now()).length, 2);
  assert.equal(c2.act, 'claim');
});

test('same-from renewal supersedes own overlapping claim', () => {
  const root = tmpRoot();
  const c1 = send(root, 'c', claim('a@t', ['src/a.js'], 1000));
  const c2 = send(root, 'c', claim('a@t', ['src/a.js'], 60_000));
  const active = activeClaims(readMessages(root, 'c'), Date.now());
  assert.equal(active.length, 1);
  assert.equal(active[0].id, c2.id);
  assert.notEqual(active[0].id, c1.id);
});

test('expiry releases lease (pure replay with fake now)', () => {
  const root = tmpRoot();
  const c = send(root, 'c', claim('a@t', ['src/a.js'], 1000));
  const msgs = readMessages(root, 'c');
  assert.equal(activeClaims(msgs, c.ts + 500).length, 1);
  assert.equal(activeClaims(msgs, c.ts + 1500).length, 0);
  const later = send(root, 'c', { from: 'b@t', act: 'status', payload: { text: 'later' } });
  assert.equal(activeClaims(readMessages(root, 'c'), Math.max(later.ts, c.ts + 1500)).length, 0);
});

test('release op removes claim; replay rebuild equals live state', () => {
  const root = tmpRoot();
  const c1 = send(root, 'c', claim('a@t', ['src/a.js']));
  send(root, 'c', claim('b@t', ['docs/x.md']));
  send(root, 'c', { from: 'a@t', act: 'claim', op: 'release', re: c1.id, payload: { text: 'done' } });
  const active = rebuildClaims(root, 'c');
  assert.equal(active.length, 1);
  assert.equal(active[0].from, 'b@t');
  const dir = path.join(root, 'channels', 'c.claims');
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8')), active[0]);
  assert.deepEqual(rebuildClaims(root, 'c'), activeClaims(readMessages(root, 'c'), Date.now()));
});

test('after release, previously conflicting claim goes through', () => {
  const root = tmpRoot();
  const c1 = send(root, 'c', claim('a@t', ['src/a.js']));
  assert.throws(() => send(root, 'c', claim('b@t', ['src/a.js'])), ClaimConflictError);
  send(root, 'c', { from: 'a@t', act: 'claim', op: 'release', re: c1.id, payload: { text: 'done' } });
  const c2 = send(root, 'c', claim('b@t', ['src/a.js']));
  assert.equal(c2.act, 'claim');
});

test('release without re rejected', () => {
  const root = tmpRoot();
  assert.throws(() => send(root, 'c', { from: 'a@t', act: 'claim', op: 'release', payload: {} }), ValidationError);
});