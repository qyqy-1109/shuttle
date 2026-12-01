import fs from 'node:fs';
import path from 'node:path';

export { canonical, hashLine, GENESIS_HASH } from './canonical.js';
export { withLock, LockTimeoutError } from './lock.js';
export { ACTS, OPS, ValidationError, validateMessageShape } from './message.js';
export { send, readMessages, channelPath, MAX_LINE_BYTES, ClaimConflictError, LineTooLargeError } from './channel.js';
export { activeClaims, claimConflict, pathsOverlap, rebuildClaims } from './claims.js';
export { validate } from './audit.js';
export { saveCard, loadCards } from './card.js';

export function ensureRoot(root) {
  // adapters/ 是派生状态目录（契约 2026-12-01）：可整目录删、丢了能重建，不进哈希链。
  for (const d of ['cards', 'channels', 'archive', 'adapters']) {
    fs.mkdirSync(path.join(root, d), { recursive: true });
  }
  return root;
}

export function listChannels(root) {
  const dir = path.join(root, 'channels');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => f.slice(0, -6)).sort();
}