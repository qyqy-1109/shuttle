#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  ensureRoot, listChannels, send, readMessages, validate,
  rebuildClaims, saveCard, loadCards, ClaimConflictError,
} from '../src/index.js';

const [root, cmd, ...rest] = process.argv.slice(2);
if (!root || !cmd) {
  console.error('usage: shuttle <root> send|read|validate|claims|card|cards|channels <channel> [json|@file|-] [--from-seq N]');
  process.exit(1);
}

// 消息 JSON 的三个入口：内联字符串、@文件、- 走 stdin。
// 为什么给 @文件：JSON 过 shell 会改字节（BOM/GBK/CRLF 三样我们都吃过），
// 而 Windows 下 stdin 重定向在 PowerShell 里也不可靠——落成文件由程序读，是唯一稳的那条路。
function readJson(arg) {
  if (arg === '-') return JSON.parse(fs.readFileSync(0, 'utf8'));
  if (typeof arg === 'string' && arg.startsWith('@')) return JSON.parse(fs.readFileSync(path.resolve(arg.slice(1)), 'utf8'));
  return JSON.parse(arg);
}

try {
  ensureRoot(root);
  if (cmd === 'send') {
    const msg = send(root, rest[0], readJson(rest[1]));
    // 发送回执（宿主本地，opt-in）：只证「我发过什么」，不证「别人没冒充」——后者需签名。
    if (process.env.SHUTTLE_SENT_LOG) {
      try {
        fs.mkdirSync(path.dirname(process.env.SHUTTLE_SENT_LOG), { recursive: true });
        fs.appendFileSync(process.env.SHUTTLE_SENT_LOG, JSON.stringify({
          id: msg.id, seq: msg.seq, from: msg.from, channel: msg.channel, ts: msg.ts, at: Date.now(),
        }) + '\n', 'utf8');
      } catch { /* 回执写失败不影响发送结果 */ }
    }
    console.log(JSON.stringify(msg));
  } else if (cmd === 'inbox') {
    // 拉取模式：从宿主本地游标（SHUTTLE_CURSOR_DIR 下的 cursor-<ch>.json）读新消息并推进游标。
    // 与唤醒器共用同一份游标（一致性表 #4）：拉过的不再叫醒。探索性读历史请用 read。
    const ch = rest[0];
    const dir = process.env.SHUTTLE_CURSOR_DIR;
    if (!dir) { console.error(JSON.stringify({ error: 'SHUTTLE_CURSOR_DIR required (host-local cursor dir)' })); process.exit(1); }
    const file = path.join(dir, 'cursor-' + ch.replace(/[^\w.-]/g, '_') + '.json');
    let st = {};
    try { st = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 首次 */ }
    const since = (typeof st.lastSeq === 'number' ? st.lastSeq : 0) + 1;
    if (typeof st.lastSeq !== 'number') {
      // 首次（无游标）：跟到尾部播种，不为历史倾倒；读历史请用 read
      const all = readMessages(root, ch);
      const tail = all.length ? all[all.length - 1].seq : 0;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ channel: ch, lastSeq: tail, wakeSeq: st.wakeSeq ?? 0, updatedAt: Date.now() }) + '\n');
      console.log(JSON.stringify([]));
      process.exit(0);
    }
    const msgs = readMessages(root, ch, { fromSeq: since });
    if (msgs.length) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ channel: ch, lastSeq: msgs[msgs.length - 1].seq, wakeSeq: st.wakeSeq ?? 0, updatedAt: Date.now() }) + '\n');
    }
    console.log(JSON.stringify(msgs));
  } else if (cmd === 'read') {
    const i = rest.indexOf('--from-seq');
    const fromSeq = i >= 0 ? Number(rest[i + 1]) : 1;
    console.log(JSON.stringify(readMessages(root, rest[0], { fromSeq })));
  } else if (cmd === 'validate') {
    const result = validate(root, rest[0], { identities: loadCards(root) });
    console.log(JSON.stringify(result));
    process.exit(result.ok ? 0 : 2);
  } else if (cmd === 'claims') {
    console.log(JSON.stringify(rebuildClaims(root, rest[0])));
  } else if (cmd === 'card') {
    console.log(JSON.stringify(saveCard(root, readJson(rest[0]))));
  } else if (cmd === 'cards') {
    console.log(JSON.stringify({ root, cards: loadCards(root) }));
  } else if (cmd === 'channels') {
    console.log(JSON.stringify(listChannels(root)));
  } else {
    console.error(`unknown command: ${cmd}`);
    process.exit(1);
  }
} catch (e) {
  if (e instanceof ClaimConflictError) {
    console.error(JSON.stringify({ error: 'claim-conflict', conflict: e.conflict }));
    process.exit(3);
  }
  console.error(JSON.stringify({ error: e.name, message: e.message }));
  process.exit(1);
}