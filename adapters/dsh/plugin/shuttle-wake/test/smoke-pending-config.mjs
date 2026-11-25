// 预检：用即将生效的那份真实配置（多通道 + 自绑定 + 读卡片）跑一遍插件本体。
// 共享根换成临时目录并把真实 cards/ 复制过去，这样验的是「配置形状对不对、绑定能不能解析」，
// 不往真通道里写任何测试消息。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRoot, send, saveCard } from '../../../../../src/index.js';
import { apply } from '../index.js';

// 开源版：不再硬编码本机路径。REAL 默认取本仓库的 bus/，可用 SHUTTLE_BUS 覆盖；
// TARGET 默认取本仓库的 .state/，可用 SHUTTLE_WAKE_TARGET 覆盖。
const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../../../..');
const REAL = process.env.SHUTTLE_BUS || path.join(REPO_ROOT, 'bus');
const TARGET = process.env.SHUTTLE_WAKE_TARGET || path.join(REPO_ROOT, 'adapters', 'dsh', '.state', 'wake-target.json');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-smoke-'));
ensureRoot(root);
for (const f of fs.readdirSync(path.join(REAL, 'cards'))) {
  fs.copyFileSync(path.join(REAL, 'cards', f), path.join(root, 'cards', f));
}
// 卡片里要有我自己（readCardChannels 会读它）
saveCard(root, { id: 'dsh-lead@yu', name: 'lead', host: 'dsh', kind: 'agent', channels: ['shuttle-p1'] });

send(root, 'shuttle-p1', { from: 'qoder-desktop@yu', act: 'status', payload: { text: 'baseline', artifacts: [] } });

const calls = [];
const agent = { sessionId: JSON.parse(fs.readFileSync(TARGET, 'utf8')).sessionId, followup(m) { calls.push(m); } };
let disposer = null;
const ctx = {
  effect(fn) { disposer = fn(); return () => disposer && disposer(); },
  agents: { list: () => [agent] },
};

const wakeLog = path.join(root, 'wake.log');
apply(ctx, {
  root,
  channels: ['shuttle-p1'],
  includeDecision: true,
  humanOnlyOnDecision: true,
  readCardChannels: true,
  wakeTargetFile: TARGET,
  sessionId: 'session-3d2642c8-f71b-4a62-98cc-84175f3b51fd',
  selfIdentity: 'dsh-lead@yu',
  debounceMs: 10,
  minWakeIntervalMs: 0,
  wakeLog,
});

const settle = (ms = 200) => new Promise(r => setTimeout(r, ms));

send(root, 'shuttle-p1-decision', { from: 'yu@local', act: 'approve', requiresHuman: true, payload: { text: '人真批一条', artifacts: [] } });
await settle();
send(root, 'shuttle-p1-decision', { from: 'dsh-lead@yu', act: 'approve', requiresHuman: true, payload: { text: 'agent 自称批准', artifacts: [] } });
await settle();
send(root, 'shuttle-p1', { from: 'qoder-desktop@yu', act: 'claim', payload: { paths: ['x'], leaseMs: 60000, intent: 'y' } });
await settle();
send(root, 'shuttle-p1', { from: 'qoder-desktop@yu', act: 'status', payload: { text: '真新消息', artifacts: [] } });
await settle();

const log = fs.readFileSync(wakeLog, 'utf8');
console.log('followup 次数 =', calls.length, '（期望 2：人类 approve + 新 status）');
console.log('第 1 条通知 =', calls[0] && calls[0].content[0].text.slice(0, 60));
console.log('第 2 条通知 =', calls[1] && calls[1].content[0].text.slice(0, 60));
console.log('事件序列 =', [...log.matchAll(/"event":"([a-z-]+)"/g)].map(m => m[1]).join(' → '));
const armed = JSON.parse(log.split('\n').find(l => l.includes('"armed"')));
console.log('armed.channels =', JSON.stringify(armed.channels));
console.log('armed.sessionId =', armed.sessionId);
disposer && disposer();
fs.rmSync(root, { recursive: true, force: true });
