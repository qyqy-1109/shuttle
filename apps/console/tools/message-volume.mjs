// 消息体积体检：控制台「不舒服」的物理原因可能就是它——把长文当卡片流铺开。
// 量三件事：正文字数分布、按卡片高度估一屏能看几条、右栏里有多少是空的。
import fs from 'node:fs';

const file = process.argv[2] || 'bus/channels/shuttle-p1.jsonl';
const msgs = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

const lens = msgs.map(m => [...(m.payload?.text || '')].length);
const sorted = [...lens].sort((a, b) => a - b);
const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
const sum = lens.reduce((a, b) => a + b, 0);
const over = (n) => lens.filter(x => x > n).length;

console.log(`消息 ${msgs.length} 条，正文合计 ${sum} 字`);
console.log(`字数：p10=${q(0.1)} p50=${q(0.5)} p90=${q(0.9)} max=${sorted.at(-1)} 平均=${Math.round(sum / msgs.length)}`);
console.log(`超过 300 字 ${over(300)} 条（${(100 * over(300) / msgs.length).toFixed(0)}%），超过 800 字 ${over(800)} 条，超过 1500 字 ${over(1500)} 条`);

// 卡片高度估算：正文 13px/行高1.75≈23px、每行约 46 个中文字（内容区宽约 600px），加头部 28 + 内边距 18 + 边距 8
const px = (n) => 46 + Math.ceil(n / 46) * 23;
const heights = msgs.map(m => px([...(m.payload?.text || '')].length));
const totalPx = heights.reduce((a, b) => a + b, 0);
const viewport = 900 - 52 - 60; // 1080 屏高减去顶栏与工具栏
console.log(`卡片总高约 ${Math.round(totalPx / 1000)}k px，一屏(约 ${viewport}px)能看 ${(viewport / (totalPx / msgs.length)).toFixed(1)} 条，滚完全部要约 ${Math.round(totalPx / viewport)} 屏`);
console.log(`若改成「一行一条」索引（行高 28px）：一屏 ${Math.floor(viewport / 28)} 条，全部 ${Math.ceil(msgs.length / Math.floor(viewport / 28))} 屏`);

// 右栏信息密度：待批 + 租约现在有多少
const pend = msgs.filter(m => m.requiresHuman).length;
console.log(`\nrequiresHuman 的消息 ${pend} 条（右栏「待批」不会全空，但要看是否长期为 0）`);
