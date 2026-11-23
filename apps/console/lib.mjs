// 控制台的纯逻辑（可单测，零宿主依赖）：待批队列推导 + decide 请求校验。
// 红线：控制台只读总线，写入仅 approve/reject（decision 通道、人类卡签名）。
import { readMessages, loadCards } from '../../src/index.js';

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