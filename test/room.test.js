import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  deriveRoomForWorkspace,
  setActiveRoom,
  validateRoomId,
  joinRoom,
  syncRoom,
  updateContext,
  mutateTask,
  archiveRoomRound,
  quietRoom,
  setFloorMode,
  MAX_AUTONOMOUS_WAKE_HOPS,
  removeRoomAgent,
  inviteRoomAgent,
  manageClaim,
  postMessage,
  waitForWake,
  rebuildRoomState,
  parseWorkerStreamLine,
  readWorkerSessions,
  clearWorkerSession,
  ClaimConflictError,
  RoomAccessDeniedError,
  ValidationError,
} from '../src/index.js';

function withTempEnv(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-v2-home-'));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-v2-ws-'));
  fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'src', 'sub'), { recursive: true });
  const cleanup = () => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  };
  const res = fn({ home, ws });
  if (res && typeof res.then === 'function') {
    return res.finally(cleanup);
  }
  cleanup();
  return res;
}

test('workspace room derivation matches root, subdirectories, and linked worktrees', () => withTempEnv(({ ws }) => {
  const fromRoot = deriveRoomForWorkspace(ws);
  const fromSub = deriveRoomForWorkspace(path.join(ws, 'src', 'sub'));
  assert.equal(fromRoot.roomId, fromSub.roomId);

  // 模拟 linked git worktree (.git 为指向主树 .git/worktrees/codex 的文件)
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-wt-'));
  try {
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(ws, '.git', 'worktrees', 'codex')}\n`, 'utf8');
    const fromWt = deriveRoomForWorkspace(wt);
    assert.equal(fromWt.roomId, fromRoot.roomId);
  } finally {
    fs.rmSync(wt, { recursive: true, force: true });
  }

  assert.throws(() => validateRoomId('../escape'), ValidationError);
  assert.throws(() => validateRoomId('UpperCase'), ValidationError);
}));

test('shared context, task dependency DAG, path claim protection, and review handoff', () => withTempEnv(({ home, ws }) => {
  const target = { home, workspace: ws };

  const lead = joinRoom({ ...target, agentId: 'agy-lead', host: 'antigravity', role: 'lead' });
  const backend = joinRoom({ ...target, agentId: 'claude-backend', host: 'claude', role: 'backend' });
  const frontend = joinRoom({ ...target, agentId: 'qoder-frontend', host: 'qoder', role: 'frontend' });
  const reviewer = joinRoom({ ...target, agentId: 'codex-reviewer', host: 'codex', role: 'reviewer' });
  assert.equal(lead.room.roomId, reviewer.room.roomId);

  // Lead 置顶总目标与共享接口契约
  updateContext({
    ...target,
    from: 'agy-lead',
    goal: 'Build JWT auth end-to-end',
    key: 'api_contract',
    value: 'POST /api/login -> { token, expiresAt }',
  });

  const syncedFe = syncRoom({ ...target, agentId: 'qoder-frontend' });
  assert.equal(syncedFe.room.goal, 'Build JWT auth end-to-end');
  assert.equal(syncedFe.room.context.api_contract.value, 'POST /api/login -> { token, expiresAt }');

  // Lead 一次性批量建 3 个任务：T1(backend)、T2(frontend) 可立即开工，T3(reviewer) 依赖 T1 & T2
  const created = mutateTask({
    ...target,
    from: 'agy-lead',
    action: 'create',
    tasks: [
      { title: 'Auth API', role: 'backend', paths: ['src/api/'] },
      { title: 'Login Form', role: 'frontend', paths: ['src/ui/'] },
      { title: 'Full Integration Review', role: 'reviewer', dependsOn: ['T1', 'T2'] },
    ],
  });
  assert.deepEqual(created.tasks.map(t => t.id), ['T1', 'T2', 'T3']);
  // 只有 T1 和 T2 满足依赖，因此唤醒列表只包含 @backend 与 @frontend，不会提前吵醒 @reviewer
  assert.deepEqual(created.event.wakeTargets.sort(), ['@backend', '@frontend']);

  // Backend 认领 T1，自动锁住 src/api/
  mutateTask({ ...target, from: 'claude-backend', action: 'claim', taskId: 'T1' });

  // Frontend 试图越界抢占 src/api/login.js -> 必须被路径锁拦截
  assert.throws(
    () => manageClaim({ ...target, from: 'qoder-frontend', action: 'claim', paths: ['src/api/login.js'] }),
    ClaimConflictError,
  );

  // Frontend 认领自己的 T2 (src/ui/) -> 正常通过
  mutateTask({ ...target, from: 'qoder-frontend', action: 'claim', taskId: 'T2' });

  // Backend 提交 Review -> 自动释放 T1 文件锁并定向唤醒 @reviewer
  const sub = mutateTask({
    ...target,
    from: 'claude-backend',
    action: 'submit_review',
    taskId: 'T1',
    result: 'Implemented src/api/login.js',
  });
  assert.ok(sub.event.wakeTargets.includes('@reviewer'));

  // Reviewer 打回修改 -> 定向唤醒原负责人 claude-backend
  const reqChg = mutateTask({
    ...target,
    from: 'codex-reviewer',
    action: 'request_changes',
    taskId: 'T1',
    reviewNote: 'Missing rate limit check',
  });
  assert.deepEqual(reqChg.event.wakeTargets, ['claude-backend']);
  assert.equal(reqChg.task.status, 'in_progress');

  // Reviewer 批准 T1 完成：此时 T2 尚未完成，T3 仍未解锁
  const app1 = mutateTask({ ...target, from: 'codex-reviewer', action: 'approve', taskId: 'T1', reviewNote: 'LGTM' });
  assert.deepEqual(app1.unlockedTasks, []);

  // Frontend 完成 T2 -> T3 的前置依赖 [T1, T2] 全部满足，自动解锁 T3 并唤醒 @reviewer！
  const done2 = mutateTask({ ...target, from: 'qoder-frontend', action: 'done', taskId: 'T2', result: 'Login form ready' });
  assert.deepEqual(done2.unlockedTasks, ['T3']);
  assert.ok(done2.event.wakeTargets.includes('@reviewer'));

  // 验证灾难恢复：删掉 state.json，从 events.jsonl 重建后状态完全一致
  const stateFile = path.join(home, 'rooms', lead.room.roomId, 'state.json');
  fs.unlinkSync(stateFile);
  const rebuilt = rebuildRoomState(target);
  assert.equal(rebuilt.goal, 'Build JWT auth end-to-end');
  assert.equal(rebuilt.tasks.T1.status, 'done');
  assert.equal(rebuilt.tasks.T2.status, 'done');
  assert.equal(rebuilt.tasks.T3.status, 'todo');
}));

test('waitForWake wakes targeted role in real time and ignores unrelated traffic', async () => withTempEnv(async ({ home, ws }) => {
  const target = { home, workspace: ws };
  joinRoom({ ...target, agentId: 'claude-backend', host: 'claude', role: 'backend' });
  joinRoom({ ...target, agentId: 'qoder-frontend', host: 'qoder', role: 'frontend' });

  const t0 = Date.now();
  const backendWait = waitForWake({ ...target, agentId: 'claude-backend', role: 'backend', timeoutMs: 4000 });

  // 先给 @frontend 发一条消息：@backend 不应被误唤醒
  await new Promise(r => setTimeout(r, 60));
  postMessage({ ...target, from: 'agy-lead', to: ['@frontend'], kind: 'handoff', text: 'Only for frontend' });

  // 再给 @backend 发交接消息：@backend 应立即唤醒
  await new Promise(r => setTimeout(r, 60));
  postMessage({ ...target, from: 'qoder-frontend', to: ['@backend'], kind: 'handoff', text: 'Need /api/me endpoint' });

  const res = await backendWait;
  const elapsed = Date.now() - t0;
  assert.equal(res.woke, true);
  assert.equal(res.events.length, 1);
  assert.equal(res.events[0].data.text, 'Need /api/me endpoint');
  assert.ok(elapsed < 2500, `Expected fast wake, got ${elapsed}ms`);
}));

test('human UX: scratch workspaces converge into active main room, heartbeat keep-alive, and round cleanup', async () => withTempEnv(async ({ home }) => {
  const dshScratch = 'C:/Users/Alice/Documents/deepseek-harness/default-workspace';
  const qoderScratch = 'C:/Users/Alice/Documents/Qoder/2026-12-05/1287fbee';

  const a = joinRoom({ home, workspace: dshScratch, agentId: 'dsh-backend', host: 'dsh', role: 'backend' });
  const b = joinRoom({ home, workspace: qoderScratch, agentId: 'qoder-reviewer', host: 'qoder', role: 'reviewer' });
  assert.equal(a.room.roomId, 'main');
  assert.equal(b.room.roomId, 'main', 'DSH and Qoder scratch chats must converge into main room');

  // 人类在群聊中发话唤醒，返回值必须附带 replyInstruction 提醒回传 shuttle_send
  const waitP = waitForWake({ home, agentId: 'dsh-backend', role: 'backend', timeoutMs: 2000 });
  await new Promise(r => setTimeout(r, 40));
  postMessage({ home, from: 'human', to: ['*'], text: '你们好' });
  const woke = await waitP;
  assert.equal(woke.woke, true);
  assert.match(woke.replyInstruction, /shuttle_send/);

  // 按软件名 @dsh 也能精准唤醒 dsh-backend，且不会误唤醒 qoder-reviewer
  const dshHostWait = waitForWake({ home, agentId: 'dsh-backend', host: 'dsh', role: 'backend', timeoutMs: 2000 });
  await new Promise(r => setTimeout(r, 40));
  postMessage({ home, from: 'human', to: ['@dsh'], text: 'DSH 请帮我看一下接口' });
  const wokeByHost = await dshHostWait;
  assert.equal(wokeByHost.woke, true);
  assert.equal(wokeByHost.events[0].data.text, 'DSH 请帮我看一下接口');

  // 正常等待周期结束返回 heartbeat + autoContinue，不误导模型宣布下线
  const hb = await waitForWake({ home, agentId: 'dsh-backend', role: 'backend', timeoutMs: 120 });
  assert.equal(hb.woke, false);
  assert.equal(hb.reason, 'heartbeat');
  assert.equal(hb.autoContinue, true);

  // 任务重开、删除、归档新一轮与离线成员清理
  mutateTask({ home, from: 'human', action: 'create', title: 'Task A', role: 'backend' });
  mutateTask({ home, from: 'human', action: 'create', title: 'Task B', role: 'reviewer' });
  mutateTask({ home, from: 'dsh-backend', action: 'done', taskId: 'T1' });
  const reop = mutateTask({ home, from: 'human', action: 'reopen', taskId: 'T1' });
  assert.equal(reop.task.status, 'todo');
  mutateTask({ home, from: 'dsh-backend', action: 'done', taskId: 'T1' });

  const archived = archiveRoomRound({ home, from: 'human', onlyDone: true });
  assert.deepEqual(archived.room.tasks.map(t => t.id), ['T2']);

  mutateTask({ home, from: 'human', action: 'delete', taskId: 'T2' });
  const afterRemove = removeRoomAgent({ home, from: 'human', targetAgentId: 'qoder-reviewer' });
  assert.deepEqual(afterRemove.room.agents.map(x => x.id), ['dsh-backend']);

  // 切换焦点房间后，新进场的默认 Agent 自动进入新焦点房间
  setActiveRoom(home, { roomId: 'project-x', projectName: 'X 项目' });
  const c = joinRoom({ home, agentId: 'claude-lead', host: 'claude', role: 'lead' });
  assert.equal(c.room.roomId, 'project-x');
}));

test('anti-snowball & congestion control: AI info messages do not force-wake peers, autonomous hop circuit breaker caps ping-pong, and quietRoom flushes backlog silently', async () => withTempEnv(async ({ home }) => {
  joinRoom({ home, agentId: 'dsh-worker', host: 'dsh', role: 'worker' });
  joinRoom({ home, agentId: 'codex-worker', host: 'codex', role: 'worker' });

  // 1. AI 发送 kind="info" 仅入账展示，绝不把其他 AI 唤醒造成连环刷屏；而 human 发送任意消息照常唤醒
  const infoFromAi = postMessage({ home, from: 'codex-worker', to: ['*'], kind: 'info', text: 'Codex 已入席待命' });
  assert.deepEqual(infoFromAi.event.wakeTargets, []);

  const infoFromHuman = postMessage({ home, from: 'human', to: ['*'], kind: 'info', text: '大家好' });
  assert.deepEqual(infoFromHuman.event.wakeTargets, ['*']);

  // 2. AI 之间显式用 question / handoff 互唤最多连续 MAX_AUTONOMOUS_WAKE_HOPS 轮，超出自动熔断止唤
  for (let i = 0; i < MAX_AUTONOMOUS_WAKE_HOPS; i++) {
    const sender = i % 2 === 0 ? 'dsh-worker' : 'codex-worker';
    const receiver = i % 2 === 0 ? 'codex-worker' : 'dsh-worker';
    const hop = postMessage({ home, from: sender, to: [receiver], kind: 'question', text: `Ping ${i + 1}` });
    assert.deepEqual(hop.event.wakeTargets, [receiver]);
    assert.equal(Boolean(hop.circuitBreakerTripped), false);
  }
  const tripped = postMessage({ home, from: 'dsh-worker', to: ['codex-worker'], kind: 'question', text: 'Runaway ping' });
  assert.equal(tripped.circuitBreakerTripped, true);
  assert.deepEqual(tripped.event.wakeTargets, []);

  // 人类一旦再次发话，熔断器立即自动归零恢复
  postMessage({ home, from: 'human', to: ['*'], kind: 'handoff', text: '继续下一阶段' });
  const recovered = postMessage({ home, from: 'dsh-worker', to: ['codex-worker'], kind: 'handoff', text: '交接新接口' });
  assert.deepEqual(recovered.event.wakeTargets, ['codex-worker']);

  // 3. quietRoom 一键清空所有成员未读唤醒积压，且自身 wakeTargets 为空（不会引发“收到！”刷屏）
  const quieted = quietRoom({ home, from: 'human' });
  assert.deepEqual(quieted.event.wakeTargets, []);
  for (const ag of quieted.room.agents) {
    assert.equal(ag.lastReadSeq, quieted.event.seq);
  }
}));

test('kick & invite gate: removing an agent aborts active waitForWake, blocks silent re-join/send across agentId and host, and re-opens only after human invite', async () => withTempEnv(async ({ home }) => {
  joinRoom({ home, agentId: 'qoder-worker', host: 'qoder', role: 'worker' });

  // 挂起中的 shuttle_wait 一旦被人类踢出房间，必须立即中断并返回 kicked=true，绝不借心跳偷偷加回名单
  const hangingWait = waitForWake({ home, agentId: 'qoder-worker', host: 'qoder', role: 'worker', timeoutMs: 5000 });
  await new Promise(r => setTimeout(r, 50));

  const afterKick = removeRoomAgent({ home, from: 'human', targetAgentId: 'qoder-worker' });
  assert.equal(afterKick.room.agents.length, 0);
  assert.equal(afterKick.room.kicked.length, 1);
  assert.equal(afterKick.room.kicked[0].host, 'qoder');

  const waitOut = await hangingWait;
  assert.equal(waitOut.woke, false);
  assert.equal(waitOut.kicked, true);
  assert.equal(waitOut.reason, 'kicked');

  // 被踢出后再次调 waitForWake 不会把席位塞回房间，调 joinRoom / postMessage（即使换了同宿主新名字 qoder-backend）全部被拒绝！
  const retryWait = await waitForWake({ home, agentId: 'qoder-worker', host: 'qoder', timeoutMs: 200 });
  assert.equal(retryWait.kicked, true);
  assert.throws(() => joinRoom({ home, agentId: 'qoder-worker', host: 'qoder', role: 'worker' }), RoomAccessDeniedError);
  assert.throws(() => joinRoom({ home, agentId: 'qoder-backend', host: 'qoder', role: 'backend' }), RoomAccessDeniedError);
  assert.throws(() => postMessage({ home, from: 'qoder-worker', host: 'qoder', text: 'sneak back' }), RoomAccessDeniedError);

  // 人类主动点击「邀请」解除禁入后，才允许重新入席，并携带 @qoder 唤醒目标
  const invited = inviteRoomAgent({ home, from: 'human', targetAgentId: 'qoder-worker', targetHost: 'qoder' });
  assert.equal(invited.room.kicked.length, 0);
  assert.deepEqual(invited.event.wakeTargets, ['@qoder']);

  const rejoined = joinRoom({ home, agentId: 'qoder-worker', host: 'qoder', role: 'worker' });
  assert.equal(rejoined.room.agents.length, 1);
}));

test('v2.5 quiet hard gate, floor modes (moderated/strict/open), and replyToSeq', async () => withTempEnv(async ({ home }) => {
  joinRoom({ home, agentId: 'dsh-worker', host: 'dsh', role: 'worker' });
  joinRoom({ home, agentId: 'codex-worker', host: 'codex', role: 'worker' });

  const humanAsk = postMessage({ home, from: 'human', to: ['*'], kind: 'question', text: '请汇报进度' });
  syncRoom({ home, agentId: 'codex-worker' }); // codex 在收声前已拉取任务开始长思考

  // 人类按下「收声止聊」：开启 quietActive 硬闸门
  const q = quietRoom({ home, from: 'human' });
  assert.equal(q.room.quietActive, true);

  // codex 滞后吐出的收声前旧长文被硬闸门直接拦截丢弃，绝不污染群聊事件流
  const staleReply = postMessage({
    home,
    from: 'codex-worker',
    to: ['*'],
    kind: 'handoff',
    text: '这是一篇收声前就已经在生成的过时长文',
  });
  assert.equal(staleReply.droppedByQuiet, true);
  assert.equal(staleReply.event, null);

  // 人类再次发话后，收声硬闸门自动解除，且支持 replyToSeq 引用锚点
  const reopenHuman = postMessage({
    home,
    from: 'human',
    to: ['dsh-worker'],
    kind: 'question',
    text: '现在只请 DSH 简短回答',
    replyToSeq: humanAsk.event.seq,
  });
  assert.equal(reopenHuman.room.quietActive, false);
  assert.equal(reopenHuman.event.data.replyToSeq, humanAsk.event.seq);

  // 默认 floorMode === 'moderated'：禁止 AI 用 '*' 群发大喇叭唤醒全屋，但允许定向点名队友
  const aiBroadcastModerated = postMessage({ home, from: 'dsh-worker', to: ['*'], kind: 'question', text: '大家怎么看？' });
  assert.deepEqual(aiBroadcastModerated.event.wakeTargets, []);

  const aiDirectedModerated = postMessage({ home, from: 'dsh-worker', to: ['codex-worker'], kind: 'handoff', text: '请接手接口', replyToSeq: reopenHuman.event.seq });
  assert.deepEqual(aiDirectedModerated.event.wakeTargets, ['codex-worker']);
  assert.equal(aiDirectedModerated.event.data.replyToSeq, reopenHuman.event.seq);

  // 切换为 'strict'（仅答人类）：非任务绑定的 AI 定向闲聊也不唤醒其他 AI
  const strictOut = setFloorMode({ home, from: 'human', floorMode: 'strict' });
  assert.equal(strictOut.room.floorMode, 'strict');
  const aiDirectedStrict = postMessage({ home, from: 'dsh-worker', to: ['codex-worker'], kind: 'question', text: '在吗？' });
  assert.deepEqual(aiDirectedStrict.event.wakeTargets, []);

  // 切换为 'open'（自由研讨）：允许 AI 用 '*' 广播唤醒全员头脑风暴
  const openOut = setFloorMode({ home, from: 'human', floorMode: 'open' });
  assert.equal(openOut.room.floorMode, 'open');
  const aiBroadcastOpen = postMessage({ home, from: 'dsh-worker', to: ['*'], kind: 'question', text: '全员自由评审方案' });
  assert.deepEqual(aiBroadcastOpen.event.wakeTargets, ['*']);
}));

test('v3 managed CLI worker stream-json parser and per-room persistent session registry', () => withTempEnv(({ home }) => {
  const initEvt = parseWorkerStreamLine(JSON.stringify({
    type: 'system',
    subtype: 'artifacts_update',
    session_id: 'sess-abc-123',
  }));
  assert.equal(initEvt.sessionId, 'sess-abc-123');

  const toolEvt = parseWorkerStreamLine(JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'lead_id' } }] },
  }));
  assert.match(toolEvt.activity, /检索代码/);

  const mcpEvt = parseWorkerStreamLine(JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'mcp__shuttle__shuttle_send' }] },
  }));
  assert.match(mcpEvt.activity, /发送回复到房间/);

  const errEvt = parseWorkerStreamLine(JSON.stringify({
    type: 'result',
    is_error: true,
    result: 'Rate limit exceeded',
    session_id: 'sess-abc-123',
  }));
  assert.equal(errEvt.done, true);
  assert.equal(errEvt.isError, true);
  assert.match(errEvt.errorText, /Rate limit/);

  const codexEvt = parseWorkerStreamLine(JSON.stringify({
    type: 'item.started',
    item: { type: 'command_execution' },
  }));
  assert.match(codexEvt.activity, /执行命令/);

  // 持久会话账本读写与清理
  const sessDir = path.join(home, 'rooms', 'main');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, 'worker-sessions.json'), JSON.stringify({
    qoder: { sessionId: 'sess-abc-123', agentId: 'qoder-worker', runs: 2 },
  }), 'utf8');
  assert.equal(readWorkerSessions(home, 'main').qoder.sessionId, 'sess-abc-123');
  clearWorkerSession(home, 'main', 'qoder');
  assert.equal(readWorkerSessions(home, 'main').qoder, undefined);
}));
