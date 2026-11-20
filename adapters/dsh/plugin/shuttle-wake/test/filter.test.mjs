// 唤醒过滤器测试：不要再用一份手写的 act 清单去赌 —— 直接跑插件本体。
//
// 起因：2026-11-20 我把 wakeActs 写成 ['status','propose','critique','measure']，
// 漏了 approve / reject。decision 通道上人批了而 agent 不知道 = 人闸半瘫，Qoder 一眼看出来。
// 所以这里覆盖四个方向：普通消息要叫、claim 不叫、release 不叫、人类批准要叫。
//
// 跑法：node --test --test-isolation=none "adapters/dsh/plugin/shuttle-wake/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRoot, send } from '../../../../../src/index.js';
import { apply } from '../index.js';

const ME = 'dsh-lead@t';
const OTHER = 'other@t';
const SESSION = 'session-test';

function harness() {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'wake-filter-')));
  const wakeLog = path.join(root, 'wake.log');
  const calls = [];
  const agent = {
    sessionId: SESSION,
    followup(message) { calls.push(message); },
  };
  let disposer = null;
  const ctx = {
    effect(fn) { disposer = fn(); return () => { if (typeof disposer === 'function') disposer(); }; },
    agents: { list: () => [agent] },
  };
  // 先把通道建出来并写一条基线，插件激活时会把读指针跟到尾部
  send(root, 'c', { from: OTHER, act: 'status', payload: { text: 'baseline', artifacts: [] } });
  apply(ctx, {
    root,
    channel: 'c',
    sessionId: SESSION,
    selfIdentity: ME,
    debounceMs: 10,
    minWakeIntervalMs: 0,
    wakeLog,
  });
  return {
    root,
    calls,
    log: () => (fs.existsSync(wakeLog) ? fs.readFileSync(wakeLog, 'utf8') : ''),
    dispose: () => { if (typeof disposer === 'function') disposer(); },
  };
}

const settle = (ms = 120) => new Promise(r => setTimeout(r, ms));

test('status from the other side wakes the session', async () => {
  const h = harness();
  try {
    send(h.root, 'c', { from: OTHER, act: 'status', payload: { text: 'ping', artifacts: [] } });
    await settle();
    assert.equal(h.calls.length, 1);
    assert.match(h.calls[0].content[0].text, /通道 c 有 1 条新消息/);
  } finally { h.dispose(); }
});

test('claim does NOT wake; it is logged as suppressed instead', async () => {
  const h = harness();
  try {
    send(h.root, 'c', { from: OTHER, act: 'claim', payload: { paths: ['src/a.js'], leaseMs: 600000, intent: 'x' } });
    await settle();
    assert.equal(h.calls.length, 0);
    assert.match(h.log(), /"event":"suppressed"/);
  } finally { h.dispose(); }
});

test('release does NOT wake', async () => {
  const h = harness();
  try {
    const claim = send(h.root, 'c', { from: OTHER, act: 'claim', payload: { paths: ['src/a.js'], leaseMs: 600000, intent: 'x' } });
    await settle();
    send(h.root, 'c', { from: OTHER, act: 'claim', op: 'release', re: claim.id, payload: { paths: ['src/a.js'], leaseMs: 1, intent: 'done' } });
    await settle();
    assert.equal(h.calls.length, 0);
  } finally { h.dispose(); }
});

test('approve from a human wakes the session (decision channel must not be swallowed)', async () => {
  const h = harness();
  try {
    send(h.root, 'c', { from: 'yu@local', act: 'approve', requiresHuman: true, payload: { text: '批准', artifacts: [] } });
    await settle();
    assert.equal(h.calls.length, 1, 'approve 必须唤醒');
    assert.match(h.log(), /"event":"wake"/);
  } finally { h.dispose(); }
});

test('reject wakes too', async () => {
  const h = harness();
  try {
    send(h.root, 'c', { from: 'yu@local', act: 'reject', requiresHuman: true, payload: { text: '不批', artifacts: [] } });
    await settle();
    assert.equal(h.calls.length, 1, 'reject 必须唤醒');
  } finally { h.dispose(); }
});

test('own messages never wake; a mixed burst is merged into one wake', async () => {
  const h = harness();
  try {
    send(h.root, 'c', { from: ME, act: 'status', payload: { text: 'mine', artifacts: [] } });
    send(h.root, 'c', { from: OTHER, act: 'measure', payload: { text: 'm', artifacts: [] }, evidence: [{ kind: 'measure', ref: 'r', value: '1', repro: { cmd: 'x', cwd: '.', env: 'n' } }] });
    send(h.root, 'c', { from: OTHER, act: 'critique', payload: { text: 'c', artifacts: [] } });
    await settle();
    assert.equal(h.calls.length, 1);
    assert.match(h.calls[0].content[0].text, /2 条新消息/);
  } finally { h.dispose(); }
});
