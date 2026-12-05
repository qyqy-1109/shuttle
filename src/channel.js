import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonical, hashLine, GENESIS_HASH } from './canonical.js';
import { withLock } from './lock.js';
import { validateMessageShape, ValidationError } from './message.js';
import { claimConflict } from './claims.js';

export const MAX_LINE_BYTES = 64 * 1024;
export const CHANNEL_NAME_RE = /^[a-z0-9_-]+$/;

export class ClaimConflictError extends Error {
  constructor(conflict) {
    super(`claim conflict with ${conflict.id} (from ${conflict.from})`);
    this.name = 'ClaimConflictError';
    this.conflict = conflict;
  }
}

export class LineTooLargeError extends Error {
  constructor(bytes) {
    super(`line ${bytes} bytes exceeds ${MAX_LINE_BYTES}; use artifact reference + content hash`);
    this.name = 'LineTooLargeError';
    this.bytes = bytes;
  }
}

export function channelPath(root, channel) {
  if (typeof channel !== 'string' || !CHANNEL_NAME_RE.test(channel)) {
    throw new ValidationError(`invalid channel name "${channel}": only [a-z0-9_-] allowed`);
  }
  return path.join(root, 'channels', channel + '.jsonl');
}

export function readMessages(root, channel, { fromSeq = 1 } = {}) {
  const file = channelPath(root, channel);
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  const out = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === '') continue;
    let msg;
    try {
      msg = JSON.parse(lines[i]);
    } catch {
      throw new SyntaxError(`torn or invalid JSON at ${file} line ${i + 1}`);
    }
    if (msg.seq >= fromSeq) out.push(msg);
  }
  return out;
}

function buildMessage(input, last, channel) {
  const msg = {
    id: randomUUID(),
    seq: last ? last.seq + 1 : 1,
    prevHash: last ? hashLine(last) : GENESIS_HASH,
    ts: Date.now(),
    channel,
    from: input.from,
    act: input.act,
    requiresHuman: input.requiresHuman ?? false,
    payload: input.payload,
    evidence: input.evidence ?? [],
  };
  if (input.op !== undefined) msg.op = input.op;
  if (input.re !== undefined) msg.re = input.re;
  return msg;
}

function appendLine(file, msg) {
  const line = canonical(msg) + '\n';
  const bytes = Buffer.byteLength(line);
  if (bytes > MAX_LINE_BYTES) throw new LineTooLargeError(bytes);
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, line);
  } finally {
    fs.closeSync(fd);
  }
}

export function send(root, channel, input, { lock } = {}) {
  validateMessageShape(input);
  const file = channelPath(root, channel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withLock(file + '.lock', () => {
    const msgs = readMessages(root, channel);
    const last = msgs[msgs.length - 1];
    if (input.act === 'claim' && input.op !== 'release') {
      const conflict = claimConflict(msgs, input, Date.now());
      if (conflict) {
        appendLine(file, buildMessage({
          from: input.from,
          act: 'status',
          payload: {
            text: `claim rejected: ${input.from} paths [${input.payload.paths.join(', ')}] overlap active claim ${conflict.id} (from ${conflict.from})`,
            artifacts: [],
            conflict: { rejected: input.payload, active: conflict.id, activeFrom: conflict.from },
          },
        }, last, channel));
        throw new ClaimConflictError(conflict);
      }
    }
    const msg = buildMessage(input, last, channel);
    appendLine(file, msg);
    return msg;
  }, lock);
}