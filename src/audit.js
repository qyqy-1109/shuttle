import fs from 'node:fs';
import { hashLine, GENESIS_HASH } from './canonical.js';
import { channelPath } from './channel.js';

export function validate(root, channel, { identities = {} } = {}) {
  const file = channelPath(root, channel);
  if (!fs.existsSync(file)) return { ok: true, count: 0, brokenAt: null, marks: [] };
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const marks = [];
  let prev = null;
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === '') continue;
    let msg;
    try {
      msg = JSON.parse(lines[i]);
    } catch {
      return { ok: false, count, brokenAt: { line: i + 1, reason: 'torn-json' }, marks };
    }
    const expectedSeq = prev ? prev.seq + 1 : 1;
    const expectedHash = prev ? hashLine(prev) : GENESIS_HASH;
    if (msg.seq !== expectedSeq || msg.prevHash !== expectedHash) {
      return { ok: false, count, brokenAt: { line: i + 1, seq: msg.seq, reason: 'chain-break' }, marks };
    }
    count++;
    const reasons = [];
    if (msg.act === 'critique' && (!msg.evidence || msg.evidence.length === 0)) {
      reasons.push('critique-no-evidence');
    }
    const measures = (msg.evidence ?? []).filter(e => e.kind === 'measure');
    if (msg.act === 'measure' && measures.length === 0) reasons.push('measure-no-evidence');
    if (measures.some(e => !e.repro || !e.repro.cmd)) reasons.push('measure-no-repro');
    if (reasons.length) marks.push({ seq: msg.seq, id: msg.id, mark: 'opinion', reasons });
    if (msg.act === 'approve' || msg.act === 'reject') {
      if (identities[msg.from]?.kind !== 'human') {
        marks.push({ seq: msg.seq, id: msg.id, mark: 'invalid', reasons: ['non-human-approve'] });
      }
    }
    prev = msg;
  }
  return { ok: true, count, brokenAt: null, marks };
}