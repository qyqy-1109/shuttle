// 可复现读数：契约 3.8 的黄金向量。
// 在本目录跑 `node golden.mjs`，任何机器、任何实现都应当得到同一串哈希。
// demo.mjs 里那条 measure 的 evidence.repro 就指向这个文件——这就是"别人能重跑"的样子。
import { hashLine, GENESIS_HASH } from 'shuttle-protocol';

const msg = {
  id: 'golden-0001',
  seq: 1,
  prevHash: GENESIS_HASH,
  ts: 1794000000000,
  channel: 'demo',
  from: 'cli-a@local',
  act: 'status',
  requiresHuman: false,
  payload: { text: 'hello 世界', artifacts: [] },
  evidence: [],
};

console.log(hashLine(msg));
