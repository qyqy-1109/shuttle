// qoder 侧注意力层测试：不再手写清单赌行为，直接跑 hook.mjs 本体（子进程、真 stdin/stdout、真 exit code）。
//
// 语义（与 DSH 插件逐字一致，2026-11-25 双方定稿）：
//   静音只影响叫不叫醒，不影响可读；被压制时指针照推（解除静音不补叫），
//   hook.log 记 suppressed-by-mute（channel/reason/count/fromSeq/toSeq），stdout 不落诊断。
//
// 跑法：node --test "adapters/qoder/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureRoot, readMessages, send, saveCard } from '../../../src/index.js';

const HOOK = path.resolve(import.meta.dirname, '..', 'hook.mjs');
const ME = 'other@t';
const HUMAN = 'yu@t';
const status = (text) => ({ from: ME, act: 'status', payload: { text, artifacts: [] } });

function harness(attention) {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-att-')));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-att-state-'));
  const cursors = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-att-cur-'));
  const attFile = path.join(state, 'attention.json');
  fs.writeFileSync(attFile, JSON.stringify(attention));
  const env = {
    ...process.env,
    SHUTTLE_ROOT: root,
    SHUTTLE_STATE_DIR: state,
    SHUTTLE_CURSOR_DIR: cursors,
    SHUTTLE_ATTENTION_FILE: attFile,
  };
  const run = (payload) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), env, encoding: 'utf8' });
  const onChannel = (ch) => run({ hook_event_name: 'FileChanged', file_path: path.join(root, 'channels', ch + '.jsonl'),
    paths: [path.join(root, 'channels', ch + '.jsonl')] });
  const startup = () => run({ hook_event_name: 'CwdChanged' });
  const hookLog = () => (fs.existsSync(path.join(state, 'hook.log')) ? fs.readFileSync(path.join(state, 'hook.log'), 'utf8') : '');
  const cursor = (ch) => {
    const f = path.join(cursors, 'cursor-' + ch.replace(/[^\w.-]/g, '_') + '.json');
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
  };
  const setAttention = (a) => fs.writeFileSync(attFile, JSON.stringify(a));
  return { root, run, onChannel, startup, hookLog, cursor, setAttention };
}

test('muteChannels：静音通道有新消息 → 不叫醒、指针跟上、hook.log 留痕（含 seq 区间）', () => {
  const h = harness({ muteChannels: ['d'] });
  try {
    send(h.root, 'c', status('基线 c'));
    send(h.root, 'd', status('基线 d'));
    h.startup(); // 首见：跟到尾部，不为历史唤醒
    send(h.root, 'd', status('别的管线的活'));

    const r = h.onChannel('d');
    assert.equal(r.status, 0, '静音通道不该开轮（exit 2 才是唤醒）');
    assert.doesNotMatch(r.stdout, /别的管线的活/, 'stdout 是唤醒载荷，静音消息不能混进去');
    assert.match(h.hookLog(), /"mode":"suppressed-by-mute"/);
    assert.match(h.hookLog(), /"reason":"muted"/);
    assert.match(h.hookLog(), /"fromSeq":2,"toSeq":2/);
    assert.equal(h.cursor('d').lastSeq, 2, '指针必须照推，否则解除静音会把历史一次性叫一遍');

    // 解除静音：不补叫历史（无新消息 → 仍不唤醒）
    h.setAttention({});
    const r2 = h.onChannel('d');
    assert.equal(r2.status, 0);
    assert.doesNotMatch(r2.stdout, /别的管线的活/, '解除静音后不补叫历史');
  } finally { fs.rmSync(h.root, { recursive: true, force: true }); }
});

test('focusChannel：焦点通道与它的 -decision 照常唤醒，其余通道 suppressed not-in-focus（人闸不被静音）', () => {
  const h = harness({ focusChannel: 'c' });
  try {
    saveCard(h.root, { id: HUMAN, name: 'yu', host: 'local-panel', kind: 'human', channels: ['c', 'c-decision'] });
    send(h.root, 'c', status('基线'));
    send(h.root, 'd', status('基线'));
    send(h.root, 'c-decision', status('基线'));
    h.startup();

    send(h.root, 'd', status('不在焦点上'));
    const rd = h.onChannel('d');
    assert.equal(rd.status, 0);
    assert.match(h.hookLog(), /"reason":"not-in-focus"/);

    send(h.root, 'c', status('在焦点上'));
    const rc = h.onChannel('c');
    assert.equal(rc.status, 2, '焦点通道照常唤醒');
    assert.match(rc.stdout, /在焦点上/);

    send(h.root, 'c-decision', { from: HUMAN, act: 'approve', requiresHuman: true, payload: { text: '批', artifacts: [] } });
    const rg = h.onChannel('c-decision');
    assert.equal(rg.status, 2, '焦点通道的闸也必须唤醒——人闸不能被静音');
  } finally { fs.rmSync(h.root, { recursive: true, force: true }); }
});

test('mute 连坐：写基名 `d` → `d-decision` 一起静；写全名 `e-decision` → 只静它一个', () => {
  const h = harness({ muteChannels: ['d', 'e-decision'] });
  try {
    // 人闸卡片必须有：否则 approve 本来就会因「非 human」被压制，测不出连坐是否生效（变异验证抓出来的）
    saveCard(h.root, { id: HUMAN, name: 'yu', host: 'local-panel', kind: 'human', channels: ['d', 'd-decision', 'e', 'e-decision'] });
    send(h.root, 'd', status('基线'));
    send(h.root, 'd-decision', status('基线'));
    send(h.root, 'e', status('基线'));
    send(h.root, 'e-decision', status('基线'));
    h.startup();

    send(h.root, 'd-decision', { from: HUMAN, act: 'approve', requiresHuman: true, payload: { text: '批', artifacts: [] } });
    assert.equal(h.onChannel('d-decision').status, 0, '基名连坐：d 静音则 d-decision 也不叫');

    send(h.root, 'e', status('e 照叫'));
    const re = h.onChannel('e');
    assert.equal(re.status, 2, '写的是 e-decision，不该连坐 e 本身');
    assert.match(re.stdout, /e 照叫/);

    send(h.root, 'e-decision', { from: HUMAN, act: 'approve', requiresHuman: true, payload: { text: '批', artifacts: [] } });
    assert.equal(h.onChannel('e-decision').status, 0, '显式写全名：只静它一个');
  } finally { fs.rmSync(h.root, { recursive: true, force: true }); }
});

test('selfIdentity：自己发的消息不叫醒自己（自激），别人的照叫；全自发表 → 不叫只推进', () => {
  const h = harness({ selfIdentity: ME });
  try {
    send(h.root, 'c', status('基线'));
    h.startup();

    send(h.root, 'c', status('我自己发的'));
    const r1 = h.onChannel('c');
    assert.equal(r1.status, 0, '只有自己的消息时不该叫醒自己');
    assert.match(h.hookLog(), /"self":1/);

    send(h.root, 'c', status('我自己发的2'));
    send(h.root, 'c', { from: 'third@t', act: 'status', payload: { text: '别人发的', artifacts: [] } });
    const r2 = h.onChannel('c');
    assert.equal(r2.status, 2, '别人的消息照叫');
    assert.match(r2.stdout, /别人发的/);
    assert.doesNotMatch(r2.stdout, /我自己发的2/, '同一批里自己的消息不进唤醒载荷');
  } finally { fs.rmSync(h.root, { recursive: true, force: true }); }
});

test('mute 只影响叫醒，不影响可读：被压制的消息仍在通道里（inbox/read 照常）', () => {
  const h = harness({ muteChannels: ['d'] });
  try {
    send(h.root, 'd', status('基线'));
    h.startup();
    send(h.root, 'd', status('静音但可读'));
    const r = h.onChannel('d');
    assert.equal(r.status, 0);
    const msgs = readMessages(h.root, 'd');
    assert.ok(msgs.some(m => m.payload.text === '静音但可读'), '静音不等于丢消息');
    assert.match(h.hookLog(), /"mode":"armed"/);
    assert.match(h.hookLog(), /"wakeChannels":\["c"\]|"wakeChannels":\[\]/, 'armed 要能读出真正会叫醒的通道');
  } finally { fs.rmSync(h.root, { recursive: true, force: true }); }
});
