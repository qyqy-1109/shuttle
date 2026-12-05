import fs from 'node:fs';
import { hashLine, GENESIS_HASH } from './canonical.js';
import { channelPath } from './channel.js';

export function validate(root, channel, { identities = {}, checkIdentity = false } = {}) {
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
    const isStr = s => typeof s === 'string' && s.trim().length > 0;
    const hasValidRepro = r => r && isStr(r.cmd) && isStr(r.cwd) && isStr(r.env);
    const reasons = [];
    if (msg.act === 'critique' && (!msg.evidence || msg.evidence.length === 0)) {
      reasons.push('critique-no-evidence');
    }
    const measures = (msg.evidence ?? []).filter(e => e && e.kind === 'measure');
    if (msg.act === 'measure' && measures.length === 0) reasons.push('measure-no-evidence');
    if (measures.some(e => !hasValidRepro(e.repro))) reasons.push('measure-no-repro');
    if (reasons.length) marks.push({ seq: msg.seq, id: msg.id, mark: 'opinion', reasons });
    if (msg.act === 'approve' || msg.act === 'reject') {
      if (identities[msg.from]?.kind !== 'human') {
        marks.push({ seq: msg.seq, id: msg.id, mark: 'invalid', reasons: ['non-human-approve'] });
      }
    }
    // 身份护栏（opt-in，checkIdentity: true）：契约 3.4 说卡片是身份声明，
    // 那么"没有任何卡片的人"就该在审计里被看见。只能抓凭空冒出的 id；
    // 冒用一张已存在的卡片（from 对得上）抓不到——那需要签名，属宿主适配器层的扩展。
    if (checkIdentity && !identities[msg.from]) {
      marks.push({ seq: msg.seq, id: msg.id, mark: 'unknown-identity', reasons: ['no-card'] });
    }
    prev = msg;
  }
  return { ok: true, count, brokenAt: null, marks };
}