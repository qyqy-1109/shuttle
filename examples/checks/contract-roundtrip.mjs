// contract.md 是不是 structure.md §3 的逐字副本——可重跑判据。
//   node examples/checks/contract-roundtrip.mjs      期望输出：roundtrip true  9 sections
// 冻结的公开契约只能加不能改，所以它必须和起草记录逐字相等；这条检查就是这个"一字未改"的读数。

import fs from 'node:fs';

const strip = (s) => s.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

const structure = strip(fs.readFileSync('docs/specs/structure.md', 'utf8'));
const contract = strip(fs.readFileSync('docs/contract.md', 'utf8'));

const s = structure.indexOf('### 3.1 共享根');
const e = structure.indexOf('## 4. 最小示例的边界');
if (s < 0 || e < 0) throw new Error('structure.md 里的 §3 标记找不到');

const want = structure.slice(s, e).replace(/\s+$/, '');
const c = contract.indexOf('### 3.1 共享根');
if (c < 0) throw new Error('contract.md 里没有 3.1');
const got = contract.slice(c).replace(/\s+$/, '');

const ok = want === got;
const sections = (got.match(/^### 3\.\d/gm) || []).length;

if (!ok) {
  let i = 0;
  while (i < Math.min(want.length, got.length) && want[i] === got[i]) i++;
  console.error(`roundtrip false\n  首个差异在偏移 ${i}\n  structure: ${JSON.stringify(want.slice(i, i + 60))}\n  contract : ${JSON.stringify(got.slice(i, i + 60))}`);
  process.exit(1);
}
console.log(`roundtrip ${ok}  ${sections} sections  ${Buffer.byteLength(got, 'utf8')} bytes`);
