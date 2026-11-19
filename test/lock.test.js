import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withLock, LockTimeoutError, ensureRoot, send } from '../src/index.js';

function tmpFile(name) {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-lock-')), name);
}

test('fresh lock blocks second acquirer until timeout', () => {
  const lock = tmpFile('x.lock');
  withLock(lock, () => {
    assert.throws(() => withLock(lock, () => {}, { waitMs: 100, retryMs: 10 }), LockTimeoutError);
  });
  assert.equal(fs.existsSync(lock), false);
});

test('stale lock is stolen', () => {
  const lock = tmpFile('x.lock');
  fs.writeFileSync(lock, JSON.stringify({ token: 'dead', pid: 99999, ts: Date.now() - 60_000 }));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  let ran = false;
  withLock(lock, () => { ran = true; }, { staleMs: 10_000, waitMs: 500 });
  assert.equal(ran, true);
  assert.equal(fs.existsSync(lock), false);
});

test('lock released even when fn throws', () => {
  const lock = tmpFile('x.lock');
  assert.throws(() => withLock(lock, () => { throw new Error('boom'); }), /boom/);
  assert.equal(fs.existsSync(lock), false);
  withLock(lock, () => {}, { waitMs: 100 });
});

test('stolen-then-recreated lock is not released by original holder', () => {
  const lock = tmpFile('x.lock');
  withLock(lock, () => {
    fs.writeFileSync(lock, JSON.stringify({ token: 'thief', pid: 1, ts: Date.now() }));
  });
  assert.equal(fs.existsSync(lock), true);
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).token, 'thief');
});

test('send waits for a held lock then succeeds', () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-test-')));
  const lock = path.join(root, 'channels', 'c.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ token: 'holder', pid: 1, ts: Date.now() }));
  setTimeout(() => fs.unlinkSync(lock), 150);
  const msg = send(root, 'c', { from: 'a@t', act: 'status', payload: { text: 'waited' } }, { lock: { waitMs: 2000, retryMs: 10 } });
  assert.equal(msg.seq, 1);
});