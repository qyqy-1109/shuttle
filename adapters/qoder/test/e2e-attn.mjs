// 注意力层端到端复验（纯 node，Windows 路径）：临时总线 + 真 hook.mjs + 真 watch.mjs 子进程。
// 判据四条：静音通道 watch 不出 stdout（stderr 留痕）· hook 对静音 exit 0 且记 suppressed-by-mute ·
//           在叫通道 hook exit 2 · selfIdentity 自发不叫但照推 · 静音通道内容照常可读。
// 跑法：node adapters/qoder/test/e2e-attn.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const { ensureRoot, send, readMessages } = await import('file:///' + path.join(REPO, 'src', 'index.js').replace(/\\/g, '/'));

const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'attn-e2e-')));
const st = fs.mkdtempSync(path.join(os.tmpdir(), 'attn-e2e-state-'));
const cur = fs.mkdtempSync(path.join(os.tmpdir(), 'attn-e2e-cur-'));
const att = path.join(st, 'attention.json');
fs.writeFileSync(att, JSON.stringify({ muteChannels: ['chan-b'], selfIdentity: 'me@t' }));
const env = { ...process.env, SHUTTLE_ROOT: root, SHUTTLE_STATE_DIR: st, SHUTTLE_CURSOR_DIR: cur, SHUTTLE_ATTENTION_FILE: att };
const HOOK = path.join(REPO, 'adapters', 'qoder', 'hook.mjs');
const runHook = (ev) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(ev), env, encoding: 'utf8' });
const onCh = (ch) => runHook({ hook_event_name: 'FileChanged', file_path: path.join(root, 'channels', ch + '.jsonl') });
const log = () => fs.readFileSync(path.join(st, 'hook.log'), 'utf8');

let pass = 0, fail = 0;
const check = (name, ok, detail) => { console.log((ok ? '✔' : '✖') + ' ' + name + (detail ? '  — ' + detail : '')); ok ? pass++ : fail++; };

send(root, 'chan-a', { from: 'other@t', act: 'status', payload: { text: 'A0' } });
send(root, 'chan-b', { from: 'other@t', act: 'status', payload: { text: 'B0' } });
runHook({ hook_event_name: 'CwdChanged' }); // 播种 + armed

const armed = log().trim().split('\n').map(l => JSON.parse(l)).filter(e => e.mode === 'armed').pop();
check('armed.wakeChannels 只剩在叫通道', JSON.stringify(armed.wakeChannels) === JSON.stringify(['chan-a']), JSON.stringify(armed.wakeChannels));

// watch.mjs：真子进程，收 stdout/stderr
const w = spawn(process.execPath, [path.join(REPO, 'adapters', 'qoder', 'watch.mjs')], { env });
let wout = '', werr = '';
w.stdout.on('data', d => wout += d); w.stderr.on('data', d => werr += d);
await new Promise(r => setTimeout(r, 900));
send(root, 'chan-a', { from: 'other@t', act: 'status', payload: { text: 'A1 in-focus' } });
send(root, 'chan-b', { from: 'other@t', act: 'status', payload: { text: 'B1 muted' } });
await new Promise(r => setTimeout(r, 1200));
w.kill();
check('watch stdout 有在叫通道', wout.includes('A1 in-focus'), wout.match(/"channel":"chan-[ab]"/g)?.join(',') || '(无)');
check('watch stdout 不含静音通道', !wout.includes('B1 muted'));
check('watch stderr 留痕 suppressed-by-mute', /"mode":"suppressed-by-mute","channel":"chan-b","reason":"muted","count":1,"fromSeq":2,"toSeq":2/.test(werr.trim()), werr.trim() || '(空)');

// hook：静音通道
const rb = onCh('chan-b');
check('hook 静音通道 exit 0（不开轮）', rb.status === 0, 'exit=' + rb.status);
const mute = log().trim().split('\n').map(l => JSON.parse(l)).filter(e => e.mode === 'suppressed-by-mute').pop();
check('hook.log 记 suppressed-by-mute（channel/reason/count/fromSeq/toSeq）',
  mute && mute.channel === 'chan-b' && mute.reason === 'muted' && mute.count === 1 && mute.fromSeq === 2 && mute.toSeq === 2, JSON.stringify(mute));

// hook：在叫通道 → 必须 exit 2
const ra = onCh('chan-a');
check('hook 在叫通道 exit 2（真唤醒）', ra.status === 2, 'exit=' + ra.status);
check('唤醒载荷含消息原文', ra.stdout.includes('A1 in-focus'));

// 自发消息：不叫，但指针推过去
onCh('chan-a'); // 先确认消费上一轮唤醒（at-least-once：不确认会重投，这是设计行为，不是自激）
send(root, 'chan-a', { from: 'me@t', act: 'status', payload: { text: 'self-msg' } });
const rs = onCh('chan-a');
check('自发消息不唤醒（exit 0）', rs.status === 0, 'exit=' + rs.status);
check('日志记 self 计数', /"self":1/.test(log()));

// 可读性：静音不影响存储
const b = readMessages(root, 'chan-b');
check('静音通道照常可读（2 条全在）', b.length === 2 && b[1].payload.text === 'B1 muted', '条数=' + b.length);

console.log(`\nPASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);
