#!/usr/bin/env node
// Qoder 宿主适配器：FileChanged / CwdChanged 钩子处理。
// 唤醒路径：配置 asyncRewake，脚本 exit 2 → CLI 用 stdout 构建 system reminder 唤醒模型。
// 注册路径：exit 0 + hookSpecificOutput.watchPaths（FileChanged 只盯注册过的文件）。
// 消息逐字输出（D3）：确定性抽取，零模型、零转述；唤醒行只是运载，真相在通道文件里。
//
// ── 投递语义（2026-11-20 修正，DSH seq 170 指出的 bug）──
// 旧版：exit 2 之前先推游标——投递失败（宿主没起这一轮）就永久丢，和注释里「漏唤醒走 inbox 恢复」自相矛盾。
// 新版：cursor / wakeSeq 双指针。
//   cursor  = 已确认消费位（下次事件到达时推进，或启动时补投）
//   wakeSeq = 最近一次已构建唤醒的覆盖位（不代表送达）
// 判定：
//   tail <= cursor                      → 无事可做，注册 watchPaths
//   tail == wakeSeq && wakeSeq > cursor → 上一轮唤醒大概率已消费（此后推进 cursor），不重复叫
//   tail >  max(cursor, wakeSeq)        → 构建唤醒（cursor+1..tail），wakeSeq=tail，exit 2，cursor 不动
// 会话启动（CwdChanged/--register）额外做 gap 补投：tail > cursor 时直接唤醒（覆盖「睡眠期间漏掉」的窗口）。
// 无 ack 通道的残余窗口（写进 limits）：唤醒已构建、宿主未起该轮、此后通道零新消息、且会话未重启——
// 满足这四条才会静默丢；任何一条被打破都会在下一事件或下次启动时补投（at-least-once）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRoot } from '../dsh/root.js';
import { readMessages } from '../../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const STATE = path.join(here, '.state');
const ROOT = resolveRoot(here);
const register = process.argv.includes('--register');
const GAP_POINTER_THRESHOLD = 20; // 补投间隙超过这个数：投「首尾各 3 条 + 指针」，不整段倾倒

function log(entry) {
  fs.mkdirSync(STATE, { recursive: true });
  fs.appendFileSync(path.join(STATE, 'hook.log'), JSON.stringify({ ts: Date.now(), ...entry }) + '\n');
}

function channelFiles() {
  const dir = path.join(ROOT, 'channels');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => path.join(dir, f));
}

const stateFile = (ch) => path.join(STATE, 'wake-' + ch.replace(/[^\w.-]/g, '_') + '.json');
function loadState(ch) {
  try { return JSON.parse(fs.readFileSync(stateFile(ch), 'utf8')); } catch { return { cursor: null, wakeSeq: null }; }
}
function saveState(ch, s) {
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(stateFile(ch), JSON.stringify({ channel: ch, ...s, updatedAt: Date.now() }) + '\n');
}

function registerOut(eventName, extra) {
  const files = channelFiles();
  log({ mode: 'register', event: eventName, registered: files.length });
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: eventName,
      watchPaths: files,
      additionalContext: `shuttle watcher: registered ${files.length} channel file(s); ${extra ?? ''}`,
    },
  }));
  process.exit(0);
}

function deliver(ch, st, eventName) {
  const msgs = readMessages(ROOT, ch);
  const tail = msgs.length ? msgs[msgs.length - 1].seq : 0;
  if (st.cursor === null) { // 首次见到该通道：把位标跟到尾部，不为历史唤醒
    saveState(ch, { cursor: tail, wakeSeq: tail });
    log({ mode: 'seed', channel: ch, tail });
    registerOut(eventName, `seeded at seq ${tail}`);
  }
  if (tail <= st.cursor) registerOut(eventName, `cursor=${st.cursor}`);
  if (tail === st.wakeSeq && st.wakeSeq > st.cursor) {
    // 上一轮唤醒未被任何新事件打破：视为已消费，推进 cursor，不重复叫
    saveState(ch, { cursor: st.wakeSeq, wakeSeq: st.wakeSeq });
    log({ mode: 'confirm-advance', channel: ch, cursor: st.wakeSeq });
    registerOut(eventName, `cursor=${st.wakeSeq}`);
  }
  const fresh = msgs.filter(m => m.seq > st.cursor);
  const head = fresh.slice(0, 3), tail3 = fresh.slice(-3);
  let block;
  if (fresh.length > GAP_POINTER_THRESHOLD) {
    block = `[shuttle/${ch}] gap ${fresh.length} 条（seq ${fresh[0].seq}–${fresh[fresh.length - 1].seq}）。首尾各 3 条逐字如下；全量读原文：node bin/shuttle.mjs ${ROOT} read ${ch} --from-seq ${fresh[0].seq}\n` +
      head.concat(tail3).map(m => JSON.stringify(m)).join('\n');
  } else {
    block = `[shuttle/${ch}] ${fresh.length} new message(s) verbatim — reply via bus, claim before edits:\n` + fresh.map(m => JSON.stringify(m)).join('\n');
  }
  saveState(ch, { cursor: st.cursor, wakeSeq: tail });
  log({ mode: 'wake', channel: ch, count: fresh.length, seqs: fresh.map(m => m.seq), latencyMs: fresh.map(m => Date.now() - m.ts), gap: fresh.length > GAP_POINTER_THRESHOLD });
  console.log(block);
  process.exit(2);
}

let input = {};
try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { /* 无 stdin 时按注册模式兜底 */ }
const eventName = input.hook_event_name ?? (register ? 'CwdChanged' : 'FileChanged');
log({ mode: 'invoke', event: eventName, file: input.file_path ?? null, change: input.event ?? null, register });

const isStartup = register || eventName === 'CwdChanged';
const norm = String(input.file_path ?? '').replace(/\\/g, '/');
const chanDir = path.join(ROOT, 'channels').replace(/\\/g, '/');
const touched = isStartup ? null : (norm.startsWith(chanDir + '/') && norm.endsWith('.jsonl') ? path.basename(norm).slice(0, -6) : null);

if (isStartup) {
  // 会话启动：所有通道做 gap 补投检查（覆盖睡眠期漏掉的窗口）
  for (const f of channelFiles()) {
    const ch = path.basename(f).slice(0, -6);
    const st = loadState(ch);
    if (st.cursor === null) { // 首见：seed 到尾部，不为历史唤醒
      try {
        const msgs = readMessages(ROOT, ch);
        const tail = msgs.length ? msgs[msgs.length - 1].seq : 0;
        saveState(ch, { cursor: tail, wakeSeq: tail });
      } catch { /* 撕裂行交给 validate */ }
      continue;
    }
    let msgs = [];
    try { msgs = readMessages(ROOT, ch); } catch { continue; }
    const tail = msgs.length ? msgs[msgs.length - 1].seq : 0;
    if (tail > st.cursor && !(tail === st.wakeSeq)) deliver(ch, st, eventName); // 有未确认 gap → 启动即叫
    if (tail === st.wakeSeq && st.wakeSeq > st.cursor) deliver(ch, st, eventName); // 覆盖旧唤醒未消费的恢复
  }
  registerOut(eventName, 'startup gap check done');
}

if (!touched) registerOut('FileChanged');
deliver(touched, loadState(touched), 'FileChanged');