// 控制台测试：纯逻辑单测 + 真起服务端做一遍 decide 端到端。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureRoot, send, saveCard, readMessages, validate, loadCards } from '../../../src/index.js';
import { pendingDecisions, checkDecide, isDecisionChannel } from '../lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

const msg = (over) => ({ id: 'id-' + Math.random(), seq: 1, ts: Date.now(), act: 'status', from: 'a@t', payload: {}, ...over });

test('pendingDecisions: unanswered propose is pending, answered is not', () => {
  const propose1 = msg({ act: 'propose', re: undefined });
  const propose2 = msg({ act: 'propose' });
  const approve = msg({ act: 'approve', re: propose1.id });
  const list = pendingDecisions([propose1, propose2, approve]);
  assert.deepEqual(list.map(m => m.id), [propose2.id]);
});

test('isDecisionChannel', () => {
  assert.equal(isDecisionChannel('shuttle-p1-decision'), true);
  assert.equal(isDecisionChannel('shuttle-p1'), false);
  assert.equal(isDecisionChannel(undefined), false);
});

test('checkDecide rejects non-decision channels, bad re, missing human card', () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'console-t-')));
  const p = send(root, 'x-decision', { from: 'a@t', act: 'propose', payload: { acceptance: 'test passes' } });
  saveCard(root, { id: 'agent@t', name: 'a', host: 't' });
  assert.match(checkDecide(root, { channel: 'x', re: p.id, decision: 'approve' }, 'yu@local'), /decision 通道/);
  assert.match(checkDecide(root, { channel: 'x-decision', re: 'nope', decision: 'approve' }, 'yu@local'), /不在通道/);
  assert.match(checkDecide(root, { channel: 'x-decision', re: p.id, decision: 'approve' }, 'yu@local'), /人类卡/);
  saveCard(root, { id: 'yu@local', name: 'yu', host: 'local', kind: 'human' });
  assert.equal(checkDecide(root, { channel: 'x-decision', re: p.id, decision: 'approve' }, 'yu@local'), null);
  fs.rmSync(root, { recursive: true, force: true });
});

test('server end-to-end: state → decide → audit clean → resolved', async () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'console-e2e-')));
  saveCard(root, { id: 'yu@local', name: 'yu', host: 'local', kind: 'human' });
  saveCard(root, { id: 'agent@t', name: 'a', host: 't' });
  const p = send(root, 'demo-decision', { from: 'agent@t', act: 'propose', payload: { acceptance: 'x' } });
  const port = 20000 + Math.floor(Math.random() * 20000);

  const child = fork(path.join(here, '..', 'server.mjs'), ['--root', root, '--port', String(port)], { stdio: 'pipe', execArgv: [] });
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('server start timeout')), 5000);
    child.stdout.on('data', (d) => { if (String(d).includes('shuttle console')) { clearTimeout(t); res(); } });
    child.on('exit', (c) => { clearTimeout(t); rej(new Error('server exited ' + c)); });
  });
  try {
    const base = 'http://127.0.0.1:' + port;
    const st = await (await fetch(base + '/api/state')).json();
    assert.ok(st.channels.find(c => c.name === 'demo-decision' && c.pending.length === 1));

    const bad = await fetch(base + '/api/decide', { method: 'POST', body: JSON.stringify({ channel: 'demo', re: p.id, decision: 'approve' }) });
    assert.equal(bad.status, 400);

    const ok = await fetch(base + '/api/decide', { method: 'POST', body: JSON.stringify({ channel: 'demo-decision', re: p.id, decision: 'approve' }) });
    assert.equal(ok.status, 200);
    const v = validate(root, 'demo-decision', { identities: loadCards(root) });
    assert.equal(v.ok, true);
    assert.equal(v.marks.length, 0, '人类 approve 不应被标 invalid');
    const after = await (await fetch(base + '/api/state')).json();
    assert.equal(after.channels.find(c => c.name === 'demo-decision').pending.length, 0);
    const last = readMessages(root, 'demo-decision').at(-1);
    assert.equal(last.from, 'yu@local');
    assert.equal(last.act, 'approve');
  } finally {
    child.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
});