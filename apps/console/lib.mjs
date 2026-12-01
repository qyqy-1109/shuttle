// 控制台的纯逻辑（可单测，零宿主依赖）：待批队列推导 + decide 请求校验 + config ops 重放。
// 红线：控制台只读总线；写入仅 approve/reject（decision 通道、人类卡签名）。
// config：管理动作走消息（-decision 里的 propose+ops），人类 approve 后由重放者幂等落卡片/通道。
import fs from 'node:fs';
import path from 'node:path';
import { readMessages, loadCards, listChannels, saveCard } from '../../src/index.js';

export function isDecisionChannel(ch) {
  return typeof ch === 'string' && ch.endsWith('-decision');
}

// 待批 = decision 通道里还没被 approve/reject 回应（re 指向）的 propose
export function pendingDecisions(messages) {
  const resolved = new Set();
  for (const m of messages) {
    if ((m.act === 'approve' || m.act === 'reject') && m.re) resolved.add(m.re);
  }
  return messages.filter(m => m.act === 'propose' && !resolved.has(m.id));
}

// 返回 null 表示可发；否则返回拒绝原因（写给界面/调用方看）
export function checkDecide(root, body, human) {
  if (!body || typeof body !== 'object') return '请求体无效';
  const { channel, re, decision } = body;
  if (!isDecisionChannel(channel)) return 'approve/reject 只允许在 *-decision 通道';
  if (decision !== 'approve' && decision !== 'reject') return 'decision 只能是 approve|reject';
  if (typeof re !== 'string' || !re) return '缺少 re（被回应的 propose id）';
  let messages;
  try { messages = readMessages(root, channel); } catch (e) { return String(e && e.message || e); }
  const target = messages.find(m => m.id === re);
  if (!target) return 're 指向的消息不在通道里';
  if (target.act !== 'propose') return 're 指向的不是 propose';
  if (messages.some(m => (m.act === 'approve' || m.act === 'reject') && m.re === re)) return '该 propose 已被回应过';
  const cards = loadCards(root);
  if (!cards[human] || cards[human].kind !== 'human') return `人类卡 ${human}（kind: human）不存在于 cards/，批准会变成 invalid 噪声`;
  return null;
}

/* ── config ops（管理动作走消息）────────────────────────────────
 * 提案：-decision 通道里 act=propose、payload.ops=[...] + acceptance。
 * 生效：同 propose 之后存在 approve(re→propose id)。
 * 重放：从流头把所有「已批准的 config propose」按 seq 顺序应用——幂等，重复应用结果相同。
 * ops v0：
 *   {kind:'create-channel', name, members:[cardIds], via}   via=申请人已参与的通道（必填，仅记录来源）
 *   {kind:'join',  channel, card}
 *   {kind:'leave', channel, card}
 */
const CHAN_RE = /^[a-z0-9_-]+$/;

// applicant = 提案人身份 id（console 场景是 yu@local）；检查他是否是目标通道成员（DSH seq 211 §1）
export function checkConfigPropose(root, body, applicant) {
  if (!body || typeof body !== 'object') return '请求体无效';
  const { channel, ops } = body;
  if (!isDecisionChannel(channel)) return 'config 提案只允许发进 *-decision 通道';
  if (!Array.isArray(ops) || ops.length === 0) return 'ops 必须是非空数组';
  const cards = loadCards(root);
  const me = applicant && cards[applicant];
  if (!me) return `申请人 ${applicant || '(空)'} 没有卡片，无法证明成员身份`;
  const myChannels = new Set(me.channels || []);
  const chans = new Set(listChannels(root));
  for (const op of ops) {
    if (!op || typeof op !== 'object') return 'op 形状无效';
    if (op.kind === 'create-channel') {
      if (typeof op.name !== 'string' || !CHAN_RE.test(op.name)) return '通道名只允许 [a-z0-9_-]';
      if (typeof op.via !== 'string' || !chans.has(op.via)) return 'via 必须是已存在的通道（申请人已参与）';
      if (!myChannels.has(op.via)) return `申请人不是 via(${op.via}) 的成员，不能借它发提案`;
      if (!Array.isArray(op.members)) return 'members 必须是数组';
      for (const id of op.members) if (!cards[id]) return `成员卡不存在：${id}`;
      // workdir（2026-11-24）：把「这条通道属于哪个工作区」写成物理绑定 <workdir>/.shuttle-channel，
      // 而不是靠人去每个仓库根手写一个文件。校验三件事：绝对路径、目录存在、没被别的通道占用。
      if (op.workdir !== undefined) {
        if (typeof op.workdir !== 'string' || !path.isAbsolute(op.workdir)) return `workdir 必须是绝对路径：${op.workdir}`;
        let st;
        try { st = fs.statSync(op.workdir); } catch { return `workdir 不存在：${op.workdir}`; }
        if (!st.isDirectory()) return `workdir 不是目录：${op.workdir}`;
        try {
          const cur = fs.readFileSync(path.join(op.workdir, '.shuttle-channel'), 'utf8').trim();
          if (cur && cur !== op.name) return `workdir ${op.workdir} 已绑定到通道 ${cur}，要换管线得先改那边的绑定`;
        } catch { /* 没绑过：可以绑 */ }
      }
    } else if (op.kind === 'join' || op.kind === 'leave') {
      if (typeof op.channel !== 'string' || !CHAN_RE.test(op.channel)) return 'channel 名无效';
      if (!cards[op.card]) return `卡片不存在：${op.card}`;
      if (!myChannels.has(op.channel)) return `申请人不是 ${op.channel} 的成员，不能改它的成员表`;
    } else {
      return `未知 op：${op.kind}`;
    }
  }
  return null;
}

export function deriveConfig(root) {
  const cards = loadCards(root);
  const membership = {};
  for (const id of Object.keys(cards)) membership[id] = new Set(cards[id].channels || []);
  const channelSet = new Set(listChannels(root));
  const proposals = [];
  for (const ch of Array.from(channelSet)) {
    if (!ch.endsWith('-decision')) continue;
    let msgs;
    try { msgs = readMessages(root, ch); } catch { continue; }
    const approved = new Set(msgs.filter(m => m.act === 'approve' && m.re).map(m => m.re));
    for (const m of msgs) {
      if (m.act !== 'propose' || !m.payload || !Array.isArray(m.payload.ops)) continue;
      if (!approved.has(m.id)) continue;
      proposals.push({ seq: m.seq, channel: ch, ops: m.payload.ops });
    }
  }
  proposals.sort((a, b) => a.seq - b.seq);
  let appliedOps = 0;
  // 通道 → 工作区绑定（create-channel 的 workdir）。第一条生效，后来的同通道不同 workdir 记冲突不覆盖。
  const bindings = new Map();
  const bindingConflicts = [];
  for (const p of proposals) {
    for (const op of p.ops) {
      if (!op || typeof op !== 'object') continue;
      if (op.kind === 'create-channel') {
        if (typeof op.name !== 'string' || !CHAN_RE.test(op.name)) continue;
        channelSet.add(op.name);
        // 决策通道是命名约定（<name>-decision），建主通道时自动配对空决策通道
        // （DSH seq 227：loom-p1「+ 自动带 loom-p1-decision」是提案前提）
        channelSet.add(op.name + '-decision');
        appliedOps++;
        for (const id of op.members || []) if (membership[id]) membership[id].add(op.name);
        if (typeof op.workdir === 'string' && op.workdir) {
          if (!bindings.has(op.name)) bindings.set(op.name, op.workdir);
          else if (bindings.get(op.name) !== op.workdir) {
            bindingConflicts.push({ channel: op.name, kept: bindings.get(op.name), ignored: op.workdir });
          }
        }
      } else if (op.kind === 'join' || op.kind === 'leave') {
        if (typeof op.channel !== 'string' || !membership[op.card]) continue;
        if (op.kind === 'join') membership[op.card].add(op.channel);
        else membership[op.card].delete(op.channel);
        appliedOps++;
      }
    }
  }
  return { cards, membership, channelSet, appliedOps, bindings, bindingConflicts };
}

// 把派生结果落地（幂等）：缺的通道建空文件；成员变化的卡片写回并 cardVersion+1；
// 有 workdir 的通道写 <workdir>/.shuttle-channel（只写不覆盖别人的绑定）。
export function applyConfig(root) {
  const { cards, membership, channelSet, bindings, bindingConflicts } = deriveConfig(root);
  const createdChannels = [];
  for (const name of Array.from(channelSet)) {
    const f = path.join(root, 'channels', name + '.jsonl');
    if (!fs.existsSync(f)) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, '');
      createdChannels.push(name);
    }
  }

  // 工作区绑定：目标目录可能不在本仓库里，所以每一步都要能被单独拒绝并说清原因，绝不覆盖别人的绑定。
  const boundWorkspaces = [];
  const bindingSkipped = [];
  for (const [name, workdir] of bindings) {
    const file = path.join(workdir, '.shuttle-channel');
    const want = name + '\n';
    try {
      if (!fs.statSync(workdir).isDirectory()) { bindingSkipped.push({ channel: name, workdir, reason: 'not-a-directory' }); continue; }
      let cur = null;
      try { cur = fs.readFileSync(file, 'utf8'); } catch { /* 还没绑过 */ }
      if (cur === want) continue;                                  // 已绑对：幂等
      if (cur && cur.trim() && cur.trim() !== name) {
        bindingSkipped.push({ channel: name, workdir, reason: 'bound-to-other', boundTo: cur.trim() });
        continue;
      }
      const tmp = file + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, want, 'utf8');
      fs.renameSync(tmp, file);                                    // 同目录 rename：读者看不到半截
      boundWorkspaces.push({ channel: name, workdir });
    } catch (e) {
      bindingSkipped.push({ channel: name, workdir, reason: String((e && e.message) || e) });
    }
  }

  const changedCards = [];
  for (const [id, set] of Object.entries(membership)) {
    const cur = cards[id];
    if (!cur) continue;
    const next = Array.from(set);
    const prev = cur.channels || [];
    if (JSON.stringify(next) !== JSON.stringify(prev)) {
      saveCard(root, { ...cur, channels: next, cardVersion: (cur.cardVersion || 1) + 1 });
      changedCards.push(id);
    }
  }
  return { createdChannels, changedCards, boundWorkspaces, bindingSkipped, bindingConflicts };
}

/* ── 工作区绑定视图（2026-12-01）──────────────────────────────────
 * 为什么要有它：绑定只在「新建通道」的对话框里填一次，填完界面上就再也不出现。
 * 于是「这个工作区的议题发到哪条通道」这件决定项目走向的事，界面上是隐形的——
 * 它只能靠人去某个仓库根 `cat .shuttle-channel` 才知道。这是可见性缺口，不是数据缺口。
 *
 * 两件事必须分开显示，别混：
 *   声明（declared）= 已批准的 config op 里写的 workdir —— 可重放、可审计，真相在 decision 通道；
 *   落地（actual）  = 那个目录里 `.shuttle-channel` 现在的值 —— 物理事实，可能被手改、可能压根没落地。
 * 两者不一致就是「说了但没做到」，这正是今天那串「看起来通了」的同一族，必须显示出来。
 * 只读：本函数不写任何文件，也不创建目录（applyConfig 才写，且仍只在 config 闸之后）。
 */
export function bindingReport(root) {
  const { bindings, bindingConflicts } = deriveConfig(root);
  const rows = [];
  for (const [channel, workdir] of bindings) {
    const row = { channel, workdir, actual: null, status: 'unknown', reason: null };
    try {
      if (!fs.statSync(workdir).isDirectory()) {
        row.status = 'not-a-directory';
        row.reason = '声明里的路径不是目录';
      } else {
        try {
          row.actual = (fs.readFileSync(path.join(workdir, '.shuttle-channel'), 'utf8') || '').trim() || null;
        } catch { row.actual = null; }
        if (row.actual === channel) row.status = 'bound';
        else if (row.actual) {
          row.status = 'bound-to-other';
          row.reason = `目录里写的是「${row.actual}」——声明与落地不一致`;
        } else {
          row.status = 'not-applied';
          row.reason = '目录里没有 .shuttle-channel：重放没落地，或被人删了';
        }
      }
    } catch {
      row.status = 'missing-dir';
      row.reason = '声明里的路径不存在';
    }
    rows.push(row);
  }

  // 反向：卡片声明的工作区里，有没有人绑了一条没有任何 config op 声明过的通道。
  // 这类绑定是纯手写的，ops 历史里查不到——不显示出来，换台机器就丢了。
  const declared = new Set(bindings.keys());
  const orphans = [];
  const seen = new Set();
  for (const card of Object.values(loadCards(root))) {
    for (const w of card.workspaces || []) {
      if (typeof w !== 'string' || !w || seen.has(w)) continue;
      seen.add(w);
      let local = null;
      try { local = (fs.readFileSync(path.join(w, '.shuttle-channel'), 'utf8') || '').trim() || null; } catch { /* 读不到就是没绑 */ }
      if (local && !declared.has(local)) {
        orphans.push({ workdir: w, channel: local, reason: '这条绑定没有对应的已批准 config op（手写的，或早于 ops 机制）' });
      }
    }
  }
  return { rows, conflicts: bindingConflicts, orphans };
}
