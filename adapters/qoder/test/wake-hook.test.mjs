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

    // 4. Stop 防掉线守卫：当 qoder 刚发言（status === 'working'）却试图直接结束回合时，返回 decision=block 提醒挂起 shuttle_wait；stop_hook_active=true 时无条件放行
    setAgentPresence({ home, room: 'main', agentId: 'qoder-worker', status: 'working' });
    const stopBlock = runHook({
      home,
      stdinObj: { hook_event_name: 'Stop', stop_hook_active: false },
    });
    assert.equal(stopBlock.status, 0);
    const stopJson = JSON.parse(stopBlock.stdout.trim());
    assert.equal(stopJson.decision, 'block');
    assert.match(stopJson.reason, /shuttle_wait/);

    const stopPass = runHook({
      home,
      stdinObj: { hook_event_name: 'Stop', stop_hook_active: true },
    });
    assert.equal(stopPass.status, 0);
    assert.equal(stopPass.stdout.trim(), '');

    // 5. 若 Qoder 正在 shuttle_wait 阻塞监听（status === 'waiting'），交给长连接处理，钩子不重复唤醒
    setAgentPresence({ home, room: 'main', agentId: 'qoder-worker', status: 'waiting' });
    postMessage({
      home,
      room: 'main',
      from: 'human',
      to: ['@qoder'],
      kind: 'handoff',
      text: '再来一条',
    });
    const whileWaiting = runHook({
      home,
      stdinObj: {
        hook_event_name: 'FileChanged',
        file_path: mainEventsPath,
        event: 'change',
      },
    });
    assert.equal(whileWaiting.status, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
