#!/usr/bin/env node
// 独立 fs.watch 监视器：事件驱动，零轮询。
// live：node watch.mjs [root] —— 每条新消息一行 stdout（可挂 Monitor 或任何宿主的通知面）。
// selftest：node watch.mjs --selftest [count] —— 临时根 + fork 发送者，量化落盘→检出延迟。
// 唤醒行是预览（text 截断 200 字符），不是协议运输；逐字真相在通道文件，读回走 inbox。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveRoot } from '../dsh/root.js';
import { ensureRoot, readMessages } from '../../src/index.js';
import { loadAttention, mutedBy } from './attention.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);

export function watchChannels(root, onMessages, { debounceMs = 30 } = {}) {
  const dir = path.join(root, 'channels');
  fs.mkdirSync(dir, { recursive: true });
  const cursors = new Map();
  const timers = new Map();
  // 一致性表 #4：与钩子/CLI inbox 共用同一份拉取游标（SHUTTLE_CURSOR_DIR 下的 cursor-<ch>.json）。
  // 推不能比拉更旧：已拉过的消息不再通知。
  const CURSOR_DIR = process.env.SHUTTLE_CURSOR_DIR || '';
  const sharedCursor = (ch) => {
    if (!CURSOR_DIR) return null;
    try {
      const st = JSON.parse(fs.readFileSync(path.join(CURSOR_DIR, 'cursor-' + ch.replace(/[^\w.-]/g, '_') + '.json'), 'utf8'));
      return typeof st.lastSeq === 'number' ? st.lastSeq : null;
    } catch { return null; }
  };
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.jsonl')) continue;
    const ch = f.slice(0, -6);
    const msgs = readMessages(root, ch);
    const tail = msgs.length ? msgs[msgs.length - 1].seq : 0;
    cursors.set(ch, Math.max(tail, sharedCursor(ch) ?? 0));
  }
  const scan = (filename) => {
    const ch = filename.slice(0, -6);
    let msgs;
    try { msgs = readMessages(root, ch, { fromSeq: (cursors.get(ch) ?? 0) + 1 }); } catch { return; }
    if (!msgs.length) return;
    cursors.set(ch, msgs[msgs.length - 1].seq);
    const floor = sharedCursor(ch);
    if (floor !== null) msgs = msgs.filter(m => m.seq > floor);
    if (!msgs.length) return;
    // 注意力层：静音通道照推游标、照常可读，只是不往 stdout（通知面）出。
    // 留痕走 stderr：Monitor 只消费 stdout，stderr 不会被当成新事件；判静音照 hook.log 的 wakeChannels。
    const att = loadAttention();
    const reason = mutedBy(ch, att);
    if (reason) {
      console.error(JSON.stringify({ mode: 'suppressed-by-mute', channel: ch, reason, count: msgs.length, fromSeq: msgs[0].seq, toSeq: msgs[msgs.length - 1].seq }));
      return;
    }
    // 自己发的不叫自己（自激）：与 hook 同一份配置
    const others = att.selfIdentity ? msgs.filter(m => m.from !== att.selfIdentity) : msgs;
    if (!others.length) return;
    onMessages(ch, others);
  };
  return fs.watch(dir, (_eventType, filename) => {
    if (!filename || !filename.endsWith('.jsonl')) return;
    clearTimeout(timers.get(filename));
    timers.set(filename, setTimeout(() => scan(filename), debounceMs));
  });
}

if (args[0] === '--selftest') {
  const count = Number(args[1] || 20);
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-watch-')));
  const latencies = [];
  const watcher = watchChannels(root, (_ch, msgs) => {
    for (const m of msgs) latencies.push(Date.now() - m.ts);
  });
  const sender = path.join(here, 'selftest-sender.mjs');
  await new Promise((res, rej) => {
    // execArgv: [] —— 防测试运行器旗标继承（P1 撞过的坑）
    const c = fork(sender, [root, 'selftest', String(count)], { stdio: 'ignore', execArgv: [] });
    c.on('exit', code => (code === 0 ? res() : rej(new Error(`sender exit ${code}`))));
  });
  await new Promise(r => setTimeout(r, 500));
  watcher.close();
  latencies.sort((a, b) => a - b);
  const stats = {
    mode: 'selftest', expected: count, detected: latencies.length,
    avgMs: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null,
    maxMs: latencies.at(-1) ?? null,
    p95Ms: latencies.length ? latencies[Math.floor(latencies.length * 0.95)] : null,
    allUnder5s: latencies.length === count && latencies.every(l => l < 5000),
  };
  console.log(JSON.stringify(stats));
  fs.rmSync(root, { recursive: true, force: true });
  process.exit(stats.allUnder5s ? 0 : 1);
}

const root = args[0] ? path.resolve(args[0]) : resolveRoot(here);
console.log(`[watch] root=${root} event-driven fs.watch, no polling`);
watchChannels(root, (ch, msgs) => {
  for (const m of msgs) {
    console.log(JSON.stringify({
      channel: ch, seq: m.seq, from: m.from, act: m.act, ts: m.ts,
      detectedAt: Date.now(), latencyMs: Date.now() - m.ts,
      textPreview: String(m.payload?.text ?? '').slice(0, 200),
    }));
  }
});