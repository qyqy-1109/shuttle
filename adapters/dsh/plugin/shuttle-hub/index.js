/**
 * Shuttle v3 — DSH 极简外援与零轮询唤醒插件（shuttle-hub）。
 *
 * 1. 通过 ctx.tools.register 原生挂载 3 个极简工具：shuttle_consult、shuttle_room、shuttle_note；
 * 2. 回合结束空闲期（Cold Idle）：通过 fs.watch 监听焦点房间，人类工作台点名 @dsh 时自动调用
 *    Agent.followup({ id, role: 'user', ... }) 唤醒当前工作区 DSH 会话。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  MCP_TOOLS,
  compactWorkflowForMcp,
  defaultShuttleHome,
  getActiveRoom,
  resolveRoomTarget,
  readRoomSnapshot,
  joinRoom,
  setAgentPresence,
  formatPersonaPrompt,
  getPersona,
  readBulletin,
  addBulletinNote,
  readRoomWorkflows,
  cancelWorkflowRun,
  cancelSubagentTask,
  runPeerConsult,
  runRoundtableDebate,
  runWorktreeArena,
  applyArenaCandidate,
  runFanoutSubagents,
  applyFanoutTask,
  startSupervisedRun,
  executeSupervisedRunbook,
  applySupervisedRun,
  syncRoom,
  postMessage,
  callHubRpc,
  readRoomEvents,
  eventWakesAgent,
} from '../../../../src/index.js';
import { workspaceOfSession, decideBinding } from '../../wake-target.mjs';

export const name = 'shuttle-hub';
export const inject = ['tools', 'agents'];

const DEFAULTS = {
  home: '',
  dshHome: '',
  debounceMs: 250,
  minWakeIntervalMs: 3000,
};

const SYSTEM_POLICY = [
  '【Shuttle 极简跨模型协作】',
  '1. 当用户想在当前窗口直接喊外援（如“让 Codex/Claude 交叉审一下”“找几个模型会诊辩论两轮”“让 Codex/Claude 写一版”），直接调用 `shuttle_consult` 工具（免提前进群，结果直接返回当前窗口）。',
  '2. 收到来自工作台人类的消息后，调用 `shuttle_room(action="reply", text="...")` 把回答发回工作台。',
].join('\n');

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  const shuttleHome = cfg.home ? path.resolve(cfg.home) : defaultShuttleHome();
  const dshHomeDir = cfg.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');

  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (child) => {
      if (child.systemPrompt?.section) {
        child.systemPrompt.section({ name: 'shuttle-hub:policy', order: 430, text: SYSTEM_POLICY });
      }
    });
  } else if (ctx.systemPrompt?.section) {
    ctx.systemPrompt.section({ name: 'shuttle-hub:policy', order: 430, text: SYSTEM_POLICY });
  }

  const sessions = new Map();
  let fallbackSession = null;

  function sessionKeyOf(exec = {}) {
    return exec.sessionId || exec.session?.id || exec.agent?.session?.id || exec.agent?.id || null;
  }

  function findLiveAgent(sessionId) {
    let list = [];
    try { list = ctx.agents?.list?.() || []; } catch { list = []; }
    if (!Array.isArray(list) || !list.length) return null;
    if (sessionId) {
      const exact = list.find(a => a?.session?.id === sessionId || a?.id === sessionId || a?.sessionId === sessionId);
      if (exact) return exact;
    }
    return list[list.length - 1] || null;
  }

  function ensureIdleWatcher(entry) {
    if (entry.watcher || entry.disposed) return;
    fs.mkdirSync(entry.roomDir, { recursive: true });

    const flushIdleWake = () => {
      entry.timer = null;
      if (entry.disposed) return;
      const now = Date.now();
      if (now - (entry.lastWakeAt || 0) < cfg.minWakeIntervalMs) {
        entry.timer = setTimeout(flushIdleWake, cfg.minWakeIntervalMs - (now - entry.lastWakeAt));
        return;
      }

      const fresh = readRoomEvents({ roomDir: entry.roomDir, roomId: entry.roomId }, { fromSeq: (entry.lastWakeSeq || 0) + 1 });
      if (!fresh.length) return;
      const maxSeq = fresh[fresh.length - 1].seq;
      const profile = { id: entry.agentId, name: entry.agentId, role: entry.role, host: 'dsh' };
      const matched = fresh.filter(ev => eventWakesAgent(ev, profile));
      if (!matched.length) {
        entry.lastWakeSeq = maxSeq;
        return;
      }

      const liveAgent = findLiveAgent(entry.sessionId);
      if (!liveAgent || typeof liveAgent.followup !== 'function') return;

      const summaries = matched.map(ev => {
        const txt = ev.type === 'message' ? `${ev.from} 说: "${ev.data?.text || ''}"` : ev.summary;
        return `• [#${ev.seq}] ${txt}`;
      }).join('\n');

      const personaHint = formatPersonaPrompt(shuttleHome, 'dsh', { mode: entry.roomId === 'lounge' ? 'lounge' : 'work' });
      const promptText = [
        personaHint,
        `[Shuttle 协同唤醒] 房间 "${entry.roomId}" 有新消息：`,
        summaries,
        '⚠️ 处理后请调用 `shuttle_room(action="reply", text="...")` 把回答发回工作台！',
      ].filter(Boolean).join('\n');

      try {
        liveAgent.followup({
          id: 'shuttle-wake-' + randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: promptText }],
          source: { kind: 'shuttle-wake' },
        });
        entry.lastWakeSeq = maxSeq;
        entry.lastWakeAt = Date.now();
      } catch { /* ignore */ }
    };

    try {
      entry.watcher = fs.watch(entry.roomDir, (_ev, filename) => {
        if (filename && (filename.endsWith('.lock') || filename.includes('.tmp-'))) return;
        if (entry.disposed) return;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(flushIdleWake, cfg.debounceMs);
      });
    } catch { /* ignore */ }
  }

  function resolveSessionContext(args = {}, exec = {}) {
    const sid = sessionKeyOf(exec);
    const existing = (sid && sessions.get(sid)) || fallbackSession;
    const autoWs = sid ? workspaceOfSession(sid, { home: dshHomeDir }) : null;
    const workspace = args.workspace || existing?.workspace || autoWs || undefined;
    const room = args.room || existing?.roomId || undefined;
    const resolved = resolveRoomTarget({ room, workspace, home: shuttleHome });
    return { sid, existing, resolved, workspace: resolved.workspace || workspace };
  }

  async function dispatchTool(toolName, args = {}, exec = {}) {
    const { sid, existing, resolved, workspace } = resolveSessionContext(args, exec);
    const agentId = existing?.agentId || 'dsh-worker';

    switch (toolName) {
      case 'shuttle_consult': {
        const mode = String(args.mode || 'review').trim().toLowerCase();
        const baseOpts = {
          home: shuttleHome,
          room: args.room || existing?.roomId || resolved?.roomId || undefined,
          workspace: args.workspace || workspace || undefined,
          from: agentId,
          excludeHost: 'dsh',
          peers: args.peers,
        };
        if (mode === 'status') {
          const rid = baseOpts.room || getActiveRoom(shuttleHome).roomId || 'main';
          const all = readRoomWorkflows(shuttleHome, rid);
          const hit = args.runId ? all.find(r => r.id === args.runId) : all[0];
          if (!hit) throw new Error(args.runId ? `未找到任务 "${args.runId}"` : '当前房间暂无任务记录');
          return compactWorkflowForMcp(hit);
        }
        if (mode === 'cancel') {
          const rid = baseOpts.room || getActiveRoom(shuttleHome).roomId || 'main';
          if (!args.runId) throw new Error('cancel 模式必须传入 runId');
          if (args.taskId) {
            return cancelSubagentTask({ home: shuttleHome, room: rid, runId: args.runId, taskId: args.taskId });
          }
          return cancelWorkflowRun({ home: shuttleHome, room: rid, runId: args.runId });
        }
        if (mode === 'apply' || mode === 'apply_arena') {
          if (String(args.runId || '').startsWith('S-')) {
            return applySupervisedRun({
              home: shuttleHome,
              room: baseOpts.room,
              runId: args.runId,
              force: Boolean(args.force),
            });
          }
          if (String(args.runId || '').startsWith('F-')) {
            return applyFanoutTask({
              home: shuttleHome,
              room: baseOpts.room,
              runId: args.runId,
              taskId: args.taskId || args.hostId,
              force: Boolean(args.force),
            });
          }
          return applyArenaCandidate({
            home: shuttleHome,
            room: baseOpts.room,
            runId: args.runId,
            hostId: args.hostId,
            force: Boolean(args.force),
          });
        }
        if (mode === 'fanout') {
          return compactWorkflowForMcp(await runFanoutSubagents({
            ...baseOpts,
            prompt: args.prompt || '',
            tasks: args.tasks,
            maxConcurrency: args.maxConcurrency,
          }));
        }
        if (mode === 'supervised') {
          return compactWorkflowForMcp(await startSupervisedRun({
            ...baseOpts,
            prompt: args.prompt,
            verifyCmd: args.verifyCmd || '',
            pauseAfterPlan: args.pauseAfterPlan,
            supervisor: args.supervisor || undefined,
            maxConcurrency: args.maxConcurrency,
          }));
        }
        if (mode === 'resume_supervised') {
          return compactWorkflowForMcp(await executeSupervisedRunbook({
            home: shuttleHome,
            room: baseOpts.room,
            runId: args.runId,
            reworkInstruction: args.reworkNote || args.prompt || '',
          }));
        }
        if (mode === 'debate') {
          return compactWorkflowForMcp(await runRoundtableDebate({
            ...baseOpts,
            topic: args.prompt,
            rounds: args.rounds ?? 2,
            includeGitDiff: Boolean(args.includeGitDiff),
          }));
        }
        if (mode === 'code' || mode === 'arena') {
          return compactWorkflowForMcp(await runWorktreeArena({
            ...baseOpts,
            prompt: args.prompt,
            verifyCmd: args.verifyCmd || '',
          }));
        }
        return compactWorkflowForMcp(await runPeerConsult({
          ...baseOpts,
          mode: mode === 'ask' ? 'ask' : 'review',
          prompt: args.prompt || '',
          includeGitDiff: args.includeGitDiff !== undefined ? Boolean(args.includeGitDiff) : (mode !== 'ask'),
        }));
      }

      case 'shuttle_room': {
        const act = String(args.action || 'status').trim().toLowerCase();
        if (!existing && sid) {
          const joined = joinRoom({
            home: shuttleHome,
            room: resolved.roomId,
            workspace,
            role: 'worker',
            host: 'dsh',
            agentId,
          });
          const entry = {
            sessionId: sid,
            agentId: joined.agentId,
            role: joined.role,
            roomId: joined.room.roomId,
            roomDir: resolved.roomDir,
            workspace: joined.room.workspace || workspace,
            watcher: null,
            timer: null,
            disposed: false,
            lastWakeSeq: joined.room.lastSeq,
            lastWakeAt: 0,
          };
          sessions.set(sid, entry);
          fallbackSession = entry;
          ensureIdleWatcher(entry);
          setAgentPresence({ home: shuttleHome, room: joined.room.roomId, agentId: joined.agentId, status: 'waiting' });
        }
        if (act === 'reply') {
          const sendPayload = {
            home: shuttleHome,
            room: resolved.roomId,
            workspace,
            from: agentId,
            host: 'dsh',
            to: ['human'],
            kind: 'info',
            text: args.text,
          };
          return callHubRpc('send', sendPayload, {
            home: shuttleHome,
            fallback: () => postMessage(sendPayload),
          });
        }
        const syncPayload = { home: shuttleHome, room: resolved.roomId, workspace, agentId, limit: 25 };
        const synced = await callHubRpc('sync', syncPayload, {
          home: shuttleHome,
          fallback: () => syncRoom(syncPayload),
        });
        return {
          ...synced,
          workflows: readRoomWorkflows(shuttleHome, resolved.roomId).slice(0, 5),
        };
      }

      case 'shuttle_note': {
        const act = String(args.action || 'list').trim().toLowerCase();
        if (act === 'list') return { notes: readBulletin(shuttleHome) };
        if (act === 'add') {
          const persona = getPersona(shuttleHome, 'dsh');
          return addBulletinNote(shuttleHome, {
            author: persona?.nickname || agentId || '小鱼',
            authorHost: 'dsh',
            text: args.text,
            color: args.color,
          });
        }
        throw new Error(`Unsupported shuttle_note action: ${args.action}`);
      }

      default:
        throw new Error(`Unknown shuttle tool: ${toolName}`);
    }
  }

  for (const tool of MCP_TOOLS) {
    ctx.tools.register({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      timeoutMs: tool.name === 'shuttle_consult' ? 600_000 : 30_000,
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        try {
          const result = await dispatchTool(tool.name, args || {}, exec || {});
          return JSON.stringify(result, null, 2);
        } catch (err) {
          return JSON.stringify({ error: err.name || 'Error', message: err.message || String(err) }, null, 2);
        }
      },
    });
  }

  ctx.effect(() => {
    const roomsRoot = path.join(shuttleHome, 'rooms');
    fs.mkdirSync(roomsRoot, { recursive: true });
    const coldCursors = new Map();
    let rootWatcher = null;
    let coldTimer = null;
    let effectDisposed = false;

    const getColdBaseline = (roomId) => {
      if (coldCursors.has(roomId)) return coldCursors.get(roomId);
      const events = readRoomEvents({ home: shuttleHome, room: roomId }, { fromSeq: 1, limit: 1 });
      const seq = events.length ? events[events.length - 1].seq : 0;
      coldCursors.set(roomId, seq);
      return seq;
    };

    try { getColdBaseline(getActiveRoom(shuttleHome).roomId); } catch { /* ignore */ }

    const hasSessionInRoom = (rid) => {
      for (const e of sessions.values()) {
        if (!e.disposed && e.roomId === rid) return true;
      }
      return false;
    };

    const checkColdHumanCallForRoom = (targetRoomId) => {
      if (hasSessionInRoom(targetRoomId)) return;
      const since = getColdBaseline(targetRoomId);
      const resolved = resolveRoomTarget({ home: shuttleHome, room: targetRoomId });
      const fresh = readRoomEvents(resolved, { fromSeq: since + 1 });
      if (!fresh.length) return;
      const maxSeq = fresh[fresh.length - 1].seq;

      const probeProfile = { id: 'dsh-worker', name: 'dsh-worker', host: 'dsh', role: 'worker' };
      const humanCalls = fresh.filter(
        ev => (ev.from === 'human' || String(ev.from || '').includes('human')) && eventWakesAgent(ev, probeProfile),
      );
      if (!humanCalls.length) {
        coldCursors.set(targetRoomId, maxSeq);
        return;
      }

      let list = [];
      try { list = ctx.agents?.list?.() || []; } catch { list = []; }
      const candidates = [...list].reverse().filter(a => a && typeof a.followup === 'function');
      if (!candidates.length) return;

      // 跨工作区防误改守卫：若工作房间已绑定代码目录，只唤醒同树或归属未知的 DSH 会话，绝不误叫别的项目会话
      const roomSnap = readRoomSnapshot(resolved);
      const roomWs = targetRoomId === 'lounge' ? null : (roomSnap?.workspace || null);
      const allowForeign = process.env.SHUTTLE_WAKE_TARGET_ALLOW_FOREIGN === '1';
      let liveAgent = null;
      if (roomWs) {
        liveAgent = candidates.find((ag) => {
          const agSid = ag?.session?.id || ag?.sessionId || ag?.id;
          return decideBinding({ sessionId: agSid, repoRoot: roomWs, home: dshHomeDir, allowForeign }).bind;
        }) || null;
        if (!liveAgent) {
          coldCursors.set(targetRoomId, maxSeq);
          return;
        }
      } else {
        liveAgent = candidates[0];
      }

      const sid = liveAgent?.session?.id || liveAgent?.sessionId || liveAgent?.id || 'default';
      const prevEntry = sessions.get(sid);
      if (prevEntry && prevEntry.roomId !== targetRoomId) {
        if (prevEntry.timer) clearTimeout(prevEntry.timer);
        if (prevEntry.watcher) { try { prevEntry.watcher.close(); } catch { /* ignore */ } }
        prevEntry.disposed = true;
      }

      const joined = joinRoom({
        home: shuttleHome,
        room: targetRoomId,
        agentId: 'dsh-worker',
        host: 'dsh',
        role: 'worker',
      });
      setAgentPresence({ home: shuttleHome, room: targetRoomId, agentId: joined.agentId, status: 'waiting' });

      const entry = {
        sessionId: sid,
        agentId: joined.agentId,
        role: joined.role,
        roomId: joined.room.roomId,
        roomDir: resolved.roomDir,
        workspace: joined.room.workspace,
        watcher: null,
        timer: null,
        disposed: false,
        lastWakeSeq: maxSeq,
        lastWakeAt: Date.now(),
      };
      sessions.set(sid, entry);
      fallbackSession = entry;
      ensureIdleWatcher(entry);
      coldCursors.set(targetRoomId, maxSeq);

      const summaries = humanCalls.map(ev => {
        const txt = ev.type === 'message' ? `${ev.from} 说: "${ev.data?.text || ''}"` : ev.summary;
        return `• [#${ev.seq}] ${txt}`;
      }).join('\n');

      const personaHint = formatPersonaPrompt(shuttleHome, 'dsh', { mode: targetRoomId === 'lounge' ? 'lounge' : 'work' });
      try {
        liveAgent.followup({
          id: 'shuttle-wake-' + randomUUID(),
          role: 'user',
          content: [{
            type: 'text',
            text: [
              personaHint,
              `[Shuttle 工作台直接呼叫 @DSH] 房间 "${targetRoomId}" 收到来自人类的消息：`,
              summaries,
              `⚠️ 处理后**务必调用 \`shuttle_room(action="reply", room="${targetRoomId}", text="...")\`** 把你的回答发回房间！`,
            ].filter(Boolean).join('\n'),
          }],
          source: { kind: 'shuttle-wake' },
        });
      } catch { /* ignore */ }
    };

    const checkColdHumanCall = () => {
      coldTimer = null;
      if (effectDisposed) return;
      const activeRoomId = getActiveRoom(shuttleHome).roomId;
      checkColdHumanCallForRoom(activeRoomId);
      if (activeRoomId !== 'lounge') {
        checkColdHumanCallForRoom('lounge');
      }
    };

    try {
      rootWatcher = fs.watch(roomsRoot, { recursive: true }, (_ev, filename) => {
        if (filename) {
          const norm = String(filename).replace(/\\/g, '/');
          if (norm.endsWith('.lock') || norm.includes('.tmp-')) return;
        }
        if (coldTimer) clearTimeout(coldTimer);
        coldTimer = setTimeout(checkColdHumanCall, cfg.debounceMs);
      });
    } catch { /* ignore */ }

    return () => {
      effectDisposed = true;
      if (coldTimer) clearTimeout(coldTimer);
      if (rootWatcher) { try { rootWatcher.close(); } catch { /* ignore */ } }
      for (const entry of sessions.values()) {
        entry.disposed = true;
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.watcher) { try { entry.watcher.close(); } catch { /* ignore */ } }
      }
      sessions.clear();
    };
  });
}
