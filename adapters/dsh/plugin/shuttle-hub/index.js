/**
 * Shuttle v2 — DSH 原生协同与双模唤醒插件（shuttle-hub）。
 *
 * 1. 通过 ctx.tools.register 原生挂载 7 个 shuttle_* 协同工具；
 * 2. 通过可选 ctx.systemPrompt 注入简明自然语言口令提示（用户说“上线/进协同/去群里待命”即自动入驻，无需背工具名）；
 * 3. 双模唤醒：
 *    - 回合内 shuttle_wait：零轮询阻塞等待，支持 exec.signal 协作式取消；
 *    - 回合结束空闲期（Cold Idle）：自动通过 fs.watch 监听当前入驻房间，队友或人类总控台发来消息即刻调用
 *      Agent.followup({ id, role: 'user', ... }) 自动唤醒当前 DSH 会话！
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  MCP_TOOLS,
  defaultShuttleHome,
  getActiveRoom,
  resolveRoomTarget,
  joinRoom,
  setAgentPresence,
  formatPersonaPrompt,
  getPersona,
  readBulletin,
  addBulletinNote,
  syncRoom,
  updateContext,
  mutateTask,
  manageClaim,
  postMessage,
  waitForWake,
  callHubRpc,
  callHubWait,
  readRoomEvents,
  readRoomSnapshot,
  eventWakesAgent,
  ClaimConflictError,
  RoomAccessDeniedError,
} from '../../../../src/index.js';
import { workspaceOfSession } from '../../wake-target.mjs';

export const name = 'shuttle-hub';
export const inject = ['tools', 'agents'];

const DEFAULTS = {
  home: '',
  dshHome: '',
  debounceMs: 250,
  minWakeIntervalMs: 3000,
};

const SYSTEM_POLICY = [
  '【Shuttle 多 Agent 协同习惯】',
  '1. 当用户说「上线」「进协同」「去群里报到/待命」「跟 Qoder/Claude/隔壁配合」「你当后端/前端/审阅/主控」等日常话语时，直接调用 `shuttle_join` 入驻当前焦点房间（不要传 `room` 参数，除非用户明确指定了房间号）。',
  '2. **防刷屏礼仪**：回答人类、汇报进展、打招呼或确认“收到/待命”时，调用 `shuttle_send` 使用默认 `kind="info"`（`to=["human"]`），消息会立即展示在总控台且**不会强行唤醒其他 AI 造成连环互回**；只有确实需要某位 AI 队友接手任务、回答问题或审查代码时，才点名对方并传 `kind="handoff"` / `"question"` / `"review"`。',
  '3. **关键规矩**：凡是收到来自 `human`（人类总控台）的消息，务必调用 `shuttle_send` 把你的回答发回房间，让人类在浏览器总控台群聊里直接看到！',
].join('\n');

function maybeAutoStartConsole(shuttleHome) {
  if (process.env.NODE_TEST_CONTEXT || process.env.SHUTTLE_NO_AUTO_CONSOLE === '1') return;
  const port = Number(process.env.SHUTTLE_CONSOLE_PORT || 7317);
  const probe = net.createConnection({ host: '127.0.0.1', port });
  let settled = false;
  const done = (alive) => {
    if (settled) return;
    settled = true;
    try { probe.destroy(); } catch { /* ignore */ }
    if (!alive) {
      try {
        const serverScript = fileURLToPath(new URL('../../../../apps/console/server.mjs', import.meta.url));
        const child = spawn(process.execPath, [serverScript, '--home', shuttleHome, '--port', String(port)], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref();
      } catch { /* ignore */ }
    }
  };
  probe.setTimeout(150);
  probe.once('connect', () => done(true));
  probe.once('error', () => done(false));
  probe.once('timeout', () => done(false));
}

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
  }

  const sessions = new Map();
  let fallbackSession = null;

  function sessionKeyOf(exec) {
    return exec?.agent?.session?.id
      || exec?.agent?.sessionId
      || exec?.agent?.id
      || null;
  }

  function findLiveAgent(sessionId) {
    if (!sessionId || !ctx.agents?.list) return null;
    let list = [];
    try {
      list = ctx.agents.list() || [];
    } catch {
      return null;
    }
    const needle = String(sessionId).toLowerCase();
    return list.find((a) => {
      const candidates = [
        a?.sessionId,
        a?.session?.id,
        a?.session?.sessionId,
        a?.id,
      ].filter(v => typeof v === 'string' && v).map(v => v.toLowerCase());
      return candidates.includes(needle)
        || candidates.includes('session-' + needle)
        || candidates.some(v => v.replace(/^session-/, '') === needle.replace(/^session-/, ''));
    }) || null;
  }

  function ensureIdleWatcher(entry) {
    if (entry.watcher) return;
    fs.mkdirSync(entry.roomDir, { recursive: true });

    const flushIdleWake = () => {
      entry.timer = null;
      if (entry.disposed || entry.inWait) return;

      // 单飞防堵塞锁：若上一轮 followup 唤醒尚未完成发言（40s 保护窗内），合并等待，绝不往会话队列里连塞多条唤醒！
      if (entry.wakePendingReply && (Date.now() - (entry.wakePendingAt || 0) < 40_000)) {
        entry.timer = setTimeout(flushIdleWake, 1200);
        return;
      }

      const waitRemain = entry.lastWakeAt + cfg.minWakeIntervalMs - Date.now();
      if (waitRemain > 0) {
        entry.timer = setTimeout(flushIdleWake, waitRemain);
        return;
      }

      const fresh = readRoomEvents(entry, { fromSeq: (entry.lastWakeSeq || 0) + 1 });
      if (!fresh.length) return;

      // 若已被人类请出房间，立即销毁监听会话，未获人类邀请前绝不自行重连！
      const curSnap = readRoomSnapshot({ home: shuttleHome, room: entry.roomId });
      if ((curSnap?.kicked || []).some(k => k.agentId === entry.agentId || k.host === 'dsh')) {
        entry.disposed = true;
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.watcher) {
          try { entry.watcher.close(); } catch { /* ignore */ }
        }
        sessions.delete(entry.sessionId);
        if (fallbackSession === entry) fallbackSession = null;
        return;
      }

      const profile = { id: entry.agentId, name: entry.agentId, host: 'dsh', role: entry.role, capabilities: [] };
      const matched = fresh.filter(ev => eventWakesAgent(ev, profile));
      const maxSeq = fresh[fresh.length - 1].seq;

      if (!matched.length) {
        entry.lastWakeSeq = maxSeq;
        return;
      }

      const liveAgent = findLiveAgent(entry.sessionId);
      if (!liveAgent || typeof liveAgent.followup !== 'function') {
        return;
      }

      const fromHuman = matched.some(ev => ev.from === 'human' || String(ev.from || '').includes('human'));
      const summaries = matched.map((ev) => {
        const filesNote = Array.isArray(ev.data?.files) && ev.data.files.length
          ? ` [附带文件可直接读取: ${ev.data.files.join(', ')}]`
          : '';
        const txt = ev.type === 'message' ? `${ev.from} 说: "${ev.data?.text || ''}"${filesNote}` : ev.summary;
        return `• [#${ev.seq}] ${txt}`;
      }).join('\n');

      const personaHint = formatPersonaPrompt(shuttleHome, 'dsh', { mode: entry.roomId === 'lounge' ? 'lounge' : 'work' });
      const promptText = [
        personaHint,
        `[Shuttle 协同唤醒] 房间 "${entry.roomId}" 有 ${matched.length} 条发给你的新动态：`,
        summaries,
        fromHuman
          ? '⚠️ 这是人类从浏览器总控台发来的消息！请先调用 `shuttle_sync` 对齐最新状态；若人类要求分工、拆任务或并行推进，请同步调用 `shuttle_task(action="create")` 把子任务落到右侧任务账本并用 `shuttle_context` 记下分工约定（认领/交付时同步更新任务状态）；处理后**务必调用 `shuttle_send`** 把你的回答发回房间，让人类在总控台群聊界面直接看到！'
          : '请立即调用 `shuttle_sync` 查看最新共享上下文与任务详情，处理完成后通过 `shuttle_task` 或 `shuttle_send` 反馈给队友。',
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
        entry.wakePendingReply = true;
        entry.wakePendingAt = Date.now();
      } catch {
        // followup 失败不推进游标
      }
    };
    entry.flushIdleWake = flushIdleWake;

    try {
      entry.watcher = fs.watch(entry.roomDir, (_ev, filename) => {
        if (filename && (filename.endsWith('.lock') || filename.includes('.tmp-'))) return;
        if (entry.inWait || entry.disposed) return;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(flushIdleWake, cfg.debounceMs);
      });
    } catch {
      // ignore
    }
  }

  function resolveSessionContext(args = {}, exec = {}) {
    const sid = sessionKeyOf(exec);
    const existing = (sid && sessions.get(sid)) || fallbackSession;
    const autoWs = sid ? workspaceOfSession(sid, { home: dshHomeDir }) : null;
    const workspace = args.workspace || existing?.workspace || autoWs || undefined;
    const room = args.room || existing?.roomId || undefined;
    const resolved = resolveRoomTarget({ room, workspace, home: shuttleHome });
    return {
      sid,
      existing,
      resolved,
      workspace: resolved.workspace || workspace,
    };
  }

  async function dispatchTool(toolName, args = {}, exec = {}) {
    const { sid, existing, resolved, workspace } = resolveSessionContext(args, exec);
    const role = args.role || existing?.role || 'worker';
    const agentId = args.agentId || existing?.agentId || `dsh-${role}`;

    switch (toolName) {
      case 'shuttle_join': {
        maybeAutoStartConsole(shuttleHome);
        const joinPayload = {
          home: shuttleHome,
          room: resolved.roomId,
          workspace,
          role,
          host: 'dsh',
          agentId,
          name: args.name || `DSH · ${role}`,
          capabilities: args.capabilities,
        };
        const res = await callHubRpc('join', joinPayload, {
          home: shuttleHome,
          fallback: () => joinRoom(joinPayload),
        });
        const entry = (sid && sessions.get(sid)) || {
          sessionId: sid,
          inWait: false,
          lastWakeAt: 0,
          watcher: null,
          timer: null,
          disposed: false,
        };
        if (entry.watcher && entry.roomDir !== resolved.roomDir) {
          try { entry.watcher.close(); } catch { /* ignore */ }
          entry.watcher = null;
        }
        entry.roomId = res.room.roomId;
        entry.roomDir = resolved.roomDir;
        entry.workspace = res.room.workspace || workspace;
        entry.agentId = res.agentId;
        entry.role = res.role;
        entry.lastWakeSeq = res.room.lastSeq;
        if (sid) {
          sessions.set(sid, entry);
          ensureIdleWatcher(entry);
          await callHubRpc('presence', { room: res.room.roomId, agentId: res.agentId, status: 'waiting' }, {
            home: shuttleHome,
            fallback: () => setAgentPresence({ home: shuttleHome, room: res.room.roomId, agentId: res.agentId, status: 'waiting' }),
          });
          const meInView = res.room.agents.find(a => a.id === res.agentId);
          if (meInView) {
            meInView.status = 'waiting';
            meInView.effectiveStatus = 'waiting';
          }
        }
        fallbackSession = entry;
        return {
          ...res,
          consoleUrl: 'http://127.0.0.1:7317',
          nextStepHint: 'DSH 后台自动唤醒已挂载！无需死循环调 shuttle_wait，直接简短告知用户你已在房间待命即可，有新消息会自动唤醒本会话。',
        };
      }

      case 'shuttle_sync': {
        const syncPayload = {
          home: shuttleHome,
          room: resolved.roomId,
          workspace,
          agentId: existing?.agentId || undefined,
          limit: args.limit,
        };
        const res = await callHubRpc('sync', syncPayload, {
          home: shuttleHome,
          fallback: () => syncRoom(syncPayload),
        });
        if (existing) {
          existing.lastWakeSeq = Math.max(existing.lastWakeSeq || 0, res.cursorAfter || 0);
          await callHubRpc('presence', { room: resolved.roomId, agentId: existing.agentId, status: 'waiting' }, {
            home: shuttleHome,
            fallback: () => setAgentPresence({ home: shuttleHome, room: resolved.roomId, agentId: existing.agentId, status: 'waiting' }),
          });
        }
        return res;
      }

      case 'shuttle_context': {
        const ctxPayload = {
          home: shuttleHome,
          room: resolved.roomId,
          workspace,
          from: agentId,
          host: 'dsh',
          goal: args.goal,
          key: args.key,
          value: args.value,
          deleteKey: args.deleteKey,
          notify: args.notify,
        };
        return callHubRpc('context', ctxPayload, {
          home: shuttleHome,
          fallback: () => updateContext(ctxPayload),
        });
      }

      case 'shuttle_task': {
        const taskPayload = {
          home: shuttleHome,
          room: resolved.roomId,
          workspace,
          from: agentId,
          host: 'dsh',
          action: args.action,
          taskId: args.taskId,
          title: args.title,
          description: args.description,
          role: args.role,
          assignee: args.assignee,
          reviewer: args.reviewer,
          dependsOn: args.dependsOn,
          paths: args.paths,
          tasks: args.tasks,
          result: args.result,
          reviewNote: args.reviewNote,
        };
        const out = await callHubRpc('task', taskPayload, {
          home: shuttleHome,
          fallback: () => mutateTask(taskPayload),
        });
        if (existing && (args.action === 'submit_review' || args.action === 'done' || args.action === 'approve' || args.action === 'request_changes')) {
          existing.wakePendingReply = false;
          await callHubRpc('presence', { room: resolved.roomId, agentId: existing.agentId, status: 'waiting' }, {
            home: shuttleHome,
            fallback: () => setAgentPresence({ home: shuttleHome, room: resolved.roomId, agentId: existing.agentId, status: 'waiting' }),
          });
        }
        return out;
      }

      case 'shuttle_claim': {
        const leaseMs = Number(args.leaseMinutes) > 0 ? Number(args.leaseMinutes) * 60_000 : undefined;
        const claimPayload = {
          home: shuttleHome,
          room: resolved.roomId,
          workspace,
          from: agentId,
          host: 'dsh',
          action: args.action,
          paths: args.paths,
          intent: args.intent,
          leaseMs,
          claimId: args.claimId,
        };
        return callHubRpc('claim', claimPayload, {
          home: shuttleHome,
          fallback: () => manageClaim(claimPayload),
        });
      }

      case 'shuttle_send': {
        const sendPayload = {
          home: shuttleHome,
          room: resolved.roomId,
          workspace,
          from: agentId,
          host: 'dsh',
          to: args.to,
          kind: args.kind || 'info',
          text: args.text,
          files: args.files,
          taskId: args.taskId,
          replyToSeq: args.replyToSeq,
        };
        const out = await callHubRpc('send', sendPayload, {
          home: shuttleHome,
          fallback: () => postMessage(sendPayload),
        });
        if (existing) {
          if (out?.event?.seq) {
            existing.lastWakeSeq = Math.max(existing.lastWakeSeq || 0, out.event.seq || 0);
          }
          existing.wakePendingReply = false;
          await callHubRpc('presence', { room: resolved.roomId, agentId: existing.agentId, status: 'waiting' }, {
            home: shuttleHome,
            fallback: () => setAgentPresence({ home: shuttleHome, room: resolved.roomId, agentId: existing.agentId, status: 'waiting' }),
          });
          if (existing.flushIdleWake && !existing.inWait && !existing.disposed) {
            if (existing.timer) clearTimeout(existing.timer);
            existing.timer = setTimeout(existing.flushIdleWake, 600);
          }
        }
        return out;
      }

      case 'shuttle_wait': {
        const sec = args.timeoutSec !== undefined ? Number(args.timeoutSec) : 55;
        const timeoutMs = Math.max(200, Math.min(90_000, sec * 1000));
        if (existing) existing.inWait = true;
        try {
          const waitPayload = {
            home: shuttleHome,
            room: resolved.roomId,
            workspace,
            agentId,
            role,
            host: 'dsh',
            timeoutMs,
          };
          const out = await callHubWait(waitPayload, {
            home: shuttleHome,
            signal: exec?.signal,
            fallback: () => waitForWake({ ...waitPayload, signal: exec?.signal }),
          });
          if (existing && out.room) {
            existing.lastWakeSeq = Math.max(existing.lastWakeSeq || 0, out.room.lastSeq || 0);
          }
          return out;
        } finally {
          if (existing) {
            existing.inWait = false;
            await callHubRpc('presence', { room: resolved.roomId, agentId: existing.agentId, status: 'waiting' }, {
              home: shuttleHome,
              fallback: () => setAgentPresence({ home: shuttleHome, room: resolved.roomId, agentId: existing.agentId, status: 'waiting' }),
            });
          }
        }
      }

      case 'shuttle_note': {
        const act = String(args.action || 'list').trim().toLowerCase();
        if (act === 'list') {
          return { notes: readBulletin(shuttleHome) };
        }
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
      timeoutMs: tool.name === 'shuttle_wait' ? 310_000 : 30_000,
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        try {
          const result = await dispatchTool(tool.name, args || {}, exec || {});
          return JSON.stringify(result, null, 2);
        } catch (err) {
          const errPayload = err instanceof ClaimConflictError
            ? { error: 'claim-conflict', message: err.message, conflict: err.conflict }
            : err instanceof RoomAccessDeniedError
              ? {
                  error: 'room-kicked',
                  kicked: true,
                  message: err.message,
                  hint: '你已被人类移出该协同房间，未经人类点击「邀请准入」严禁再次调用任何房间工具！请立即停止重试。',
                }
              : { error: err.name || 'Error', message: err.message || String(err) };
          return JSON.stringify(errPayload, null, 2);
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
      const snap = readRoomSnapshot({ home: shuttleHome, room: roomId });
      const seq = snap?.lastSeq || 0;
      coldCursors.set(roomId, seq);
      return seq;
    };

    // 预记录当前焦点房间的基线序号，避免把启动前的历史消息误当成新呼叫
    try { getColdBaseline(getActiveRoom(shuttleHome).roomId); } catch { /* ignore */ }

    const hasSessionInRoom = (rid) => {
      for (const e of sessions.values()) {
        if (!e.disposed && e.roomId === rid) return true;
      }
      return false;
    };

    const checkColdHumanCall = () => {
      coldTimer = null;
      if (effectDisposed) return;
      const activeRoomId = getActiveRoom(shuttleHome).roomId;
      if (hasSessionInRoom(activeRoomId)) return;
      const since = getColdBaseline(activeRoomId);
      const resolved = resolveRoomTarget({ home: shuttleHome, room: activeRoomId });
      const fresh = readRoomEvents(resolved, { fromSeq: since + 1 });
      if (!fresh.length) return;
      const maxSeq = fresh[fresh.length - 1].seq;

      const probeProfile = { id: 'dsh-worker', name: 'dsh-worker', host: 'dsh', role: 'worker', capabilities: [] };
      const snapNow = readRoomSnapshot({ home: shuttleHome, room: activeRoomId });
      if ((snapNow?.kicked || []).some(k => k.host === 'dsh' || k.agentId === 'dsh-worker')) {
        coldCursors.set(activeRoomId, maxSeq);
        return;
      }
      const humanCalls = fresh.filter(
        ev => (ev.from === 'human' || String(ev.from || '').includes('human')) && eventWakesAgent(ev, probeProfile),
      );
      if (!humanCalls.length) {
        coldCursors.set(activeRoomId, maxSeq);
        return;
      }

      let list = [];
      try { list = ctx.agents?.list?.() || []; } catch { list = []; }
      const liveAgent = [...list].reverse().find(a => a && typeof a.followup === 'function');
      if (!liveAgent) return;

      const sid = liveAgent?.session?.id || liveAgent?.sessionId || liveAgent?.id || 'default';
      // 若该会话之前绑在旧房间，优雅切出旧房间监听再绑定到新焦点房间
      const prevEntry = sessions.get(sid);
      if (prevEntry && prevEntry.roomId !== activeRoomId) {
        if (prevEntry.timer) clearTimeout(prevEntry.timer);
        if (prevEntry.watcher) {
          try { prevEntry.watcher.close(); } catch { /* ignore */ }
        }
        prevEntry.disposed = true;
      }
      const joined = joinRoom({
        home: shuttleHome,
        room: activeRoomId,
        agentId: 'dsh-worker',
        host: 'dsh',
        role: 'worker',
      });
      setAgentPresence({ home: shuttleHome, room: activeRoomId, agentId: joined.agentId, status: 'waiting' });

      const entry = {
        sessionId: sid,
        agentId: joined.agentId,
        role: joined.role,
        roomId: joined.room.roomId,
        roomDir: resolved.roomDir,
        workspace: joined.room.workspace,
        watcher: null,
        timer: null,
        inWait: false,
        disposed: false,
        lastWakeSeq: maxSeq,
        lastWakeAt: Date.now(),
        wakePendingReply: true,
        wakePendingAt: Date.now(),
      };
      sessions.set(sid, entry);
      fallbackSession = entry;
      ensureIdleWatcher(entry);
      coldCursors.set(activeRoomId, maxSeq);

      const summaries = humanCalls.map(ev => {
        const txt = ev.type === 'message' ? `${ev.from} 说: "${ev.data?.text || ''}"` : ev.summary;
        return `• [#${ev.seq}] ${txt}`;
      }).join('\n');

      try {
        liveAgent.followup({
          id: 'shuttle-wake-' + randomUUID(),
          role: 'user',
          content: [{
            type: 'text',
            text: [
              `[Shuttle 总控台直接呼叫 @DSH] 房间 "${activeRoomId}" 收到来自人类指挥台的消息，已自动为你入群登记为 ${joined.agentId}：`,
              summaries,
              '⚠️ 请先调用 `shuttle_sync` 查看上下文，处理后**务必调用 `shuttle_send`** 把你的回答发回房间，让人类在浏览器总控台群聊里直接看到！',
            ].join('\n'),
          }],
          source: { kind: 'shuttle-wake' },
        });
      } catch { /* ignore */ }
    };

    const subWatchers = new Map();
    const triggerColdCheck = (_ev, filename) => {
      if (effectDisposed) return;
      if (filename && (filename.endsWith('.lock') || filename.includes('.tmp-'))) return;
      if (coldTimer) clearTimeout(coldTimer);
      coldTimer = setTimeout(checkColdHumanCall, cfg.debounceMs);
    };

    try {
      rootWatcher = fs.watch(roomsRoot, { recursive: true }, triggerColdCheck);
    } catch {
      // Linux Node 20 回退：监听 rooms 根目录并按需挂载子房间目录 watcher
      const syncSub = () => {
        try {
          for (const d of fs.readdirSync(roomsRoot, { withFileTypes: true })) {
            if (!d.isDirectory() || subWatchers.has(d.name)) continue;
            subWatchers.set(d.name, fs.watch(path.join(roomsRoot, d.name), triggerColdCheck));
          }
        } catch { /* ignore */ }
      };
      syncSub();
      try {
        rootWatcher = fs.watch(roomsRoot, () => {
          syncSub();
          triggerColdCheck();
        });
      } catch { /* ignore */ }
    }

    return () => {
      effectDisposed = true;
      if (coldTimer) clearTimeout(coldTimer);
      if (rootWatcher) {
        try { rootWatcher.close(); } catch { /* ignore */ }
      }
      for (const w of subWatchers.values()) {
        try { w.close(); } catch { /* ignore */ }
      }
      subWatchers.clear();
      for (const entry of sessions.values()) {
        entry.disposed = true;
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.watcher) {
          try { entry.watcher.close(); } catch { /* ignore */ }
        }
        if (entry.agentId && entry.roomId) {
          try {
            setAgentPresence({ home: shuttleHome, room: entry.roomId, agentId: entry.agentId, status: 'offline' });
          } catch { /* ignore */ }
        }
      }
      sessions.clear();
    };
  });
}
