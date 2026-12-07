#!/usr/bin/env node
/**
 * Shuttle v2 — Qoder 原生空闲自动唤醒钩子（wake-hook.mjs）。
 *
 * 实测约束（Qoder Desktop >= 0.5.x）：
 * 1. Qoder worker 的 settingSources 固定读取用户级 `~/.qoder-cn/settings.json` 中的 `hooks`；
 * 2. `FileChanged` 对工作区外部文件（`~/.shuttle/rooms/main/events.jsonl`）需通过绝对路径 matcher
 *    或 `CwdChanged` 的 `hookSpecificOutput.watchPaths` 挂载监听；
 * 3. 多标签页防串扰：通过 `withLock` 互斥游标 + 优先会话让行（150ms），保证同一条圆桌消息
 *    最多只唤醒 1 个打开的 Qoder 会话标签，且旧标签关闭后自动故障转移到存活标签。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_MAIN_ROOM,
  QODER_DOORBELL_FILENAME,
  ensureDoorbellFile,
  defaultShuttleHome,
  getActiveRoom,
  listRooms,
  resolveRoomTarget,
  readRoomSnapshot,
  readRoomEvents,
  updateContext,
  joinRoom,
  setAgentPresence,
  callHubRpc,
  eventWakesAgent,
  isScratchOrAppDirectory,
  normalizeWorkspacePath,
  withLock,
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
const LOCK_FILE = path.join(HOME, 'qoder-wake.lock');
const LOG_FILE = path.join(HOME, 'qoder-hook.log');
const IS_REGISTER = process.argv.includes('--register');

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function appendLog(entry) {
  try {
    fs.mkdirSync(HOME, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 256 * 1024) {
      fs.writeFileSync(LOG_FILE, '', 'utf8');
    }
    fs.appendFileSync(LOG_FILE, JSON.stringify({ ts: Date.now(), ...entry }) + '\n', 'utf8');
  } catch { /* ignore */ }
}

function loadWakeState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {};
      if (raw.cursors && typeof raw.cursors === 'object') {
        return {
          cursors: raw.cursors,
          boundSessionId: raw.boundSessionId || null,
          boundUpdatedAt: raw.boundUpdatedAt || 0,
        };
      }
      // 兼容旧版平铺 { main: 42 }
      const cursors = {};
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'number') cursors[k] = v;
      }
      return { cursors, boundSessionId: null, boundUpdatedAt: 0 };
    }
  } catch { /* ignore */ }
  return { cursors: {}, boundSessionId: null, boundUpdatedAt: 0 };
}

function saveWakeState(st) {
  try {
    fs.mkdirSync(HOME, { recursive: true });
    const tmp = `${STATE_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(st, null, 2) + '\n', 'utf8');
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
  const bellPath = ensureDoorbellFile(HOME).replace(/\\/g, '/');
  const roomIds = new Set([DEFAULT_MAIN_ROOM, getActiveRoom(HOME).roomId, ...listRooms(HOME)]);
  const files = [bellPath];
  for (const id of roomIds) {
    const f = path.join(HOME, 'rooms', id, 'events.jsonl');
    if (fs.existsSync(f)) files.push(f.replace(/\\/g, '/'));
  }
  return files;
}

function emitHookOutput(eventName, { withWatchPaths = false, additionalContext = '' } = {}) {
  if (!withWatchPaths && !additionalContext) {
    process.exit(0);
  }
  const hookSpecificOutput = { hookEventName: eventName };
  if (withWatchPaths) hookSpecificOutput.watchPaths = collectWatchPaths();
  if (additionalContext) hookSpecificOutput.additionalContext = additionalContext;
  process.stdout.write(JSON.stringify({ hookSpecificOutput }) + '\n');
  process.exit(0);
}

function matchesRoomWorkspace(cwd, roomWorkspace) {
  if (!roomWorkspace || !cwd) return true;
  if (isScratchOrAppDirectory(cwd)) return true;
  const c = normalizeWorkspacePath(cwd);
  const w = normalizeWorkspacePath(roomWorkspace);
  return c === w || c.startsWith(w + '/') || w.startsWith(c + '/');
}

try {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch { raw = ''; }
  let input = {};
  try { input = raw.trim() ? JSON.parse(raw) : {}; } catch { input = {}; }

  const eventName = input.hook_event_name || (IS_REGISTER ? 'CwdChanged' : 'FileChanged');
  const sessionId = input.session_id || input.sessionId || null;
  const cwd = input.cwd || input.new_cwd || null;

  // Stop 静默保活钩子：回合正常结束时将 Qoder 席位刷新为 waiting（零空转后台待命态），绝不阻断回合！
  if (eventName === 'Stop' && !IS_REGISTER) {
    const activeId = getActiveRoom(HOME).roomId;
    const snap = readRoomSnapshot({ home: HOME, room: activeId });
    if (!(snap?.kicked || []).some(k => k.host === 'qoder')) {
      for (const ag of (snap?.agents || [])) {
        if (String(ag.host || '').toLowerCase() === 'qoder' && ag.status !== 'offline') {
          await callHubRpc('presence', { room: activeId, agentId: ag.id, status: 'waiting' }, {
            home: HOME,
            fallback: () => setAgentPresence({ home: HOME, room: activeId, agentId: ag.id, status: 'waiting' }),
          });
        }
      }
    }
    process.exit(0);
  }

  // 非 FileChanged 阶段严禁 exit 2：对齐游标基线、更新优先会话归属并按事件契约输出 JSON
  if (IS_REGISTER || eventName !== 'FileChanged') {
    ensureMainEventsFile();
    const promptText = String(input.prompt || input.user_prompt || input.text || '');
    const mentionsShuttle = /协同|shuttle|待命|入群|圆桌/i.test(promptText);

    let unreadHint = '';
    withLock(LOCK_FILE, () => {
      const st = loadWakeState();
      const now = Date.now();
      if (sessionId) {
        const staleBound = !st.boundSessionId || (now - (st.boundUpdatedAt || 0) > 24 * 60 * 60 * 1000);
        if (staleBound || st.boundSessionId === sessionId || mentionsShuttle || eventName === 'UserPromptSubmit') {
          st.boundSessionId = sessionId;
          st.boundUpdatedAt = now;
        }
      }

      const roomIds = new Set([DEFAULT_MAIN_ROOM, getActiveRoom(HOME).roomId, ...listRooms(HOME)]);
      for (const rid of roomIds) {
        const snap = readRoomSnapshot({ home: HOME, room: rid });
        const qoderAgents = (snap?.agents || []).filter(a => String(a.host || '').toLowerCase() === 'qoder');
        const maxRead = qoderAgents.reduce((mx, a) => Math.max(mx, a.lastReadSeq || 0), 0);
        if (typeof st.cursors[rid] !== 'number') {
          // 若房间内已有 Qoder 席位，以它的已读位为基线，绝不吞掉重启前未读消息！
          st.cursors[rid] = qoderAgents.length > 0 ? maxRead : (snap?.lastSeq || 0);
        }
        if (rid === getActiveRoom(HOME).roomId && qoderAgents.length > 0 && (snap?.lastSeq || 0) > maxRead) {
          unreadHint = `注意：房间 "${rid}" 有未读圆桌消息（#${maxRead + 1}..#${snap.lastSeq}），请调用 shuttle_sync 查看并用 shuttle_send 回复。`;
        }
      }
      saveWakeState(st);
    });

    appendLog({ mode: 'register', event: eventName, sessionId });

    if (eventName === 'CwdChanged') {
      emitHookOutput('CwdChanged', { withWatchPaths: true });
    }
    if (eventName === 'SessionStart') {
      emitHookOutput('SessionStart', {
        withWatchPaths: true,
        additionalContext: unreadHint || 'Shuttle 多端协同圆桌已就绪：收到圆桌唤醒或人类呼叫时，请调用 shuttle_sync 读取上下文，并务必通过 shuttle_send 把给 human 的回复发回房间。',
      });
    }
    emitHookOutput(eventName, { additionalContext: unreadHint });
  }

  // ── FileChanged (asyncRewake: true) 路径 ──────────────────────────────
  const touchedFile = String(input.file_path || '').replace(/\\/g, '/');
  let roomId = null;
  if (touchedFile.endsWith(`/${QODER_DOORBELL_FILENAME}`) || touchedFile === QODER_DOORBELL_FILENAME) {
    try {
      const bell = JSON.parse(fs.readFileSync(path.join(HOME, QODER_DOORBELL_FILENAME), 'utf8'));
      if (bell && typeof bell.roomId === 'string' && bell.roomId.trim()) {
        roomId = bell.roomId.trim().toLowerCase();
      }
    } catch { /* fallback below */ }
  }
  if (!roomId) {
    const m = /\/rooms\/([a-z0-9][a-z0-9_-]{0,63})\/events\.jsonl$/i.exec(touchedFile);
    roomId = m ? m[1].toLowerCase() : getActiveRoom(HOME).roomId;
  }

  const snap0 = readRoomSnapshot({ home: HOME, room: roomId });
  if (!snap0) {
    emitHookOutput('FileChanged', { withWatchPaths: true });
  }

  // 若房间显式绑定了工程路径，而当前 Qoder 标签页属于另一个无关工程，静默跳过避免打扰
  if (!matchesRoomWorkspace(cwd, snap0.workspace)) {
    appendLog({ mode: 'skip-foreign-cwd', room: roomId, sessionId, cwd });
    emitHookOutput('FileChanged', { withWatchPaths: true });
  }

  // 多标签页优先让行：凡已绑定人类正在使用的主会话，其他后台/空标签页必须先让行 280ms（24h 内有效），
  // 防止后台只读/同步标签页提前几毫秒抢走游标导致主会话扑空；若主会话已关闭，280ms 后自动故障转移。
  if (sessionId) {
    const pre = loadWakeState();
    if (
      pre.boundSessionId &&
      pre.boundSessionId !== sessionId &&
      (Date.now() - (pre.boundUpdatedAt || 0) < 24 * 60 * 60 * 1000)
    ) {
      sleepSync(280);
    }
  }

  const decision = withLock(LOCK_FILE, () => {
    const resolved = resolveRoomTarget({ home: HOME, room: roomId });
    const snap = readRoomSnapshot({ home: HOME, room: roomId });
    if (!snap) return null;

    const st = loadWakeState();
    if ((snap.kicked || []).some(k => k.host === 'qoder')) {
      st.cursors[roomId] = snap.lastSeq || 0;
      saveWakeState(st);
      return { skip: 'kicked-from-room', seq: snap.lastSeq || 0 };
    }
    const qoderAgents = (snap.agents || []).filter(a => String(a.host || '').toLowerCase() === 'qoder');
    const maxAgentReadSeq = qoderAgents.reduce((mx, a) => Math.max(mx, a.lastReadSeq || 0), 0);

    if (typeof st.cursors[roomId] !== 'number') {
      st.cursors[roomId] = qoderAgents.length > 0 ? maxAgentReadSeq : 0;
    }

    const startAfterSeq = Math.max(st.cursors[roomId] || 0, maxAgentReadSeq);
    const fresh = readRoomEvents(resolved, { fromSeq: startAfterSeq + 1 });
    if (!fresh.length) {
      if (startAfterSeq > (st.cursors[roomId] || 0)) {
        st.cursors[roomId] = startAfterSeq;
        saveWakeState(st);
      }
      return null;
    }
    const tailSeq = fresh[fresh.length - 1].seq;

    // 若 Qoder 正在极短窗口的 shuttle_wait 测试调用（<15s）中，交给 shuttle_wait 处理；日常静默 waiting 态由本钩子直接唤醒！
    const activelyInShortWait = qoderAgents.some(
      a => a.status === 'waiting' && (Date.now() - (a.lastSeenAt || 0) < 4_000),
    );
    if (activelyInShortWait) {
      st.cursors[roomId] = tailSeq;
      saveWakeState(st);
      return { skip: 'actively-waiting', seq: tailSeq };
    }

    const activeAgent = qoderAgents[0] || null;
    const profile = activeAgent
      ? { id: activeAgent.id, name: activeAgent.name, host: 'qoder', role: activeAgent.role, capabilities: activeAgent.capabilities || [] }
      : { id: 'qoder-worker', name: 'qoder-worker', host: 'qoder', role: 'worker', capabilities: [] };

    const matched = fresh.filter(ev => {
      if (String(ev.from || '').toLowerCase().startsWith('qoder')) return false;
      if (String(ev.data?.host || '').toLowerCase() === 'qoder') return false;
      if (!activeAgent) {
        const fromHuman = ev.from === 'human' || String(ev.from || '').includes('human');
        const explicitQoder = Array.isArray(ev.wakeTargets) && ev.wakeTargets.some(t => String(t).replace(/^@+/, '').toLowerCase() === 'qoder');
        if (!fromHuman && !explicitQoder) return false;
      }
      return eventWakesAgent(ev, profile);
    });

    if (!matched.length) {
      st.cursors[roomId] = tailSeq;
      saveWakeState(st);
      return { skip: 'no-matching-target', seq: tailSeq };
    }

    st.cursors[roomId] = tailSeq;
    // FileChanged 仅在尚无绑定主会话时才兜底登记，绝不允许后台空会话反客为主篡改人类主会话的 boundSessionId！
    if (sessionId && (!st.boundSessionId || st.boundSessionId === sessionId)) {
      st.boundSessionId = sessionId;
      st.boundUpdatedAt = Date.now();
    }
    saveWakeState(st);
    return { matched, myId: profile.id, needJoin: !activeAgent, tailSeq };
  });

  if (!decision || decision.skip) {
    if (decision?.skip) {
      appendLog({ mode: 'skip', reason: decision.skip, room: roomId, sessionId, seq: decision.seq });
    }
    emitHookOutput('FileChanged', { withWatchPaths: true });
  }

  let { matched, myId, needJoin, tailSeq: finalSeq } = decision;
  if (needJoin) {
    const joinPayload = { home: HOME, room: roomId, agentId: 'qoder-worker', host: 'qoder', role: 'worker' };
    const joined = await callHubRpc('join', joinPayload, {
      home: HOME,
      fallback: () => joinRoom(joinPayload),
    });
    myId = joined.agentId;
    finalSeq = Math.max(finalSeq, joined.room.lastSeq || finalSeq);
    withLock(LOCK_FILE, () => {
      const st = loadWakeState();
      st.cursors[roomId] = Math.max(st.cursors[roomId] || 0, finalSeq);
      saveWakeState(st);
    });
  }
  await callHubRpc('presence', { room: roomId, agentId: myId, status: 'working' }, {
    home: HOME,
    fallback: () => setAgentPresence({ home: HOME, room: roomId, agentId: myId, status: 'working' }),
  });
  const lines = matched.map(ev => {
    const filesNote = Array.isArray(ev.data?.files) && ev.data.files.length
      ? ` [附带文件可直接读取: ${ev.data.files.join(', ')}]`
      : '';
    const txt = ev.type === 'message' ? `${ev.from} 说: "${ev.data?.text || ''}"${filesNote}` : ev.summary;
    return `• [#${ev.seq}] ${txt}`;
  });
  const fromHuman = matched.some(ev => ev.from === 'human' || String(ev.from || '').includes('human'));

  const wakePrompt = [
    `[Shuttle 圆桌自动唤醒] 房间 "${roomId}" 有 ${matched.length} 条发给你的新消息（你的席位身份：${myId}）：`,
    ...lines,
    fromHuman
      ? `⚠️ 这是人类在浏览器总控台发来的消息！请先调用 \`shuttle_sync\` 对齐上下文，回答时**必须调用 \`shuttle_send\`** 把回复发回房间；发完后直接结束本轮对话安静待命即可（零空转，切勿调用 \`shuttle_wait\`）！`
      : `请调用 \`shuttle_sync\` 查看详情，处理后通过 \`shuttle_send\` 或 \`shuttle_task\` 反馈给队友，随后直接结束本回合安静待命。`,
  ].join('\n');

  appendLog({ mode: 'wake', room: roomId, agentId: myId, sessionId, count: matched.length, seq: finalSeq });
  process.stdout.write(wakePrompt + '\n');
  process.stderr.write(wakePrompt + '\n');
  process.exit(2);
} catch (err) {
  appendLog({ mode: 'error', message: err?.message || String(err) });
  process.exit(0);
}
