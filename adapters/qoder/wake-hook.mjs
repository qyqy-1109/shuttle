#!/usr/bin/env node
/**
 * Shuttle v2 — Qoder 原生空闲自动唤醒钩子（wake-hook.mjs）。
 *
 * 配合 Qoder 插件 hooks/hooks.json：
 * 1. SessionStart / CwdChanged (--register)：输出 hookSpecificOutput.watchPaths，
 *    将 ~/.shuttle/rooms/<room>/events.jsonl 注册进 Qoder 的文件变更监视器（恒 exit 0）；
 * 2. FileChanged (asyncRewake: true)：当房间有发给 Qoder / 全员 / 对应角色的新事件且当前 Qoder
 *    未处于 shuttle_wait 阻塞等待中时，自动入群登记并以 exit 2 触发 Qoder 后台唤醒回复。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_MAIN_ROOM,
  defaultShuttleHome,
  getActiveRoom,
  listRooms,
  resolveRoomTarget,
  readRoomSnapshot,
  readRoomEvents,
  updateContext,
  joinRoom,
  setAgentPresence,
  eventWakesAgent,
} from '../../src/index.js';

function resolveCliHome(argv = process.argv) {
  const idx = argv.indexOf('--home');
  if (idx >= 0 && argv[idx + 1] && String(argv[idx + 1]).trim()) {
    return path.resolve(String(argv[idx + 1]).trim());
  }
  return defaultShuttleHome();
}

const HOME = resolveCliHome();
const STATE_FILE = path.join(HOME, 'qoder-wake-state.json');
const LOG_FILE = path.join(HOME, 'qoder-hook.log');
const IS_REGISTER = process.argv.includes('--register');

function appendLog(entry) {
  try {
    fs.mkdirSync(HOME, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 256 * 1024) {
      fs.writeFileSync(LOG_FILE, '', 'utf8');
    }
    fs.appendFileSync(LOG_FILE, JSON.stringify({ ts: Date.now(), ...entry }) + '\n', 'utf8');
  } catch { /* ignore */ }
}

function loadCursorMap() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {};
    }
  } catch { /* ignore */ }
  return {};
}

function saveCursorMap(map) {
  try {
    fs.mkdirSync(HOME, { recursive: true });
    const tmp = `${STATE_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, STATE_FILE);
  } catch { /* ignore */ }
}

function ensureMainEventsFile() {
  const snap = readRoomSnapshot({ home: HOME, room: DEFAULT_MAIN_ROOM });
  if (!snap) {
    updateContext({
      home: HOME,
      room: DEFAULT_MAIN_ROOM,
      from: 'system',
      projectName: '主协同室',
      goal: '',
    });
  }
}

function collectWatchPaths() {
  ensureMainEventsFile();
  const roomIds = new Set([DEFAULT_MAIN_ROOM, getActiveRoom(HOME).roomId, ...listRooms(HOME)]);
  const files = [];
  for (const id of roomIds) {
    const f = path.join(HOME, 'rooms', id, 'events.jsonl');
    if (fs.existsSync(f)) files.push(f.replace(/\\/g, '/'));
  }
  return files;
}

function emitRegisterOutput(eventName, note = '') {
  const watchPaths = collectWatchPaths();
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: eventName,
      watchPaths,
      ...(note ? { additionalContext: note } : {}),
    },
  }) + '\n');
  process.exit(0);
}

try {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch { raw = ''; }
  let input = {};
  try { input = raw.trim() ? JSON.parse(raw) : {}; } catch { input = {}; }

  const eventName = input.hook_event_name || (IS_REGISTER ? 'SessionStart' : 'FileChanged');

  // 非 FileChanged 阶段严禁 exit 2（否则会被宿主当作阻断错误），仅注册 watchPaths 并对齐游标基线
  if (IS_REGISTER || eventName !== 'FileChanged') {
    const cursors = loadCursorMap();
    const roomIds = new Set([DEFAULT_MAIN_ROOM, getActiveRoom(HOME).roomId, ...listRooms(HOME)]);
    let changed = false;
    for (const rid of roomIds) {
      if (typeof cursors[rid] !== 'number') {
        const snap = readRoomSnapshot({ home: HOME, room: rid });
        cursors[rid] = snap?.lastSeq || 0;
        changed = true;
      }
    }
    if (changed) saveCursorMap(cursors);
    appendLog({ mode: 'register', event: eventName });
    emitRegisterOutput(
      eventName,
      eventName === 'SessionStart'
        ? 'Shuttle 多端协同圆桌已连接：当用户让你进协同或收到圆桌唤醒时，调用 shuttle_join / shuttle_sync 并使用 shuttle_send 将给 human 的回复发回房间。'
        : '',
    );
  }

  // FileChanged 路径：解析被修改的房间 events.jsonl
  const touchedFile = String(input.file_path || '').replace(/\\/g, '/');
  const m = /\/rooms\/([a-z0-9][a-z0-9_-]{0,63})\/events\.jsonl$/i.exec(touchedFile);
  const roomId = m ? m[1].toLowerCase() : getActiveRoom(HOME).roomId;

  const resolved = resolveRoomTarget({ home: HOME, room: roomId });
  const snap = readRoomSnapshot({ home: HOME, room: roomId });
  if (!snap) emitRegisterOutput('FileChanged');

  const cursors = loadCursorMap();
  if (typeof cursors[roomId] !== 'number') {
    // 若首次在 FileChanged 中见到新建房间，从 0 扫描以便捕获刚发出的首条呼叫
    cursors[roomId] = 0;
  }

  const qoderAgents = (snap.agents || []).filter(a => String(a.host || '').toLowerCase() === 'qoder');
  const maxAgentReadSeq = qoderAgents.reduce((mx, a) => Math.max(mx, a.lastReadSeq || 0), 0);
  const startAfterSeq = Math.max(cursors[roomId] || 0, maxAgentReadSeq);

  const fresh = readRoomEvents(resolved, { fromSeq: startAfterSeq + 1 });
  if (!fresh.length) {
    if (startAfterSeq > (cursors[roomId] || 0)) {
      cursors[roomId] = startAfterSeq;
      saveCursorMap(cursors);
    }
    emitRegisterOutput('FileChanged');
  }
  const tailSeq = fresh[fresh.length - 1].seq;

  // 若 Qoder 正在 shuttle_wait 阻塞挂起中，交给 shuttle_wait 长连接处理，不重复钩子唤醒
  const activelyWaiting = qoderAgents.some(
    a => a.status === 'waiting' && (Date.now() - (a.lastSeenAt || 0) < 120_000),
  );
  if (activelyWaiting) {
    cursors[roomId] = tailSeq;
    saveCursorMap(cursors);
    emitRegisterOutput('FileChanged');
  }

  const activeAgent = qoderAgents[0] || null;
  const profile = activeAgent
    ? { id: activeAgent.id, name: activeAgent.name, host: 'qoder', role: activeAgent.role, capabilities: activeAgent.capabilities || [] }
    : { id: 'qoder-worker', name: 'qoder-worker', host: 'qoder', role: 'worker', capabilities: [] };

  const matched = fresh.filter(ev => {
    if (String(ev.from || '').toLowerCase().startsWith('qoder')) return false;
    if (String(ev.data?.host || '').toLowerCase() === 'qoder') return false;
    // 未显式入群前仅响应来自人类指挥台或明确 @qoder 的呼叫；已入群后响应所有本角色协同事件
    if (!activeAgent) {
      const fromHuman = ev.from === 'human' || String(ev.from || '').includes('human');
      const explicitQoder = Array.isArray(ev.wakeTargets) && ev.wakeTargets.some(t => String(t).replace(/^@+/, '').toLowerCase() === 'qoder');
      if (!fromHuman && !explicitQoder) return false;
    }
    return eventWakesAgent(ev, profile);
  });

  if (!matched.length) {
    cursors[roomId] = tailSeq;
    saveCursorMap(cursors);
    emitRegisterOutput('FileChanged');
  }

  // 若尚未入席，自动替 Qoder 在房间落座登记（与 DSH 冷唤醒行为完全对称！）
  let finalSeq = tailSeq;
  let myId = profile.id;
  if (!activeAgent) {
    const joined = joinRoom({
      home: HOME,
      room: roomId,
      agentId: 'qoder-worker',
      host: 'qoder',
      role: 'worker',
    });
    myId = joined.agentId;
    finalSeq = Math.max(finalSeq, joined.room.lastSeq || tailSeq);
    setAgentPresence({ home: HOME, room: roomId, agentId: myId, status: 'working' });
  }

  cursors[roomId] = finalSeq;
  saveCursorMap(cursors);

  const lines = matched.map(ev => {
    const txt = ev.type === 'message' ? `${ev.from} 说: "${ev.data?.text || ''}"` : ev.summary;
    return `• [#${ev.seq}] ${txt}`;
  });
  const fromHuman = matched.some(ev => ev.from === 'human' || String(ev.from || '').includes('human'));

  const wakePrompt = [
    `[Shuttle 圆桌自动唤醒] 房间 "${roomId}" 有 ${matched.length} 条发给你的新消息（当前身份：${myId}）：`,
    ...lines,
    fromHuman
      ? '⚠️ 这是人类在浏览器总控台发来的消息！请先调用 `shuttle_sync` 对齐房间上下文，处理后**务必调用 `shuttle_send`** 把你的回答发回房间，让人类在总控台群聊里直接看到！'
      : '请调用 `shuttle_sync` 查看最新任务与共享约定，处理完成后通过 `shuttle_send` 或 `shuttle_task` 反馈给队友。',
  ].join('\n');

  appendLog({ mode: 'wake', room: roomId, agentId: myId, count: matched.length, seq: finalSeq });
  process.stdout.write(wakePrompt + '\n');
  process.exit(2);
} catch (err) {
  appendLog({ mode: 'error', message: err?.message || String(err) });
  process.exit(0);
}
