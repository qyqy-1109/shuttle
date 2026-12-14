import fs from 'node:fs';
import path from 'node:path';
import { defaultShuttleHome, DEFAULT_MAIN_ROOM, listRooms } from './workspace.js';
import { removeIsolatedWorktree } from './git-sandbox.js';
import { withLock } from './lock.js';
import { readJsonSafe, writeJsonAtomic } from './runtime-utils.js';

const liveWorkflowRuns = new Map(); // runId -> live run object
const runAbortControllers = new Map(); // runId -> AbortController
const taskAbortControllers = new Map(); // `${runId}:${taskId}` -> AbortController
const clearedRunIds = new Set(); // 已清空的 runId，防残留后台任务写回幽灵记录

export function workflowsFilePath(home, roomId) {
  return path.join(path.resolve(home), 'rooms', String(roomId || DEFAULT_MAIN_ROOM), 'workflows.json');
}

function workflowsLockPath(home, roomId) {
  return path.join(path.resolve(home), 'rooms', String(roomId || DEFAULT_MAIN_ROOM), 'workflows.lock');
}

export function setLiveWorkflowRun(runId, runObj) {
  if (runObj) {
    clearedRunIds.delete(runId);
    liveWorkflowRuns.set(runId, runObj);
  } else {
    liveWorkflowRuns.delete(runId);
  }
}

export function getLiveWorkflowRun(runId) {
  return liveWorkflowRuns.get(runId) || null;
}

export function beginRunAbortController(runId) {
  const prev = runAbortControllers.get(runId);
  if (prev && !prev.signal.aborted) return prev;
  const ctrl = new AbortController();
  runAbortControllers.set(runId, ctrl);
  return ctrl;
}

export function endRunAbortController(runId) {
  runAbortControllers.delete(runId);
  const prefix = `${runId}:`;
  for (const key of [...taskAbortControllers.keys()]) {
    if (key.startsWith(prefix)) taskAbortControllers.delete(key);
  }
}

export function registerSubtaskAbortController(runId, taskId, ctrl) {
  const key = `${runId}:${taskId}`;
  if (ctrl) taskAbortControllers.set(key, ctrl);
  else taskAbortControllers.delete(key);
}

export function cancelSubagentTask({
  home = defaultShuttleHome(),
  room = DEFAULT_MAIN_ROOM,
  runId,
  taskId,
} = {}) {
  const rid = String(room || DEFAULT_MAIN_ROOM);
  const rId = String(runId || '').trim();
  const tId = String(taskId || '').trim();
  if (!rId || !tId) return { ok: false, error: 'runId and taskId are required' };

  const key = `${rId}:${tId}`;
  const ctrl = taskAbortControllers.get(key);
  let aborted = false;
  if (ctrl && !ctrl.signal.aborted) {
    try { ctrl.abort(); aborted = true; } catch { /* ignore */ }
  }
  taskAbortControllers.delete(key);

  const live = liveWorkflowRuns.get(rId);
  if (live) {
    if (live.items?.[tId]) {
      live.items[tId].status = 'cancelled';
      live.items[tId].error = '该子任务已被用户中止';
      live.items[tId].activity = '已中止';
    }
    const step = live.runbook?.steps?.find(s => s.id === tId);
    if (step) {
      step.status = 'cancelled';
      step.supervisorNotes = [...(step.supervisorNotes || []), '⏹ 该子步骤已被用户单独中止'];
    }
    saveWorkflowRun(home, live.roomId || rid, live);
  }
  return { ok: true, aborted, runId: rId, taskId: tId };
}

export function isRunAborted(runId) {
  return Boolean(runAbortControllers.get(runId)?.signal?.aborted || clearedRunIds.has(runId));
}

export function cancelWorkflowRun({
  home = defaultShuttleHome(),
  room = DEFAULT_MAIN_ROOM,
  runId,
} = {}) {
  const rid = String(room || DEFAULT_MAIN_ROOM);
  const id = String(runId || '').trim();
  if (!id) return { ok: false, error: 'runId is required' };

  const ctrl = runAbortControllers.get(id);
  if (ctrl && !ctrl.signal.aborted) {
    try { ctrl.abort(); } catch { /* ignore */ }
  }

  const live = liveWorkflowRuns.get(id);
  if (live) {
    live.status = 'cancelled';
    if (live.kind === 'supervised') live.phase = 'cancelled';
    live.activity = '已被用户中止';
    live.error = '已被用户中止';
    live.finishedAt = Date.now();
    for (const item of Object.values(live.items || {})) {
      if (item && (item.status === 'running' || item.status === 'verifying')) {
        item.status = 'error';
        item.error = '已被用户中止';
        item.activity = '已中止';
      }
    }
    saveWorkflowRun(home, live.roomId || rid, live);
    liveWorkflowRuns.delete(id);
    return { ok: true, cancelled: true, run: live };
  }

  // 若内存中无活对象，检查磁盘记录是否仍处于 running 状态并回收
  const saved = readRoomWorkflows(home, rid).find(r => r.id === id);
  if (saved && saved.status === 'running') {
    saved.status = 'cancelled';
    if (saved.kind === 'supervised') saved.phase = 'cancelled';
    saved.activity = '已被用户中止';
    saved.error = '已被用户中止';
    saved.finishedAt = Date.now();
    saveWorkflowRun(home, rid, saved);
    return { ok: true, cancelled: true, run: saved };
  }
  return { ok: true, cancelled: false, run: saved || null };
}

export function readRoomWorkflows(home = defaultShuttleHome(), roomId = DEFAULT_MAIN_ROOM) {
  let saved = [];
  try {
    const parsed = readJsonSafe(workflowsFilePath(home, roomId));
    if (Array.isArray(parsed)) saved = parsed;
  } catch { /* ignore */ }

  const map = new Map(saved.map(item => [item.id, item]));
  for (const live of liveWorkflowRuns.values()) {
    if (live.roomId === roomId) {
      map.set(live.id, live);
    }
  }
  return [...map.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export function saveWorkflowRun(home, roomId, runObj) {
  if (!runObj?.id || clearedRunIds.has(runObj.id)) return;
  try {
    const f = workflowsFilePath(home, roomId);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    withLock(workflowsLockPath(home, roomId), () => {
      let list = [];
      try {
        const parsed = readJsonSafe(f);
        if (Array.isArray(parsed)) list = parsed;
      } catch { list = []; }
      const filtered = list.filter(x => x && x.id !== runObj.id);
      filtered.unshift(runObj);
      const evicted = filtered.slice(25);
      const trimmed = filtered.slice(0, 25);
      writeJsonAtomic(f, trimmed);

      // 超过 25 条被淘汰出列表的历史沙箱自动回收，避免磁盘孤儿目录堆积
      for (const old of evicted) {
        if ((old.kind === 'arena' || old.kind === 'supervised' || old.kind === 'fanout') && !old.cleanedUp) {
          const repoRoot = old.workspace ? path.resolve(old.workspace) : null;
          if (old.worktreeDir) removeIsolatedWorktree({ repoRoot, worktreeDir: old.worktreeDir });
          for (const item of Object.values(old.items || {})) {
            if (item?.worktreeDir) removeIsolatedWorktree({ repoRoot, worktreeDir: item.worktreeDir });
          }
          try { fs.rmSync(path.join(path.resolve(home), 'worktrees', String(roomId || DEFAULT_MAIN_ROOM), old.id), { recursive: true, force: true }); } catch { /* ignore */ }
        }
      }
    });
  } catch { /* ignore */ }
}

export function clearRoomWorkflows(home = defaultShuttleHome(), roomId = DEFAULT_MAIN_ROOM) {
  const rid = String(roomId || DEFAULT_MAIN_ROOM);
  const runs = readRoomWorkflows(home, rid);
  for (const r of runs) {
    clearedRunIds.add(r.id);
    const ctrl = runAbortControllers.get(r.id);
    if (ctrl && !ctrl.signal.aborted) {
      try { ctrl.abort(); } catch { /* ignore */ }
    }
    runAbortControllers.delete(r.id);
    if ((r.kind === 'arena' || r.kind === 'supervised' || r.kind === 'fanout') && !r.cleanedUp) {
      const repoRoot = r.workspace ? path.resolve(r.workspace) : null;
      if (r.worktreeDir) {
        removeIsolatedWorktree({ repoRoot, worktreeDir: r.worktreeDir });
      }
      for (const item of Object.values(r.items || {})) {
        if (item?.worktreeDir) {
          removeIsolatedWorktree({ repoRoot, worktreeDir: item.worktreeDir });
        }
      }
    }
    liveWorkflowRuns.delete(r.id);
  }
  try {
    fs.rmSync(path.join(path.resolve(home), 'worktrees', rid), { recursive: true, force: true });
  } catch { /* ignore */ }
  try {
    fs.rmSync(workflowsFilePath(home, rid), { force: true });
  } catch { /* ignore */ }
}

/**
 * 服务启动时回收上次进程异常退出残留的「僵死 running 任务」与孤儿 Worktree 目录。
 */
export function reconcileStaleWorkflowRuns(home = defaultShuttleHome()) {
  const root = path.resolve(home);
  const recovered = [];
  for (const rid of listRooms(root)) {
    const f = workflowsFilePath(root, rid);
    if (!fs.existsSync(f)) continue;
    try {
      withLock(workflowsLockPath(root, rid), () => {
        const list = readJsonSafe(f);
        if (!Array.isArray(list)) return;
        let dirty = false;
        const activeIds = new Set();
        for (const r of list) {
          if (!r?.id) continue;
          activeIds.add(r.id);
          if (r.status === 'running' && !liveWorkflowRuns.has(r.id)) {
            r.status = 'error';
            if (r.kind === 'supervised') r.phase = 'error';
            r.error = '服务已重启，上次未完成的任务已自动中断';
            r.activity = r.error;
            r.finishedAt = Date.now();
            for (const item of Object.values(r.items || {})) {
              if (item && (item.status === 'running' || item.status === 'verifying')) {
                item.status = 'error';
                item.error = '服务重启中断';
                item.activity = '已中断';
              }
            }
            dirty = true;
            recovered.push(r.id);
          }
        }
        if (dirty) writeJsonAtomic(f, list);

        // 清理该房间下已无记录引用或已标记 cleanedUp 的孤儿 worktree 目录
        const wtRoomDir = path.join(root, 'worktrees', rid);
        if (fs.existsSync(wtRoomDir)) {
          for (const ent of fs.readdirSync(wtRoomDir, { withFileTypes: true })) {
            if (!ent.isDirectory()) continue;
            const rec = list.find(x => x?.id === ent.name);
            if (!activeIds.has(ent.name) || rec?.cleanedUp) {
              const absDir = path.join(wtRoomDir, ent.name);
              const repoRoot = rec?.workspace ? path.resolve(rec.workspace) : null;
              try {
                for (const sub of fs.readdirSync(absDir, { withFileTypes: true })) {
                  if (sub.isDirectory()) {
                    removeIsolatedWorktree({ repoRoot, worktreeDir: path.join(absDir, sub.name) });
                  }
                }
                fs.rmSync(absDir, { recursive: true, force: true });
              } catch { /* ignore */ }
            }
          }
        }
      });
    } catch { /* ignore */ }
  }
  return recovered;
}
