#!/usr/bin/env node
// Qoder 宿主适配器：FileChanged / CwdChanged 钩子处理。
// 唤醒路径：配置 asyncRewake，脚本 exit 2 → CLI 用 stdout 构建 system reminder 唤醒模型。
// 注册路径：exit 0 + hookSpecificOutput.watchPaths（FileChanged 只盯注册过的文件）。
// 消息逐字输出（D3）：确定性抽取，零模型、零转述；唤醒行只是运载，真相在通道文件里。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRoot } from '../dsh/root.js';
import { readMessages } from '../../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const STATE = path.join(here, '.state');
const ROOT = resolveRoot(here);
const register = process.argv.includes('--register');

function log(entry) {
  fs.mkdirSync(STATE, { recursive: true });
  fs.appendFileSync(path.join(STATE, 'hook.log'), JSON.stringify({ ts: Date.now(), ...entry }) + '\n');
}

function channelFiles() {
  const dir = path.join(ROOT, 'channels');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => path.join(dir, f));
}

const cursorFile = (ch) => path.join(STATE, 'cursor-' + ch.replace(/[^\w.-]/g, '_') + '.json');
function loadCursor(ch) {
  try { return JSON.parse(fs.readFileSync(cursorFile(ch), 'utf8')).lastSeq ?? 0; } catch { return 0; }
}
function saveCursor(ch, seq) {
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(cursorFile(ch), JSON.stringify({ channel: ch, lastSeq: seq, updatedAt: Date.now() }) + '\n');
}

function registerOut(eventName) {
  const files = channelFiles();
  log({ mode: 'register', event: eventName, registered: files.length });
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: eventName,
      watchPaths: files,
      additionalContext: `shuttle watcher: registered ${files.length} channel file(s) under ${ROOT}`,
    },
  }));
  process.exit(0);
}

let input = {};
try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { /* 无 stdin 时按注册模式兜底 */ }
const eventName = input.hook_event_name ?? (register ? 'CwdChanged' : 'FileChanged');
log({ mode: 'invoke', event: eventName, file: input.file_path ?? null, change: input.event ?? null, register });

if (register || eventName === 'CwdChanged') registerOut(eventName);

const norm = String(input.file_path ?? '').replace(/\\/g, '/');
const chanDir = path.join(ROOT, 'channels').replace(/\\/g, '/');
if (!norm.startsWith(chanDir + '/') || !norm.endsWith('.jsonl')) registerOut('FileChanged');

const ch = path.basename(norm).slice(0, -6);
let msgs;
try {
  msgs = readMessages(ROOT, ch, { fromSeq: loadCursor(ch) + 1 });
} catch (e) {
  log({ mode: 'error', channel: ch, error: String(e) });
  registerOut('FileChanged');
}
if (msgs.length === 0) registerOut('FileChanged');

saveCursor(ch, msgs[msgs.length - 1].seq);
log({ mode: 'wake', channel: ch, count: msgs.length, seqs: msgs.map(m => m.seq), latencyMs: msgs.map(m => Date.now() - m.ts) });
// 逐字消息块 + exit 2 → asyncRewake 唤醒。游标已推进（at-most-once）；漏唤醒的恢复路径是 inbox 读。
console.log(`[shuttle/${ch}] ${msgs.length} new message(s) verbatim — reply via bus, claim before edits:\n` + msgs.map(m => JSON.stringify(m)).join('\n'));
process.exit(2);