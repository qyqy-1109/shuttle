#!/usr/bin/env node
// shuttle 控制台：本地只读视图 + 人闸写端（approve/reject 以人类卡签名，点击即确认）。
// 红线：只读 channels/cards/claims；写入仅 approve/reject（-decision 通道）；不发业务消息、不代办、不编排。
// 零依赖（node http + fs + SSE），绑定 127.0.0.1。
//
// 用法：node apps/console/server.mjs [--root <bus 绝对路径>] [--port 7317] [--human yu@local]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ensureRoot, listChannels, readMessages, validate, loadCards, rebuildClaims, send,
} from '../../src/index.js';
import { resolveRoot } from '../../adapters/dsh/root.js';
import { pendingDecisions, isDecisionChannel, checkDecide, checkConfigPropose, applyConfig, bindingReport, adapterStates } from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const ROOT = path.resolve(opt('root', resolveRoot(here)));
const PORT = Number(opt('port', 7317));
const HUMAN = opt('human', 'yu@local');

// 单重放者 v0（DSH seq 211）：第二实例拒绝重放（只读 UI 仍可用）；并发写同一张卡幂等收敛不了半截写
const REPLAY_LOCK = path.join(here, '..', '..', 'adapters', 'qoder', '.state', 'replayer.json');
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
let canReplay = true;
try {
  fs.mkdirSync(path.dirname(REPLAY_LOCK), { recursive: true });
  const old = JSON.parse(fs.readFileSync(REPLAY_LOCK, 'utf8'));
  if (old.pid && old.pid !== process.pid && pidAlive(old.pid)) {
    canReplay = false;
    console.log('replay disabled: another replayer active (pid ' + old.pid + ')');
  }
} catch { /* 无锁或坏锁：本实例取得 */ }
if (canReplay) {
  try { fs.writeFileSync(REPLAY_LOCK, JSON.stringify({ pid: process.pid, port: PORT, startedAt: Date.now() })); } catch {}
}
process.on('exit', () => {
  try { const cur = JSON.parse(fs.readFileSync(REPLAY_LOCK, 'utf8')); if (cur.pid === process.pid) fs.unlinkSync(REPLAY_LOCK); } catch {}
});

ensureRoot(ROOT);
if (canReplay) {
  try {
    const r = applyConfig(ROOT); // 启动补重放（catch-up）
    if (r.createdChannels.length || r.changedCards.length) console.log('config replay:', JSON.stringify(r));
  } catch (e) { console.error('config replay failed:', e.message); }
}

// 重放不能只在「启动」和「自己收到 POST」时发生。
// 2026-11-24 实测的洞：人从别处（CLI / 另一宿主）直接发 approve，控制台没参与那次决定，
// 于是两条 loom-p1 提案都已批准、通道却一直没建出来——「批了但没落地」静默停在那儿。
// 所以盯 channels/ 目录：只要 -decision 通道有新行（可能是 approve），就去重放一次（幂等，重复跑无副作用）。
let replayTimer = null;
function scheduleReplay(reason) {
  if (!canReplay || replayTimer) return;
  replayTimer = setTimeout(() => {
    replayTimer = null;
    try {
      const r = applyConfig(ROOT);
      if (r.createdChannels.length || r.changedCards.length) console.log('config replay (' + reason + '):', JSON.stringify(r));
    } catch (e) { console.error('config replay failed (' + reason + '):', e.message); }
  }, 150);
}
try {
  const chDir = path.join(ROOT, 'channels');
  fs.watch(chDir, (ev, filename) => {
    if (!filename) return scheduleReplay('watch-unnamed');
    if (filename.endsWith('-decision.jsonl')) scheduleReplay('approve-arrived');
  });
} catch (e) { console.error('replay watch failed:', e.message); }

function state() {
  const cards = loadCards(ROOT);
  const channels = listChannels(ROOT).map(name => {
    const v = validate(ROOT, name, { identities: cards, checkIdentity: true });
    let pending = [];
    if (isDecisionChannel(name)) {
      try {
        pending = pendingDecisions(readMessages(ROOT, name))
          .map(m => ({ seq: m.seq, id: m.id, from: m.from, ts: m.ts, text: m.payload?.text ?? '' }));
      } catch { /* 撕裂行由 validate 报 */ }
    }
    return { name, count: v.count, ok: v.ok, brokenAt: v.brokenAt, marks: v.marks, pending };
  });
  return { root: ROOT, human: HUMAN, cards, channels };
}

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return JSON.parse(raw || '{}');
}

// SSE：fs.watch 目录，防抖后广播「地址」事件（通道名），正文由页面经 /api/messages 读原文
const sseClients = new Set();
const timers = new Map();
fs.watch(path.join(ROOT, 'channels'), (_t, filename) => {
  if (!filename || !filename.endsWith('.jsonl')) return;
  clearTimeout(timers.get(filename));
  timers.set(filename, setTimeout(() => {
    const chName = filename.slice(0, -6);
    let lastSeq = null;
    try {
      const msgs = readMessages(ROOT, chName);
      lastSeq = msgs.length ? msgs[msgs.length - 1].seq : 0;
    } catch { /* 撕裂行交给 validate */ }
    for (const c of sseClients) {
      try { c.write(`event: message\ndata: ${JSON.stringify({ channel: chName, lastSeq })}\n\n`); } catch { /* 客户端已断 */ }
    }
  }, 80));
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  try {
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(path.join(here, 'public', 'index.html')));
    } else if (url.pathname === '/api/state') {
      json(res, 200, state());
    } else if (url.pathname === '/api/bindings') {
      // 工作区 ↔ 通道：声明（已批准的 config op）与落地（.shuttle-channel 现值）分开报，只读不写。
      json(res, 200, { root: ROOT, ...bindingReport(ROOT) });
    } else if (url.pathname === '/api/adapters') {
      // 各宿主的派生运行时状态（bus/adapters/<id>.json）：读端自带 ③ 禁字段 / ⑧ host 一致 / ⑦ 新鲜度三道校验。
      json(res, 200, { root: ROOT, ...adapterStates(ROOT) });
    } else if (url.pathname === '/api/messages') {
      const ch = url.searchParams.get('channel');
      const fromSeq = Number(url.searchParams.get('fromSeq') || 1);
      json(res, 200, { channel: ch, messages: readMessages(ROOT, ch, { fromSeq }) });
    } else if (url.pathname === '/api/timeline') {
      // 跨通道合并视图（2026-11-24）：存的是多条独立通道，读的时候合成一条时间线。
      // 「统一」靠读视图，不靠把所有议题塞进同一条通道——后者就是「串」。
      const want = (url.searchParams.get('channels') || '').split(',').map(s => s.trim()).filter(Boolean);
      const limit = Math.max(1, Math.min(2000, Number(url.searchParams.get('limit') || 500)));
      const cards = loadCards(ROOT);
      const names = listChannels(ROOT).filter(n => (want.length ? want.includes(n) : true));
      const rows = [];
      for (const name of names) {
        let msgs = [];
        try { msgs = readMessages(ROOT, name); } catch { continue; }
        let marks = new Map();
        try {
          const v = validate(ROOT, name, { identities: cards, checkIdentity: true });
          for (const mk of v.marks) marks.set(mk.seq, (marks.get(mk.seq) || []).concat(mk));
        } catch { /* 校验失败不影响读原文，只是没有标记 */ }
        for (const m of msgs) rows.push({ ...m, channel: name, marks: marks.get(m.seq) || [] });
      }
      rows.sort((a, b) => (b.ts - a.ts) || (b.seq - a.seq));
      json(res, 200, { root: ROOT, channels: names, total: rows.length, limit, messages: rows.slice(0, limit) });
    } else if (url.pathname === '/api/claims') {
      const ch = url.searchParams.get('channel');
      json(res, 200, { channel: ch, active: rebuildClaims(ROOT, ch) });
    } else if (url.pathname === '/api/decide' && req.method === 'POST') {
      const body = await readBody(req);
      const err = checkDecide(ROOT, body, HUMAN);
      if (err) return json(res, 400, { error: err });
      const msg = send(ROOT, body.channel, {
        from: HUMAN,
        act: body.decision,
        re: body.re,
        requiresHuman: true,
        payload: { text: body.text || (body.decision === 'approve' ? '同意' : '不同意'), artifacts: [] },
      });
      // v0 单重放者：非持锁实例只做提案/批准，不落卡片
      let replay = null;
      if (canReplay) {
        try { replay = applyConfig(ROOT); } catch (e) { console.error('replay failed:', e.message); }
      } else replay = { skipped: 'another replayer active' };
      json(res, 200, { ok: true, seq: msg.seq, id: msg.id, replay });
    } else if (url.pathname === '/api/config' && req.method === 'POST') {
      const body = await readBody(req);
      const err = checkConfigPropose(ROOT, body, HUMAN);
      if (err) return json(res, 400, { error: err });
      const msg = send(ROOT, body.channel, {
        from: HUMAN,
        act: 'propose',
        requiresHuman: true,
        payload: {
          text: body.text || 'config ops 提案（批准后各宿主幂等重放）',
          artifacts: [],
          ops: body.ops,
          acceptance: '创建/成员变更在批准后由重放者幂等落地：通道文件存在、cards[].channels 与 ops 重放结果一致、重复应用结果相同',
        },
      });
      json(res, 200, { ok: true, seq: msg.seq, id: msg.id });
    } else if (url.pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ root: ROOT })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
    } else {
      json(res, 404, { error: 'not found' });
    }
  } catch (e) {
    json(res, 500, { error: String(e && e.message || e) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`shuttle console: http://127.0.0.1:${PORT}  root=${ROOT}  human=${HUMAN}`);
});