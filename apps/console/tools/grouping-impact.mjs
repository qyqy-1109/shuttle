// 用真通道数据模拟控制台的「同人同 act 5 分钟归组」，看有多少条消息会失去身份/act 的可见性。
// 背景：分组样式是 .msg.grouped .m-from/.m-act { opacity: 0 }（悬停才显）+ border-left-color: transparent。
// 对审计控制台来说「谁说的」是主信息，不是次要信息；这里量一下影响面。
import fs from 'node:fs';

const file = process.argv[2] || 'bus/channels/shuttle-p1.jsonl';
const msgs = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

const sameRun = (a, b) => !!(a && b && a.from === b.from && a.act === b.act && Math.abs(a.ts - b.ts) < 5 * 60000);

let grouped = 0, runs = 0, maxRun = 0, cur = 0;
let prev = null;
const byAct = {};
for (const m of msgs) {
  const g = sameRun(prev, m);
  if (g) { grouped++; cur++; } else { if (cur) runs++; cur = 0; }
  if (g) byAct[m.act] = (byAct[m.act] || 0) + 1;
  maxRun = Math.max(maxRun, cur + (g ? 1 : 0));
  prev = m;
}
if (cur) runs++;
// 每段连续同人同 act 的段里，第一条正常显示、其余被哑掉——段数 = 还有多少条保留身份
const hidden = grouped;
console.log(`通道 ${file}`);
console.log(`消息 ${msgs.length} 条，其中 ${hidden} 条（${(100 * hidden / msgs.length).toFixed(1)}%）会被归组哑掉身份与 act 色条`);
console.log(`归组段 ${runs} 段，最长连续段 ${maxRun} 条`);
console.log('被哑掉的按 act 分布：', Object.entries(byAct).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join('  '));
