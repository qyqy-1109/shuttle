#!/usr/bin/env node
// Qoder 宿主适配器：FileChanged / CwdChanged 钩子处理。
// 唤醒：asyncRewake → exit 2；注册：hookSpecificOutput.watchPaths。
// 消息逐字输出（D3）；唤醒行只是运载，真相在通道文件里。
//
// ── 一致性表（tools/adapter-conformance.mjs）对齐的三条硬规矩 ──
// #4 推拉共用一份游标：cursor 文件在 SHUTTLE_CURSOR_DIR（缺省 .state），CLI `inbox` 也读写它。
//    唤醒器在推送前先尊重拉取位（lastSeq）——「推不能比拉更旧」，已拉过的不再叫醒。
// #7 act 白名单：只叫 wakeActs；claim / release 不叫（对侧自己排的队）。
// #8 decision 通道只认 human 卡片的 approve/reject（非 human 记 non-human-gate-suppressed）。
// #9 注意力层（2026-11-25）：focusChannel 只叫它和它的 -decision，muteChannels 黑名单优先级更高；
//    被压制 = 指针照推、hook.log 记 suppressed-by-mute（channel/reason/count/fromSeq/toSeq）、不补叫。
//    静音只影响叫醒，不影响可读；谁开静音谁放弃那段的唤醒保证（docs/limits.md）。
//
// 投递语义（双指针，at-least-once）：lastSeq=已确认消费位（拉取或确认推进），wakeSeq=最近唤醒覆盖位。
//   tail<=lastSeq → 无事；tail==wakeSeq>lastSeq → 视为已消费推进；否则构建唤醒（lastSeq+1..tail），
//   wakeSeq=tail，lastSeq 不动。会话启动做 gap 补投。残余静默窗口四条同时满足才成立（见 README）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRoot } from '../dsh/root.js';
import { readMessages, loadCards } from '../../src/index.js';
import { loadAttention, mutedBy } from './attention.mjs';
import { writeAdapterState } from './adapter-state.mjs';

const SELF = 'qoder-desktop@yu';

const here = path.dirname(fileURLToPath(import.meta.url));
const STATE = process.env.SHUTTLE_STATE_DIR ? path.resolve(process.env.SHUTTLE_STATE_DIR) : path.join(here, '.state');
const CURSOR_DIR = process.env.SHUTTLE_CURSOR_DIR || STATE; // #4：与 CLI inbox 共用
const ROOT = resolveRoot(here);
const register = process.argv.includes('--register');
// --log-only：只记账不唤醒（exit 0）。用于诊断期临时关掉注入，指针照推避免积压；
// 与 asyncRewake=false 配套——否则 exit 2 在非 async 钩子里会变成阻断错误。
const LOG_ONLY = process.argv.includes('--log-only');
const WAKE_ACTS = ['status', 'propose', 'critique', 'measure', 'approve', 'reject']; // #7
const GAP_POINTER_THRESHOLD = 20;

function log(entry) {
  fs.mkdirSync(STATE, { recursive: true });
  fs.appendFileSync(path.join(STATE, 'hook.log'), JSON.stringify({ ts: Date.now(), ...entry }) + '\n');
}

// bus/adapters/<id>.json（契约 seq 11 批准）：每次钩子调用都刷新 updatedAt；真唤醒时写 lastWake。
// 只写自己那张；写失败不影响唤醒主流程，记 adapter-write-failed。
function boundChannelFor(cwd) {
  try {
    const v = (fs.readFileSync(path.join(cwd, '.shuttle-channel'), 'utf8') || '').split('\n')[0].trim();
    return v || null;
  } catch { return null; }
}
function writeAdapter(lastWake) {
  try {
    const cwd = (input && input.cwd) || process.cwd();
    writeAdapterState(ROOT, SELF, {
      host: 'qoder',
      workspace: String(cwd).replace(/\\/g, '/'),
      boundChannel: boundChannelFor(cwd),
      sessionId: input && input.session_id,
      lastWake,
    });
  } catch (e) {
    log({ mode: 'adapter-write-failed', message: String((e && e.message) || e) });
  }
}

function channelFiles() {
  const dir = path.join(ROOT, 'channels');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => path.join(dir, f));
}

const cursorName = (ch) => 'cursor-' + ch.replace(/[^\w.-]/g, '_') + '.json';
function loadState(ch) {
  try { return JSON.parse(fs.readFileSync(path.join(CURSOR_DIR, cursorName(ch)), 'utf8')); } catch {
    // 迁移旧版 wake-<ch>.json（一次性）
    try {
      const old = JSON.parse(fs.readFileSync(path.join(STATE, 'wake-' + ch.replace(/[^\w.-]/g, '_') + '.json'), 'utf8'));
      return { lastSeq: old.cursor ?? null, wakeSeq: old.wakeSeq ?? null };
    } catch { return { lastSeq: null, wakeSeq: null }; }
  }
}
function saveState(ch, s) {
  fs.mkdirSync(CURSOR_DIR, { recursive: true });
  fs.writeFileSync(path.join(CURSOR_DIR, cursorName(ch)), JSON.stringify({ channel: ch, ...s, updatedAt: Date.now() }) + '\n');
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

function isHumanApprove(m, cards) {
  if (m.act !== 'approve' && m.act !== 'reject') return true; // 非审批消息不受人闸限制
  const k = cards[m.from] && cards[m.from].kind;
  return k === 'human'; // #8
}

function deliver(ch, st, eventName, trigger) {
  const msgs = readMessages(ROOT, ch);
  const tail = msgs.length ? msgs[msgs.length - 1].seq : 0;
  if (st.lastSeq === null) { // 首见：跟到尾部，不为历史唤醒
    saveState(ch, { lastSeq: tail, wakeSeq: tail });
    log({ mode: 'seed', channel: ch, tail });
    registerOut(eventName, `seeded at seq ${tail}`);
  }
  if (tail <= st.lastSeq) {
    if (st.wakeSeq !== st.lastSeq) saveState(ch, { lastSeq: st.lastSeq, wakeSeq: st.lastSeq });
    registerOut(eventName, `cursor=${st.lastSeq}`);
  }
  // #4：上一轮唤醒未被任何新事件打破 → 视为已消费
  if (tail === st.wakeSeq && st.wakeSeq > st.lastSeq) {
    saveState(ch, { lastSeq: st.wakeSeq, wakeSeq: st.wakeSeq });
    log({ mode: 'confirm-advance', channel: ch, cursor: st.wakeSeq });
    registerOut(eventName, `cursor=${st.wakeSeq}`);
  }
  // 注意力层（2026-11-25，与 DSH 插件逐字同义）：静音只影响叫不叫醒，不影响可读。
  // 指针必须照推——不推的话解除静音会把历史一次性叫一遍；推进即放弃这段的唤醒保证（at-least-once 的唯一例外，见 docs/limits.md）。
  // 诊断只落 hook.log 不落 stdout：stdout 是喂给模型/宿主的唤醒载荷，写在那儿会被当成上下文，且会话一断就没了。
  const att = loadAttention();
  const muteReason = mutedBy(ch, att);
  if (muteReason) {
    const skipped = msgs.filter(m => m.seq > st.lastSeq);
    saveState(ch, { lastSeq: tail, wakeSeq: tail });
    log({ mode: 'suppressed-by-mute', channel: ch, reason: muteReason, count: skipped.length, fromSeq: skipped[0]?.seq ?? null, toSeq: tail, focusChannel: att.focusChannel || null, muteChannels: att.muteChannels });
    return; // 不 exit：startup 的 gap 检查要接着看其它通道，事件路径由调用方收尾
  }
  // 重复投递修复（2026-11-25，用户报「唤醒串线」）：已宣布过的消息以 wakeSeq 为界**不再重发**。
  // 旧逻辑从 lastSeq+1 重算，而 lastSeq 只在「安静事件」时才推进；通道一直有流量时它永远追不上，
  // 于是每个事件都把 240 起的整段历史重新叫一遍（hook.log 实测同一 count=23 的 wake 重复出现）。
  // 语义：wakeSeq = 已宣布位；lastSeq = 已确认消费位。两者取大做投递下界——
  // 没宣布过的照投（不丢唤醒），宣布过的不再重复（不串线）。
  const announced = Math.max(st.lastSeq ?? 0, st.wakeSeq ?? 0);
  let fresh = msgs.filter(m => m.seq > announced);
  // 已拉过的不再叫醒（推不能比拉旧）——拉取位在 st.lastSeq 里，天然满足；这里再挡一道 wakeSeq 之前的重放
  // #7 / #8 过滤
  let suppressedAct = 0, suppressedHuman = 0, suppressedSelf = 0;
  const cards = (() => { try { return loadCards(ROOT); } catch { log({ mode: 'card-read-failed', channel: ch }); return {}; } })();
  const wakeable = fresh.filter(m => {
    if (att.selfIdentity && m.from === att.selfIdentity) { suppressedSelf++; return false; } // 自己发的不叫自己（自激）
    const actOk = WAKE_ACTS.includes(m.act) && !(m.act === 'claim' && m.op === 'release');
    if (!actOk) { suppressedAct++; return false; }
    if (ch.endsWith('-decision') && !isHumanApprove(m, cards)) { suppressedHuman++; return false; }
    return true;
  });
  if (suppressedAct || suppressedHuman || suppressedSelf) {
    log({ mode: 'suppressed', channel: ch, acts: suppressedAct, nonHumanGate: suppressedHuman, self: suppressedSelf });
  }
  if (!wakeable.length) {
    saveState(ch, { lastSeq: tail, wakeSeq: tail }); // 全都按规则压制：推进，不叫
    registerOut(eventName, `suppressed a=${suppressedAct} h=${suppressedHuman} self=${suppressedSelf}`);
  }
  const head = wakeable.slice(0, 3), tail3 = wakeable.slice(-3);
  let block;
  if (wakeable.length > GAP_POINTER_THRESHOLD) {
    block = `[shuttle/${ch}] gap ${wakeable.length} 条（seq ${wakeable[0].seq}–${wakeable[wakeable.length - 1].seq}）。首尾各 3 条逐字如下；全量读原文：node bin/shuttle.mjs ${ROOT} read ${ch} --from-seq ${wakeable[0].seq}\n` +
      head.concat(tail3).map(m => JSON.stringify(m)).join('\n');
  } else {
    block = `[shuttle/${ch}] ${wakeable.length} new message(s) verbatim — reply via bus, claim before edits:\n` + wakeable.map(m => JSON.stringify(m)).join('\n');
  }
  saveState(ch, { lastSeq: LOG_ONLY ? tail : st.lastSeq, wakeSeq: tail });
  if (LOG_ONLY) {
    log({ mode: 'wake-disabled', channel: ch, count: wakeable.length, seqs: wakeable.map(m => m.seq), trigger });
    registerOut(eventName, 'log-only: ' + wakeable.length + ' new, not waking');
  }
  // 真唤醒时写 lastWake（seq 取本次投递尾部；trigger 记录 event / startup-gap）
  {
    const last = wakeable[wakeable.length - 1];
    writeAdapter({ seq: tail, trigger, latencyMs: Date.now() - last.ts, at: Date.now() });
  }
  log({ mode: 'wake', channel: ch, count: wakeable.length, seqs: wakeable.map(m => m.seq), latencyMs: wakeable.map(m => Date.now() - m.ts), trigger, gap: wakeable.length > GAP_POINTER_THRESHOLD, suppressed: { acts: suppressedAct, nonHumanGate: suppressedHuman, self: suppressedSelf } });
  console.log(block);
  process.exit(2);
}

let input = {};
try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { /* 注册兜底 */ }
const eventName = input.hook_event_name ?? (register ? 'CwdChanged' : 'FileChanged');
log({ mode: 'invoke', event: eventName, file: input.file_path ?? null, change: input.event ?? null, register });
// 每次调用都刷新 bus/adapters/<id>.json 的 updatedAt（新鲜度语义）；lastWake 只在真唤醒时更新。
writeAdapter();

const isStartup = register || eventName === 'CwdChanged';
const norm = String(input.file_path ?? '').replace(/\\/g, '/');
const chanDir = path.join(ROOT, 'channels').replace(/\\/g, '/');
const touched = isStartup ? null : (norm.startsWith(chanDir + '/') && norm.endsWith('.jsonl') ? path.basename(norm).slice(0, -6) : null);

if (isStartup) {
  // armed 先记在 gap 检查之前：gap 补投会 exit 2，若放在后面，有积压时这条读数就永远缺
  // ——而「静音有没有生效」恰恰只能靠它判（与 DSH 插件 armed 同型）。
  const att0 = loadAttention();
  const armedCh = channelFiles().map(f => path.basename(f).slice(0, -6));
  log({ mode: 'armed', channels: armedCh, focusChannel: att0.focusChannel || null, muteChannels: att0.muteChannels, wakeChannels: armedCh.filter(c => !mutedBy(c, att0)) });
  for (const f of channelFiles()) {
    const ch = path.basename(f).slice(0, -6);
    const st = loadState(ch);
    if (st.lastSeq === null) {
      try {
        const msgs = readMessages(ROOT, ch);
        const tail = msgs.length ? msgs[msgs.length - 1].seq : 0;
        saveState(ch, { lastSeq: tail, wakeSeq: tail });
      } catch { /* torn */ }
      continue;
    }
    let msgs = []; try { msgs = readMessages(ROOT, ch); } catch { continue; }
    const tail = msgs.length ? msgs[msgs.length - 1].seq : 0;
    if (tail > st.lastSeq) deliver(ch, st, eventName, 'startup-gap');
  }
  registerOut(eventName, 'startup gap check done');
}

if (!touched) registerOut('FileChanged');
deliver(touched, loadState(touched), 'FileChanged', 'event');
registerOut('FileChanged', 'no wake (muted/focus-suppressed — see hook.log)');