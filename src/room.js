import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonical } from './canonical.js';
import { withLock } from './lock.js';
import { ValidationError } from './errors.js';
import { DEFAULT_MAIN_ROOM, resolveRoomTarget, listRooms, defaultShuttleHome } from './workspace.js';

export const STALE_AGENT_MS = 10 * 60 * 1000;
export const HOOK_IDLE_AGENT_MS = 2 * 60 * 60 * 1000;
export const MESSAGE_KINDS = ['handoff', 'question', 'review', 'blocker', 'info'];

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

export function normalizeRole(role) {
  if (!role || typeof role !== 'string') return 'worker';
  const clean = role.trim().replace(/^@+/, '').toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9_-]/g, '').slice(0, 24);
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
    version: 3,
    roomId,
    projectName: projectName || roomId,
    workspace: workspace || null,
    createdAt: now,
    updatedAt: now,
    lastSeq: 0,
    goal: '',
    context: {},
    agents: {},
  };
}

export function applyEventToState(state, ev) {
  const d = ev.data || {};
  state.lastSeq = Math.max(state.lastSeq || 0, ev.seq || 0);
  state.updatedAt = Math.max(state.updatedAt || 0, ev.ts || 0);
  if (!state.agents) state.agents = {};
  if (!state.context) state.context = {};

  if (ev.from && state.agents[ev.from]) {
    state.agents[ev.from].lastSeenAt = Math.max(state.agents[ev.from].lastSeenAt || 0, ev.ts || 0);
  }

  switch (ev.type) {
    case 'agent.join': {
      const id = d.agentId || ev.from;
      const prev = state.agents[id] || {};
      state.agents[id] = {
        ...prev,
        id,
        name: d.name || prev.name || id,
        host: d.host || prev.host || 'mcp',
        role: normalizeRole(d.role || prev.role || 'worker'),
        status: d.status || 'working',
        joinedAt: prev.joinedAt || ev.ts,
        lastSeenAt: ev.ts,
        lastReadSeq: typeof prev.lastReadSeq === 'number' ? prev.lastReadSeq : Math.max(0, (ev.seq || 1) - 1),
      };
      if (d.workspace && !state.workspace) state.workspace = d.workspace;
      if (d.projectName && (!state.projectName || state.projectName === state.roomId)) state.projectName = d.projectName;
      break;
    }
    case 'agent.presence': {
      const id = d.agentId || ev.from;
      if (state.agents[id]) {
        state.agents[id].status = d.status || state.agents[id].status;
        state.agents[id].lastSeenAt = ev.ts;
        if (typeof d.lastReadSeq === 'number') {
          state.agents[id].lastReadSeq = Math.max(state.agents[id].lastReadSeq || 0, d.lastReadSeq);
        }
      }
      break;
    }
    case 'context.set': {
      if (typeof d.goal === 'string') state.goal = d.goal;
      if (typeof d.projectName === 'string' && d.projectName.trim()) state.projectName = d.projectName.trim();
      if (d.workspace !== undefined) state.workspace = d.workspace || null;
      if (typeof d.key === 'string' && d.key.trim()) {
        state.context[d.key.trim()] = { key: d.key.trim(), value: d.value ?? '', updatedBy: ev.from, updatedAt: ev.ts };
      }
      break;
    }
    case 'context.delete': {
      if (d.key && state.context[d.key]) delete state.context[d.key];
      break;
    }
    case 'round.archive': {
      if (d.clearGoal) state.goal = '';
      break;
    }
    default:
      break;
  }
  return state;
}

export function readRoomEvents(target, { fromSeq = 1, limit = 200 } = {}) {
  const resolved = target.roomDir ? target : resolveRoomTarget(target);
  const eventsFile = path.join(resolved.roomDir, 'events.jsonl');
  if (!fs.existsSync(eventsFile)) return [];
  const raw = fs.readFileSync(eventsFile, 'utf8');
  const out = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed);
      if ((ev.seq || 0) >= fromSeq) out.push(ev);
    } catch { /* ignore malformed trailing line */ }
  }
  if (limit && out.length > limit) {
    return out.slice(out.length - limit);
  }
  return out;
}

export function rebuildRoomState(target) {
  const resolved = target.roomDir ? target : resolveRoomTarget(target);
  return withLock(path.join(resolved.roomDir, 'room.lock'), () => {
    const stateFile = path.join(resolved.roomDir, 'state.json');
    const existing = readJsonSafe(stateFile);
    const events = readRoomEvents(resolved, { fromSeq: 1, limit: 0 });
    const base = emptyRoomState(resolved.roomId, {
      projectName: existing?.projectName || resolved.projectName || resolved.roomId,
      workspace: existing?.workspace || resolved.workspace || null,
      now: existing?.createdAt || Date.now(),
    });
    for (const ev of events) applyEventToState(base, ev);
    writeJsonAtomic(stateFile, base);
    return formatRoomView(base, { now: Date.now() });
  });
}

export function formatRoomView(state, { now = Date.now(), liveWaitAgentIds = null } = {}) {
  const agents = Object.values(state.agents || {}).map((a) => {
    const hostLow = String(a.host || '').toLowerCase();
    const isHookHost = hostLow === 'dsh';
    const hasLiveSocket = liveWaitAgentIds instanceof Set ? liveWaitAgentIds.has(a.id) : null;
    const age = now - (a.lastSeenAt || 0);

    let effectiveStatus = a.status || 'offline';
    let presenceMode = 'resting';

    if (effectiveStatus === 'offline') {
      presenceMode = 'resting';
    } else if (hasLiveSocket === true) {
      effectiveStatus = 'waiting';
      presenceMode = 'live';
    } else if (isHookHost) {
      if (age > HOOK_IDLE_AGENT_MS) {
        effectiveStatus = 'offline';
        presenceMode = 'resting';
      } else {
        presenceMode = 'hook';
      }
    } else if (hasLiveSocket === false && effectiveStatus === 'waiting') {
      effectiveStatus = 'offline';
      presenceMode = 'resting';
    } else if (age > STALE_AGENT_MS) {
      effectiveStatus = 'offline';
      presenceMode = 'resting';
    } else {
      presenceMode = 'live';
    }

    return {
      ...a,
      effectiveStatus,
      presenceMode,
    };
  });

  return {
    roomId: state.roomId,
    projectName: state.projectName || state.roomId,
    workspace: state.workspace || null,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    lastSeq: state.lastSeq || 0,
    goal: state.goal || '',
    context: state.context || {},
    agents,
  };
}

function mutateRoom(target, mutator) {
  const resolved = target.roomDir ? target : resolveRoomTarget(target);
  fs.mkdirSync(resolved.roomDir, { recursive: true });
  return withLock(path.join(resolved.roomDir, 'room.lock'), () => {
    const stateFile = path.join(resolved.roomDir, 'state.json');
    const eventsFile = path.join(resolved.roomDir, 'events.jsonl');
    const now = Date.now();
    const state = readJsonSafe(stateFile) || emptyRoomState(resolved.roomId, {
      projectName: resolved.projectName || resolved.roomId,
      workspace: resolved.workspace || null,
      now,
    });

    const emit = ({ type, from = 'system', to = [], wakeTargets = [], summary = '', data = {} }) => {
      const seq = (state.lastSeq || 0) + 1;
      const ev = {
        seq,
        id: randomUUID(),
        ts: Date.now(),
        roomId: resolved.roomId,
        type,
        from,
        to,
        wakeTargets,
        summary,
        data,
      };
      appendEventLine(eventsFile, ev);
      applyEventToState(state, ev);
      return ev;
    };

    const res = mutator({ state, resolved, now, emit });
    writeJsonAtomic(stateFile, state);
    return res;
  });
}

export function readRoomSnapshot(options = {}) {
  const resolved = resolveRoomTarget(options);
  const stateFile = path.join(resolved.roomDir, 'state.json');
  const state = readJsonSafe(stateFile);
  if (!state) return null;
  return formatRoomView(state, { now: Date.now(), liveWaitAgentIds: options.liveWaitAgentIds || null });
}

export function listRoomSummaries(home = defaultShuttleHome(), { liveWaitByRoom = null } = {}) {
  const ids = listRooms(home);
  const out = [];
  for (const roomId of ids) {
    const liveSet = liveWaitByRoom instanceof Map ? (liveWaitByRoom.get(roomId) || null) : null;
    const snap = readRoomSnapshot({ home, room: roomId, liveWaitAgentIds: liveSet });
    if (!snap) continue;
    out.push({
      roomId: snap.roomId,
      projectName: snap.projectName,
      workspace: snap.workspace,
      goal: snap.goal,
      lastSeq: snap.lastSeq,
      updatedAt: snap.updatedAt,
      onlineCount: snap.agents.filter(a => a.effectiveStatus !== 'offline').length,
    });
  }
  return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export function joinRoom(options = {}) {
  const role = normalizeRole(options.role || 'worker');
  const host = String(options.host || 'mcp').trim() || 'mcp';
  const agentId = validateAgentId(options.agentId || `${host}-${role}`);

  return mutateRoom(options, ({ state, resolved, emit }) => {
    const ev = emit({
      type: 'agent.join',
      from: agentId,
      summary: `${agentId} joined`,
      data: {
        agentId,
        name: options.name || agentId,
        host,
        role,
        status: 'working',
        workspace: resolved.workspace || options.workspace || null,
        projectName: options.projectName || undefined,
      },
    });
    return {
      agentId,
      role,
      event: ev,
      room: formatRoomView(state),
    };
  });
}

export function setAgentPresence(options = {}) {
  const agentId = validateAgentId(options.agentId);
  const status = options.status || 'waiting';
  return mutateRoom(options, ({ state, emit }) => {
    if (!state.agents[agentId]) {
      return { room: formatRoomView(state) };
    }
    const ev = emit({
      type: 'agent.presence',
      from: agentId,
      summary: `${agentId} is ${status}`,
      data: {
        agentId,
        status,
        ...(typeof options.lastReadSeq === 'number' ? { lastReadSeq: options.lastReadSeq } : {}),
      },
    });
    return { event: ev, room: formatRoomView(state) };
  });
}

export function syncRoom(options = {}) {
  const resolved = resolveRoomTarget(options);
  const snap = readRoomSnapshot(options) || emptyRoomState(resolved.roomId, {
    projectName: resolved.projectName,
    workspace: resolved.workspace,
  });
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 50));
  const events = readRoomEvents(resolved, { fromSeq: 1, limit });
  if (options.agentId && snap.agents?.some?.(a => a.id === options.agentId)) {
    try {
      setAgentPresence({ ...options, status: 'working', lastReadSeq: snap.lastSeq || 0 });
    } catch { /* ignore */ }
  }
  return {
    room: snap.agents && Array.isArray(snap.agents) ? snap : formatRoomView(snap),
    events,
  };
}

export function updateContext(options = {}) {
  const from = String(options.from || 'human').trim();
  return mutateRoom(options, ({ state, emit }) => {
    if (options.deleteKey) {
      const ev = emit({
        type: 'context.delete',
        from,
        summary: `${from} deleted context "${options.deleteKey}"`,
        data: { key: String(options.deleteKey) },
      });
      return { event: ev, room: formatRoomView(state) };
    }
    const wake = normalizeTargets(options.notify, []);
    const patch = {};
    if (typeof options.goal === 'string') patch.goal = options.goal.trim();
    if (typeof options.projectName === 'string') patch.projectName = options.projectName.trim();
    if (options.targetWorkspace !== undefined) patch.workspace = options.targetWorkspace ? path.resolve(options.targetWorkspace).replace(/\\/g, '/') : null;
    if (typeof options.key === 'string' && options.key.trim()) {
      patch.key = options.key.trim();
      patch.value = options.value ?? '';
    }
    const ev = emit({
      type: 'context.set',
      from,
      to: wake,
      wakeTargets: wake,
      summary: `${from} updated room context`,
      data: patch,
    });
    return { event: ev, room: formatRoomView(state) };
  });
}

export function archiveRoomRound(options = {}) {
  const from = String(options.from || 'human').trim();
  const clearAll = options.onlyDone === false;
  return mutateRoom(options, ({ state, resolved, emit }) => {
    if (clearAll) {
      const eventsFile = path.join(resolved.roomDir, 'events.jsonl');
      try { fs.writeFileSync(eventsFile, '', 'utf8'); } catch { /* ignore */ }
      state.lastSeq = 0;
      if (options.clearGoal) state.goal = '';
      return { archived: true, room: formatRoomView(state) };
    }
    const ev = emit({
      type: 'round.archive',
      from,
      summary: `${from} archived round`,
      data: { clearGoal: Boolean(options.clearGoal) },
    });
    return { event: ev, room: formatRoomView(state) };
  });
}

export function postMessage(options = {}) {
  const from = String(options.from || 'human').trim();
  const text = String(options.text || '').trim();
  const attachments = Array.isArray(options.attachments) ? options.attachments : [];
  if (!text && !attachments.length) {
    throw new ValidationError('Message text cannot be empty');
  }
  const kind = MESSAGE_KINDS.includes(options.kind) ? options.kind : 'info';
  const to = normalizeTargets(options.to, ['human']);
  const wakeTargets = (kind === 'info' && from !== 'human') ? [] : to.filter(t => t.toLowerCase() !== 'human');

  return mutateRoom(options, ({ state, emit }) => {
    const ev = emit({
      type: 'message',
      from,
      to,
      wakeTargets,
      summary: `${from}: ${text.slice(0, 80)}`,
      data: {
        kind,
        text,
        ...(Array.isArray(options.files) && options.files.length ? { files: options.files } : {}),
        ...(attachments.length ? { attachments } : {}),
      },
    });
    return { event: ev, room: formatRoomView(state) };
  });
}

export function eventWakesAgent(ev, profile = {}) {
  if (!ev) return false;
  const myId = String(profile.id || '').toLowerCase();
  const myHost = String(profile.host || '').toLowerCase();
  const myRole = normalizeRole(profile.role || 'worker');
  if (myId && String(ev.from || '').toLowerCase() === myId) return false;

  const targets = Array.isArray(ev.wakeTargets) ? ev.wakeTargets : [];
  if (!targets.length) return false;

  for (const raw of targets) {
    const t = String(raw || '').trim().toLowerCase();
    if (!t) continue;
    if (t === '*') return true;
    const clean = t.replace(/^@+/, '');
    if (myId && (clean === myId || t === myId)) return true;
    if (myHost && (clean === myHost || clean.startsWith(`${myHost}-`))) return true;
    if (myRole && t.startsWith('@') && normalizeRole(clean) === myRole) return true;
  }
  return false;
}

export async function waitForWake(options = {}) {
  const resolved = resolveRoomTarget(options);
  const agentId = validateAgentId(options.agentId || 'worker');
  const role = normalizeRole(options.role || 'worker');
  const host = String(options.host || 'mcp').toLowerCase();
  const timeoutMs = Math.max(100, Math.min(120_000, Number(options.timeoutMs) || 30_000));
  const profile = { id: agentId, role, host };

  const snapBefore = readRoomSnapshot(resolved);
  const prevAg = (snapBefore?.agents || []).find(a => a.id === agentId);
  const sinceSeq = typeof options.sinceSeq === 'number'
    ? options.sinceSeq
    : (typeof prevAg?.lastReadSeq === 'number' ? prevAg.lastReadSeq : (snapBefore?.lastSeq || 0));

  const checkUnread = () => {
    const fresh = readRoomEvents(resolved, { fromSeq: sinceSeq + 1, limit: 100 });
    const hits = fresh.filter(ev => eventWakesAgent(ev, profile));
    if (!hits.length) return null;
    const maxSeq = fresh[fresh.length - 1].seq;
    try { setAgentPresence({ ...resolved, agentId, status: 'working', lastReadSeq: maxSeq }); } catch { /* ignore */ }
    return {
      woke: true,
      reason: 'event',
      events: hits,
      room: readRoomSnapshot(resolved),
      replyInstruction: '处理完成后请调用 shuttle_room(action="reply", text="...") 将结果发回工作台。',
    };
  };

  const immediate = checkUnread();
  if (immediate) return immediate;

  try { setAgentPresence({ ...resolved, agentId, status: 'waiting' }); } catch { /* ignore */ }
  fs.mkdirSync(resolved.roomDir, { recursive: true });

  return new Promise((resolve) => {
    let settled = false;
    let watcher = null;
    let timer = null;

    const done = (payload) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (watcher) { try { watcher.close(); } catch { /* ignore */ } }
      resolve(payload);
    };

    if (options.signal) {
      if (options.signal.aborted) {
        return done({ woke: false, reason: 'aborted', room: readRoomSnapshot(resolved) });
      }
      options.signal.addEventListener('abort', () => {
        done({ woke: false, reason: 'aborted', room: readRoomSnapshot(resolved) });
      }, { once: true });
    }

    const onChange = () => {
      const hit = checkUnread();
      if (hit) done(hit);
    };

    try {
      watcher = fs.watch(resolved.roomDir, (_ev, filename) => {
        if (filename && (filename.endsWith('.lock') || filename.includes('.tmp-'))) return;
        onChange();
      });
    } catch { /* fallback to timer */ }

    timer = setTimeout(() => {
      const hit = checkUnread();
      if (hit) return done(hit);
      done({ woke: false, reason: 'heartbeat', events: [], room: readRoomSnapshot(resolved) });
    }, timeoutMs);
  });
}
