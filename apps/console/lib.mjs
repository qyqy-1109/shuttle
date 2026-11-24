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
      } else if (op.kind === 'join' || op.kind === 'leave') {
        if (typeof op.channel !== 'string' || !membership[op.card]) continue;
        if (op.kind === 'join') membership[op.card].add(op.channel);
        else membership[op.card].delete(op.channel);
        appliedOps++;
      }
    }
  }
  return { cards, membership, channelSet, appliedOps };
}

// 把派生结果落地（幂等）：缺的通道建空文件；成员变化的卡片写回并 cardVersion+1
export function applyConfig(root) {
  const { cards, membership, channelSet } = deriveConfig(root);
  const createdChannels = [];
  for (const name of Array.from(channelSet)) {
    const f = path.join(root, 'channels', name + '.jsonl');
    if (!fs.existsSync(f)) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, '');
      createdChannels.push(name);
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
  return { createdChannels, changedCards };
}