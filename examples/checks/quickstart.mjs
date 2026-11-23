// quickstart.md 那个脚本的可重跑副本。
//   node examples/checks/quickstart.mjs          期望输出 5 行（见 docs/p3/quickstart.md）
// 与文档版的差别：共享根取 mkdtemp（跑完自删），这样它在任何机器上原地可跑。
// 文档版让你把根写成一个固定的绝对路径，那才是真实用法；这一步只是让读数可复核。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRoot, saveCard, loadCards, send, readMessages, validate, rebuildClaims } from 'shuttle-protocol';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-qs-'));
const ch = 'demo';
const A = 'cli-a@local', B = 'cli-b@local';

try {
  ensureRoot(root);
  saveCard(root, { id: A, name: 'A', host: 'cli', kind: 'agent', channels: [ch] });
  saveCard(root, { id: B, name: 'B', host: 'cli', kind: 'agent', channels: [ch] });
  console.log('cards:', Object.keys(loadCards(root)).join(', '));

  const c = send(root, ch, { from: A, act: 'claim',
    payload: { paths: ['src/'], leaseMs: 600000, intent: '我要改 src/' } });
  console.log('claim seq', c.seq, 'prevHash', c.prevHash.slice(0, 20) + '…');

  const m = send(root, ch, { from: B, act: 'measure',
    payload: { text: 'src 下有 5 个文件', artifacts: [] },
    evidence: [{ kind: 'measure', ref: 'src#count', value: '5',
                repro: { cmd: 'ls src | wc -l', cwd: process.cwd(), env: 'node >= 20' } }] });
  console.log('measure seq', m.seq);

  send(root, ch, { from: A, act: 'critique', re: m.id,
    payload: { text: '数对，但这只证明文件数，不证明代码质量。', artifacts: [] },
    evidence: [{ kind: 'artifact', ref: 'src/' }] });

  send(root, ch, { from: A, act: 'claim', op: 'release', re: c.id,
    payload: { paths: ['src/'], leaseMs: 1, intent: '释放' } });

  const r = validate(root, ch, { identities: loadCards(root) });
  console.log('messages', readMessages(root, ch).length, 'ok', r.ok, 'brokenAt', r.brokenAt, 'marks', r.marks.length);
  console.log('claims', JSON.stringify(rebuildClaims(root, ch)));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
