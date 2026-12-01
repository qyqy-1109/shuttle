// 控制台测试：纯逻辑单测 + 真起服务端做一遍 decide 端到端。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureRoot, send, saveCard, readMessages, validate, loadCards } from '../../../src/index.js';
import { pendingDecisions, checkDecide, isDecisionChannel, applyConfig, checkConfigPropose, deriveConfig, bindingReport, adapterStates } from '../lib.mjs';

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

test('config replay: create-channel gated by approve, idempotent, join/leave', () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-')));
  saveCard(root, { id: 'a@t', name: 'a', host: 't' });
  saveCard(root, { id: 'b@t', name: 'b', host: 't' });
  saveCard(root, { id: 'yu@local', name: 'yu', host: 'local', kind: 'human' });
  const p = send(root, 'x-decision', { from: 'yu@local', act: 'propose', requiresHuman: true,
    payload: { acceptance: 'replay ok', ops: [{ kind: 'create-channel', name: 'team1', members: ['a@t'], via: 'x' }] } });

  // 未批准 → 不生效
  assert.deepEqual(applyConfig(root).createdChannels, []);
  // 批准 → 生效
  send(root, 'x-decision', { from: 'yu@local', act: 'approve', requiresHuman: true, re: p.id, payload: { text: 'ok' } });
  const r = applyConfig(root);
  assert.ok(r.createdChannels.includes('team1'));
  assert.ok(fs.existsSync(path.join(root, 'channels', 'team1.jsonl')));
  assert.ok(r.createdChannels.includes('team1-decision')); // 自动配对决策通道
  assert.ok(fs.existsSync(path.join(root, 'channels', 'team1-decision.jsonl')));
  assert.ok(loadCards(root)['a@t'].channels.includes('team1'));
  // 幂等：再跑一次零变化、版本不动
  const ver = loadCards(root)['a@t'].cardVersion;
  const bytesBefore = fs.readFileSync(path.join(root, 'cards', 'a@t.json'));
  const r2 = applyConfig(root);
  assert.deepEqual(r2.createdChannels, []); assert.deepEqual(r2.changedCards, []);
  assert.equal(loadCards(root)['a@t'].cardVersion, ver);
  // 同一 approve 重放两次 → 卡片字节相同（不只版本不变）
  assert.equal(Buffer.compare(bytesBefore, fs.readFileSync(path.join(root, 'cards', 'a@t.json'))), 0);

  // join / leave 同样受批准门控
  const pj = send(root, 'team1-decision', { from: 'yu@local', act: 'propose', requiresHuman: true,
    payload: { acceptance: 'join ok', ops: [{ kind: 'join', channel: 'team1', card: 'b@t' }] } });
  send(root, 'team1-decision', { from: 'yu@local', act: 'approve', requiresHuman: true, re: pj.id, payload: { text: 'ok' } });
  applyConfig(root);
  assert.ok(loadCards(root)['b@t'].channels.includes('team1'));
  const pl = send(root, 'team1-decision', { from: 'yu@local', act: 'propose', requiresHuman: true,
    payload: { acceptance: 'leave ok', ops: [{ kind: 'leave', channel: 'team1', card: 'b@t' }] } });
  // 被 reject 的 propose 不生效：b 仍在
  send(root, 'team1-decision', { from: 'yu@local', act: 'reject', requiresHuman: true, re: pl.id, payload: { text: 'no' } });
  applyConfig(root);
  assert.ok(loadCards(root)['b@t'].channels.includes('team1'));
  // 再提一条被批准的 leave → b 移除
  const pl2 = send(root, 'team1-decision', { from: 'yu@local', act: 'propose', requiresHuman: true,
    payload: { acceptance: 'leave ok', ops: [{ kind: 'leave', channel: 'team1', card: 'b@t' }] } });
  send(root, 'team1-decision', { from: 'yu@local', act: 'approve', requiresHuman: true, re: pl2.id, payload: { text: 'ok' } });
  applyConfig(root);
  assert.ok(!loadCards(root)['b@t'].channels.includes('team1'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('config propose validation', () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'cfgv-')));
  saveCard(root, { id: 'a@t', name: 'a', host: 't', channels: ['x'] });
  saveCard(root, { id: 'yu@local', name: 'yu', host: 'local', kind: 'human', channels: ['x'] });
  send(root, 'x', { from: 'a@t', act: 'status', payload: { text: 'materialize x' } }); // via 必须在场
  const ch = 'x-decision';
  assert.match(checkConfigPropose(root, { channel: 'x', ops: [{ kind: 'create-channel', name: 'n1', members: [], via: 'x' }] }, 'yu@local'), /decision 通道/);
  assert.equal(checkConfigPropose(root, { channel: ch, ops: [{ kind: 'create-channel', name: 'n1', members: ['a@t'], via: 'x' }] }, 'yu@local'), null);
  assert.match(checkConfigPropose(root, { channel: ch, ops: [{ kind: 'create-channel', name: 'BAD NAME', members: [], via: 'x' }] }, 'yu@local'), /通道名/);
  assert.match(checkConfigPropose(root, { channel: ch, ops: [{ kind: 'join', channel: 'x', card: 'ghost@t' }] }, 'yu@local'), /卡片不存在/);
  assert.match(checkConfigPropose(root, { channel: ch, ops: [{ kind: 'create-channel', name: 'n2', members: [], via: 'x' }] }, 'outsider@t'), /没有卡片/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('workdir 校验：绝对路径、目录存在、没被别的通道占用', () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-wd-')));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-'));
  saveCard(root, { id: 'a@t', name: 'a', host: 't', channels: ['x'] });
  saveCard(root, { id: 'yu@local', name: 'yu', host: 'local', kind: 'human', channels: ['x'] });
  send(root, 'x', { from: 'a@t', act: 'status', payload: { text: 'materialize x' } });
  const ch = 'x-decision';
  const op = (workdir) => ({ channel: ch, ops: [{ kind: 'create-channel', name: 'team9', members: ['a@t'], via: 'x', workdir }] });

  assert.match(checkConfigPropose(root, op('relative/path'), 'yu@local'), /绝对路径/);
  assert.match(checkConfigPropose(root, op(path.join(work, 'nope')), 'yu@local'), /不存在/);
  fs.writeFileSync(path.join(work, '.shuttle-channel'), 'other-channel\n', 'utf8');
  assert.match(checkConfigPropose(root, op(work), 'yu@local'), /已绑定到通道 other-channel/);
  fs.rmSync(path.join(work, '.shuttle-channel'), { force: true });
  assert.equal(checkConfigPropose(root, op(work), 'yu@local'), null, '干净的目录可以绑');
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

test('重放写工作区绑定：幂等，且绝不覆盖别人的绑定', () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-bind-')));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-'));
  saveCard(root, { id: 'a@t', name: 'a', host: 't' });
  saveCard(root, { id: 'yu@local', name: 'yu', host: 'local', kind: 'human' });
  send(root, 'x', { from: 'a@t', act: 'status', payload: { text: 'materialize x' } });
  send(root, 'x', { from: 'yu@local', act: 'status', payload: { text: 'human in x' } });
  const p = send(root, 'x-decision', { from: 'yu@local', act: 'propose', requiresHuman: true,
    payload: { acceptance: 'binding ok', ops: [{ kind: 'create-channel', name: 'team9', members: ['a@t'], via: 'x', workdir: work }] } });
  send(root, 'x-decision', { from: 'yu@local', act: 'approve', requiresHuman: true, re: p.id, payload: { text: 'ok' } });

  const r1 = applyConfig(root);
  assert.deepEqual(r1.boundWorkspaces, [{ channel: 'team9', workdir: work }]);
  const file = path.join(work, '.shuttle-channel');
  assert.equal(fs.readFileSync(file, 'utf8'), 'team9\n');

  const r2 = applyConfig(root);
  assert.deepEqual(r2.boundWorkspaces, [], '已绑对就不该再写（幂等）');

  // 别人把绑定改成另一条通道 → 重放跳过并报冲突，文件原样
  fs.writeFileSync(file, 'someone-else\n', 'utf8');
  const r3 = applyConfig(root);
  assert.deepEqual(r3.boundWorkspaces, []);
  assert.equal(r3.bindingSkipped[0].reason, 'bound-to-other');
  assert.equal(fs.readFileSync(file, 'utf8'), 'someone-else\n', '不许覆盖别人的绑定');

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

test('/api/timeline 跨通道合并：按时间倒序、带 channel、可过滤、可截断', async () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'console-tl-')));
  saveCard(root, { id: 'a@t', name: 'a', host: 't' });
  saveCard(root, { id: 'b@t', name: 'b', host: 't' });
  // 两条通道交替写，时间戳由 send 自己给；只验排序与字段，不验具体毫秒
  send(root, 'c1', { from: 'a@t', act: 'status', payload: { text: 'c1-1' } });
  send(root, 'c2', { from: 'b@t', act: 'status', payload: { text: 'c2-1' } });
  send(root, 'c1', { from: 'a@t', act: 'status', payload: { text: 'c1-2' } });
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = fork(path.join(here, '..', 'server.mjs'), ['--root', root, '--port', String(port)], { stdio: 'pipe', execArgv: [] });
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('server start timeout')), 5000);
    child.stdout.on('data', (d) => { if (String(d).includes('shuttle console')) { clearTimeout(t); res(); } });
    child.on('exit', (c) => { clearTimeout(t); rej(new Error('server exited ' + c)); });
  });
  try {
    const base = 'http://127.0.0.1:' + port;
    const all = await (await fetch(base + '/api/timeline')).json();
    assert.equal(all.total, 3);
    assert.deepEqual(new Set(all.messages.map(m => m.channel)), new Set(['c1', 'c2']));
    const ts = all.messages.map(m => m.ts);
    assert.deepEqual(ts, [...ts].sort((x, y) => y - x), '必须按时间倒序');
    assert.equal(all.messages.at(-1).payload.text, 'c1-1', '最早的排最后');

    const only = await (await fetch(base + '/api/timeline?channels=c2')).json();
    assert.deepEqual(only.messages.map(m => m.payload.text), ['c2-1']);

    const one = await (await fetch(base + '/api/timeline?limit=1')).json();
    assert.equal(one.messages.length, 1);
    assert.equal(one.total, 3, 'total 报总数，limit 只截断返回');
  } finally {
    child.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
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

/* ── 工作区绑定视图（2026-12-01）──────────────────────────────────
 * 要钉住的是「声明与落地分开」这件事：只显示声明，就会把「提案批了但没落地」
 * 显示成正常——那正是今天那一串「看起来通了」的同一族。 */
function approvedCreateWithWorkdir(root, channel, workdir) {
  saveCard(root, { id: 'yu@local', name: 'yu', host: 'local', kind: 'human' });
  saveCard(root, { id: 'a@t', name: 'a', host: 't' });
  const p = send(root, 'x-decision', {
    from: 'yu@local', act: 'propose', requiresHuman: true,
    payload: { acceptance: 'replay ok', ops: [{ kind: 'create-channel', name: channel, members: ['a@t'], via: 'x', workdir }] },
  });
  send(root, 'x-decision', { from: 'yu@local', act: 'approve', requiresHuman: true, re: p.id, payload: { text: 'ok' } });
  return p;
}

test('bindingReport: 声明与落地一致 → bound', () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'bind-')));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-ok-'));
  approvedCreateWithWorkdir(root, 'team1', ws);
  fs.writeFileSync(path.join(ws, '.shuttle-channel'), 'team1\n', 'utf8');

  const rep = bindingReport(root);
  assert.deepEqual(rep.rows.map(r => [r.channel, r.status, r.actual]), [['team1', 'bound', 'team1']]);
  assert.deepEqual(rep.conflicts, []);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(ws, { recursive: true, force: true });
});

test('bindingReport: 目录被手改成别的通道 → bound-to-other 且说清现值', () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'bind2-')));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-other-'));
  approvedCreateWithWorkdir(root, 'team2', ws);
  fs.writeFileSync(path.join(ws, '.shuttle-channel'), 'other-room\n', 'utf8');

  const rep = bindingReport(root);
  assert.equal(rep.rows[0].status, 'bound-to-other');
  assert.equal(rep.rows[0].actual, 'other-room');
  assert.match(rep.rows[0].reason, /声明与落地不一致/);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(ws, { recursive: true, force: true });
});

test('bindingReport: 批了但没落地 → not-applied；路径不存在 → missing-dir', () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'bind3-')));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-empty-'));
  approvedCreateWithWorkdir(root, 'team3', ws);
  assert.equal(bindingReport(root).rows[0].status, 'not-applied');

  const gone = path.join(os.tmpdir(), 'ws-gone-' + process.pid + '-' + Date.now());
  const root2 = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'bind3b-')));
  approvedCreateWithWorkdir(root2, 'team4', gone);
  assert.equal(bindingReport(root2).rows[0].status, 'missing-dir');

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(root2, { recursive: true, force: true });
  fs.rmSync(ws, { recursive: true, force: true });
});

test('bindingReport: 同通道被两个工作区声明 → conflicts 记下保留/忽略', () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'bind4-')));
  const w1 = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-a-'));
  const w2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-b-'));
  saveCard(root, { id: 'yu@local', name: 'yu', host: 'local', kind: 'human' });
  saveCard(root, { id: 'a@t', name: 'a', host: 't' });
  for (const w of [w1, w2]) {
    const p = send(root, 'x-decision', {
      from: 'yu@local', act: 'propose', requiresHuman: true,
      payload: { acceptance: 'ok', ops: [{ kind: 'create-channel', name: 'team5', members: ['a@t'], via: 'x', workdir: w }] },
    });
    send(root, 'x-decision', { from: 'yu@local', act: 'approve', requiresHuman: true, re: p.id, payload: { text: 'ok' } });
  }
  const rep = bindingReport(root);
  assert.equal(rep.conflicts.length, 1);
  assert.equal(rep.conflicts[0].channel, 'team5');
  assert.equal(rep.conflicts[0].kept, w1);
  assert.equal(rep.conflicts[0].ignored, w2);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(w1, { recursive: true, force: true });
  fs.rmSync(w2, { recursive: true, force: true });
});

test('bindingReport: 卡片声明的工作区里手写的绑定 → orphans', () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'bind5-')));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-hand-'));
  saveCard(root, { id: 'agent@t', name: 'a', host: 't', workspaces: [ws] });
  fs.writeFileSync(path.join(ws, '.shuttle-channel'), 'handmade\n', 'utf8');

  const rep = bindingReport(root);
  assert.equal(rep.rows.length, 0, '没有任何 config op 声明');
  assert.equal(rep.orphans.length, 1);
  assert.deepEqual([rep.orphans[0].workdir, rep.orphans[0].channel], [ws, 'handmade']);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(ws, { recursive: true, force: true });
});

/* ── 适配器派生状态读端（2026-12-01）──────────────────────────────
 * 文件在共享根里、谁都能改，所以读端必须自己再验：禁完整 sessionId、host 与卡一致、新鲜度。 */
function adapterFixture(root, id, state) {
  const dir = path.join(root, 'adapters');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify(state, null, 2), 'utf8');
}

test('adapterStates: 目录不存在 → exists=false，不报错；ensureRoot 后目录在但空 → items=[]', () => {
  // 真的不存在的根：只读，不需要 ensureRoot（别拿 ensureRoot 造这个场景——它会建 adapters/）
  const bare = path.join(os.tmpdir(), 'ad-absent-' + process.pid + '-' + Date.now());
  const r = adapterStates(bare);
  assert.equal(r.exists, false);
  assert.deepEqual(r.items, []);

  // ensureRoot 会建 adapters/（契约 ①），所以「没宿主写过」在真 root 上表现为「目录在、里面空」
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'ad-empty-')));
  const r2 = adapterStates(root);
  assert.equal(r2.exists, true);
  assert.deepEqual(r2.items, []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('adapterStates: 干净文件 → ok；新鲜度按 updatedAt 分 live / stale / dead', () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'ad-ok-')));
  saveCard(root, { id: 'qoder-desktop@yu', name: 'qoder', host: 'qoder' });
  const now = Date.now();
  const base = {
    host: 'qoder', workspace: 'C:/w', boundChannel: 'shuttle-p1',
    lastWake: { seq: 320, trigger: 'event', latencyMs: 712, at: now },
    sessionFingerprint: 'abcdef123456', fingerprintAlgo: 'sha256:12',
  };
  adapterFixture(root, 'qoder-desktop@yu', { ...base, updatedAt: now - 1000 });
  let r = adapterStates(root, now);
  assert.equal(r.exists, true);
  assert.equal(r.items[0].ok, true, JSON.stringify(r.items[0].problems));
  assert.equal(r.items[0].freshness, 'live');

  adapterFixture(root, 'qoder-desktop@yu', { ...base, updatedAt: now - 11 * 60 * 1000 });
  assert.equal(adapterStates(root, now).items[0].freshness, 'stale');

  adapterFixture(root, 'qoder-desktop@yu', { ...base, updatedAt: now - 25 * 3600 * 1000 });
  assert.equal(adapterStates(root, now).items[0].freshness, 'dead');
  fs.rmSync(root, { recursive: true, force: true });
});

test('adapterStates: ③ 含完整 sessionId → invalid（带 session- 前缀与裸 UUID 都要抓）', () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'ad-sid-')));
  saveCard(root, { id: 'qoder-desktop@yu', name: 'qoder', host: 'qoder' });
  // DSH 那种带前缀的
  adapterFixture(root, 'qoder-desktop@yu', {
    host: 'qoder', sessionId: 'session-76b748a3-e9c7-4e69-a60d-36ef9773e594', updatedAt: Date.now(),
  });
  let it = adapterStates(root).items[0];
  assert.equal(it.ok, false);
  assert.ok(it.problems.some(p => p.includes('完整 sessionId')), JSON.stringify(it.problems));
  // Qoder 那种裸 UUID（2026-12-01 qoder 342 指出的漏抓面）
  adapterFixture(root, 'qoder-desktop@yu', {
    host: 'qoder', sessionId: '6dac5eb2-56f4-438f-a00e-26444bd8576c', updatedAt: Date.now(),
  });
  it = adapterStates(root).items[0];
  assert.equal(it.ok, false);
  assert.ok(it.problems.some(p => p.includes('完整 sessionId')), JSON.stringify(it.problems));
  // 12 位指纹不能误报
  adapterFixture(root, 'qoder-desktop@yu', {
    host: 'qoder', sessionFingerprint: '7bf84ee86e67', fingerprintAlgo: 'sha256:12', updatedAt: Date.now(),
  });
  it = adapterStates(root).items[0];
  assert.equal(it.ok, true, JSON.stringify(it.problems));
  fs.rmSync(root, { recursive: true, force: true });
});

test('adapterStates: ⑧ host 与身份卡不一致 → invalid；没有卡也 invalid', () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'ad-host-')));
  saveCard(root, { id: 'qoder-desktop@yu', name: 'qoder', host: 'qoder' });
  adapterFixture(root, 'qoder-desktop@yu', { host: 'dsh', updatedAt: Date.now() });
  adapterFixture(root, 'ghost@yu', { host: 'qoder', updatedAt: Date.now() });
  const items = adapterStates(root).items;
  const bad = items.find(i => i.id === 'qoder-desktop@yu');
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.some(p => p.includes('不一致')), JSON.stringify(bad.problems));
  const ghost = items.find(i => i.id === 'ghost@yu');
  assert.equal(ghost.ok, false);
  assert.ok(ghost.problems.some(p => p.includes('身份卡')), JSON.stringify(ghost.problems));
  fs.rmSync(root, { recursive: true, force: true });
});

test('adapterStates: 半截 JSON → ok=false 但读端不炸（按「没有」处理）', () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'ad-torn-')));
  fs.mkdirSync(path.join(root, 'adapters'), { recursive: true });
  fs.writeFileSync(path.join(root, 'adapters', 'x@yu.json'), '{"host":"qoder",', 'utf8');
  const it = adapterStates(root).items[0];
  assert.equal(it.ok, false);
  assert.ok(it.problems.some(p => p.includes('JSON 解析失败')), JSON.stringify(it.problems));
  fs.rmSync(root, { recursive: true, force: true });
});