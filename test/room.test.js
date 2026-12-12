import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  deriveRoomForWorkspace,
  resolveRoomTarget,
  setActiveRoom,
  joinRoom,
  syncRoom,
  updateContext,
  archiveRoomRound,
  postMessage,
  waitForWake,
  parseWorkerStreamLine,
} from '../src/index.js';

test('workspace room derivation matches root, subdirectories, and linked worktrees', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-ws-'));
  try {
    const repo = path.join(tmp, 'my-app');
    const sub = path.join(repo, 'packages', 'api');
    const wt = path.join(tmp, 'my-app-wt');
    fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'wt1'), { recursive: true });
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(
      path.join(wt, '.git'),
      `gitdir: ${path.join(repo, '.git', 'worktrees', 'wt1').replace(/\\/g, '/')}\n`,
      'utf8',
    );

    const r1 = deriveRoomForWorkspace(repo);
    const r2 = deriveRoomForWorkspace(sub);
    const r3 = deriveRoomForWorkspace(wt);
    assert.equal(r1.roomId, r2.roomId);
    assert.equal(r1.roomId, r3.roomId);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scratch workspaces converge into active main room, context sync, and round cleanup', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-room-'));
  try {
    setActiveRoom(home, { roomId: 'main', projectName: '主协同室', workspace: null });
    const scratch = resolveRoomTarget({ home, workspace: os.tmpdir() });
    assert.equal(scratch.roomId, 'main');

    joinRoom({ home, room: 'main', agentId: 'dsh-worker', host: 'dsh', role: 'worker' });
    updateContext({ home, room: 'main', from: 'human', goal: 'Simplify architecture', key: 'branch', value: 'main' });
    postMessage({ home, room: 'main', from: 'human', to: ['@dsh'], kind: 'question', text: 'Check API layer' });

    const synced = syncRoom({ home, room: 'main', agentId: 'dsh-worker' });
    assert.equal(synced.room.goal, 'Simplify architecture');
    assert.equal(synced.room.context.branch.value, 'main');
    assert.ok(synced.events.some(e => e.type === 'message' && e.data.text === 'Check API layer'));

    const cleared = archiveRoomRound({ home, room: 'main', onlyDone: false, clearGoal: true });
    assert.equal(cleared.archived, true);
    assert.equal(cleared.room.lastSeq, 0);
    assert.equal(cleared.room.goal, '');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('waitForWake wakes targeted host/role in real time and ignores unrelated info messages', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-wake-'));
  try {
    joinRoom({ home, room: 'main', agentId: 'dsh-worker', host: 'dsh', role: 'worker' });

    const waitPromise = waitForWake({
      home,
      room: 'main',
      agentId: 'dsh-worker',
      host: 'dsh',
      role: 'worker',
      timeoutMs: 3000,
    });
    await new Promise(r => setTimeout(r, 60));

    // AI info message to human does NOT wake peer AI
    postMessage({ home, room: 'main', from: 'codex-peer', to: ['human'], kind: 'info', text: 'Done reviewing' });
    // Targeted message wakes DSH immediately
    postMessage({ home, room: 'main', from: 'human', to: ['@dsh'], kind: 'question', text: 'Ping DSH' });

    const res = await waitPromise;
    assert.equal(res.woke, true);
    assert.equal(res.events.length, 1);
    assert.equal(res.events[0].data.text, 'Ping DSH');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('cli-runner stream-json parser extracts tool activity summaries and results', () => {
  const toolAct = parseWorkerStreamLine(JSON.stringify({
    type: 'assistant',
    session_id: 'sess-123',
    message: {
      content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/workflows.js' } }],
    },
  }));
  assert.equal(toolAct.sessionId, 'sess-123');
  assert.equal(toolAct.logLevel, 'tool');
  assert.match(toolAct.logText, /src\/workflows\.js/);

  const errRes = parseWorkerStreamLine(JSON.stringify({
    type: 'result',
    is_error: true,
    result: 'Quota exceeded',
  }));
  assert.equal(errRes.done, true);
  assert.equal(errRes.isError, true);
  assert.equal(errRes.errorText, 'Quota exceeded');
});
