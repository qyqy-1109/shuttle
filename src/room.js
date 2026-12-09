import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonical } from './canonical.js';
import { withLock } from './lock.js';
import { ValidationError, ClaimConflictError, RoomAccessDeniedError } from './errors.js';
import { DEFAULT_MAIN_ROOM, resolveRoomTarget, listRooms, defaultShuttleHome } from './workspace.js';
import { findRoomClaimConflict, pruneExpiredClaims, pathsOverlap, normClaimPath } from './claims.js';

export const DEFAULT_CLAIM_LEASE_MS = 30 * 60 * 1000; // 30 分钟默认路径锁租约
export const STALE_AGENT_MS = 10 * 60 * 1000;         // 轮询型 MCP 客户端 10 分钟无心跳视为离线
export const HOOK_IDLE_AGENT_MS = 2 * 60 * 60 * 1000; // DSH / Qoder 零轮询后台钩子端 2 小时静默保活期
export const MAX_AUTONOMOUS_WAKE_HOPS = 4;            // 无人类介入时连续 AI 互唤熔断阈值（防雪崩刷屏）
export const MAX_NO_PROGRESS_TURNS = 3;               // 工作房无真实进展（无测试通过/无结单/无人类介入）的纯讨论上限
export const TASK_STATUSES = ['todo', 'in_progress', 'verifying', 'review', 'blocked', 'escalated', 'done'];
export const MESSAGE_KINDS = ['handoff', 'question', 'review', 'blocker', 'info'];
export const FLOOR_MODES = ['moderated', 'strict', 'open'];

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  let lastErr = null;
  for (let i = 0; i < 5; i++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (e) {
      lastErr = e;
      if (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES') {
        sleepSync(15);
        continue;
      }
      break;
    }
  }
  try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  throw lastErr;
}

function readJsonSafe(filePath) {
  for (let i = 0; i < 4; i++) {
    try {
      if (!fs.existsSync(filePath)) return null;
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
      if (i < 3 && (e.code === 'EPERM' || e.code === 'EBUSY' || e instanceof SyntaxError)) {
        sleepSync(10);
        continue;
      }
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }
  return null;
}

function appendEventLine(eventsFile, event) {
  fs.mkdirSync(path.dirname(eventsFile), { recursive: true });
  const line = canonical(event) + '\n';
  const fd = fs.openSync(eventsFile, 'a');
  try {
    fs.writeSync(fd, line, null, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

const ROLE_CN_TO_KEY = {
  主控: 'lead',
  架构主控: 'lead',
  后端: 'backend',
  前端: 'frontend',
  审查: 'reviewer',
  代码审查: 'reviewer',
  测试: 'tester',
  测试验证: 'tester',
  开发: 'worker',
  通用开发: 'worker',
};

export function normalizeRole(role) {
  if (!role || typeof role !== 'string') return 'worker';
  const trimmed = role.trim().replace(/^@+/, '');
  if (!trimmed) return 'worker';
  if (ROLE_CN_TO_KEY[trimmed]) return ROLE_CN_TO_KEY[trimmed];
  const clean = trimmed.toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9_-]/g, '').slice(0, 24);
  return clean || 'worker';
}

export function validateAgentId(agentId) {
  if (typeof agentId !== 'string' || !agentId.trim() || /[\\/]/.test(agentId)) {
    throw new ValidationError('agentId is required and cannot contain path separators');
  }
  return agentId.trim();
}

export function normalizeTargets(targets, fallback = []) {
  if (targets === undefined || targets === null) return [...fallback];
  const raw = Array.isArray(targets) ? targets : [targets];
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const t = item.trim();
    if (!t) continue;
    if (t === '*' || t.toLowerCase() === '@all' || t.toLowerCase() === 'all') {
      return ['*'];
    }
    out.push(t);
  }
  return [...new Set(out)];
}

export function emptyRoomState(roomId, { projectName = roomId, workspace = null, now = Date.now() } = {}) {
  return {
    version: 2,
    roomId,
    projectName: projectName || roomId,
    workspace: workspace || null,
    createdAt: now,
    updatedAt: now,
    lastSeq: 0,
    goal: '',
    context: {},
    agents: {},
    tasks: {},
    nextTaskNum: 1,
    claims: [],
    kicked: {},
    floorMode: 'moderated',
    quietActive: false,
    quietAfterSeq: 0,
    autonomousWakeHops: 0,
    noProgressTurns: 0,
    harnessMode: 'idle',
  };
}

export function findKickRecord(state, { agentId, host } = {}) {
  const map = state?.kicked || {};
  if (agentId && map[agentId]) return map[agentId];
  const normHost = String(host || '').trim().toLowerCase();
  if (normHost && normHost !== 'mcp') {
    for (const rec of Object.values(map)) {
      if (rec && rec.host && String(rec.host).toLowerCase() === normHost) return rec;
    }
  }
  return null;
}

function assertNotKicked(state, { agentId, host } = {}) {
  if (!agentId || agentId === 'human' || agentId === 'system' || String(agentId).includes('human')) return;
  const rec = findKickRecord(state, { agentId, host });
  if (rec) throw new RoomAccessDeniedError(rec);
}

export function areDependenciesMet(task, tasksMap) {
  const deps = Array.isArray(task.dependsOn) ? task.dependsOn : [];
  if (!deps.length) return true;
  return deps.every(depId => tasksMap[depId] && tasksMap[depId].status === 'done');
}

function taskWakeTarget(task) {
  if (task.assignee) return [task.assignee];
  if (task.role) return ['@' + normalizeRole(task.role)];
  return [];
}

// 纯状态归约器：保证实时写入与从 events.jsonl 灾难重建 100% 等价
export function applyEventToState(state, ev) {
  state.lastSeq = ev.seq;
  state.updatedAt = ev.ts;
  state.claims = pruneExpiredClaims(state.claims, ev.ts);

  const d = ev.data || {};
  if (ev.from && state.agents[ev.from]) {
    state.agents[ev.from].lastSeenAt = ev.ts;
  }

  const isHumanEvent = ev.from === 'human' || String(ev.from || '').includes('human');
  const isSystemEvent = ev.from === 'system';
  if (isHumanEvent && ev.type !== 'room.quiet' && ev.type !== 'floor.set' && ev.type !== 'agent.remove' && ev.type !== 'agent.role') {
    state.quietActive = false;
    if (state.harnessMode === 'converging' || state.harnessMode === 'paused_for_human') {
      state.harnessMode = 'running';
    }
  }
  if (isHumanEvent || ev.type.startsWith('task.') || ev.type === 'room.quiet' || ev.type === 'room.archive' || ev.type === 'harness.resume') {
    state.autonomousWakeHops = 0;
  } else if (ev.type === 'message' && !isSystemEvent && Array.isArray(ev.wakeTargets) && ev.wakeTargets.length > 0) {
    state.autonomousWakeHops = (state.autonomousWakeHops || 0) + 1;
  }

  // 纯讨论空转计数：仅人类发话、任务结单/验过、收声/归档/恢复时清零；单纯修改任务描述不清零！
  if (
    isHumanEvent ||
    ev.type === 'task.done' ||
    ev.type === 'task.approve' ||
    ev.type === 'task.verify_pass' ||
    ev.type === 'room.quiet' ||
    ev.type === 'room.archive' ||
    ev.type === 'harness.resume'
  ) {
    state.noProgressTurns = 0;
  } else if (ev.type === 'message' && !isSystemEvent && state.roomId !== 'lounge') {
    state.noProgressTurns = (state.noProgressTurns || 0) + 1;
  }

  switch (ev.type) {
    case 'agent.join': {
      state.kicked = state.kicked || {};
      delete state.kicked[ev.from];
      const jHost = String(d.host || '').trim().toLowerCase();
      if (jHost && jHost !== 'mcp') {
        for (const [k, rec] of Object.entries(state.kicked)) {
          if (rec && String(rec.host || '').toLowerCase() === jHost) delete state.kicked[k];
        }
      }
      const prev = state.agents[ev.from] || {};
      const resolvedRole = prev.roleLockedByHuman
        ? prev.role
        : normalizeRole(d.role || prev.role || 'worker');
      state.agents[ev.from] = {
        id: ev.from,
        name: d.name || prev.name || ev.from,
        host: d.host || prev.host || 'mcp',
        role: resolvedRole,
        roleLockedByHuman: Boolean(prev.roleLockedByHuman),
        capabilities: Array.isArray(d.capabilities) ? d.capabilities : (prev.capabilities || []),
        workspace: d.workspace || prev.workspace || state.workspace || null,
        status: d.status || 'working',
        currentTaskId: prev.currentTaskId || null,
        lastReadSeq: typeof prev.lastReadSeq === 'number' ? prev.lastReadSeq : ev.seq,
        joinedAt: prev.joinedAt || ev.ts,
        lastSeenAt: ev.ts,
      };
      if (!state.workspace && d.workspace) {
        state.workspace = d.workspace;
      }
      break;
    }
    case 'agent.remove': {
      if (d.agentId) {
        const prev = state.agents[d.agentId] || {};
        const kHost = String(d.host || prev.host || '').trim().toLowerCase();
        state.kicked = state.kicked || {};
        state.kicked[d.agentId] = {
          agentId: d.agentId,
          name: d.name || prev.name || d.agentId,
          host: (kHost && kHost !== 'mcp') ? kHost : null,
          role: d.role || prev.role || 'worker',
          kickedBy: ev.from || 'human',
          kickedAt: ev.ts,
        };
        delete state.agents[d.agentId];
        state.claims = state.claims.filter(c => c.agentId !== d.agentId);
      }
      break;
    }
    case 'agent.invite': {
      state.kicked = state.kicked || {};
      if (d.agentId) delete state.kicked[d.agentId];
      const iHost = String(d.host || '').trim().toLowerCase();
      if (iHost) {
        for (const [k, rec] of Object.entries(state.kicked)) {
          if (rec && String(rec.host || '').toLowerCase() === iHost) delete state.kicked[k];
        }
      }
      break;
    }
    case 'agent.role': {
      if (d.agentId && state.agents[d.agentId] && d.role) {
        state.agents[d.agentId].role = normalizeRole(d.role);
        state.agents[d.agentId].roleLockedByHuman = true;
      }
      break;
    }
    case 'context.set': {
      if (typeof d.goal === 'string') {
        state.goal = d.goal;
      }
      if (typeof d.projectName === 'string' && d.projectName.trim()) {
        state.projectName = d.projectName.trim();
      }
      if (d.workspace !== undefined) {
        state.workspace = d.workspace ? String(d.workspace).replace(/\\/g, '/') : null;
      }
      if (typeof d.key === 'string' && d.key.trim()) {
        state.context[d.key.trim()] = {
          key: d.key.trim(),
          value: d.value,
          updatedBy: ev.from,
          updatedSeq: ev.seq,
          updatedAt: ev.ts,
        };
      }
      break;
    }
    case 'context.delete': {
      if (typeof d.key === 'string') {
        delete state.context[d.key.trim()];
      }
      break;
    }
    case 'task.create': {
      const list = Array.isArray(d.tasks) ? d.tasks : (d.task ? [d.task] : []);
      for (const t of list) {
        state.tasks[t.id] = { ...t, updatedAt: ev.ts, updatedSeq: ev.seq };
        const m = /^T(\d+)$/i.exec(t.id);
        if (m) state.nextTaskNum = Math.max(state.nextTaskNum || 1, Number(m[1]) + 1);
      }
      break;
    }
    case 'task.delete': {
      if (d.taskId && state.tasks[d.taskId]) {
        delete state.tasks[d.taskId];
        state.claims = state.claims.filter(c => c.taskId !== d.taskId);
        for (const ag of Object.values(state.agents || {})) {
          if (ag.currentTaskId === d.taskId) ag.currentTaskId = null;
        }
      }
      break;
    }
    case 'room.archive': {
      if (d.onlyDone) {
        for (const [tid, t] of Object.entries(state.tasks || {})) {
          if (t.status === 'done') delete state.tasks[tid];
        }
      } else {
        state.tasks = {};
        state.claims = [];
        if (d.clearGoal) state.goal = '';
        for (const ag of Object.values(state.agents || {})) {
          ag.currentTaskId = null;
        }
      }
      break;
    }
    case 'room.quiet': {
      state.autonomousWakeHops = 0;
      state.quietActive = true;
      state.quietAfterSeq = ev.seq;
      for (const ag of Object.values(state.agents || {})) {
        ag.lastReadSeq = ev.seq;
        ag.syncedAfterQuiet = false;
      }
      break;
    }
    case 'floor.set': {
      if (FLOOR_MODES.includes(d.floorMode)) {
        state.floorMode = d.floorMode;
      }
      break;
    }
    case 'harness.alert': {
      if (d.harnessMode && ['idle', 'running', 'converging', 'paused_for_human'].includes(d.harnessMode)) {
        state.harnessMode = d.harnessMode;
      }
      break;
    }
    case 'harness.resume': {
      state.noProgressTurns = 0;
      state.autonomousWakeHops = 0;
      state.harnessMode = 'running';
      if (d.taskId && state.tasks[d.taskId]) {
        Object.assign(state.tasks[d.taskId], d.patch || {}, { updatedAt: ev.ts, updatedSeq: ev.seq });
      }
      break;
    }
    case 'task.claim':
    case 'task.reopen':
    case 'task.update':
    case 'task.block':
    case 'task.submit_review':
    case 'task.verify_pass':
    case 'task.verify_fail':
    case 'task.escalate':
    case 'task.request_changes':
    case 'task.approve':
    case 'task.done': {
      const cur = state.tasks[d.taskId];
      if (cur) {
        Object.assign(cur, d.patch || {}, { updatedAt: ev.ts, updatedSeq: ev.seq });
      }
      if (d.claim) {
        state.claims = state.claims.filter(
          c => !(c.agentId === d.claim.agentId && (c.taskId === d.claim.taskId || c.paths.some(p => d.claim.paths.some(q => pathsOverlap(p, q))))),
        );
        state.claims.push(d.claim);
      }
      if (d.releaseTaskClaims && d.taskId) {
        state.claims = state.claims.filter(c => c.taskId !== d.taskId);
      }
      if (state.agents[ev.from]) {
        if (ev.type === 'task.claim') state.agents[ev.from].currentTaskId = d.taskId;
        if ((ev.type === 'task.done' || ev.type === 'task.submit_review') && state.agents[ev.from].currentTaskId === d.taskId) {
          state.agents[ev.from].currentTaskId = null;
        }
      }
      if ((ev.type === 'task.approve' || ev.type === 'task.done') && cur && cur.assignee && state.agents[cur.assignee]) {
        if (state.agents[cur.assignee].currentTaskId === d.taskId) {
          state.agents[cur.assignee].currentTaskId = null;
        }
      }
      break;
    }
    case 'claim.acquire': {
      if (d.claim) {
        state.claims = state.claims.filter(
          c => !(c.agentId === d.claim.agentId && c.paths.some(p => d.claim.paths.some(q => pathsOverlap(p, q)))),
        );
        state.claims.push(d.claim);
      }
      break;
    }
    case 'claim.release': {
      if (d.claimId) {
        state.claims = state.claims.filter(c => c.id !== d.claimId);
      } else if (Array.isArray(d.paths) && d.paths.length) {
        state.claims = state.claims.filter(
          c => !((d.force || c.agentId === ev.from) && c.paths.some(p => d.paths.some(q => pathsOverlap(p, q)))),
        );
      } else {
        state.claims = state.claims.filter(c => (d.force ? false : c.agentId !== ev.from));
      }
      break;
    }
    case 'message':
    default:
      break;
  }
  return state;
}

function roomFiles(roomDir) {
  return {
    lock: path.join(roomDir, 'room.lock'),
    state: path.join(roomDir, 'state.json'),
    events: path.join(roomDir, 'events.jsonl'),
  };
}

export function readRoomEvents(roomTarget, { fromSeq = 1, limit } = {}) {
  const resolved = typeof roomTarget === 'string' ? { roomDir: roomTarget } : resolveRoomTarget(roomTarget);
  const { events } = roomFiles(resolved.roomDir);
  if (!fs.existsSync(events)) return [];
  const raw = fs.readFileSync(events, 'utf8');
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.seq >= fromSeq) out.push(ev);
    } catch {
      // 忽略极端崩溃留下的半截尾行
    }
  }
  if (typeof limit === 'number' && limit > 0 && out.length > limit) {
    return out.slice(-limit);
  }
  return out;
}

export function rebuildRoomState(roomTarget) {
  const resolved = resolveRoomTarget(roomTarget);
  const { lock, state: stateFile } = roomFiles(resolved.roomDir);
  return withLock(lock, () => {
    const existing = readJsonSafe(stateFile);
    const fresh = emptyRoomState(resolved.roomId, {
      projectName: existing?.projectName || resolved.projectName,
      workspace: existing?.workspace || resolved.workspace,
      now: existing?.createdAt || Date.now(),
    });
    for (const ev of readRoomEvents(resolved, { fromSeq: 1 })) {
      applyEventToState(fresh, ev);
    }
    // 保留在岗状态与读游标
    if (existing && existing.agents) {
      for (const [id, prevAg] of Object.entries(existing.agents)) {
        if (fresh.agents[id]) {
          fresh.agents[id].status = prevAg.status || fresh.agents[id].status;
          fresh.agents[id].lastReadSeq = Math.min(fresh.lastSeq, prevAg.lastReadSeq ?? fresh.lastSeq);
          fresh.agents[id].lastSeenAt = Math.max(fresh.agents[id].lastSeenAt || 0, prevAg.lastSeenAt || 0);
        }
      }
    }
    writeJsonAtomic(stateFile, fresh);
    return fresh;
  });
}

function loadOrInitState(resolved) {
  const { state: stateFile, events: eventsFile } = roomFiles(resolved.roomDir);
  let st = readJsonSafe(stateFile);
  if (!st) {
    if (fs.existsSync(eventsFile)) {
      st = emptyRoomState(resolved.roomId, { projectName: resolved.projectName, workspace: resolved.workspace });
      for (const ev of readRoomEvents(resolved, { fromSeq: 1 })) {
        applyEventToState(st, ev);
      }
    } else {
      st = emptyRoomState(resolved.roomId, { projectName: resolved.projectName, workspace: resolved.workspace });
    }
  }
  st.claims = pruneExpiredClaims(st.claims, Date.now());
  return st;
}

export const QODER_DOORBELL_FILENAME = 'qoder-doorbell.json';

export function ensureDoorbellFile(home = defaultShuttleHome()) {
  const dir = path.resolve(home);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, QODER_DOORBELL_FILENAME);
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, JSON.stringify({ roomId: DEFAULT_MAIN_ROOM, seq: 0, ts: 0 }) + '\n', 'utf8');
  }
  return file;
}

function ringDoorbell(home, ev, roomId) {
  try {
    const dir = path.resolve(home);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, QODER_DOORBELL_FILENAME);
    // 必须原地 writeFileSync（不可 rename 替换），确保 Windows 上 Qoder FileChangedWatcher 持续收到 change 事件
    fs.writeFileSync(
      file,
      JSON.stringify({
        roomId,
        seq: ev.seq,
        ts: ev.ts,
        from: ev.from,
        wakeTargets: ev.wakeTargets,
      }) + '\n',
      'utf8',
    );
  } catch { /* ignore */ }
}

function commitEvent(resolved, state, partial) {
  const { state: stateFile, events: eventsFile } = roomFiles(resolved.roomDir);
  const now = Date.now();
  const ev = {
    id: randomUUID(),
    seq: (state.lastSeq || 0) + 1,
    ts: now,
    type: partial.type,
    from: partial.from,
    role: partial.role || state.agents[partial.from]?.role || 'worker',
    to: partial.to || [],
    wakeTargets: normalizeTargets(partial.wakeTargets, []),
    summary: partial.summary || '',
    data: partial.data || {},
  };
  applyEventToState(state, ev);
  appendEventLine(eventsFile, ev);
  writeJsonAtomic(stateFile, state);
  if (ev.wakeTargets.length > 0) {
    ringDoorbell(resolved.home, ev, resolved.roomId);
  }
  return ev;
}

export function formatRoomView(state, { agentId, now = Date.now(), liveWaitAgentIds = null } = {}) {
  const hasLiveRegistry = liveWaitAgentIds instanceof Set;
  const agents = Object.values(state.agents || {}).map(ag => {
    const h = String(ag.host || '').toLowerCase();
    const isHookCapable = h === 'dsh';
    const isLiveSocket = hasLiveRegistry && liveWaitAgentIds.has(ag.id);
    const workGraceMs = isHookCapable ? 180_000 : 90_000;
    const recentlyWorking = ag.status === 'working' && (now - (ag.lastSeenAt || 0) < workGraceMs);

    let effectiveStatus = ag.status;
    let presenceMode = 'resting';

    if (ag.status === 'offline') {
      effectiveStatus = 'offline';
      presenceMode = 'resting';
    } else if (isLiveSocket) {
      effectiveStatus = 'waiting';
      presenceMode = 'live';
    } else if (recentlyWorking) {
      effectiveStatus = 'working';
      presenceMode = 'live';
    } else if (isHookCapable) {
      const staleHook = (now - (ag.lastSeenAt || 0)) > HOOK_IDLE_AGENT_MS;
      effectiveStatus = staleHook ? 'offline' : 'waiting';
      presenceMode = staleHook ? 'resting' : 'hook';
    } else if (hasLiveRegistry) {
      // 当由 7317 单一守护中枢托管实时连接表时：纯 MCP 端只要未挂起连接，1 秒内如实标记为休息中（不再显示假绿灯！）
      effectiveStatus = 'offline';
      presenceMode = 'resting';
    } else {
      const stale = (now - (ag.lastSeenAt || 0)) > STALE_AGENT_MS;
      effectiveStatus = stale ? 'offline' : ag.status;
      presenceMode = stale ? 'resting' : 'live';
    }

    return {
      ...ag,
      effectiveStatus,
      presenceMode,
    };
  });
  const claims = pruneExpiredClaims(state.claims || [], now);
  const tasks = Object.values(state.tasks || {}).sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));

  let actionableTasks = [];
  if (agentId) {
    const me = state.agents?.[agentId];
    const myRole = me ? normalizeRole(me.role) : null;
    actionableTasks = tasks.filter(t => {
      if (t.status === 'done') return false;
      if (t.status === 'review') {
        return t.reviewer === agentId || myRole === 'reviewer' || myRole === 'lead';
      }
      if (t.assignee === agentId) {
        return t.status === 'in_progress' || (t.status === 'todo' && areDependenciesMet(t, state.tasks));
      }
      if (!t.assignee && myRole && normalizeRole(t.role) === myRole && t.status === 'todo') {
        return areDependenciesMet(t, state.tasks);
      }
      return false;
    });
  }

  const kicked = Object.values(state.kicked || {}).sort((a, b) => (b.kickedAt || 0) - (a.kickedAt || 0));

  return {
    roomId: state.roomId,
    projectName: state.projectName,
    workspace: state.workspace,
    lastSeq: state.lastSeq,
    updatedAt: state.updatedAt,
    goal: state.goal,
    floorMode: state.floorMode || 'moderated',
    quietActive: Boolean(state.quietActive),
    quietAfterSeq: state.quietAfterSeq || 0,
    noProgressTurns: state.noProgressTurns || 0,
    maxNoProgressTurns: MAX_NO_PROGRESS_TURNS,
    harnessMode: state.harnessMode || 'idle',
    context: state.context,
    agents,
    kicked,
    tasks,
    claims,
    ...(agentId ? { actionableTasks } : {}),
  };
}

export function readRoomSnapshot(options = {}) {
  const resolved = resolveRoomTarget(options);
  const { state: stateFile, events: eventsFile } = roomFiles(resolved.roomDir);
  if (!fs.existsSync(stateFile) && !fs.existsSync(eventsFile)) {
    return null;
  }
  const st = loadOrInitState(resolved);
  return formatRoomView(st, {
    agentId: options.agentId,
    liveWaitAgentIds: options.liveWaitAgentIds || null,
  });
}

export function listRoomSummaries(home = defaultShuttleHome(), { liveWaitByRoom = null } = {}) {
  const ids = listRooms(home);
  const out = [];
  for (const roomId of ids) {
    const liveSet = liveWaitByRoom instanceof Map ? (liveWaitByRoom.get(roomId) || new Set()) : null;
    const snap = readRoomSnapshot({ home, room: roomId, liveWaitAgentIds: liveSet });
    if (!snap) continue;
    const onlineCount = snap.agents.filter(a => a.effectiveStatus !== 'offline').length;
    const waitingCount = snap.agents.filter(a => a.effectiveStatus === 'waiting').length;
    const openTasks = snap.tasks.filter(t => t.status !== 'done').length;
    out.push({
      roomId: snap.roomId,
      projectName: snap.projectName,
      workspace: snap.workspace,
      lastSeq: snap.lastSeq,
      updatedAt: snap.updatedAt,
      goal: snap.goal,
      onlineCount,
      waitingCount,
      totalAgents: snap.agents.length,
      openTasks,
      totalTasks: snap.tasks.length,
      activeClaims: snap.claims.length,
    });
  }
  return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

// ── 7 个核心业务动作 ──────────────────────────────────────────────

export function joinRoom(options = {}) {
  const resolved = resolveRoomTarget(options);
  const role = normalizeRole(options.role || 'worker');
  const host = String(options.host || 'mcp').trim().toLowerCase();
  const agentId = validateAgentId(options.agentId || `${host}-${role}`);
  const { lock } = roomFiles(resolved.roomDir);
  fs.mkdirSync(resolved.roomDir, { recursive: true });

  return withLock(lock, () => {
    const state = loadOrInitState(resolved);
    assertNotKicked(state, { agentId, host });
    const existed = Boolean(state.agents[agentId]);
    const prevReadSeq = existed ? (state.agents[agentId].lastReadSeq ?? state.lastSeq) : state.lastSeq;

    const ev = commitEvent(resolved, state, {
      type: 'agent.join',
      from: agentId,
      role,
      wakeTargets: [],
      summary: `${agentId} joined as @${role} (${host})`,
      data: {
        name: options.name || agentId,
        host,
        role,
        capabilities: Array.isArray(options.capabilities) ? options.capabilities : [],
        workspace: resolved.workspace,
        status: 'working',
      },
    });

    // 若是已注册过的 Agent 重连，返回断线期间的未读事件；若是首次入场，附带最近 15 条动态供快速了解上下文
    const recentEvents = existed
      ? readRoomEvents(resolved, { fromSeq: prevReadSeq + 1, limit: 50 }).filter(e => e.seq !== ev.seq)
      : readRoomEvents(resolved, { fromSeq: Math.max(1, ev.seq - 15), limit: 15 }).filter(e => e.seq !== ev.seq);

    state.agents[agentId].lastReadSeq = state.lastSeq;
    writeJsonAtomic(roomFiles(resolved.roomDir).state, state);

    return {
      agentId,
      role,
      room: formatRoomView(state, { agentId }),
      recentEvents,
    };
  });
}

export function setAgentPresence(options = {}) {
  const resolved = resolveRoomTarget(options);
  const { lock, state: stateFile } = roomFiles(resolved.roomDir);
  if (!fs.existsSync(resolved.roomDir)) return null;
  const agentId = validateAgentId(options.agentId);
  return withLock(lock, () => {
    const state = loadOrInitState(resolved);
    const ag = state.agents[agentId];
    if (!ag) return null;
    if (options.status) ag.status = options.status;
    ag.lastSeenAt = Date.now();
    if (typeof options.lastReadSeq === 'number') {
      ag.lastReadSeq = Math.max(ag.lastReadSeq || 0, options.lastReadSeq);
    }
    writeJsonAtomic(stateFile, state);
    return ag;
  });
}

export function setRoomAgentRole(options = {}) {
  const resolved = resolveRoomTarget(options);
  const from = validateAgentId(options.from || 'human');
  const targetAgentId = validateAgentId(options.targetAgentId || options.agentId);
  const rawRole = String(options.role || '').trim();
  if (!rawRole) throw new ValidationError('role is required');
  const role = normalizeRole(rawRole);
  const { lock } = roomFiles(resolved.roomDir);
  fs.mkdirSync(resolved.roomDir, { recursive: true });

  return withLock(lock, () => {
    const state = loadOrInitState(resolved);
    const ag = state.agents[targetAgentId];
    if (!ag) {
      throw new ValidationError(`agent "${targetAgentId}" not found in room "${resolved.roomId}"`);
    }
    const prevRole = ag.role;
    const roleLabel = { lead: '主控', backend: '后端', frontend: '前端', reviewer: '审查', tester: '测试', worker: '开发' }[role] || role;
    const ev = commitEvent(resolved, state, {
      type: 'agent.role',
      from,
      wakeTargets: [],
      summary: `${from === 'human' ? '我' : from} 将 ${targetAgentId} 的身份改为「${roleLabel}」`,
      data: {
        agentId: targetAgentId,
        role,
        prevRole,
      },
    });
    return {
      event: ev,
      agent: state.agents[targetAgentId],
      room: formatRoomView(state, { agentId: from }),
    };
  });
}

export function syncRoom(options = {}) {
  const resolved = resolveRoomTarget(options);
  const { lock, state: stateFile } = roomFiles(resolved.roomDir);
  if (!fs.existsSync(resolved.roomDir)) {
    const empty = emptyRoomState(resolved.roomId, { projectName: resolved.projectName, workspace: resolved.workspace });
    return { room: formatRoomView(empty), events: [], cursorBefore: 0, cursorAfter: 0 };
  }
  const agentId = options.agentId ? validateAgentId(options.agentId) : null;
  const markRead = options.markRead !== false;
  const limit = Number(options.limit) > 0 ? Number(options.limit) : 50;

  if (!agentId || !markRead) {
    const state = loadOrInitState(resolved);
    const fromSeq = typeof options.fromSeq === 'number'
      ? options.fromSeq
      : (agentId && state.agents[agentId] ? (state.agents[agentId].lastReadSeq || 0) + 1 : Math.max(1, state.lastSeq - limit + 1));
    const events = readRoomEvents(resolved, { fromSeq, limit });
    return {
      room: formatRoomView(state, { agentId }),
      events,
      cursorBefore: fromSeq - 1,
      cursorAfter: state.lastSeq,
    };
  }

  return withLock(lock, () => {
    const state = loadOrInitState(resolved);
    const ag = state.agents[agentId];
    const cursorBefore = ag ? (ag.lastReadSeq ?? 0) : (typeof options.fromSeq === 'number' ? options.fromSeq - 1 : 0);
    const events = readRoomEvents(resolved, { fromSeq: cursorBefore + 1, limit });
    if (ag) {
      const hadUnread = state.lastSeq > (ag.lastReadSeq || 0);
      ag.lastReadSeq = state.lastSeq;
      ag.lastSeenAt = Date.now();
      if (hadUnread && ag.status !== 'offline') {
        ag.status = 'working';
      }
      if (state.quietActive) ag.syncedAfterQuiet = true;
      writeJsonAtomic(stateFile, state);
    }
    return {
      room: formatRoomView(state, { agentId }),
      events,
      cursorBefore,
      cursorAfter: state.lastSeq,
    };
  });
}

export function updateContext(options = {}) {
  const resolved = resolveRoomTarget(options);
  const from = validateAgentId(options.from || 'human');
  const { lock } = roomFiles(resolved.roomDir);
  fs.mkdirSync(resolved.roomDir, { recursive: true });

  return withLock(lock, () => {
    const state = loadOrInitState(resolved);
    assertNotKicked(state, { agentId: from, host: state.agents[from]?.host || options.host });
    if (options.deleteKey) {
      const key = String(options.deleteKey).trim();
      if (!key) throw new ValidationError('deleteKey must be non-empty');
      const ev = commitEvent(resolved, state, {
        type: 'context.delete',
        from,
        to: normalizeTargets(options.notify, []),
        wakeTargets: normalizeTargets(options.notify, []),
        summary: `${from === 'human' ? '我' : from} 删除了共享备忘「${key}」`,
        data: { key },
      });
      return { event: ev, room: formatRoomView(state, { agentId: from }) };
    }

    const hasGoal = typeof options.goal === 'string';
    const hasKey = typeof options.key === 'string' && options.key.trim().length > 0;
    const hasMeta = typeof options.projectName === 'string' || options.targetWorkspace !== undefined;
    if (!hasGoal && !hasKey && !hasMeta) {
      throw new ValidationError('updateContext requires goal, key+value, projectName, targetWorkspace, or deleteKey');
    }

    const wake = normalizeTargets(options.notify, []);
    const parts = [];
    if (hasGoal) parts.push(`goal="${options.goal.slice(0, 60)}"`);
    if (hasKey) parts.push(`context[${options.key.trim()}]`);
    if (options.projectName) parts.push(`name="${options.projectName}"`);
    if (options.targetWorkspace !== undefined) parts.push(`workspace="${options.targetWorkspace || ''}"`);

    const ev = commitEvent(resolved, state, {
      type: 'context.set',
      from,
      to: wake,
      wakeTargets: wake,
      summary: `${from} updated ${parts.join(' & ')}`,
      data: {
        ...(hasGoal ? { goal: options.goal } : {}),
        ...(hasKey ? { key: options.key.trim(), value: options.value ?? '' } : {}),
        ...(typeof options.projectName === 'string' ? { projectName: options.projectName } : {}),
        ...(options.targetWorkspace !== undefined ? { workspace: options.targetWorkspace } : {}),
      },
    });
    return { event: ev, room: formatRoomView(state, { agentId: from }) };
  });
}

export function mutateTask(options = {}) {
  const resolved = resolveRoomTarget(options);
  const from = validateAgentId(options.from || 'human');
  const action = String(options.action || '').trim();
  const { lock } = roomFiles(resolved.roomDir);
  fs.mkdirSync(resolved.roomDir, { recursive: true });

  return withLock(lock, () => {
    const state = loadOrInitState(resolved);
    assertNotKicked(state, { agentId: from, host: state.agents[from]?.host || options.host });
    const now = Date.now();

    if (action === 'create') {
      const inputs = Array.isArray(options.tasks) && options.tasks.length
        ? options.tasks
        : [{
            id: options.taskId,
            title: options.title,
            description: options.description,
            role: options.role,
            assignee: options.assignee,
            dependsOn: options.dependsOn,
            paths: options.paths,
            reviewer: options.reviewer,
            verifyCmd: options.verifyCmd,
            verifyTimeoutMs: options.verifyTimeoutMs,
            maxRetries: options.maxRetries,
          }];

      let nextNum = state.nextTaskNum || 1;
      const created = [];
      for (const item of inputs) {
        if (!item || typeof item.title !== 'string' || !item.title.trim()) {
          throw new ValidationError('task title is required');
        }
        let id = item.id ? String(item.id).trim() : '';
        if (!id) {
          while (state.tasks[`T${nextNum}`] || created.some(c => c.id === `T${nextNum}`)) nextNum++;
          id = `T${nextNum++}`;
        }
        if (state.tasks[id] || created.some(c => c.id === id)) {
          throw new ValidationError(`task "${id}" already exists`);
        }
        created.push({
          id,
          title: item.title.trim(),
          description: String(item.description || '').trim(),
          role: item.role ? normalizeRole(item.role) : 'worker',
          assignee: item.assignee ? String(item.assignee).trim() : null,
          reviewer: item.reviewer ? String(item.reviewer).trim() : null,
          createdBy: from,
          status: 'todo',
          dependsOn: Array.isArray(item.dependsOn) ? item.dependsOn.map(String) : [],
          paths: Array.isArray(item.paths) ? item.paths.map(normClaimPath).filter(p => p !== undefined) : [],
          result: '',
          reviewNote: '',
          verifyCmd: typeof item.verifyCmd === 'string' ? item.verifyCmd.trim().slice(0, 300) : '',
          verifyTimeoutMs: Math.min(300_000, Math.max(5_000, Number(item.verifyTimeoutMs) || 60_000)),
          maxRetries: Math.min(10, Math.max(1, Number(item.maxRetries) || 3)),
          retryCount: 0,
          lastVerify: null,
          escalationReason: '',
          createdAt: now,
        });
      }

      // 计算哪些新建任务的前置依赖已经满足，只唤醒可立即开工的目标角色/负责人
      const combinedTasks = { ...state.tasks };
      for (const c of created) combinedTasks[c.id] = c;
      const wake = [];
      for (const c of created) {
        if (areDependenciesMet(c, combinedTasks)) {
          wake.push(...taskWakeTarget(c));
        }
      }

      const ev = commitEvent(resolved, state, {
        type: 'task.create',
        from,
        to: normalizeTargets(wake),
        wakeTargets: normalizeTargets(wake),
        summary: `${from} created task(s): ${created.map(c => `${c.id}(${c.title})`).join(', ')}`,
        data: { tasks: created },
      });
      return { event: ev, tasks: created.map(c => state.tasks[c.id]), room: formatRoomView(state, { agentId: from }) };
    }

    const taskId = String(options.taskId || '').trim();
    const cur = state.tasks[taskId];
    if (!cur) throw new ValidationError(`task "${taskId}" not found`);

    if (action === 'claim') {
      const wantPaths = Array.isArray(options.paths)
        ? options.paths.map(String)
        : (Array.isArray(cur.paths) ? cur.paths : []);
      let claimObj = null;
      if (wantPaths.length > 0) {
        const conflict = findRoomClaimConflict(state.claims, { agentId: from, paths: wantPaths }, now);
        if (conflict) {
          throw new ClaimConflictError({
            id: conflict.id,
            from: conflict.agentId,
            taskId: conflict.taskId,
            paths: conflict.paths,
            intent: conflict.intent,
          });
        }
        const leaseMs = Number(options.leaseMs) > 0 ? Number(options.leaseMs) : DEFAULT_CLAIM_LEASE_MS;
        claimObj = {
          id: randomUUID(),
          agentId: from,
          role: state.agents[from]?.role || cur.role,
          taskId,
          paths: wantPaths,
          intent: options.intent || `Task ${taskId}: ${cur.title}`,
          createdAt: now,
          expiresAt: now + leaseMs,
        };
      }

      const patch = {
        assignee: from,
        status: 'in_progress',
        ...(Array.isArray(options.paths) ? { paths: wantPaths } : {}),
      };
      const ev = commitEvent(resolved, state, {
        type: 'task.claim',
        from,
        wakeTargets: [],
        summary: `${from} claimed ${taskId}: ${cur.title}`,
        data: { taskId, patch, claim: claimObj },
      });
      return { event: ev, task: state.tasks[taskId], room: formatRoomView(state, { agentId: from }) };
    }

    if (action === 'update') {
      const patch = {};
      if (typeof options.title === 'string' && options.title.trim()) patch.title = options.title.trim();
      if (typeof options.description === 'string') patch.description = options.description;
      if (typeof options.result === 'string') patch.result = options.result;
      if (typeof options.role === 'string' && options.role.trim()) patch.role = normalizeRole(options.role);
      if (options.assignee !== undefined) patch.assignee = options.assignee || null;
      if (options.reviewer !== undefined) patch.reviewer = options.reviewer || null;
      if (typeof options.verifyCmd === 'string') patch.verifyCmd = options.verifyCmd.trim().slice(0, 300);
      if (options.verifyTimeoutMs !== undefined) patch.verifyTimeoutMs = Math.min(300_000, Math.max(5_000, Number(options.verifyTimeoutMs) || 60_000));
      if (options.maxRetries !== undefined) patch.maxRetries = Math.min(10, Math.max(1, Number(options.maxRetries) || 3));
      if (typeof options.status === 'string' && TASK_STATUSES.includes(options.status)) patch.status = options.status;

      const wake = normalizeTargets(options.notify, []);
      const ev = commitEvent(resolved, state, {
        type: 'task.update',
        from,
        to: wake,
        wakeTargets: wake,
        summary: `${from} updated ${taskId}`,
        data: { taskId, patch },
      });
      return { event: ev, task: state.tasks[taskId], room: formatRoomView(state, { agentId: from }) };
    }

    if (action === 'block') {
      const note = String(options.blocker || options.reviewNote || options.result || 'Blocked').trim();
      const wake = ['@lead'];
      if (cur.createdBy && cur.createdBy !== from) wake.push(cur.createdBy);
      const ev = commitEvent(resolved, state, {
        type: 'task.block',
        from,
        to: normalizeTargets(wake),
        wakeTargets: normalizeTargets(wake),
        summary: `${from} marked ${taskId} BLOCKED: ${note.slice(0, 80)}`,
        data: { taskId, patch: { status: 'blocked', reviewNote: note } },
      });
      return { event: ev, task: state.tasks[taskId], room: formatRoomView(state, { agentId: from }) };
    }

    if (action === 'submit_review') {
      const result = typeof options.result === 'string' ? options.result : cur.result;
      const reviewerTarget = options.reviewer || cur.reviewer;
      const effectiveVerifyCmd = typeof options.verifyCmd === 'string'
        ? options.verifyCmd.trim().slice(0, 300)
        : (cur.verifyCmd || '');
      const needsVerify = Boolean(effectiveVerifyCmd && resolved.roomId !== 'lounge');
      const hasDedicatedReviewer = Object.values(state.agents || {}).some(
        ag => normalizeRole(ag.role) === 'reviewer' && ag.effectiveStatus !== 'offline' && ag.status !== 'offline',
      );
      const reviewWake = reviewerTarget
        ? [reviewerTarget]
        : (hasDedicatedReviewer ? ['@reviewer'] : ['@reviewer', '@lead']);
      const wake = needsVerify ? [] : reviewWake;
      const patch = {
        status: needsVerify ? 'verifying' : 'review',
        result,
        ...(options.reviewer ? { reviewer: options.reviewer } : {}),
        ...(typeof options.verifyCmd === 'string' ? { verifyCmd: effectiveVerifyCmd } : {}),
      };
      const ev = commitEvent(resolved, state, {
        type: 'task.submit_review',
        from,
        to: normalizeTargets(wake),
        wakeTargets: normalizeTargets(wake),
        summary: needsVerify
          ? `${from} submitted ${taskId} — running verifyCmd`
          : `${from} submitted ${taskId} for review`,
        data: { taskId, patch, releaseTaskClaims: true, needsVerify },
      });
      return { event: ev, task: state.tasks[taskId], room: formatRoomView(state, { agentId: from }) };
    }

    if (action === 'request_changes') {
      const reviewNote = String(options.reviewNote || options.result || 'Changes requested').trim();
      const nextRetry = (Number(cur.retryCount) || 0) + 1;
      const maxRetries = Math.max(1, Number(cur.maxRetries) || 3);
      const hitLimit = nextRetry >= maxRetries;
      const wake = hitLimit
        ? []
        : (cur.assignee ? [cur.assignee] : ['@' + normalizeRole(cur.role)]);
      const ev = commitEvent(resolved, state, {
        type: hitLimit ? 'task.escalate' : 'task.request_changes',
        from,
        to: normalizeTargets(wake),
        wakeTargets: normalizeTargets(wake),
        summary: hitLimit
          ? `${taskId} 达到最大返工上限（${nextRetry}/${maxRetries}），已升级待人类拍板`
          : `${from} requested changes on ${taskId}: ${reviewNote.slice(0, 80)}`,
        data: {
          taskId,
          patch: hitLimit
            ? { status: 'escalated', retryCount: nextRetry, reviewNote, reviewer: from, escalationReason: `返工次数达到上限（${nextRetry}/${maxRetries}）：${reviewNote.slice(0, 120)}` }
            : { status: 'in_progress', retryCount: nextRetry, reviewNote, reviewer: from },
        },
      });
      return { event: ev, task: state.tasks[taskId], room: formatRoomView(state, { agentId: from }) };
    }

    if (action === 'approve' || action === 'done') {
      const patch = {
        status: 'done',
        ...(typeof options.result === 'string' ? { result: options.result } : {}),
        ...(typeof options.reviewNote === 'string' ? { reviewNote: options.reviewNote } : {}),
        ...(action === 'approve' ? { reviewer: from } : {}),
      };

      // 计算因当前任务完成而被自动解锁的下游任务
      const simulatedTasks = { ...state.tasks, [taskId]: { ...cur, ...patch } };
      const unlockedTasks = [];
      const wake = [];
      for (const other of Object.values(simulatedTasks)) {
        if (other.id === taskId || other.status !== 'todo') continue;
        if (Array.isArray(other.dependsOn) && other.dependsOn.includes(taskId) && areDependenciesMet(other, simulatedTasks)) {
          unlockedTasks.push(other.id);
          wake.push(...taskWakeTarget(other));
        }
      }
      if (action === 'approve' && cur.assignee && cur.assignee !== from) {
        wake.push(cur.assignee);
      }
      const allDone = Object.values(simulatedTasks).length > 0 && Object.values(simulatedTasks).every(t => t.status === 'done');
      if (allDone || unlockedTasks.length === 0) {
        wake.push('@lead');
      }

      const ev = commitEvent(resolved, state, {
        type: action === 'approve' ? 'task.approve' : 'task.done',
        from,
        to: normalizeTargets(wake),
        wakeTargets: normalizeTargets(wake),
        summary: `${from} marked ${taskId} DONE${unlockedTasks.length ? ` (unlocked: ${unlockedTasks.join(', ')})` : ''}`,
        data: { taskId, patch, releaseTaskClaims: true, unlockedTasks },
      });
      return { event: ev, task: state.tasks[taskId], unlockedTasks, room: formatRoomView(state, { agentId: from }) };
    }

    if (action === 'reopen') {
      const wake = cur.assignee ? [cur.assignee] : ['@' + normalizeRole(cur.role)];
      const ev = commitEvent(resolved, state, {
        type: 'task.reopen',
        from,
        to: normalizeTargets(wake),
        wakeTargets: normalizeTargets(wake),
        summary: `${from} reopened ${taskId}: ${cur.title}`,
        data: { taskId, patch: { status: 'todo' } },
      });
      return { event: ev, task: state.tasks[taskId], room: formatRoomView(state, { agentId: from }) };
    }

    if (action === 'delete') {
      const ev = commitEvent(resolved, state, {
        type: 'task.delete',
        from,
        wakeTargets: [],
        summary: `${from} deleted task ${taskId}: ${cur.title}`,
        data: { taskId },
      });
      return { event: ev, deletedTaskId: taskId, room: formatRoomView(state, { agentId: from }) };
    }

    throw new ValidationError(
      `unknown task action "${action}": expected create|claim|update|block|submit_review|request_changes|approve|done|reopen|delete`,
    );
  });
}

export function archiveRoomRound(options = {}) {
  const resolved = resolveRoomTarget(options);
  const from = validateAgentId(options.from || 'human');
  const onlyDone = options.onlyDone !== false;
  const clearGoal = Boolean(options.clearGoal);
  const { lock } = roomFiles(resolved.roomDir);
  fs.mkdirSync(resolved.roomDir, { recursive: true });

  return withLock(lock, () => {
    const state = loadOrInitState(resolved);
    const ev = commitEvent(resolved, state, {
      type: 'room.archive',
      from,
      wakeTargets: [],
      summary: onlyDone ? '已归档清理本轮已完成任务' : '已开启新一轮协作（清空旧任务与路径锁）',
      data: { onlyDone, clearGoal },
    });
    return { event: ev, room: formatRoomView(state, { agentId: from }) };
  });
}

export function removeRoomAgent(options = {}) {
  const resolved = resolveRoomTarget(options);
  const from = validateAgentId(options.from || 'human');
  const targetAgentId = validateAgentId(options.targetAgentId);
  const { lock } = roomFiles(resolved.roomDir);
  if (!fs.existsSync(resolved.roomDir)) return null;

  return withLock(lock, () => {
    const state = loadOrInitState(resolved);
    const prev = state.agents[targetAgentId] || {};
    const ev = commitEvent(resolved, state, {
      type: 'agent.remove',
      from,
      wakeTargets: [],
      summary: `${from} 将 ${targetAgentId} 请出房间（未获重新邀请前禁止入席）`,
      data: {
        agentId: targetAgentId,
        name: prev.name || targetAgentId,
        host: prev.host || null,
        role: prev.role || 'worker',
      },
    });
    return { event: ev, room: formatRoomView(state, { agentId: from }) };
  });
}

export function inviteRoomAgent(options = {}) {
  const resolved = resolveRoomTarget(options);
  const from = validateAgentId(options.from || 'human');
  const targetAgentId = options.targetAgentId ? String(options.targetAgentId).trim() : null;
  const targetHost = options.targetHost ? String(options.targetHost).trim().toLowerCase() : null;
  if (!targetAgentId && !targetHost) {
    throw new ValidationError('inviteRoomAgent requires targetAgentId or targetHost');
  }
  const { lock } = roomFiles(resolved.roomDir);
  fs.mkdirSync(resolved.roomDir, { recursive: true });

  return withLock(lock, () => {
    const state = loadOrInitState(resolved);
    const matchedRec = findKickRecord(state, { agentId: targetAgentId, host: targetHost });
    const resolvedHost = targetHost || matchedRec?.host || null;
    const resolvedAgent = targetAgentId || matchedRec?.agentId || null;
    const label = resolvedAgent || (resolvedHost ? `@${resolvedHost}` : 'agent');
    const wakeTargets = resolvedHost ? [`@${resolvedHost}`] : (resolvedAgent ? [resolvedAgent] : []);

    const ev = commitEvent(resolved, state, {
      type: 'agent.invite',
      from,
      to: wakeTargets,
      wakeTargets,
      summary: `${from} 已邀请 ${label} 重新入席并解除房间限制`,
      data: {
        agentId: resolvedAgent,
        host: resolvedHost,
      },
    });
    return { event: ev, room: formatRoomView(state, { agentId: from }) };
  });
}

export function manageClaim(options = {}) {
  const resolved = resolveRoomTarget(options);
  const action = String(options.action || 'list').trim();
  const { lock } = roomFiles(resolved.roomDir);

  if (action === 'list') {
    const snap = readRoomSnapshot(options);
    return { claims: snap ? snap.claims : [] };
  }

  const from = validateAgentId(options.from || 'human');
  fs.mkdirSync(resolved.roomDir, { recursive: true });

  return withLock(lock, () => {
    const state = loadOrInitState(resolved);
    assertNotKicked(state, { agentId: from, host: state.agents[from]?.host || options.host });
    const now = Date.now();

    if (action === 'claim') {
      if (!Array.isArray(options.paths) || options.paths.length === 0) {
        throw new ValidationError('claim requires non-empty paths array');
      }
      const paths = options.paths.map(String).filter(s => s.trim().length > 0);
      const conflict = findRoomClaimConflict(state.claims, { agentId: from, paths }, now);
      if (conflict) {
        throw new ClaimConflictError({
          id: conflict.id,
          from: conflict.agentId,
          taskId: conflict.taskId,
          paths: conflict.paths,
          intent: conflict.intent,
        });
      }
      const leaseMs = Number(options.leaseMs) > 0 ? Number(options.leaseMs) : DEFAULT_CLAIM_LEASE_MS;
      const claim = {
        id: randomUUID(),
        agentId: from,
        role: state.agents[from]?.role || 'worker',
        taskId: options.taskId || null,
        paths,
        intent: String(options.intent || 'editing files'),
        createdAt: now,
        expiresAt: now + leaseMs,
      };
      const ev = commitEvent(resolved, state, {
        type: 'claim.acquire',
        from,
        wakeTargets: [],
        summary: `${from} claimed [${paths.join(', ')}]`,
        data: { claim },
      });
      return { event: ev, claim, claims: pruneExpiredClaims(state.claims, now) };
    }

    if (action === 'release') {
      const ev = commitEvent(resolved, state, {
        type: 'claim.release',
        from,
        wakeTargets: [],
        summary: `${from} released path claim`,
        data: {
          claimId: options.claimId || null,
          paths: Array.isArray(options.paths) ? options.paths.map(String) : null,
          force: Boolean(options.force),
        },
      });
      return { event: ev, claims: pruneExpiredClaims(state.claims, now) };
    }

    throw new ValidationError(`unknown claim action "${action}": expected claim|release|list`);
  });
}

export function setFloorMode(options = {}) {
  const resolved = resolveRoomTarget(options);
  const from = validateAgentId(options.from || 'human');
  const floorMode = String(options.floorMode || '').trim().toLowerCase();
  if (!FLOOR_MODES.includes(floorMode)) {
    throw new ValidationError(`Invalid floorMode "${floorMode}": expected moderated|strict|open`);
  }
  const { lock } = roomFiles(resolved.roomDir);
  fs.mkdirSync(resolved.roomDir, { recursive: true });

  const labels = {
    moderated: '点名控麦（禁 AI 群发抢麦）',
    strict: '严格独控（AI 仅回复人类）',
    open: '自由研讨（允许群聊讨论）',
  };

  return withLock(lock, () => {
    const state = loadOrInitState(resolved);
    const ev = commitEvent(resolved, state, {
      type: 'floor.set',
      from,
      wakeTargets: [],
      summary: `发言秩序已切换为：${labels[floorMode]}`,
      data: { floorMode },
    });
    return { event: ev, room: formatRoomView(state, { agentId: from }) };
  });
}

export function quietRoom(options = {}) {
  const resolved = resolveRoomTarget(options);
  const from = validateAgentId(options.from || 'human');
  const { lock } = roomFiles(resolved.roomDir);
  fs.mkdirSync(resolved.roomDir, { recursive: true });

  return withLock(lock, () => {
    const state = loadOrInitState(resolved);
    const ev = commitEvent(resolved, state, {
      type: 'room.quiet',
      from,
      wakeTargets: [],
      summary: '已清空房间未读唤醒积压，全员安静待命',
      data: { by: from },
    });
    return { event: ev, room: formatRoomView(state, { agentId: from }) };
  });
}

export function postMessage(options = {}) {
  const resolved = resolveRoomTarget(options);
  const from = validateAgentId(options.from || 'human');
  const text = String(options.text ?? '').trim();
  if (!text) throw new ValidationError('message text is required');
  const kind = MESSAGE_KINDS.includes(options.kind) ? options.kind : 'info';
  const defaultTo = kind === 'blocker' ? ['@lead'] : ['*'];
  const targets = normalizeTargets(options.to, defaultTo);
  const isHuman = from === 'human' || String(from).includes('human');
  const { lock } = roomFiles(resolved.roomDir);
  fs.mkdirSync(resolved.roomDir, { recursive: true });

  return withLock(lock, () => {
    const state = loadOrInitState(resolved);
    if (!isHuman) {
      assertNotKicked(state, { agentId: from, host: state.agents[from]?.host || options.host });

      // 收声硬闸门：若人类刚点了「收声止聊」（state.quietActive === true），而该 AI 是在收声前就开始生成的滞后旧回合，
      // 直接在闸口拦截丢弃，绝不让过时长文冲进群聊屏幕！
      const senderAg = state.agents[from];
      if (state.quietActive && !senderAg?.syncedAfterQuiet) {
        if (senderAg) {
          senderAg.syncedAfterQuiet = true;
          senderAg.lastReadSeq = state.lastSeq;
          writeJsonAtomic(roomFiles(resolved.roomDir).state, state);
        }
        return {
          droppedByQuiet: true,
          event: null,
          hint: '人类刚才点击了「收声止聊」，你在收声前生成的滞后回复已被自动拦截（未发入房间），请立即安静结束本轮对话。',
          room: formatRoomView(state, { agentId: from }),
        };
      }
    }

    // 控麦秩序 + 防雪崩分流：
    // 1. 人类（human）发出的任何消息一律立即唤醒目标；
    // 2. AI 发出的 kind="info" 仅入账展示，不唤醒其他 AI；
    // 3. floorMode="strict" 时，除非附带 taskId 推进任务单，AI 消息一律不横向唤醒其他 AI；
    //    floorMode="moderated"（默认）时，禁止 AI 用 "*" 全员大喇叭广播唤醒全屋；
    // 4. 连续自动互唤超过 MAX_AUTONOMOUS_WAKE_HOPS（4 轮）自动熔断。
    const floorMode = state.floorMode || 'moderated';
    let wakeTargets = targets;
    let circuitBreakerTripped = false;
    if (!isHuman) {
      if (kind === 'info' && !options.wake) {
        wakeTargets = [];
      } else if (resolved.roomId !== 'lounge' && (state.harnessMode === 'paused_for_human' || state.harnessMode === 'converging')) {
        wakeTargets = [];
      } else if (floorMode === 'strict' && !options.taskId) {
        wakeTargets = [];
      } else if (floorMode === 'moderated' && targets.includes('*') && !options.taskId) {
        wakeTargets = [];
      } else if ((state.autonomousWakeHops || 0) >= MAX_AUTONOMOUS_WAKE_HOPS) {
        wakeTargets = [];
        circuitBreakerTripped = true;
      }
    }

    const replyToSeq = Number.isInteger(Number(options.replyToSeq)) && Number(options.replyToSeq) > 0
      ? Number(options.replyToSeq)
      : null;

    const attachments = Array.isArray(options.attachments)
      ? options.attachments
          .filter(a => a && typeof a === 'object' && typeof a.path === 'string' && a.path.trim())
          .map(a => ({
            name: String(a.name || path.basename(a.path)),
            storedName: String(a.storedName || path.basename(a.path)),
            path: String(a.path).replace(/\\/g, '/'),
            size: Number(a.size || 0),
            mime: String(a.mime || 'application/octet-stream'),
            isImage: Boolean(a.isImage),
            ...(typeof a.url === 'string' && a.url ? { url: a.url } : {}),
          }))
      : [];
    const mergedFiles = [...new Set([
      ...(Array.isArray(options.files) ? options.files.map(String) : []),
      ...attachments.map(a => a.path),
    ])];

    const ev = commitEvent(resolved, state, {
      type: 'message',
      from,
      to: targets,
      wakeTargets,
      summary: `[${kind}] ${from} → ${targets.join(',')}: ${text.slice(0, 80)}`,
      data: {
        kind,
        text,
        files: mergedFiles,
        ...(attachments.length ? { attachments } : {}),
        taskId: options.taskId || null,
        ...(replyToSeq ? { replyToSeq } : {}),
        ...(circuitBreakerTripped ? { circuitBreakerTripped: true } : {}),
      },
    });
    return {
      event: ev,
      ...(circuitBreakerTripped ? {
        circuitBreakerTripped: true,
        circuitBreakerHint: `已连续触发 ${MAX_AUTONOMOUS_WAKE_HOPS} 轮无人类介入的 AI 自动互唤，本条消息已正常展示在房间，但已自动暂停继续唤醒队友以防消息堵塞；等待人类指令后自动恢复。`,
      } : {}),
      room: formatRoomView(state, { agentId: from }),
    };
  });
}

// ── 定向唤醒判定与 fs.watch 零轮询阻塞等待 ──────────────────────────

export function eventWakesAgent(ev, agentProfile) {
  if (!ev || !agentProfile) return false;
  if (ev.from === agentProfile.id) return false; // 绝不自激
  const targets = Array.isArray(ev.wakeTargets) ? ev.wakeTargets : [];
  if (!targets.length) return false;

  const myRole = normalizeRole(agentProfile.role);
  const myHost = String(agentProfile.host || '').trim().toLowerCase();
  const myId = String(agentProfile.id || '').trim().toLowerCase();
  const myName = String(agentProfile.name || '').trim().toLowerCase();
  const myCaps = new Set((agentProfile.capabilities || []).map(c => String(c).toLowerCase()));

  for (const t of targets) {
    if (t === '*') return true;
    const raw = String(t || '').trim();
    if (!raw) continue;
    const clean = raw.replace(/^@+/, '').toLowerCase();
    if (!clean) continue;
    if (clean === myId || (myName && clean === myName)) return true;
    if (raw.startsWith('@')) {
      const roleOrHost = normalizeRole(raw);
      if (roleOrHost === myRole || clean === myHost || myCaps.has(roleOrHost)) return true;
    } else if (clean === myHost) {
      return true;
    }
  }
  return false;
}

export async function waitForWake(options = {}) {
  const resolved = resolveRoomTarget(options);
  const agentId = validateAgentId(options.agentId);
  const timeoutMs = Math.max(100, Math.min(600_000, Number(options.timeoutMs ?? 90_000)));
  fs.mkdirSync(resolved.roomDir, { recursive: true });

  // 登记进入 waiting 状态，同时获取基线游标（若已被人类踢出房间，立即拒绝并通知停止监听，绝不悄悄加回名单！）
  const { lock, state: stateFile } = roomFiles(resolved.roomDir);
  const baseline = withLock(lock, () => {
    const state = loadOrInitState(resolved);
    const kickRec = findKickRecord(state, {
      agentId,
      host: options.host || state.agents[agentId]?.host,
    });
    if (kickRec) {
      return { kicked: true, kickRec, room: formatRoomView(state, { agentId }) };
    }
    let ag = state.agents[agentId];
    if (!ag) {
      ag = {
        id: agentId,
        name: agentId,
        host: options.host || 'mcp',
        role: normalizeRole(options.role || 'worker'),
        capabilities: [],
        workspace: resolved.workspace,
        status: 'waiting',
        currentTaskId: null,
        lastReadSeq: state.lastSeq,
        joinedAt: Date.now(),
        lastSeenAt: Date.now(),
      };
      state.agents[agentId] = ag;
    } else {
      ag.status = 'waiting';
      ag.lastSeenAt = Date.now();
      if (options.role) ag.role = normalizeRole(options.role);
    }
    writeJsonAtomic(stateFile, state);
    return {
      kicked: false,
      sinceSeq: typeof options.sinceSeq === 'number' ? options.sinceSeq : (ag.lastReadSeq ?? state.lastSeq),
      profile: { ...ag },
    };
  });

  if (baseline.kicked) {
    return {
      woke: false,
      kicked: true,
      reason: 'kicked',
      autoContinue: false,
      hint: '你已被人类移出当前协同房间，在人类点击「邀请准入」前严禁再次调用 shuttle_join / shuttle_wait / shuttle_send！请立即停止监听并结束本轮操作。',
      room: baseline.room,
    };
  }

  const checkUnreadWake = () => {
    const freshEvents = readRoomEvents(resolved, { fromSeq: baseline.sinceSeq + 1 });
    if (!freshEvents.length) return null;

    // 监听期间若被人类请出房间，立即中断挂起等待并通知退出，防止超时后借心跳偷偷重连
    const myHost = String(baseline.profile.host || '').trim().toLowerCase();
    const wasKickedNow = freshEvents.some(ev =>
      ev.type === 'agent.remove' && (
        ev.data?.agentId === agentId
        || (myHost && myHost !== 'mcp' && String(ev.data?.host || '').toLowerCase() === myHost)
      ),
    );
    if (wasKickedNow) {
      const state = loadOrInitState(resolved);
      return {
        woke: false,
        kicked: true,
        reason: 'kicked',
        autoContinue: false,
        hint: '你已被人类请出当前协同房间，在人类重新邀请前严禁再次重连或回帖！请立即安静结束本轮对话。',
        room: formatRoomView(state, { agentId }),
      };
    }

    const matched = freshEvents.filter(ev => eventWakesAgent(ev, baseline.profile));
    if (!matched.length) {
      // 有无关事件落盘：推进静默基线避免重复扫描，但继续安静等待
      baseline.sinceSeq = freshEvents[freshEvents.length - 1].seq;
      return null;
    }
    const maxSeq = freshEvents[freshEvents.length - 1].seq;
    return withLock(lock, () => {
      const state = loadOrInitState(resolved);
      if (state.agents[agentId]) {
        state.agents[agentId].status = 'working';
        state.agents[agentId].lastReadSeq = maxSeq;
        state.agents[agentId].lastSeenAt = Date.now();
        writeJsonAtomic(stateFile, state);
      }
      const fromHuman = matched.some(ev => ev.from === 'human' || String(ev.from || '').includes('human'));
      return {
        woke: true,
        events: matched,
        allUnreadEvents: freshEvents,
        replyInstruction: fromHuman
          ? '收到来自人类指挥台的消息！请务必调用 shuttle_send 将你的回复发回房间（这样人类在总控台群聊界面才能看到你的回答）；若人类要求分工、拆任务或并行推进，请同步调用 shuttle_task(action="create") 把子任务写入右侧任务账本并用 shuttle_context 记下分工约定；处理完后若仍需协同请继续调用 shuttle_wait 待命。'
          : '收到队友事件！处理并调用 shuttle_send / shuttle_task 反馈后，若协作尚未全部结束，请继续调用 shuttle_wait 待命。',
        room: formatRoomView(state, { agentId }),
      };
    });
  };

  // 先查一次积压，彻底消除上次调工具到进入 wait 之间的竞态窗口
  const immediate = checkUnreadWake();
  if (immediate) return immediate;

  return new Promise((resolve) => {
    let settled = false;
    let watcher = null;
    let debounceTimer = null;
    let safetyInterval = null;
    let timeoutTimer = null;

    const cleanup = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      if (safetyInterval) clearInterval(safetyInterval);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (watcher) {
        try { watcher.close(); } catch { /* ignore */ }
        watcher = null;
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const probe = () => {
      if (settled) return;
      try {
        const hit = checkUnreadWake();
        if (hit) finish(hit);
      } catch {
        // 瞬态读写竞争等下一拍重试
      }
    };

    try {
      watcher = fs.watch(resolved.roomDir, (_eventType, filename) => {
        if (filename && filename.endsWith('.lock')) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(probe, 25);
      });
    } catch {
      // 某些极端文件系统不支持 fs.watch 时靠下方轻量保底定时器兜底
    }

    safetyInterval = setInterval(probe, 1000);

    timeoutTimer = setTimeout(() => {
      const snap = withLock(lock, () => {
        const state = loadOrInitState(resolved);
        if (state.agents[agentId]) {
          state.agents[agentId].lastReadSeq = Math.max(state.agents[agentId].lastReadSeq || 0, baseline.sinceSeq);
          state.agents[agentId].lastSeenAt = Date.now();
          writeJsonAtomic(stateFile, state);
        }
        return formatRoomView(state, { agentId });
      });
      finish({
        woke: false,
        reason: 'heartbeat',
        waitedMs: timeoutMs,
        autoContinue: true,
        hint: '心跳正常，房间暂时安静。若仍在待命等队友或人类指令，请立即继续调用 shuttle_wait 保持监听，切勿擅自发消息宣布下线！',
        room: snap,
      });
    }, timeoutMs);

    if (options.signal) {
      if (options.signal.aborted) {
        finish({ woke: false, reason: 'aborted' });
        return;
      }
      options.signal.addEventListener('abort', () => {
        // 单次请求被取消时不误标 offline（进程真正退出由 mcp.dispose 负责置 offline）
        finish({ woke: false, reason: 'aborted' });
      }, { once: true });
    }
  });
}


/**
 * 写入一条 Harness 系统告警/收敛卡片（默认不自激唤醒 AI，除非显式指定 wakeTargets，如唤醒主控单轮拍板）。
 */
export function emitHarnessAlert(options = {}) {
  const resolved = resolveRoomTarget(options);
  const { lock } = roomFiles(resolved.roomDir);
  fs.mkdirSync(resolved.roomDir, { recursive: true });

  return withLock(lock, () => {
    const state = loadOrInitState(resolved);
    const code = String(options.code || 'harness_notice').trim();
    const severity = ['info', 'warn', 'error'].includes(options.severity) ? options.severity : 'warn';
    const message = String(options.message || '').trim() || 'Harness 状态提醒';
    const wake = normalizeTargets(options.wakeTargets, []);
    const harnessMode = ['idle', 'running', 'converging', 'paused_for_human'].includes(options.harnessMode)
      ? options.harnessMode
      : null;

    const ev = commitEvent(resolved, state, {
      type: 'harness.alert',
      from: 'system',
      to: wake,
      wakeTargets: wake,
      summary: message.slice(0, 120),
      data: {
        code,
        severity,
        message,
        taskId: options.taskId || null,
        hostId: options.hostId || null,
        ...(harnessMode ? { harnessMode } : {}),
        ...(options.detail ? { detail: String(options.detail).slice(0, 2000) } : {}),
      },
    });
    return { event: ev, room: formatRoomView(state, { agentId: 'human' }) };
  });
}

/**
 * 记录 Harness 硬验证器（verifyCmd）实跑结果，并按状态机规则自动流转：
 * - 通过：verifying → review，自动唤醒 reviewer / lead；
 * - 失败且未达 maxRetries：retryCount++，退回 in_progress，自动带报错尾行打回原 assignee；
 * - 失败且达到 maxRetries：升级 escalated + 暂停待人类拍板。
 */
export function recordTaskVerifyResult(options = {}) {
  const resolved = resolveRoomTarget(options);
  const taskId = String(options.taskId || '').trim();
  if (!taskId) throw new ValidationError('taskId is required');
  const { lock } = roomFiles(resolved.roomDir);
  fs.mkdirSync(resolved.roomDir, { recursive: true });

  return withLock(lock, () => {
    const state = loadOrInitState(resolved);
    const cur = state.tasks[taskId];
    if (!cur) throw new ValidationError(`task "${taskId}" not found`);

    const vr = options.verifyResult && typeof options.verifyResult === 'object' ? options.verifyResult : {};
    const ok = Boolean(options.ok ?? vr.ok);
    const lastVerify = {
      ok,
      exitCode: Number.isFinite(Number(vr.exitCode)) ? Number(vr.exitCode) : (ok ? 0 : 1),
      timedOut: Boolean(vr.timedOut),
      durationMs: Math.max(0, Number(vr.durationMs) || 0),
      summary: String(vr.summary || (ok ? '验证通过' : '验证失败')).slice(0, 240),
      outputTail: String(vr.outputTail || '').slice(0, 2000),
      ranAt: Number(vr.ranAt) || Date.now(),
    };

    if (ok) {
      const hasDedicatedReviewer = Object.values(state.agents || {}).some(
        ag => normalizeRole(ag.role) === 'reviewer' && ag.status !== 'offline',
      );
      const wake = cur.reviewer
        ? [cur.reviewer]
        : (hasDedicatedReviewer ? ['@reviewer'] : ['@reviewer', '@lead']);
      const ev = commitEvent(resolved, state, {
        type: 'task.verify_pass',
        from: 'system',
        to: normalizeTargets(wake),
        wakeTargets: normalizeTargets(wake),
        summary: `🧪 ${taskId} 自动验证通过（${lastVerify.durationMs}ms），已自动转交审查`,
        data: {
          taskId,
          patch: { status: 'review', lastVerify, escalationReason: '' },
        },
      });
      return { event: ev, task: state.tasks[taskId], escalated: false, room: formatRoomView(state, { agentId: 'human' }) };
    }

    const nextRetry = (Number(cur.retryCount) || 0) + 1;
    const maxRetries = Math.max(1, Number(cur.maxRetries) || 3);
    const hitLimit = nextRetry >= maxRetries;
    const failHint = `自动验证失败（exit ${lastVerify.exitCode}${lastVerify.timedOut ? ' 超时' : ''}，第 ${nextRetry}/${maxRetries} 次）：\n${lastVerify.outputTail || lastVerify.summary}`;

    if (hitLimit) {
      const ev = commitEvent(resolved, state, {
        type: 'task.escalate',
        from: 'system',
        to: [],
        wakeTargets: [],
        summary: `⚠️ ${taskId} 连续验证失败 ${nextRetry}/${maxRetries} 次，已升级待人类拍板`,
        data: {
          taskId,
          patch: {
            status: 'escalated',
            retryCount: nextRetry,
            lastVerify,
            reviewNote: failHint,
            escalationReason: failHint.slice(0, 240),
          },
        },
      });
      return { event: ev, task: state.tasks[taskId], escalated: true, room: formatRoomView(state, { agentId: 'human' }) };
    }

    const wake = cur.assignee ? [cur.assignee] : ['@' + normalizeRole(cur.role)];
    const ev = commitEvent(resolved, state, {
      type: 'task.verify_fail',
      from: 'system',
      to: normalizeTargets(wake),
      wakeTargets: normalizeTargets(wake),
      summary: `🧪 ${taskId} 自动验证未通过（第 ${nextRetry}/${maxRetries} 次），已附报错打回 ${wake.join(',')}`,
      data: {
        taskId,
        patch: {
          status: 'in_progress',
          retryCount: nextRetry,
          lastVerify,
          reviewNote: failHint,
        },
      },
    });
    return { event: ev, task: state.tasks[taskId], escalated: false, room: formatRoomView(state, { agentId: 'human' }) };
  });
}

/**
 * 人类一键恢复 Harness（清零空转/熔断计数，可选重置指定 escalated 任务并重新唤醒负责人）。
 */
export function resumeHarness(options = {}) {
  const resolved = resolveRoomTarget(options);
  const from = validateAgentId(options.from || 'human');
  const { lock } = roomFiles(resolved.roomDir);
  fs.mkdirSync(resolved.roomDir, { recursive: true });

  return withLock(lock, () => {
    const state = loadOrInitState(resolved);
    const taskId = options.taskId ? String(options.taskId).trim() : null;
    let patch = null;
    let wake = normalizeTargets(options.wakeTargets, []);

    if (taskId && state.tasks[taskId]) {
      const cur = state.tasks[taskId];
      patch = { status: 'in_progress', retryCount: 0, escalationReason: '' };
      if (!wake.length) {
        wake = cur.assignee ? [cur.assignee] : ['@' + normalizeRole(cur.role)];
      }
    }

    const ev = commitEvent(resolved, state, {
      type: 'harness.resume',
      from,
      to: wake,
      wakeTargets: wake,
      summary: taskId
        ? `${from} 恢复了 Harness 并重启任务 ${taskId}`
        : `${from} 恢复了 Harness 运行（空转与熔断计数已清零）`,
      data: {
        taskId,
        ...(patch ? { patch } : {}),
      },
    });
    return { event: ev, room: formatRoomView(state, { agentId: from }) };
  });
}
