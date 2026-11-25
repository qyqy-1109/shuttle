// 唤醒重复投递回归（2026-11-25 用户报「串线」）：已宣布过的消息不许在下次唤醒里重发。
//
// 背景：deliver 曾从 lastSeq+1 重算投递窗口，而 lastSeq 只在「没有新消息的事件」到来时才推进；
// 通道持续有流量时它永远追不上，于是每个事件都把同一段历史重新叫一遍
// （hook.log 实测：同一 count=23、同一批 seq 的 wake 重复出现两三次）。
// 语义修正：投递下界 = max(lastSeq, wakeSeq)——wakeSeq 是「已宣布位」。
//
// 跑法：node --test "adapters/qoder/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureRoot, send } from '../../../src/index.js';

const HOOK = path.resolve(import.meta.dirname, '..', 'hook.mjs');
const OTHER = 'other@t';
const status = (text) => ({ from: OTHER, act: 'status', payload: { text, artifacts: [] } });

function harness() {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-dedup-')));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-dedup-state-'));
  const cursors = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-dedup-cur-'));
  const env = { ...process.env, SHUTTLE_ROOT: root, SHUTTLE_STATE_DIR: state, SHUTTLE_CURSOR_DIR: cursors, SHUTTLE_ATTENTION_FILE: path.join(state, 'none.json') };
  const run = (ev) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(ev), env, encoding: 'utf8' });
  const onChannel = () => run({ hook_event_name: 'FileChanged', file_path: path.join(root, 'channels', 'c.jsonl') });
  const startup = () => run({ hook_event_name: 'CwdChanged' });
  const cursor = () => JSON.parse(fs.readFileSync(path.join(cursors, 'cursor-c.json'), 'utf8'));
  return { root, onChannel, startup, cursor };
}

test('已宣布未确认的消息不重发：第二次唤醒只含新消息，安静后游标才推进', () => {
  const h = harness();
  try {
    send(h.root, 'c', status('基线'));
    h.startup(); // seed

    send(h.root, 'c', status('第一条'));
    send(h.root, 'c', status('第二条'));
    const r1 = h.onChannel();
    assert.equal(r1.status, 2, '有新消息应唤醒');
    assert.match(r1.stdout, /第一条/);
    assert.match(r1.stdout, /第二条/);

    send(h.root, 'c', status('第三条'));
    const r2 = h.onChannel();
    assert.equal(r2.status, 2);
    assert.match(r2.stdout, /第三条/, '新消息必须照投');
    assert.doesNotMatch(r2.stdout, /第一条|第二条/, '已宣布过的消息不许重发（串线的根因）');

    // 安静事件：确认消费，lastSeq 推进到尾部
    const r3 = h.onChannel();
    assert.equal(r3.status, 0);
    const cur = h.cursor();
    assert.equal(cur.lastSeq, cur.wakeSeq, '安静后已确认位追上已宣布位');
    assert.equal(cur.lastSeq, 4, '尾部 seq = 4');
  } finally { fs.rmSync(h.root, { recursive: true, force: true }); }
});
