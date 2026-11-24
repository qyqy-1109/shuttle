import fs from 'node:fs';
import path from 'node:path';
import { canonical } from './canonical.js';
import { ValidationError } from './message.js';

export function saveCard(root, card) {
  if (!card || typeof card.id !== 'string' || !card.id || /[\\/]/.test(card.id)) {
    throw new ValidationError('card.id required, no path separators');
  }
  if (typeof card.name !== 'string' || typeof card.host !== 'string') {
    throw new ValidationError('card.name and card.host required');
  }
  const kind = card.kind ?? 'agent';
  if (kind !== 'agent' && kind !== 'human') throw new ValidationError(`unknown kind: ${kind}`);
  const full = { ...card, kind, cardVersion: card.cardVersion ?? 1 };
  const dir = path.join(root, 'cards');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, card.id + '.json');

  // 原子写：同目录临时文件 → rename。
  // 卡片是身份来源（审计的 kind 检查、人闸判定都读它），写到一半崩溃 = 身份卡损坏，
  // 而读到半截 JSON 的那一侧会把整段审计判成「没有这张卡」。rename 在同目录内是原子替换，
  // 现有读者要么看到旧内容、要么看到新内容，不会看到半截。
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, canonical(full) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 清理失败不掩盖真错误 */ }
    throw e;
  }

  // 顺手清掉同一张卡上次崩溃留下的临时文件（只动自己的前缀，不猜别人的）
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f.startsWith(card.id + '.json.tmp-') && path.join(dir, f) !== tmp) {
        try { fs.unlinkSync(path.join(dir, f)); } catch { /* 被占用就算了 */ }
      }
    }
  } catch { /* 清理是尽力而为 */ }

  return full;
}

export function loadCards(root) {
  const dir = path.join(root, 'cards');
  if (!fs.existsSync(dir)) return {};
  const out = {};
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const card = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    out[card.id] = card;
  }
  return out;
}