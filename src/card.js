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
  fs.writeFileSync(path.join(dir, card.id + '.json'), canonical(full) + '\n');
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