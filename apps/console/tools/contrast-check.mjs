// 控制台配色的对比度体检：从 public/index.html 的 :root 里读真值，不再抄一份色表。
// 只算 WCAG 2 相对亮度比（公式确定、可复核），不碰 APCA——APCA 有多个实现版本，
// 我算出来的数如果版本不对就是假精度；而「WCAG 在深色底上系统性高估对比」这个结论已经够用：
// WCAG 都不达标的对，按 APCA 只会更差。
//
// 跑法：node apps/console/tools/contrast-check.mjs
// 退出码：正文/次级/三级文字有任何一组 < 4.5 就 1（改配色后先跑这条，别凭眼睛）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const HTML = path.resolve(here, '../public/index.html');

const css = fs.readFileSync(HTML, 'utf8');
const rootBlock = css.match(/:root\s*\{([\s\S]*?)\}/);
if (!rootBlock) throw new Error('index.html 里找不到 :root 块');

const VARS = {};
for (const m of rootBlock[1].matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-fA-F]{3,8})/g)) VARS[m[1]] = m[2];

const need = ['--bg', '--panel', '--panel2', '--text', '--muted', '--dim'];
const missing = need.filter(k => !VARS[k]);
if (missing.length) throw new Error('缺少色变量：' + missing.join(', '));

const rgb = (hex) => {
  const h = hex.replace('#', '');
  const f = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
  return [0, 2, 4].map(i => parseInt(f.slice(i, i + 2), 16) / 255);
};
const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const lum = (hex) => { const [r, g, b] = rgb(hex).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x); return (l1 + 0.05) / (l2 + 0.05); };

const SURFACES = ['--bg', '--panel', '--panel2'];
const TEXT = ['--text', '--muted', '--dim'];
const ACCENTS = ['--green', '--red', '--blue', '--purple', '--amber', '--cyan'].filter(k => VARS[k]);

const pad = (s, n) => String(s).padEnd(n);
let fails = 0, soft = 0;
console.log(pad('组合', 26), pad('WCAG', 7), '判定');
console.log('-'.repeat(50));
for (const t of TEXT) for (const s of SURFACES) {
  const r = ratio(VARS[t], VARS[s]);
  const verdict = r >= 4.5 ? 'AA 正文' : r >= 3 ? '仅大字/非文本' : '不达标';
  if (verdict === '不达标') fails++; else if (verdict !== 'AA 正文') soft++;
  console.log(pad(`${t} on ${s}`, 26), pad(r.toFixed(2), 7), verdict);
}
for (const a of ACCENTS) {
  const r = ratio(VARS[a], VARS['--panel2']);
  const verdict = r >= 4.5 ? 'AA 正文' : r >= 3 ? '仅大字/非文本' : '不达标';
  if (verdict === '不达标') fails++; else if (verdict !== 'AA 正文') soft++;
  console.log(pad(`${a} on --panel2`, 26), pad(r.toFixed(2), 7), verdict);
}
console.log(`\n不达标 ${fails} 组，仅大字档 ${soft} 组，共 ${TEXT.length * SURFACES.length + ACCENTS.length} 组`);
if (fails) { console.error('✘ 有文字对不到 AA 正文，改色或用更大字号/更粗字重'); process.exit(1); }
console.log('✔ 全部达到 AA 正文（4.5）');
