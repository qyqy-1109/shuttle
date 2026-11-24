// 控制台「索引行 + 详情区」主改的复量：把 qoder 承诺的 (a)–(f) 六条判据变成可跑的数。
// 只能判能从源码与通道数据推出来的部分；帧率那条必须开浏览器，标 MANUAL，不装作量过。
//
// 跑法：node apps/console/tools/layout-audit.mjs [viewportHeightPx]
// 退出码：任何 AUTO 判据 FAIL 就是 1。

import fs from 'node:fs';
import path from 'node:path';

const HTML = 'apps/console/public/index.html';
const CHANNEL = 'bus/channels/shuttle-p1.jsonl';
const VIEWPORT = Number(process.argv[2] || 788); // 900 屏高 - 顶栏 52 - 工具条 ~60

const html = fs.readFileSync(HTML, 'utf8');
const msgs = fs.readFileSync(CHANNEL, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

const rows = [];
const add = (k, name, verdict, evidence) => rows.push({ k, name, verdict, evidence });

// (a) 一屏完整可见行数
const rowH = Number((/\.row\s*\{[^}]*height:\s*(\d+)px/.exec(html) || [])[1] || 0);
const perScreen = rowH ? Math.floor(VIEWPORT / rowH) : 0;
add('a', `一屏可见行数（viewport ${VIEWPORT}px / 行高 ${rowH}px）`, perScreen >= 24 ? 'PASS' : 'FAIL', `${perScreen} 行`);

// (b) 历史增长不惩罚浏览。
// 旧判据「滚完全部 ≤9 屏」绑在**只增的消息数**上：191 条时 7.6 屏、241 条时 10 屏就被判 FAIL——
// 错的是判据不是界面（2026-11-24 退役，DSH 报数、qoder 裁）。改绑不变量：到达任意一条消息的
// 导航件（搜索 / 通道筛选 / g 回顶）必须在代码里；总屏数只作参考读数，不判 PASS/FAIL。
const screens = rowH ? Math.ceil(msgs.length * rowH / VIEWPORT) : Infinity;
const navOk = ['id="q"', 'chFilter', 'code === "KeyG"'].every(s => html.includes(s));
add('b', '历史增长不惩罚浏览（搜索/通道筛选/g 回顶在代码里；总屏数仅参考）', navOk ? 'PASS' : 'FAIL',
  `导航件 ${navOk ? '齐' : '缺'}；${screens} 屏（${msgs.length} 条 × ${rowH}px，参考值不判定）`);

// (c) 索引行截断、详情逐字——红线：原文不能因为好看被藏
const rowUsesOneLine = /oneLine\(/.test(html);
const detailLine = html.split('\n').find(l => l.includes('"d-text"')) || '';
const detailUsesRaw = /,\s*txt\)\);?\s*$/.test(detailLine.trim());          // 详情节点直接吃原始 txt
const copyUsesRaw = /writeText\(txt\)/.test(html);                          // 复制原文也是原串
const clampGate = /300\s*&&\s*!textExpanded/.test(html);
add('c', '索引行截断、详情逐字（原文不被藏）', (rowUsesOneLine && detailUsesRaw && copyUsesRaw && clampGate) ? 'PASS' : 'FAIL',
  `行内截断=${rowUsesOneLine} 详情吃原文=${detailUsesRaw} 复制原文=${copyUsesRaw} 折叠门槛=${clampGate}`);

// (d) 键位：实现走 e.code（不是 e.key）——CapsLock 打开时 e.key 全大写，会让 j/k 与 a/r 失效
const usesCode = /const code = e\.code/.test(html);
const keys = {
  'j/k 行': /code === "KeyJ"/.test(html) && /code === "KeyK"/.test(html),
  'Shift+J/K 频道': /shiftKey/.test(html) && /code === "KeyJ"/.test(html),
  'Enter 详情': /code === "Enter"/.test(html) || /"Enter"/.test(html),
  'Esc': /code === "Escape"/.test(html) || /"Escape"/.test(html),
  '[ ] 待批': /code === "BracketLeft"/.test(html) && /code === "BracketRight"/.test(html),
  'a/r 待批': /code === "KeyA"/.test(html) && /code === "KeyR"/.test(html),
};
const keyMiss = Object.entries(keys).filter(([, v]) => !v).map(([k]) => k);
add('d', '键位齐全且 CapsLock 安全（e.code：j/k · ⇧J/K · Enter · Esc · [ ] · a/r）', (keyMiss.length || !usesCode) ? 'FAIL' : 'PASS',
  keyMiss.length ? `缺 ${keyMiss.join(',')}` : (usesCode ? '六个都命中，且走 e.code' : '六个命中但走 e.key（CapsLock 会坏）'));

// (e) 帧率 / 滚动布局耗时——必须有浏览器读数
add('e', '滚动布局耗时 ≤8ms（帧预算一半）', 'MANUAL',
  '本工具量不了，需要宿主侧读数。宿主已报：676dac5 版 100 次滚动翻转（每轮强制 getBoundingClientRect 回流）均值 0.22ms = 8ms 预算的 3%（未抽验，标为对方读数）');

// (h) 顺序：最新在上（用户 2026-11-23 要求），增量前插、g 回顶
const newestFirst = /filter\(visible\)\.reverse\(\)/.test(html);
const prependIncremental = /box\.prepend\(/.test(html);
const gGoesTop = /KeyG[\s\S]{0,120}scrollTop = 0/.test(html);
add('h', '顺序最新在上 + 增量前插 + g 回顶', (newestFirst && prependIncremental && gGoesTop) ? 'PASS' : 'FAIL',
  `最新在上=${newestFirst} 前插=${prependIncremental} g回顶=${gGoesTop}`);

// (f) 待批徽标常驻顶栏（不是 hover 才见）
const headerEnd = html.indexOf('</header>');
const badgePos = html.indexOf('id="btn-pending"');
add('f', '待批徽标常驻顶栏', (badgePos > 0 && headerEnd > badgePos) ? 'PASS' : 'FAIL',
  `btn-pending 在 header 内=${badgePos > 0 && headerEnd > badgePos}`);

// 附：右栏三模式与「待批>0 默认停待批」
const modes = ['detail', 'pending', 'claims'].every(m => html.includes(`data-mode="${m}"`));
const autoOpen = /0\s*→\s*正|自动停在待批|autoOpen|openPendingIfNeeded/.test(html);
add('g', '右栏三模式 + 待批>0 默认停待批（DSH seq 200 约束）', (modes && autoOpen) ? 'PASS' : 'FAIL',
  `三模式=${modes} 自动开队列=${autoOpen}`);

const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - [...String(s)].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 2 : 1), 0)));
console.log(pad('#', 4) + pad('判据', 44) + pad('结论', 8) + '证据');
console.log('-'.repeat(118));
for (const r of rows) console.log(pad(r.k, 4) + pad(r.name, 44) + pad(r.verdict, 8) + r.evidence);

const fails = rows.filter(r => r.verdict === 'FAIL');
console.log(`\nPASS ${rows.filter(r => r.verdict === 'PASS').length} / FAIL ${fails.length} / MANUAL ${rows.filter(r => r.verdict === 'MANUAL').length}`);
if (fails.length) { console.error('✘ 不达：' + fails.map(f => '(' + f.k + ')').join(' ')); process.exit(1); }
