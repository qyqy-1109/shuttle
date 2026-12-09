import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  joinRoom,
  mutateTask,
  postMessage,
  readRoomEvents,
  readRoomSnapshot,
  resumeHarness,
} from '../src/room.js';
import { createHarnessEngine, isHarnessRoom } from '../src/harness.js';

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-harness-'));
}

test('Harness Phase 1-3: deterministic verifier, retry escalation, and auto reviewer handoff', async () => {
  const home = tmpHome();
  const room = 'work-verify';
  const wakes = [];

  joinRoom({ home, room, agentId: 'qoder-worker', host: 'qoder', role: 'worker' });
  joinRoom({ home, room, agentId: 'claude-reviewer', host: 'claude', role: 'reviewer' });

  const created = mutateTask({
    home,
    room,
    from: 'qoder-worker',
    action: 'create',
    title: '实现核心逻辑',
    assignee: 'qoder-worker',
    reviewer: 'claude-reviewer',
    verifyCmd: 'node -e "process.exit(0)"',
    maxRetries: 2,
  });
  const taskId = created.tasks[0].id;
  mutateTask({ home, room, from: 'qoder-worker', action: 'claim', taskId });

  // 1) 提交带 verifyCmd 的 review：先进 verifying 且暂不唤醒 reviewer
  const sub1 = mutateTask({ home, room, from: 'qoder-worker', action: 'submit_review', taskId, result: '首次提交' });
  assert.equal(sub1.task.status, 'verifying');
  assert.deepEqual(sub1.event.wakeTargets, []);

  // 2) 模拟验证失败（第 1/2 次）：应打回 in_progress 并唤醒 qoder-worker
  let shouldPass = false;
  const harness = createHarnessEngine({
    home,
    triggerWake: (ev) => wakes.push({ type: ev.type, targets: ev.wakeTargets }),
    verifyRunner: async () => ({
      ok: shouldPass,
      exitCode: shouldPass ? 0 : 1,
      timedOut: false,
      durationMs: 42,
      summary: shouldPass ? 'ok' : 'unit test failed',
      outputTail: shouldPass ? 'all green' : 'AssertionError: expected 3 got 1',
      ranAt: Date.now(),
    }),
  });

  await harness.runTaskVerification({ roomId: room, taskId, workspace: home });
  let snap = readRoomSnapshot({ home, room });
  let t = snap.tasks.find(x => x.id === taskId);
  assert.equal(t.status, 'in_progress');
  assert.equal(t.retryCount, 1);
  assert.match(t.reviewNote, /AssertionError/);
  assert.equal(wakes[0].type, 'task.verify_fail');
  assert.deepEqual(wakes[0].targets, ['qoder-worker']);

  // 3) 第二次仍失败（达到 maxRetries=2）：升级 escalated + 发 harness.alert
  mutateTask({ home, room, from: 'qoder-worker', action: 'submit_review', taskId, result: '第二次提交' });
  await harness.runTaskVerification({ roomId: room, taskId, workspace: home });
  snap = readRoomSnapshot({ home, room });
  t = snap.tasks.find(x => x.id === taskId);
  assert.equal(t.status, 'escalated');
  assert.equal(t.retryCount, 2);
  assert.equal(snap.harnessMode, 'paused_for_human');

  // 4) 人类一键 resumeHarness 重启该任务，再提交并通过验证 → 自动进入 review 并唤醒 claude-reviewer
  const resumed = resumeHarness({ home, room, from: 'human', taskId });
  assert.equal(resumed.room.harnessMode, 'running');
  assert.equal(resumed.room.tasks.find(x => x.id === taskId).status, 'in_progress');
  assert.equal(resumed.room.tasks.find(x => x.id === taskId).retryCount, 0);

  shouldPass = true;
  mutateTask({ home, room, from: 'qoder-worker', action: 'submit_review', taskId, result: '修好了' });
  await harness.runTaskVerification({ roomId: room, taskId, workspace: home });
  snap = readRoomSnapshot({ home, room });
  t = snap.tasks.find(x => x.id === taskId);
  assert.equal(t.status, 'review');
  assert.equal(t.lastVerify.ok, true);
  assert.equal(wakes.at(-1).type, 'task.verify_pass');
  assert.deepEqual(wakes.at(-1).targets, ['claude-reviewer']);
});

test('Harness anti-spin budget: task.update does NOT reset noProgressTurns, lounge is exempt, and worker crash alerts', () => {
  const home = tmpHome();
  const room = 'work-spin';
  const wakes = [];
  const harness = createHarnessEngine({
    home,
    triggerWake: (ev) => wakes.push({ type: ev.type, targets: ev.wakeTargets }),
  });

  joinRoom({ home, room, agentId: 'dsh-lead', host: 'dsh', role: 'lead' });
  joinRoom({ home, room, agentId: 'claude-worker', host: 'claude', role: 'worker' });
  joinRoom({ home, room, agentId: 'qoder-worker', host: 'qoder', role: 'worker' });

  const c = mutateTask({ home, room, from: 'dsh-lead', action: 'create', title: '讨论架构' });
  const tid = c.tasks[0].id;

  // 连续 3 轮 AI 纯消息（中途夹杂 task.update 改描述，不得绕过空转计数！）
  const m1 = postMessage({ home, room, from: 'claude-worker', to: ['qoder-worker'], kind: 'question', text: '命名用 A 还是 B？' });
  harness.onRoomEvent(m1.event, m1.room);
  mutateTask({ home, room, from: 'qoder-worker', action: 'update', taskId: tid, description: '微调描述试图绕过' });
  const m2 = postMessage({ home, room, from: 'qoder-worker', to: ['claude-worker'], kind: 'question', text: '我觉得 B 更好' });
  harness.onRoomEvent(m2.event, m2.room);
  const m3 = postMessage({ home, room, from: 'claude-worker', to: ['qoder-worker'], kind: 'question', text: '那再对齐下 C？' });
  assert.equal(m3.room.noProgressTurns, 3);
  harness.onRoomEvent(m3.event, m3.room);

  const snap = readRoomSnapshot({ home, room });
  assert.equal(snap.harnessMode, 'converging');
  const alerts = readRoomEvents({ home, room }).filter(e => e.type === 'harness.alert');
  assert.ok(alerts.some(a => a.data?.code === 'discussion_budget'));
  assert.ok(wakes.some(w => w.targets.includes('dsh-lead')));

  // 收敛锁死期间，普通 AI 横向互唤被压制
  const m4 = postMessage({ home, room, from: 'qoder-worker', to: ['claude-worker'], kind: 'question', text: '还想继续聊' });
  assert.deepEqual(m4.event.wakeTargets, []);

  // 茶水间（lounge）完全豁免 Harness
  assert.equal(isHarnessRoom('lounge'), false);
  joinRoom({ home, room: 'lounge', agentId: 'claude-worker', host: 'claude', role: 'worker' });
  for (let i = 0; i < 4; i++) {
    const lm = postMessage({ home, room: 'lounge', from: 'claude-worker', to: ['human'], kind: 'info', text: `摸鱼 ${i}` });
    harness.onRoomEvent(lm.event, lm.room);
  }
  const loungeSnap = readRoomSnapshot({ home, room: 'lounge' });
  assert.equal(loungeSnap.noProgressTurns, 0);
  assert.equal(loungeSnap.harnessMode, 'idle');

  // Worker 静默退出：首次自动重试，二次升级 error 卡片
  let retried = 0;
  const curSnapBeforeWorker = readRoomSnapshot({ home, room });
  harness.onWorkerStart({ roomId: room, hostId: 'qoder', startSeq: curSnapBeforeWorker.lastSeq });
  harness.onWorkerExit({ roomId: room, hostId: 'qoder', agentId: 'qoder-worker', code: 0, failed: false, retryWakeFn: () => { retried++; } });
  const aAfter1 = readRoomEvents({ home, room }).filter(e => e.type === 'harness.alert');
  assert.ok(aAfter1.some(a => a.data?.code === 'worker_silent_retry'));

  const snap2 = readRoomSnapshot({ home, room });
  harness.onWorkerStart({ roomId: room, hostId: 'qoder', startSeq: snap2.lastSeq });
  harness.onWorkerExit({ roomId: room, hostId: 'qoder', agentId: 'qoder-worker', code: 1, failed: true, error: 'boom', retryWakeFn: () => { retried++; } });
  const aAfter2 = readRoomEvents({ home, room }).filter(e => e.type === 'harness.alert');
  assert.ok(aAfter2.some(a => a.data?.code === 'worker_crash'));
  assert.equal(readRoomSnapshot({ home, room }).harnessMode, 'paused_for_human');
});
