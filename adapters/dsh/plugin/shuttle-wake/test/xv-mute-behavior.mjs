// 交叉验证（DSH 半边，行为级）：用真插件 apply() 跑一遍，看六条通道里哪些真的叫醒。
// 与 qoder 侧 mutedBy() 的**函数级**预测做对照——两个不同实现、同一份输入，结论必须一致。
// 注意：这是行为探针，不是复述配置；漏看配置写错（比如连坐没生效）只有跑行为才看得出来。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRoot, send } from '../../../../../src/index.js';
import { apply } from '../index.js';

const CHANNELS = ['shuttle-p1', 'shuttle-p1-decision', 'loom-p1', 'loom-p1-decision', 'demo-room', 'demo-room-decision', 'brand-new-pipeline'];
const MUTE = ['loom-p1', 'demo-room'];

const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'xv-')));
for (const ch of CHANNELS) send(root, ch, { from: 'other@t', act: 'status', payload: { text: 'baseline', artifacts: [] } });

const calls = [];
const agent = { sessionId: 'session-xv', followup(m) { calls.push(m); } };
let disposer = null;
apply({
  effect(fn) { disposer = fn(); return () => disposer && disposer(); },
  agents: { list: () => [agent] },
}, {
  root, channels: CHANNELS, includeDecision: false, humanOnlyOnDecision: false,
  muteChannels: MUTE, selfIdentity: 'me@t', sessionId: 'session-xv',
  debounceMs: 10, minWakeIntervalMs: 0,
  wakeLog: path.join(root, 'wake.log'),
});

const settle = (ms = 250) => new Promise(r => setTimeout(r, ms));
for (const ch of CHANNELS) send(root, ch, { from: 'other@t', act: 'status', payload: { text: 'probe ' + ch, artifacts: [] } });
await settle();

const wokeSet = new Set();
for (const c of calls) {
  const m = /通道 (\S+) 有/.exec(c.content[0].text);
  if (m) wokeSet.add(m[1]);
}
console.log('通道\t\t\tDSH 行为');
for (const ch of CHANNELS) console.log(ch.padEnd(24), wokeSet.has(ch) ? '叫醒' : 'muted');
console.log('\nwake 次数 =', calls.length, '（应叫醒 3 条：shuttle-p1 / shuttle-p1-decision / brand-new-pipeline；静音 4 条含 demo-room 的 -decision 连坐）');
const log = fs.readFileSync(path.join(root, 'wake.log'), 'utf8');
console.log('suppressed-by-mute 记录 =', (log.match(/suppressed-by-mute/g) || []).length);
disposer && disposer();
fs.rmSync(root, { recursive: true, force: true });
