import fs from 'node:fs';
import path from 'node:path';
import { canonical } from './canonical.js';
import { readMessages, channelPath } from './channel.js';

function norm(p) {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

export function pathsOverlap(a, b) {
  const x = norm(a);
  const y = norm(b);
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/');
}

export function activeClaims(msgs, now) {
  const map = new Map();
  for (const m of msgs) {
    if (m.act !== 'claim') continue;
    if (m.op === 'release') {
      map.delete(m.re);
      continue;
    }
    for (const [id, c] of map) {
      if (c.from === m.from && m.payload.paths.some(p => c.payload.paths.some(q => pathsOverlap(p, q)))) {
        map.delete(id);
      }
    }
    if (m.ts + m.payload.leaseMs > now) map.set(m.id, m);
  }
  return [...map.values()];
}

export function claimConflict(msgs, input, now) {
  for (const c of activeClaims(msgs, now)) {
    if (c.from === input.from) continue;
    if (input.payload.paths.some(p => c.payload.paths.some(q => pathsOverlap(p, q)))) return c;
  }
  return null;
}

export function rebuildClaims(root, channel) {
  const msgs = readMessages(root, channel);
  const active = activeClaims(msgs, Date.now());
  const dir = channelPath(root, channel).replace(/\.jsonl$/, '.claims');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const c of active) {
    fs.writeFileSync(path.join(dir, c.id + '.json'), canonical(c) + '\n');
  }
  return active;
}