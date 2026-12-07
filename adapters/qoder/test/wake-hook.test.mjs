import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  postMessage,
  readRoomSnapshot,
  setAgentPresence,
} from '../../../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const HOOK_PATH = path.resolve(here, '..', 'wake-hook.mjs');

function runHook({ home, args = [], stdinObj = null }) {
  const input = stdinObj ? JSON.stringify(stdinObj) : '';
  return spawnSync(process.execPath, [HOOK_PATH, '--home', home, ...args], {
    input,
    encoding: 'utf8',
    timeout: 10000,
  });
}

test('Qoder wake-hook: --register mounts watchPaths (exit 0), FileChanged cold-joins and wakes on human message (exit 2), and suppresses self/waiting loops', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-qoder-hook-'));
  try {
    // 1. SessionStart (--register) 自动创建主协同室并返回 watchPaths，状态码恒为 0
    const reg = runHook({
      home,
      args: ['--register'],
      stdinObj: { hook_event_name: 'SessionStart' },
    });
    assert.equal(reg.status, 0);
    const regJson = JSON.parse(reg.stdout.trim());
    assert.equal(regJson.hookSpecificOutput.hookEventName, 'SessionStart');
    const mainEventsPath = path.join(home, 'rooms', 'main', 'events.jsonl').replace(/\\/g, '/');
    assert.ok(regJson.hookSpecificOutput.watchPaths.includes(mainEventsPath));

    // 2. 人类在总控台广播“你们好”，FileChanged 自动将 qoder-worker 落座登记并以 exit 2 触发 asyncRewake
    postMessage({
      home,
      room: 'main',
      from: 'human',
      to: ['*'],
      kind: 'question',
      text: '你们好',
    });

    const wake = runHook({
      home,
      stdinObj: {
        hook_event_name: 'FileChanged',
        file_path: mainEventsPath,
        event: 'change',
      },
    });
    assert.equal(wake.status, 2);
    assert.match(wake.stdout, /你们好/);
    assert.match(wake.stdout, /shuttle_send/);

    const snapAfterWake = readRoomSnapshot({ home, room: 'main' });
    assert.ok(snapAfterWake.agents.some(a => a.id === 'qoder-worker' && a.host === 'qoder'));

    // 3. 紧接着由自身入席或自身回帖触发的 FileChanged 必须静默放行（exit 0，防自激死循环）
    postMessage({
      home,
      room: 'main',
      from: 'qoder-worker',
      to: ['*'],
      kind: 'info',
      text: 'Qoder 收到！',
    });
    const selfCheck = runHook({
      home,
      stdinObj: {
        hook_event_name: 'FileChanged',
        file_path: mainEventsPath,
        event: 'change',
      },
    });
    assert.equal(selfCheck.status, 0);

    // 4. Stop 静默保活：回合结束绝不阻断（不输出 decision=block），而是静默将 Qoder 刷新为 waiting 零轮询待命态
    setAgentPresence({ home, room: 'main', agentId: 'qoder-worker', status: 'working' });
    const stopRefresh = runHook({
      home,
      stdinObj: { hook_event_name: 'Stop', stop_hook_active: false },
    });
    assert.equal(stopRefresh.status, 0);
    assert.equal(stopRefresh.stdout.trim(), '');
    const snapAfterStop = readRoomSnapshot({ home, room: 'main' });
    assert.equal(snapAfterStop.agents.find(a => a.id === 'qoder-worker').status, 'waiting');

    // 5. 若刚进入 <4s 的瞬态短 wait 测试窗口，交给长连接处理，钩子不重复唤醒
    setAgentPresence({ home, room: 'main', agentId: 'qoder-worker', status: 'waiting' });
    postMessage({
      home,
      room: 'main',
      from: 'human',
      to: ['@qoder'],
      kind: 'handoff',
      text: '再来一条',
    });
    const whileShortWait = runHook({
      home,
      stdinObj: {
        hook_event_name: 'FileChanged',
        file_path: mainEventsPath,
        event: 'change',
      },
    });
    assert.equal(whileShortWait.status, 0);

    // 6. 新建独立房间（如 check_mago）时，统一全局门铃文件 qoder-doorbell.json 被敲响，
    //    FileChanged 仅监听门铃即可精准定位新房间并唤醒 Qoder（exit 2），无需重启或改 settings.json！
    const doorbellPath = path.join(home, 'qoder-doorbell.json').replace(/\\/g, '/');
    assert.ok(regJson.hookSpecificOutput.watchPaths.includes(doorbellPath));
    postMessage({
      home,
      room: 'check_mago',
      from: 'human',
      to: ['@qoder'],
      kind: 'handoff',
      text: '进新房间调研 AI 获客',
    });
    const customRoomWake = runHook({
      home,
      stdinObj: {
        hook_event_name: 'FileChanged',
        file_path: doorbellPath,
        event: 'change',
      },
    });
    assert.equal(customRoomWake.status, 2);
    assert.match(customRoomWake.stdout, /check_mago/);
    assert.match(customRoomWake.stdout, /进新房间调研 AI 获客/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
