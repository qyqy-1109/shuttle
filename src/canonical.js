import { createHash } from 'node:crypto';

export const GENESIS_HASH = 'sha256:' + '0'.repeat(64);

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = sortKeys(value[k]);
    return out;
  }
  return value;
}

export function canonical(value) {
  return JSON.stringify(sortKeys(value));
}

export function hashLine(msg) {
  return 'sha256:' + createHash('sha256').update(canonical(msg)).digest('hex');
}