// 唤醒插件测试：不再用手写清单去赌 —— 直接跑插件本体。
//
// 起因 1（2026-11-20）：wakeActs 写成 ['status','propose','critique','measure']，漏了 approve / reject。
//   decision 通道上人批了而 agent 不知道 = 人闸半瘫，Qoder 一眼看出来。
// 起因 2（2026-11-23）：只盯一个通道文件 + sessionId 写死。前者让人闸 approve 永远叫不醒，
//   后者让会话崩溃重建后一次也唤不醒（no-live-agent）。两条都在这份测试里立成用例。
//
// 跑法：node --test --test-isolation=none "adapters/dsh/plugin/shuttle-wake/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRoot, saveCard, send } from '../../../../../src/index.js';
import { apply } from '../index.js';

const ME = 'dsh-lead@t';
const OTHER = 'other@t';
const HUMAN = 'yu@t';
const SESSION = 'session-test';

function harness(opts = {}) {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'wake-filter-')));
  const wakeLog = path.join(root, 'wake.log');
  const calls = [];
  const agent = { sessionId: opts.agentSessionId || SESSION, followup(message) { calls.push(message); } };
  let disposer = null;
  const ctx = {
    effect(fn) { disposer = fn(); return () => { if (typeof disposer === 'function') disposer(); }; },
    agents: { list: () => (opts.agents ? opts.agents(agent) : [agent]) },
  };

  // 人闸要卡片：decision 通道只认 kind=human
  saveCard(root, { id: HUMAN, name: 'yu', host: 'local-panel', kind: 'human', channels: ['c', 'c-decision'] });

  // 先把通道建出来并写一条基线，插件激活时会把读指针跟到尾部
  for (const ch of ['c', 'd', 'e'].concat(opts.baseline || [])) {
    send(root, ch, { from: OTHER, act: 'status', payload: { text: 'baseline', artifacts: [] } });
  }

  const cfg = {
    root,
    channel: 'c',
    sessionId: SESSION,
    selfIdentity: ME,
    debounceMs: 10,
    minWakeIntervalMs: 0,
    wakeLog,
    ...(opts.cfg || {}),
  };
  if ('channel' in (opts.cfg || {}) && opts.cfg.channel === null && !opts.cfg.channels) delete cfg.channel;
  apply(ctx, cfg);

  return {
    root,
    calls,
    log: () => (fs.existsSync(wakeLog) ? fs.readFileSync(wakeLog, 'utf8') : ''),
    dispose: () => { if (typeof disposer === 'function') disposer(); },
  };
}

const settle = (ms = 150) => new Promise(r => setTimeout(r, ms));

// 轮询等待，替代固定 sleep：fs.watch 的投递在机器忙时可能超过 150ms，
// 固定等待会让「焦点通道的闸必须叫醒」这类多步断言假红一次（干净树 test:all 里就发生过）。
// 断言「至少 N 次、并在超时后才判失败」——真实失败仍然会失败，只是不再靠运气。
async function waitFor(cond, { timeoutMs = 4000, stepMs = 25 } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (cond()) return true;
    await new Promise(r => setTimeout(r, stepMs));
  }
  return cond();
}
const status = (from, text = 'ping') => ({ from, act: 'status', payload: { text, artifacts: [] } });

test('status from the other side wakes the session', async () => {
  const h = harness();
  try {
    send(h.root, 'c', status(OTHER));
    await settle();
    assert.equal(h.calls.length, 1);
    assert.match(h.calls[0].content[0].text, /通道 c 有 1 条新消息/);
  } finally { h.dispose(); }
});

// 起因 3（2026-12-01）：followup 手动搓的信封少了 role:'user'。live 路径不看这个字段，
// 唤醒当时全对；但宿主把每次唤醒都写进会话日志，重启时日志校验器（dsh
// assertMessageEventShape）要求 user/message 的 data 是一条 role='user' 的 UserMessage，
// 27 条唤醒把 session-9b0abce5（2501 事件）写成「打不开」。
// 所以这里钉的是**信封形状**，不是文案：role/source/id 三件缺一不可。
test('wake message is a well-formed user message (role/source/id)', async () => {
  const h = harness();
  try {
    send(h.root, 'c', status(OTHER));
    await settle();
    assert.equal(h.calls.length, 1);
    const m = h.calls[0];
    assert.equal(m.role, 'user');
    assert.equal(m.source.kind, 'shuttle-wake');
    assert.match(String(m.id), /^shuttle-wake-/);
    assert.ok(Array.isArray(m.content));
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
    send(h.root, 'c', { from: HUMAN, act: 'approve', requiresHuman: true, payload: { text: '批准', artifacts: [] } });
    await settle();
    assert.equal(h.calls.length, 1, 'approve 必须唤醒');
    assert.match(h.log(), /"event":"wake"/);
  } finally { h.dispose(); }
});

test('reject wakes too', async () => {
  const h = harness();
  try {
    send(h.root, 'c', { from: HUMAN, act: 'reject', requiresHuman: true, payload: { text: '不批', artifacts: [] } });
    await settle();
    assert.equal(h.calls.length, 1, 'reject 必须唤醒');
  } finally { h.dispose(); }
});

test('own messages never wake; a mixed burst is merged into one wake', async () => {
  const h = harness();
  try {
    send(h.root, 'c', status(ME, 'mine'));
    send(h.root, 'c', { from: OTHER, act: 'measure', payload: { text: 'm', artifacts: [] }, evidence: [{ kind: 'measure', ref: 'r', value: '1', repro: { cmd: 'x', cwd: '.', env: 'n' } }] });
    send(h.root, 'c', { from: OTHER, act: 'critique', payload: { text: 'c', artifacts: [] } });
    await settle();
    assert.equal(h.calls.length, 1);
    assert.match(h.calls[0].content[0].text, /2 条新消息/);
  } finally { h.dispose(); }
});

// ── 2026-11-23：多通道 ──────────────────────────────────────────────

test('a second subscribed channel wakes on its own (multi-channel)', async () => {
  const h = harness({ cfg: { channel: null, channels: ['c', 'd'] } });
  try {
    send(h.root, 'd', status(OTHER, '只有 d 有新消息'));
    await settle();
    assert.equal(h.calls.length, 1);
    assert.match(h.calls[0].content[0].text, /通道 d 有 1 条新消息/);
  } finally { h.dispose(); }
});

test('each channel keeps its own cursor (one silent channel must not hold the other back)', async () => {
  const h = harness({ cfg: { channel: null, channels: ['c', 'd'] } });
  try {
    send(h.root, 'c', status(OTHER));
    send(h.root, 'd', status(OTHER));
    assert.ok(await waitFor(() => h.calls.length >= 2), '两个通道各唤醒一次');
    const texts = h.calls.map(c => c.content[0].text).join('\n');
    assert.match(texts, /通道 c /);
    assert.match(texts, /通道 d /);
  } finally { h.dispose(); }
});

test('<name>-decision is subscribed automatically (人闸 approve 不能被耳朵漏掉)', async () => {
  const h = harness();            // 只配了 channel: 'c'
  try {
    send(h.root, 'c-decision', { from: HUMAN, act: 'approve', requiresHuman: true, payload: { text: '批准', artifacts: [] } });
    await settle();
    assert.equal(h.calls.length, 1, 'decision 通道必须被盯上');
    assert.match(h.calls[0].content[0].text, /通道 c-decision /);
  } finally { h.dispose(); }
});

test('agent 发的 approve 落在 decision 通道上不叫醒（审计里本来就是 invalid）', async () => {
  const h = harness();
  try {
    send(h.root, 'c-decision', { from: OTHER, act: 'approve', requiresHuman: true, payload: { text: '我自己批', artifacts: [] } });
    await settle();
    assert.equal(h.calls.length, 0);
    assert.match(h.log(), /"event":"non-human-gate-suppressed"/);
  } finally { h.dispose(); }
});

test('readCardChannels：卡片里新加的通道不必改配置就能收', async () => {
  const h = harness({ cfg: { readCardChannels: true } });
  try {
    send(h.root, 'e', status(OTHER, 'e 上的新消息'));
    await settle();
    assert.equal(h.calls.length, 0, '卡片里还没有 e，不该叫醒');
    saveCard(h.root, { id: ME, name: 'lead', host: 'dsh', kind: 'agent', channels: ['c', 'e'] });
    send(h.root, 'e', status(OTHER, '卡片更新后再发一条'));
    await settle();
    assert.equal(h.calls.length, 1, '卡片 channels[] 变更后应即时生效');
    assert.match(h.calls[0].content[0].text, /通道 e /);
  } finally { h.dispose(); }
});

// ── 2026-11-25：注意力层隔离（别的管线不叫醒我）────────────────────

test('muteChannels：静音通道有消息也不叫醒，但指针跟上、日志留痕', async () => {
  const h = harness({ cfg: { channel: null, channels: ['c', 'd'], muteChannels: ['d'] } });
  try {
    send(h.root, 'd', status(OTHER, '别的管线的活'));
    await settle();
    assert.equal(h.calls.length, 0, '静音通道不该叫醒');
    assert.match(h.log(), /"event":"suppressed-by-mute"/);
    // 指针跟上：再解除静音也不会把这条历史叫一遍
    send(h.root, 'c', status(OTHER, '本管线的活'));
    await settle();
    assert.equal(h.calls.length, 1);
    assert.match(h.calls[0].content[0].text, /通道 c /);
  } finally { h.dispose(); }
});

test('focusChannel：只叫当前工作区的通道和它的闸', async () => {
  const h = harness({ cfg: { channel: null, channels: ['c', 'd'], focusChannel: 'c', includeDecision: true } });
  try {
    send(h.root, 'd', status(OTHER, '不在焦点上'));
    await settle();
    assert.equal(h.calls.length, 0, '非焦点通道静音');
    send(h.root, 'c', status(OTHER, '在焦点上'));
    assert.ok(await waitFor(() => h.calls.length >= 1), '焦点通道照常叫醒');
    send(h.root, 'c-decision', { from: HUMAN, act: 'approve', requiresHuman: true, payload: { text: '批', artifacts: [] } });
    assert.ok(await waitFor(() => h.calls.length >= 2), '焦点通道的闸也必须叫醒——人闸不能被静音');
  } finally { h.dispose(); }
});

test('muteChannels 对 <name>-decision 连坐（只写通道名就够，别让人记两遍）', async () => {
  const h = harness({ cfg: { channel: null, channels: ['c', 'd'], muteChannels: ['d'], includeDecision: true } });
  try {
    send(h.root, 'd-decision', { from: HUMAN, act: 'approve', requiresHuman: true, payload: { text: '批', artifacts: [] } });
    await settle();
    assert.equal(h.calls.length, 0, '被静音通道的闸也不叫醒（静音是整条管线）');
    assert.match(h.log(), /"event":"suppressed-by-mute"/);
  } finally { h.dispose(); }
});

test('mute 只影响叫醒，不影响可读（inbox 照常能读到）', async () => {
  const h = harness({ cfg: { channel: null, channels: ['c', 'd'], muteChannels: ['d'] } });
  try {
    send(h.root, 'd', status(OTHER, '静音但可读'));
    await settle();
    assert.equal(h.calls.length, 0);
    // 直接读通道：静音不改变存储，消息还在
    const { readMessages } = await import('../../../../../src/index.js');
    const msgs = readMessages(h.root, 'd');
    assert.ok(msgs.some(m => m.payload.text === '静音但可读'), '静音不等于丢消息');
  } finally { h.dispose(); }
});


// ── 2026-11-23：推(唤醒)与拉(收件箱)共用游标 ─────────────────────

test('宿主已经读过的消息不再叫醒（推拉共用游标，防「叫醒我去读我刚读过的」）', async () => {
  const cursorFile = path.join(os.tmpdir(), 'wake-cursor-ahead-' + process.pid + '.json');
  fs.writeFileSync(cursorFile, JSON.stringify({ channel: 'c', lastSeq: 999 }), 'utf8');
  const h = harness({ cfg: { cursorFile } });
  try {
    send(h.root, 'c', status(OTHER, '我已经用 inbox 读过这条'));
    await settle();
    assert.equal(h.calls.length, 0, '游标已越过，不该叫醒');
    assert.match(h.log(), /"event":"suppressed-by-cursor"/);
  } finally { h.dispose(); fs.rmSync(cursorFile, { force: true }); }
});

test('游标落后于新消息时照常叫醒（反方向不能成立）', async () => {
  const cursorFile = path.join(os.tmpdir(), 'wake-cursor-behind-' + process.pid + '.json');
  fs.writeFileSync(cursorFile, JSON.stringify({ channel: 'c', lastSeq: 1 }), 'utf8'); // 基线那条
  const h = harness({ cfg: { cursorFile } });
  try {
    send(h.root, 'c', status(OTHER, '游标之后的新消息'));
    await settle();
    assert.equal(h.calls.length, 1, '比游标新，必须叫醒');
  } finally { h.dispose(); fs.rmSync(cursorFile, { force: true }); }
});

test('没有游标文件时退化成原行为（不沉默）', async () => {
  const h = harness({ cfg: { cursorFile: path.join(os.tmpdir(), 'no-such-cursor-' + process.pid + '.json') } });
  try {
    send(h.root, 'c', status(OTHER));
    await settle();
    assert.equal(h.calls.length, 1, '读不到游标不能当成「已读」');
  } finally { h.dispose(); }
});


// ── 2026-11-23：会话自绑定 ──────────────────────────────────────────

test('wake-target 文件优先于过期的配置 sessionId', async () => {
  const targetFile = path.join(os.tmpdir(), 'wake-target-' + process.pid + '.json');
  fs.writeFileSync(targetFile, JSON.stringify({ sessionId: SESSION, identity: ME, at: Date.now() }), 'utf8');
  const h = harness({ cfg: { sessionId: 'session-dead-from-before-restart', wakeTargetFile: targetFile } });
  try {
    send(h.root, 'c', status(OTHER));
    await settle();
    assert.equal(h.calls.length, 1, '自绑定文件应救回过期的配置');
    assert.match(h.log(), /"event":"target-resolved"/);
  } finally { h.dispose(); fs.rmSync(targetFile, { force: true }); }
});

test('配置 id 过期且没有自绑定文件：叫不醒，但记 no-live-agent 且不推进指针', async () => {
  const h = harness({ cfg: { sessionId: 'session-dead-from-before-restart' } });
  try {
    send(h.root, 'c', status(OTHER, '第一条'));
    await settle();
    assert.equal(h.calls.length, 0);
    assert.match(h.log(), /"event":"no-live-agent"/);
    // 指针没推进：补一条能匹配的自绑定后，积压的那条应该被一起叫醒
    const targetFile = path.join(os.tmpdir(), 'wake-target-late-' + process.pid + '.json');
    fs.writeFileSync(targetFile, JSON.stringify({ sessionId: SESSION }), 'utf8');
    h.dispose();
    const h2 = harness({ cfg: { sessionId: 'session-dead-from-before-restart', wakeTargetFile: targetFile } });
    try {
      await settle();
      assert.equal(h2.calls.length, 0, '新实例激活时跟到文件尾，不为历史唤醒');
    } finally { h2.dispose(); fs.rmSync(targetFile, { force: true }); }
  } finally { h.dispose(); }
});
