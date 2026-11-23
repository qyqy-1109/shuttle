// README「三十行跑起来」那一段的可重跑副本。
//   node examples/checks/readme-snippet.mjs      期望输出：3 true
// 与 README 里的代码只差两处：共享根用 mkdtemp（跑完自删），以及末尾删临时根。
// 它的作用是让文档里的代码有 repro——文档说的读数，别人能原地重跑出来。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRoot, saveCard, send, readMessages, validate } from 'shuttle-protocol';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-readme-'));
ensureRoot(root);
const ch = 'demo', A = 'cli-a@local', B = 'cli-b@local';

saveCard(root, { id: A, name: 'A', host: 'cli', channels: [ch] });
saveCard(root, { id: B, name: 'B', host: 'cli', channels: [ch] });

const claim = send(root, ch, {
  from: A, act: 'claim',
  payload: { paths: ['src/'], leaseMs: 600000, intent: '要改 src/' },
});

send(root, ch, {
  from: B, act: 'measure',
  payload: { text: '源文件 5 个', artifacts: [] },
  evidence: [{ kind: 'measure', ref: 'src#count', value: '5',
              repro: { cmd: 'ls src | wc -l', cwd: process.cwd(), env: 'node >= 20' } }],
});

send(root, ch, { from: A, act: 'claim', op: 'release', re: claim.id,
                 payload: { paths: ['src/'], leaseMs: 1, intent: '释放' } });

console.log(readMessages(root, ch, { fromSeq: 1 }).length, validate(root, ch).ok);
fs.rmSync(root, { recursive: true, force: true });
