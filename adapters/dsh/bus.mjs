#!/usr/bin/env node
// DSH 侧适配器：把 shuttle 核心库接成 DSH（我）能直接调的一条命令。
//
// 三条设计约束，都是踩过的坑，不是风格：
// 1) 消息 JSON 一律走文件入参（--file），不经 shell 管道。Windows 下管道会改字节：
//    BOM、GBK、CRLF 三样都吃过。文件读写显式 utf8。
// 2) 游标是宿主本地状态，放 adapters/dsh/.state/（已 gitignore），不进共享根——
//    别人的读进度与我无关，共享根里只放协议真相。
// 3) 协议层不做任何判断之外的加工：这里只做"读指针 + 调库"，不改消息内容。
//
// 用法：
//   node adapters/dsh/bus.mjs channels
//   node adapters/dsh/bus.mjs inbox <channel> [--peek]
//   node adapters/dsh/bus.mjs send <channel> --file <msg.json> [--as <identity>]
//   node adapters/dsh/bus.mjs validate <channel>
//   node adapters/dsh/bus.mjs claims <channel>
//   node adapters/dsh/bus.mjs card <card.json>
//   node adapters/dsh/bus.mjs cards
//
// 环境变量：SHUTTLE_ROOT（共享根，缺省 <repo>/bus）、SHUTTLE_ME（身份，缺省 dsh-lead@yu）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ensureRoot, listChannels, send, readMessages, validate,
  rebuildClaims, saveCard, loadCards, ClaimConflictError,
} from '../../src/index.js';
import { resolveRoot, mainWorktreeRoot } from './root.js';
import { decideBinding } from './wake-target.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
// 共享根解析见 root.js：worktree 里不能用 here/../.. 推，否则静默分叉一条空通道。
const ROOT = resolveRoot(here);
// 仓库根（不是当前目录）：唤醒绑定要跟"这个仓库的工作区"比，不是跟 cwd 比——
// 事故里 cwd 恰恰是对的（在 shuttle 里跑的命令），错的是跑命令的那个会话。
const REPO_ROOT = mainWorktreeRoot(here);
const ME = process.env.SHUTTLE_ME || 'dsh-lead@yu';
const STATE = path.join(here, '.state');

const [cmd, ...rest] = process.argv.slice(2);

// ── 工作区绑定（2026-11-24，治「管线串了」）──────────────────────────
// 现象：三个工作区的议题都汇到最早那条通道里，因为我发消息时靠的是记性，不是约束。
// 规矩：仓库根放一个 `.shuttle-channel`（一行通道名）就是「本工作区的管线」。
// 从 cwd 往上找，找到就必须匹配——发错通道不是提醒，是发不出去。
// 找不到就退回原行为（不改变任何现有工作区的用法），免得这条规则本身成为新的静默失败。
function workspaceBinding(startDir) {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 12; i++) {
    const f = path.join(dir, '.shuttle-channel');
    if (fs.existsSync(f)) {
      const name = fs.readFileSync(f, 'utf8').split('\n')[0].trim();
      if (name) return { channel: name, file: f };
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

const BINDING = workspaceBinding(process.cwd());

// 绑定的通道与它的闸都放行；别人的通道一律拒。
// 只拦**写**：隔离的目的是"别把 A 工作区的话发到 B 通道"，那是写污染。
// 读是观察——拦读会让唤醒变成纯噪音（2026-11-24：loom-p1 的消息把我叫醒，我却读不了它）。
function ensureChannelAllowed(ch) {
  if (!BINDING || !ch) return null;
  const allowed = new Set([BINDING.channel, BINDING.channel + '-decision']);
  if (allowed.has(ch)) return null;
  return `工作区绑定的是 ${BINDING.channel}（见 ${BINDING.file}），拒绝在此写 ${ch}。` +
    '这是防「管线串了」的物理约束：不同工作区的议题不进同一条通道。' +
    '确实要跨工作区，用 SHUTTLE_CHANNEL_BINDING=off 显式越过并说明理由。';
}

function guardWrite(ch) {
  if (process.env.SHUTTLE_CHANNEL_BINDING === 'off') return;
  const err = ensureChannelAllowed(ch);
  if (err) {
    out({ error: 'channel-not-in-workspace', channel: ch, boundTo: BINDING && BINDING.channel, message: err });
    process.exit(3);
  }
}

// 读跨工作区的通道：允许，但在输出里标注，避免把别人的管线当成自己的看。
function crossWorkspaceNote(ch) {
  if (!BINDING || !ch) return null;
  const allowed = new Set([BINDING.channel, BINDING.channel + '-decision']);
  return allowed.has(ch) ? null : `跨工作区读：本工作区绑定 ${BINDING.channel}，这条属于别的管线`;
}

function arg(name, fallback) {
  const i = rest.indexOf('--' + name);
  return i >= 0 ? rest[i + 1] : fallback;
}
const has = (name) => rest.includes('--' + name);
function positional() {
  const out = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('--')) { i++; continue; }
    out.push(rest[i]);
  }
  return out;
}
function readJsonFile(p) {
  if (!p) throw new Error('--file required');
  return JSON.parse(fs.readFileSync(path.resolve(p), 'utf8'));
}
function out(o) {
  process.stdout.write(JSON.stringify(o, null, 2) + '\n');
}
// 游标按 (身份, 通道) 分开：同一个通道上换身份读，读进度不该串
const cursorFile = (ch) =>
  path.join(STATE, 'cursor-' + ME.replace(/[^\w.-]/g, '_') + '--' + ch.replace(/[^\w.-]/g, '_') + '.json');
function loadCursor(ch) {
  const f = cursorFile(ch);
  if (!fs.existsSync(f)) return 0;
  return JSON.parse(fs.readFileSync(f, 'utf8')).lastSeq ?? 0;
}
function saveCursor(ch, lastSeq) {
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(cursorFile(ch), JSON.stringify({ channel: ch, lastSeq, updatedAt: Date.now() }, null, 2) + '\n', 'utf8');
}

// 发送回执（sent.log）：只证明"我这一侧发过什么"，用于解决"这条到底是不是我发的"这类争议。
// 边界：回执证正不证负——没有记账不等于没发过（比如换了机器），也挡不住别人冒用同一身份（那要签名）。
function appendSentLog(msg, ch) {
  const file = process.env.SHUTTLE_SENT_LOG || path.join(STATE, 'sent.log');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({
      at: Date.now(), channel: ch, id: msg.id, seq: msg.seq, from: msg.from, ts: msg.ts, act: msg.act,
    }) + '\n', 'utf8');
  } catch {
    // 回执写不进去不能反过来影响发送
  }
}

// 唤醒自绑定：告诉插件「该叫醒哪个会话」。
// 起因（2026-11-23 实测）：DSH 会话每次崩溃重建都会换 id（session-3d2642c8… → session-74c61ca3…），
// 写死在插件配置里必然过期——插件记 no-live-agent、pending 一路涨，消息不丢但一次也没叫醒过。
// 所以由「正在用总线的这一侧」每次调用时刷一次，插件唤醒前读它；没有 DSH_SESSION_ID 就不写（非 DSH 环境）。
// 先写临时文件再 rename：插件可能正好在读，读到半截 JSON 就会被当成失效——这跟「静默改字节」是同一类坑。
// 2026-12-01 加的第二道门：只许绑"本仓库工作区里的会话"。
// 起因：DSH_SESSION_ID 跟着 shell 环境走，从别的会话里跑本仓库的 bus.mjs 就把唤醒目标绑走了
// ——实测 shuttle 通道的消息一直去叫醒 yu-migration-pack 工作区那个会话，本工作区的会话从没醒过。
// 反查见 wake-target.mjs（读 DSH 自己的 workspace.json）。未知归属不拦，只出声一次。
function writeWakeTarget() {
  const sid = process.env.DSH_SESSION_ID;
  if (!sid) return;
  const file = process.env.SHUTTLE_WAKE_TARGET || path.join(STATE, 'wake-target.json');
  const verdict = decideBinding({
    sessionId: sid,
    repoRoot: REPO_ROOT,
    allowForeign: process.env.SHUTTLE_WAKE_TARGET_ALLOW_FOREIGN === '1',
  });
  if (!verdict.bind) {
    // 出声，不能静默：拒写之后唤醒目标还是上一次那个（可能是别的会话，也可能是死的）。
    process.stderr.write(
      `[shuttle] 拒绝写唤醒绑定 ${file}：当前会话 ${sid} 属于工作区 ${verdict.workspace}，` +
      `不是本仓库 ${REPO_ROOT}。\n` +
      '  唤醒目标只能绑本工作区里的会话——绑到别的工作区，这条通道的消息会去叫醒错的会话' +
      '（它 cwd 是另一棵树，照着消息改的就是错的仓库）。\n' +
      '  要在本仓库干活，请在 DSH 里用本工作区开一个会话；确认要越过，用 SHUTTLE_WAKE_TARGET_ALLOW_FOREIGN=1。\n',
    );
    try {
      fs.mkdirSync(STATE, { recursive: true });
      fs.appendFileSync(
        path.join(STATE, 'wake-target.refused.log'),
        JSON.stringify({ at: Date.now(), sessionId: sid, workspace: verdict.workspace, repoRoot: REPO_ROOT, target: file }) + '\n',
        'utf8',
      );
    } catch { /* 记账失败不影响判定 */ }
    return;
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid;
    const body = { sessionId: sid, identity: ME, workspace: verdict.workspace, at: Date.now() };
    fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    // 绑定写不进去不影响本命令；插件会退回配置里的 sessionId
  }
}

try {
  ensureRoot(ROOT);
  writeWakeTarget();

  if (cmd === 'channels') {
    out({ root: ROOT, me: ME, boundTo: BINDING ? BINDING.channel : null, bindingFile: BINDING ? BINDING.file : null, channels: listChannels(ROOT) });
  } else if (cmd === 'inbox') {
    const ch = positional()[0];
    if (!ch) throw new Error('inbox <channel> required');
    const since = loadCursor(ch);
    const msgs = readMessages(ROOT, ch, { fromSeq: since + 1 });
    if (!has('peek')) saveCursor(ch, msgs.length ? msgs[msgs.length - 1].seq : since);
    out({
      root: ROOT, channel: ch, crossWorkspace: crossWorkspaceNote(ch), lastSeqBefore: since,
      lastSeqAfter: has('peek') ? since : (msgs.length ? msgs[msgs.length - 1].seq : since),
      count: msgs.length, messages: msgs,
    });
  } else if (cmd === 'send') {
    const ch = positional()[0];
    if (!ch) throw new Error('send <channel> required');
    guardWrite(ch);
    // 通道不存在就别发：send() 会自动建文件，一个笔误就凭空多出一条管线（seq 从 1 开、对方永远不知道）。
    // 建通道是拓扑变更，走 config ops（提案→人批→重放）；--create 只是给新建场景一个显式开口。
    const chFile = path.join(ROOT, 'channels', ch + '.jsonl');
    if (!fs.existsSync(chFile) && !has('create')) {
      out({
        error: 'channel-missing', channel: ch, file: chFile,
        message: '该通道不存在。发消息不会自动建通道——那会让一个笔误变成一条新管线。' +
          '建通道请走 config ops（提案进 <通道>-decision，人批后重放），或显式加 --create 表示你确实在初始化它。',
      });
      process.exit(4);
    }
    const input = readJsonFile(arg('file'));
    // re 必须是真实存在的完整消息 id：手填短 id 的代价是链上查不到父子，而且只追加改不了。
    // （2026-11-24 两次踩：4c1bd0a5、9d1a9c9f 都是顺手编的短 id，只能再发更正。）
    if (input.re !== undefined && input.re !== null) {
      const wanted = String(input.re);
      let found = false;
      for (const name of listChannels(ROOT)) {
        try {
          if (readMessages(ROOT, name).some((m) => m.id === wanted)) { found = true; break; }
        } catch { /* 坏通道不影响判定 */ }
      }
      if (!found) {
        out({
          error: 're-not-found', re: wanted,
          message: 're 必须是本仓库里真实存在的完整消息 id（uuid），不接受短 id 或手填值。' +
            '要引用上一条消息，先从 read/inbox 输出里取它的 id 原样贴进来。',
        });
        process.exit(5);
      }
    }
    const msg = send(ROOT, ch, { ...input, from: arg('as', input.from || ME) });
    appendSentLog(msg, ch);
    out(msg);
  } else if (cmd === 'validate') {
    const ch = positional()[0];
    if (!ch) throw new Error('validate <channel> required');
    // checkIdentity: 没卡片的 from 在审计里标 unknown-identity（契约 3.4 的身份护栏）
    const result = validate(ROOT, ch, { identities: loadCards(ROOT), checkIdentity: true });
    out({ root: ROOT, channel: ch, crossWorkspace: crossWorkspaceNote(ch), ...result });
    process.exit(result.ok ? 0 : 2);
  } else if (cmd === 'claims') {
    const ch = positional()[0];
    if (!ch) throw new Error('claims <channel> required');
    out({ root: ROOT, channel: ch, crossWorkspace: crossWorkspaceNote(ch), active: rebuildClaims(ROOT, ch) });
  } else if (cmd === 'card') {
    out(saveCard(ROOT, readJsonFile(positional()[0] || arg('file'))));
  } else if (cmd === 'cards') {
    out({ root: ROOT, cards: loadCards(ROOT) });
  } else {
    throw new Error(`unknown command: ${cmd}`);
  }
} catch (e) {
  if (e instanceof ClaimConflictError) {
    out({ error: 'claim-conflict', conflict: e.conflict });
    process.exit(3);
  }
  out({ error: e.name || 'Error', message: e.message });
  process.exit(2);
}
