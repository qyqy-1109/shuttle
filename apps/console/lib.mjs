import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MAIN_ROOM,
  validateRoomId,
  defaultShuttleHome,
  getActiveRoom,
  setActiveRoom,
  listRoomSummaries,
  readRoomSnapshot,
  readRoomEvents,
  joinRoom,
  setAgentPresence,
  syncRoom,
  updateContext,
  archiveRoomRound,
  postMessage,
  generateSetupGuide,
  detectHeadlessRunners,
  detectLocalHosts,
  connectLocalHost,
  disconnectLocalHost,
  readPersonas,
  updatePersona,
  givePersonaTreat,
  readBulletin,
  addBulletinNote,
  likeBulletinNote,
  deleteBulletinNote,
  getWorkspaceGitDiff,
  readRoomWorkflows,
  clearRoomWorkflows,
  cancelWorkflowRun,
  cancelSubagentTask,
  runPeerConsult,
  runRoundtableDebate,
  runWorktreeArena,
  applyArenaCandidate,
  cleanupArenaRun,
  runFanoutSubagents,
  applyFanoutTask,
  cleanupFanoutRun,
  runLoungeChatReplies,
  readProfiles,
  updateProfiles,
  startSupervisedRun,
  executeSupervisedRunbook,
  applySupervisedRun,
  cleanupSupervisedRun,
  ValidationError,
} from '../../src/index.js';

export { getWorkspaceGitDiff, detectLocalHosts, connectLocalHost, disconnectLocalHost };

export const MAX_REQUEST_BYTES = 512 * 1024;

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, '..', '..');
const DEFAULT_MCP_SCRIPT = path.join(REPO_ROOT, 'bin', 'shuttle-mcp.mjs');

export function verifyConsoleRequest(headers = {}, allowedPort) {
  if (headers['x-shuttle-ui'] !== '1') {
    return 'Missing required X-Shuttle-UI: 1 header (CSRF protection)';
  }
  const ct = String(headers['content-type'] || '').toLowerCase();
  if (!ct.includes('application/json')) {
    return 'Content-Type must be application/json';
  }
  const origin = headers.origin;
  if (origin) {
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      return 'Invalid Origin header';
    }
    const validHost = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
    const validPort = !allowedPort || Number(parsed.port) === Number(allowedPort);
    if (!validHost || !validPort) {
      return `Cross-origin request blocked: ${origin}`;
    }
  }
  return null;
}

export function ensureMainRoomExists(home = defaultShuttleHome()) {
  const snap = readRoomSnapshot({ home, room: DEFAULT_MAIN_ROOM });
  if (!snap) {
    updateContext({
      home,
      room: DEFAULT_MAIN_ROOM,
      from: 'system',
      projectName: '主协同室',
    });
  }
}

export function getConsoleOverview({
  home = defaultShuttleHome(),
  userHome = os.homedir(),
  mcpScriptPath = DEFAULT_MCP_SCRIPT,
  defaultWorkspace = null,
} = {}) {
  ensureMainRoomExists(home);
  const active = getActiveRoom(home);
  const setup = generateSetupGuide({ mcpScriptPath, shuttleHome: home });
  const headless = detectHeadlessRunners({ userHome });
  const hosts = detectLocalHosts({ userHome }).map(h => ({
    ...h,
    headlessAvailable: Boolean(headless[h.id]?.available),
  }));
  const rooms = listRoomSummaries(home);
  const profiles = readProfiles(home);
  return {
    home: path.resolve(home).replace(/\\/g, '/'),
    activeRoomId: active.roomId,
    defaultWorkspace: defaultWorkspace ? path.resolve(defaultWorkspace).replace(/\\/g, '/') : null,
    rooms,
    hosts,
    setup,
    profiles,
  };
}

export function getRoomDetail({ home = defaultShuttleHome(), room, limit = 150 } = {}) {
  ensureMainRoomExists(home);
  const targetRoom = room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const snapshot = readRoomSnapshot({ home, room: targetRoom });
  if (!snapshot) {
    return { exists: false, room: null, events: [], workflows: [] };
  }
  const events = readRoomEvents({ home, room: snapshot.roomId }, { fromSeq: 1, limit: Number(limit) || 150 });
  const workflows = readRoomWorkflows(home, snapshot.roomId);
  return {
    exists: true,
    room: snapshot,
    events,
    workflows,
  };
}

export function getRoomGitDiff({ home = defaultShuttleHome(), room, defaultWorkspace = null } = {}) {
  const targetRoom = room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const snap = readRoomSnapshot({ home, room: targetRoom });
  const workspace = snap?.workspace || defaultWorkspace || null;
  const diff = getWorkspaceGitDiff({ workspace });
  return {
    ok: true,
    roomId: targetRoom,
    workspace: workspace ? path.resolve(workspace).replace(/\\/g, '/') : null,
    scope: 'all',
    ...diff,
  };
}

export async function startConsoleWorkflow(body = {}, {
  home = defaultShuttleHome(),
  userHome = os.homedir(),
  defaultWorkspace = null,
  humanId = 'human',
  runnerFn = null,
  onUpdate = null,
} = {}) {
  const mode = String(body.mode || 'debate').trim().toLowerCase();
  const room = body.room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const snap = readRoomSnapshot({ home, room });
  const workspace = body.workspace || snap?.workspace || defaultWorkspace || process.cwd();

  const rawPeers = Array.isArray(body.peers)
    ? body.peers.map(p => String(p || '').trim().replace(/^@+/, '').toLowerCase()).filter(Boolean)
    : [];
  const filteredPeers = (mode === 'arena' || mode === 'code')
    ? rawPeers.filter(p => p !== 'dsh')
    : rawPeers;
  const peers = filteredPeers.length ? filteredPeers : undefined;

  const launch = () => {
    if (mode === 'fanout') {
      return runFanoutSubagents({
        home,
        userHome,
        room,
        workspace,
        from: humanId,
        peers,
        prompt: body.prompt || '',
        tasks: body.tasks,
        maxConcurrency: body.maxConcurrency,
        syncDirty: body.syncDirty !== false,
        runnerFn,
        onUpdate,
      });
    }
    if (mode === 'supervised') {
      return startSupervisedRun({
        home,
        userHome,
        room,
        workspace,
        from: humanId,
        peers,
        prompt: body.prompt,
        verifyCmd: body.verifyCmd || '',
        supervisor: body.supervisor || undefined,
        reviewer: body.reviewer || undefined,
        discussBeforePlan: body.discussBeforePlan,
        pauseAfterPlan: body.pauseAfterPlan,
        maxStepRetries: body.maxStepRetries,
        maxConcurrency: body.maxConcurrency,
        syncDirty: body.syncDirty !== false,
        runnerFn,
        onUpdate,
      });
    }
    if (mode === 'debate') {
      return runRoundtableDebate({
        home,
        userHome,
        room,
        workspace,
        from: humanId,
        peers,
        topic: body.prompt || body.topic,
        rounds: body.rounds ?? 2,
        includeGitDiff: Boolean(body.includeGitDiff),
        runnerFn,
        onUpdate,
      });
    }
    if (mode === 'arena' || mode === 'code') {
      return runWorktreeArena({
        home,
        userHome,
        room,
        workspace,
        from: humanId,
        peers,
        prompt: body.prompt,
        verifyCmd: body.verifyCmd || '',
        syncDirty: body.syncDirty !== false,
        runnerFn,
        onUpdate,
      });
    }
    return runPeerConsult({
      home,
      userHome,
      room,
      workspace,
      from: humanId,
      peers,
      mode: mode === 'ask' ? 'ask' : 'review',
      prompt: body.prompt || '',
      includeGitDiff: body.includeGitDiff !== undefined ? Boolean(body.includeGitDiff) : (mode !== 'ask'),
      runnerFn,
      onUpdate,
    });
  };

  if (body.async === false) {
    const run = await launch();
    return { ok: true, started: true, completed: true, run };
  }

  let initialRun = null;
  let earlySettled = false;
  const promise = Promise.resolve().then(() => launch());
  promise.catch((err) => {
    if (!earlySettled) return;
    // 后台延迟抛错绝不允许变成未处理拒绝打崩整个服务；若已有对应卡片则回写错误状态
    const latest = readRoomWorkflows(home, room)[0];
    if (latest && latest.status === 'running') {
      latest.status = 'error';
      if (latest.kind === 'supervised') latest.phase = 'error';
      latest.error = err?.message || String(err);
      latest.activity = latest.error;
      latest.finishedAt = Date.now();
    }
    onUpdate?.(latest || null);
  });
  await new Promise((resolve, reject) => {
    let done = false;
    const t = setTimeout(() => {
      if (done) return;
      done = true;
      earlySettled = true;
      initialRun = readRoomWorkflows(home, room)[0] || null;
      resolve();
    }, 250);
    promise.then((res) => {
      if (done) return;
      done = true;
      earlySettled = true;
      clearTimeout(t);
      initialRun = res;
      resolve();
    }).catch((err) => {
      if (done) return;
      done = true;
      earlySettled = true;
      clearTimeout(t);
      reject(err);
    });
  });

  return { ok: true, started: true, roomId: room, mode, run: initialRun };
}

export async function resumeConsoleSupervisedRun(body = {}, {
  home = defaultShuttleHome(),
  userHome = os.homedir(),
  runnerFn = null,
  onUpdate = null,
} = {}) {
  const room = body.room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const runId = String(body.runId || '').trim();
  if (!runId) throw new ValidationError('缺少督办任务 runId');

  const launch = () => executeSupervisedRunbook({
    home,
    userHome,
    room,
    runId,
    stepOverrides: Array.isArray(body.stepOverrides) ? body.stepOverrides : null,
    reworkInstruction: String(body.reworkInstruction || '').trim(),
    runnerFn,
    onUpdate,
  });

  if (body.async === false) {
    const run = await launch();
    return { ok: true, resumed: true, completed: true, roomId: room, run };
  }

  let initialRun = null;
  let earlySettled = false;
  const promise = Promise.resolve().then(() => launch());
  promise.catch((err) => {
    if (!earlySettled) return;
    const target = readRoomWorkflows(home, room).find(r => r.id === runId);
    if (target && target.status === 'running') {
      target.status = 'error';
      target.phase = 'error';
      target.error = err?.message || String(err);
      target.activity = target.error;
      target.finishedAt = Date.now();
    }
    onUpdate?.(target || null);
  });
  await new Promise((resolve, reject) => {
    let done = false;
    const t = setTimeout(() => {
      if (done) return;
      done = true;
      earlySettled = true;
      initialRun = readRoomWorkflows(home, room).find(r => r.id === runId) || null;
      resolve();
    }, 250);
    promise.then((res) => {
      if (done) return;
      done = true;
      earlySettled = true;
      clearTimeout(t);
      initialRun = res;
      resolve();
    }).catch((err) => {
      if (done) return;
      done = true;
      earlySettled = true;
      clearTimeout(t);
      reject(err);
    });
  });

  return { ok: true, resumed: true, roomId: room, run: initialRun };
}

export function handleAgentHubRpc(body = {}, { home = defaultShuttleHome() } = {}) {
  const { op, ...params } = body || {};
  const base = { ...params, home };
  switch (op) {
    case 'join': return joinRoom(base);
    case 'sync': return syncRoom(base);
    case 'context': return updateContext(base);
    case 'send': return postMessage(base);
    case 'presence': return setAgentPresence(base);
    case 'snapshot': return readRoomSnapshot({ ...base, room: params.room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM });
    default: throw new ValidationError(`Unknown Hub RPC operation: ${op}`);
  }
}

export function getHomeSnapshot({
  home = defaultShuttleHome(),
  userHome = os.homedir(),
} = {}) {
  const personas = readPersonas(home);
  const bulletin = readBulletin(home);
  const headless = detectHeadlessRunners({ userHome });
  const hosts = detectLocalHosts({ userHome }).map(h => ({
    ...h,
    headlessAvailable: Boolean(headless[h.id]?.available),
  }));
  const rooms = listRoomSummaries(home);

  let loungeDetail = null;
  const loungeSnap = readRoomSnapshot({ home, room: 'lounge' });
  if (loungeSnap) {
    loungeDetail = {
      room: loungeSnap,
      events: readRoomEvents({ home, room: 'lounge' }, { limit: 60 }),
    };
  }

  const activeRoomId = getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const activeWfs = readRoomWorkflows(home, activeRoomId);
  const runningWf = activeWfs.find(w => w.status === 'running') || null;
  const nowMs = Date.now();
  const loungeMsgs = (loungeDetail?.events || []).filter(e => e.type === 'message');

  const hostLive = {};
  for (const h of hosts) {
    const wfItem = runningWf?.items?.[h.id] || null;
    const isFanoutWorking = runningWf?.kind === 'fanout' && Object.values(runningWf.items || {}).some(
      it => it && it.hostId === h.id && (it.status === 'running' || it.status === 'verifying'),
    );
    const isSupWorking = runningWf?.kind === 'supervised' && (
      (runningWf.phase === 'discussing' && (runningWf.peers || []).includes(h.id)) ||
      ((runningWf.phase === 'planning' || runningWf.phase === 'summarizing') && runningWf.supervisor === h.id) ||
      (runningWf.phase === 'reviewing' && runningWf.reviewer === h.id) ||
      (runningWf.phase === 'executing' && (
        runningWf.runbook?.steps?.some(s => (s.status === 'running' || s.status === 'reworking') && s.assignee === h.id) ||
        (runningWf.runbook?.steps?.some(s => s.status === 'supervising') && runningWf.supervisor === h.id)
      ))
    );
    const isWorking = Boolean((wfItem && wfItem.status === 'running') || isSupWorking || isFanoutWorking);
    const recentLounge = loungeMsgs.some(ev => (nowMs - (ev.ts || 0)) < 240_000 && String(ev.from || '').toLowerCase().startsWith(h.id));
    const state = isWorking
      ? 'working'
      : (recentLounge ? 'lounge' : (h.headlessAvailable ? 'standby' : (h.connected ? 'online' : 'resting')));

    hostLive[h.id] = {
      hostId: h.id,
      name: h.name,
      connected: h.connected,
      installed: h.installed,
      headlessAvailable: h.headlessAvailable,
      state,
      activity: wfItem?.activity || (isSupWorking ? (runningWf.activity || '按《事件进行谱》协同推进中') : (state === 'lounge' ? '正在茶水间聊天' : '')),
      roomId: isWorking ? activeRoomId : null,
      roomName: null,
      agentId: null,
      role: 'worker',
    };
  }

  const recentWorkRoom = rooms.find(r => r.roomId !== 'lounge' && r.lastSeq > 0) || rooms.find(r => r.roomId !== 'lounge') || null;
  return { personas, bulletin, hosts, hostLive, lounge: loungeDetail, recentWorkRoom };
}

export function handleConsoleAction(action, body = {}, {
  home = defaultShuttleHome(),
  userHome = os.homedir(),
  mcpScriptPath = DEFAULT_MCP_SCRIPT,
  humanId = 'human',
  onUpdate = null,
} = {}) {
  if (!body || typeof body !== 'object') {
    throw new ValidationError('Request body must be a JSON object');
  }
  const chosenRoom = body.room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const baseTarget = { home, room: chosenRoom };

  if (action === 'focus-room') {
    const roomId = validateRoomId(String(body.room || DEFAULT_MAIN_ROOM).trim().toLowerCase());
    let snap = readRoomSnapshot({ home, room: roomId });
    if (!snap) {
      snap = updateContext({
        home,
        room: roomId,
        from: humanId,
        projectName: body.projectName || roomId,
        targetWorkspace: body.workspace || null,
      }).room;
    }
    const active = setActiveRoom(home, {
      roomId: snap.roomId,
      projectName: snap.projectName,
      workspace: snap.workspace,
    });
    return { ok: true, active, room: snap };
  }

  if (action === 'delete-room') {
    const roomId = validateRoomId(String(body.room || '').trim().toLowerCase());
    if (roomId === DEFAULT_MAIN_ROOM) {
      throw new ValidationError('默认主协同室（main）不能删除，可使用「清空记录」重置');
    }
    clearRoomWorkflows(home, roomId);
    fs.rmSync(path.join(path.resolve(home), 'rooms', roomId), { recursive: true, force: true });
    if (getActiveRoom(home).roomId === roomId) {
      setActiveRoom(home, { roomId: DEFAULT_MAIN_ROOM, projectName: '主协同室', workspace: null });
    }
    return { ok: true, deletedRoomId: roomId, activeRoomId: getActiveRoom(home).roomId };
  }

  if (action === 'init-room') {
    let rawRoom = String(body.room || '').trim().toLowerCase();
    if (!rawRoom) {
      const asciiSlug = String(body.projectName || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
      rawRoom = asciiSlug && /^[a-z0-9]/.test(asciiSlug)
        ? `${asciiSlug}-${randomBytes(2).toString('hex')}`
        : `room-${randomBytes(3).toString('hex')}`;
    }
    const roomId = validateRoomId(rawRoom);
    const out = updateContext({
      home,
      room: roomId,
      from: humanId,
      projectName: body.projectName || roomId,
      targetWorkspace: body.workspace !== undefined ? body.workspace : undefined,
      goal: typeof body.goal === 'string' ? body.goal : '',
    });
    setActiveRoom(home, {
      roomId: out.room.roomId,
      projectName: out.room.projectName,
      workspace: out.room.workspace,
    });
    return { ok: true, room: out.room, event: out.event };
  }

  if (action === 'context') {
    const out = updateContext({
      ...baseTarget,
      from: humanId,
      goal: body.goal,
      projectName: body.projectName,
      targetWorkspace: body.targetWorkspace,
    });
    if (body.targetWorkspace !== undefined || body.projectName) {
      if (getActiveRoom(home).roomId === out.room.roomId) {
        setActiveRoom(home, {
          roomId: out.room.roomId,
          projectName: out.room.projectName,
          workspace: out.room.workspace,
        });
      }
    }
    return { ok: true, room: out.room, event: out.event };
  }

  if (action === 'archive-round') {
    clearRoomWorkflows(home, chosenRoom);
    const out = archiveRoomRound({
      ...baseTarget,
      from: humanId,
      onlyDone: body.onlyDone !== false,
      clearGoal: Boolean(body.clearGoal),
    });
    return { ok: true, ...out };
  }

  if (action === 'message') {
    const out = postMessage({
      ...baseTarget,
      from: humanId,
      to: body.to || ['*'],
      kind: body.kind || 'handoff',
      text: body.text,
    });
    return { ok: true, ...out };
  }

  if (action === 'connect-host') {
    const res = connectLocalHost(body.hostId, { userHome, shuttleHome: home, mcpScriptPath });
    return { ok: true, ...res, hosts: detectLocalHosts({ userHome }) };
  }

  if (action === 'disconnect-host') {
    const res = disconnectLocalHost(body.hostId, { userHome });
    return { ok: true, ...res, hosts: detectLocalHosts({ userHome }) };
  }

  if (action === 'persona-update') {
    const persona = updatePersona(home, body.hostId, body.patch || body);
    return { ok: true, persona, personas: readPersonas(home) };
  }

  if (action === 'persona-treat') {
    const persona = givePersonaTreat(home, body.hostId);
    return { ok: true, persona, personas: readPersonas(home) };
  }

  if (action === 'bulletin-add') {
    return { ok: true, ...addBulletinNote(home, { author: body.author || '我', authorHost: body.authorHost || 'human', text: body.text, color: body.color }) };
  }
  if (action === 'bulletin-like') return { ok: true, ...likeBulletinNote(home, body.noteId) };
  if (action === 'bulletin-delete') return { ok: true, ...deleteBulletinNote(home, body.noteId) };

  if (action === 'profiles-update') {
    const profiles = updateProfiles(home, body);
    return { ok: true, profiles };
  }

  if (action === 'workflow-cancel') {
    const res = cancelWorkflowRun({ home, room: chosenRoom, runId: body.runId });
    onUpdate?.(chosenRoom);
    return res;
  }

  if (action === 'workflow-cancel-task') {
    const res = cancelSubagentTask({ home, room: chosenRoom, runId: body.runId, taskId: body.taskId });
    onUpdate?.(chosenRoom);
    return res;
  }

  if (action === 'arena-apply') {
    if (String(body.runId || '').startsWith('S-')) {
      return applySupervisedRun({
        home,
        room: chosenRoom,
        runId: body.runId,
        cleanupAfterApply: body.cleanupAfterApply !== false,
        force: Boolean(body.force),
      });
    }
    if (String(body.runId || '').startsWith('F-')) {
      return applyFanoutTask({
        home,
        room: chosenRoom,
        runId: body.runId,
        taskId: body.taskId || body.hostId,
        cleanupTaskAfterApply: body.cleanupAfterApply !== false,
        force: Boolean(body.force),
      });
    }
    return applyArenaCandidate({
      home,
      room: chosenRoom,
      runId: body.runId,
      hostId: body.hostId,
      cleanupAfterApply: body.cleanupAfterApply !== false,
      force: Boolean(body.force),
    });
  }

  if (action === 'arena-cleanup') {
    if (String(body.runId || '').startsWith('S-')) {
      return cleanupSupervisedRun({ home, room: chosenRoom, runId: body.runId });
    }
    if (String(body.runId || '').startsWith('F-')) {
      return cleanupFanoutRun({ home, room: chosenRoom, runId: body.runId });
    }
    return cleanupArenaRun({ home, room: chosenRoom, runId: body.runId });
  }

  if (action === 'lounge-chat') {
    const loungeTarget = { home, room: 'lounge' };
    if (!readRoomSnapshot(loungeTarget)) {
      updateContext({ ...loungeTarget, from: humanId, projectName: '☕ 茶水间' });
    }
    const rawTargets = Array.isArray(body.to) && body.to.length ? body.to : ['*'];
    const out = postMessage({
      ...loungeTarget,
      from: humanId,
      to: rawTargets,
      kind: 'handoff',
      text: body.text,
    });
    // 后台免握手直调回话茶水间（不阻塞当前 HTTP 响应）
    runLoungeChatReplies({
      home,
      userHome,
      targets: rawTargets,
      text: body.text,
      onReply: () => onUpdate?.('lounge'),
    }).catch(() => {});
    return { ok: true, ...out };
  }

  throw new ValidationError(`Unknown console action: ${action}`);
}
