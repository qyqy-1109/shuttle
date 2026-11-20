// 最小示例：两个**无宿主**的 CLI 参与者，在同一个共享根上互发并留痕。
//
//   node examples/two-cli-demo/demo.mjs
//
// 它做七件事，每一步都打印读数：
//   1. 建一个临时共享根（不碰仓库里的 bus/，也不碰任何真实数据）
//   2. 写两张卡：cli-a@local / cli-b@local
//   3. A 对 src/ 发 claim
//   4. B 发一条 measure（带 evidence.repro —— 没有 repro 的 measure 在审计里会降级成 opinion）
//   5. A 回一条 critique（也带 repro，否则同样降级）
//   6. B 抢同一路径的 claim → 协议层拒发（这就是"合并顺序仲裁"）
//   7. A 释放 → validate 全链 → 打印读数 → 删掉临时根
//
// 不需要装任何东西，不联网，不需要宿主。这就是"宿主无关"的意思。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureRoot, send, readMessages, validate, saveCard, loadCards,
  ClaimConflictError,
} from '../../src/index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-demo-'));
const channel = 'demo';
const A = 'cli-a@local';
const B = 'cli-b@local';
const line = (s = '') => console.log(s);
const step = (n, s) => console.log(`\n[${n}] ${s}`);

try {
  step(1, '共享根');
  ensureRoot(root);
  line(`    ${root}`);

  step(2, '写卡');
  saveCard(root, { id: A, name: 'agent A', host: 'cli', channels: [channel], capabilities: ['claim', 'critique'] });
  saveCard(root, { id: B, name: 'agent B', host: 'cli', channels: [channel], capabilities: ['measure'] });
  for (const id of Object.keys(loadCards(root))) line(`    ${id}`);

  step(3, 'A 发 claim（要改 src/）');
  const claim = send(root, channel, {
    from: A,
    act: 'claim',
    payload: { paths: ['src/'], leaseMs: 600000, intent: '示例：占住 src/ 准备改' },
  });
  line(`    seq ${claim.seq}  paths ${claim.payload.paths.join(',')}`);

  step(4, 'B 发 measure（带 repro）');
  const measure = send(root, channel, {
    from: B,
    act: 'measure',
    payload: {
      text: '示例读数：仓库里 5 个源文件',
      artifacts: [],
    },
    evidence: [{
      kind: 'measure',
      ref: 'src#file-count',
      value: '5',
      repro: { cmd: "node -e \"console.log(require('fs').readdirSync('src').length)\"", cwd: '<repo>', env: 'node >= 20' },
    }],
  });
  line(`    seq ${measure.seq}  evidence ${measure.evidence.length} 条（无 repro 会降级为 opinion）`);

  step(5, 'A 回 critique（带 repro）');
  const critique = send(root, channel, {
    from: A,
    act: 'critique',
    re: measure.id,
    payload: { text: '复现过，读数一致；但 src/ 里有 5 个文件不代表职责清晰', artifacts: [] },
    evidence: [{
      kind: 'measure',
      ref: 'src#file-list',
      value: 'canonical.js message.js channel.js claims.js lock.js',
      repro: { cmd: 'ls src', cwd: '<repo>', env: 'any' },
    }],
  });
  line(`    seq ${critique.seq}  re → seq ${measure.seq}`);

  step(6, 'B 抢同一路径的 claim（应当被拒）');
  try {
    send(root, channel, {
      from: B,
      act: 'claim',
      payload: { paths: ['src/message.js'], leaseMs: 600000, intent: '示例：我也想改这个文件' },
    });
    line('    ✖ 没有被拒 —— 这是 bug');
    process.exitCode = 1;
  } catch (e) {
    if (!(e instanceof ClaimConflictError)) throw e;
    line(`    ✔ 拒发：与 ${e.conflict.from} 的 claim 重叠（seq ${e.conflict.seq}）`);
  }

  step(7, 'A 释放 → 校验全链');
  send(root, channel, {
    from: A,
    act: 'claim',
    op: 'release',
    re: claim.id,
    payload: { paths: ['src/'], leaseMs: 1, intent: '示例：释放' },
  });
  const result = validate(root, channel, { identities: loadCards(root) });
  const messages = readMessages(root, channel);
  line(`    消息 ${messages.length} 条，seq ${messages[0].seq}–${messages.at(-1).seq}`);
  line(`    链完整 ${result.ok}  断点 ${result.brokenAt ? JSON.stringify(result.brokenAt) : '无'}  降级标记 ${result.marks.length} 条`);
  line('    形状：' + messages.map(m => `${m.seq}:${m.act}${m.op === 'release' ? '(release)' : ''}`).join(' → '));

  line('\n读数汇总');
  line(`    validate.ok        = ${result.ok}`);
  line(`    messages           = ${messages.length}`);
  line(`    marks(opinion/invalid) = ${result.marks.length}`);
  line(`    被拒的 claim       = 1（seq ${claim.seq} 已释放）`);
  line('\n共享根里的东西（示例结束会删）：');
  for (const rel of ['cards', 'channels', 'archive']) {
    const dir = path.join(root, rel);
    const items = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    line(`    ${rel}/  ${items.length ? items.join(', ') : '(空)'}`);
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
  console.log('\n临时共享根已删除。');
}
