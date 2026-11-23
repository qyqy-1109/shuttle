// 候选替换色的实测筛：给三级文字找一组在三种底面上都够用的灰。
// 判据：次级/三级文字在 --panel2（最亮的面）上 ≥ 4.5（WCAG AA 正文）。
// 只算 WCAG，不碰 APCA——理由见 contrast-check.mjs 顶部注释。
const rgb = (hex) => { const h = hex.replace('#', ''); return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255); };
const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const lum = (hex) => { const [r, g, b] = rgb(hex).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x); return (l1 + 0.05) / (l2 + 0.05); };

const SURFACES = { bg: '#0a0d12', panel: '#0f141b', panel2: '#131a23' };
const cands = ['#77828f', '#8b97a5', '#94a1af', '#9daab8', '#a5b1bf', '#6b7889', '#7c8899', '#8794a3'];

console.log('候选       bg     panel  panel2   最差');
for (const c of cands) {
  const rs = Object.entries(SURFACES).map(([k, v]) => [k, ratio(c, v)]);
  const worst = Math.min(...rs.map(r => r[1]));
  console.log(c.padEnd(10), rs.map(r => r[1].toFixed(2).padStart(5)).join('  '), '  ', worst.toFixed(2), worst >= 4.5 ? '✔ AA' : worst >= 3 ? '（仅大字）' : '✘');
}

// 状态色也要能当"文字色"用：在上面当徽章文字时，底色是半透明叠加，最坏情况按 --panel2 算
const STATUS = { green: '#3fb950', red: '#f85149', amber: '#d29922', blue: '#539bf5', purple: '#b083f0', cyan: '#39c5cf' };
console.log('\n状态色 on panel2：');
for (const [k, v] of Object.entries(STATUS)) {
  const r = ratio(v, SURFACES.panel2);
  console.log(' ', k.padEnd(8), r.toFixed(2), r >= 4.5 ? '✔' : r >= 3 ? '（仅大字）' : '✘');
}
