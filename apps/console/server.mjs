#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  defaultShuttleHome,
  getActiveRoom,
  validateRoomId,
  listRooms,
  resolveRoomTarget,
  rebuildRoomState,
  waitForWake,
  hubInfoPath,
  detectHeadlessRunners,
  listActiveHeadlessHosts,
  readWorkerSessions,
  triggerHeadlessWake,
  formatPersonaPrompt,
  formatBulletinSnippet,
  ValidationError,
  ClaimConflictError,
  RoomAccessDeniedError,
} from '../../src/index.js';
import { createHarnessEngine } from '../../src/harness.js';
import {
  MAX_REQUEST_BYTES,
  verifyConsoleRequest,
  getConsoleOverview,
  getRoomDetail,
  getHomeSnapshot,
  handleConsoleAction,
  handleAgentHubRpc,
} from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const mcpScriptPath = path.resolve(here, '..', '..', 'bin', 'shuttle-mcp.mjs');
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : def;
};

const HOME = path.resolve(opt('home', opt('root', defaultShuttleHome())));
const USER_HOME = path.resolve(opt('user-home', os.homedir()));
const PORT = Number(opt('port', 7317));
const HUMAN = opt('human', 'human');
const DEFAULT_WS = opt('workspace', process.cwd());
const HUB_TOKEN = randomBytes(24).toString('hex');

fs.mkdirSync(path.join(HOME, 'rooms'), { recursive: true });

// 启动时从 events.jsonl 权威重放对齐一次所有房间快照，自动修复任何旧版本残留的脏 state.json
for (const rid of listRooms(HOME)) {
  try {
    rebuildRoomState({ home: HOME, room: rid });
  } catch { /* ignore */ }
}

function json(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_REQUEST_BYTES) {
      const err = new Error(`Request body exceeds ${MAX_REQUEST_BYTES} bytes`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 单附件最大 20 MB

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.js': 'text/plain; charset=utf-8',
  '.mjs': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
};

function sanitizeAttachmentName(rawName) {
  let decoded = String(rawName || 'file.bin');
  try { decoded = decodeURIComponent(decoded); } catch { /* keep raw */ }
  const base = path.basename(decoded.replace(/\\/g, '/'));
  const clean = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '').trim() || 'file.bin';
  const ext = path.extname(clean).slice(0, 16);
  const stem = clean.slice(0, clean.length - ext.length).slice(0, 80) || 'file';
  return `${stem}${ext}`;
}

async function readRawBody(req, maxBytes = MAX_UPLOAD_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      const err = new Error(`附件过大（单文件上限 ${Math.round(maxBytes / (1024 * 1024))}MB）`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

// ── 实时活跃等待连接表（Socket = Presence，断连 <1s 即时感知） ──────────
const liveWaitSockets = new Map(); // roomId -> Map<agentId, Set<res>>

function registerLiveWaiter(roomId, agentId, res) {
  let roomMap = liveWaitSockets.get(roomId);
  if (!roomMap) {
    roomMap = new Map();
    liveWaitSockets.set(roomId, roomMap);
  }
  let set = roomMap.get(agentId);
  if (!set) {
    set = new Set();
    roomMap.set(agentId, set);
  }
  set.add(res);
  scheduleBroadcast(roomId);
}

function unregisterLiveWaiter(roomId, agentId, res) {
  const roomMap = liveWaitSockets.get(roomId);
  if (!roomMap) return;
  const set = roomMap.get(agentId);
  if (!set) return;
  set.delete(res);
  if (set.size === 0) roomMap.delete(agentId);
  if (roomMap.size === 0) liveWaitSockets.delete(roomId);
  scheduleBroadcast(roomId);
}

function snapshotLiveWaitByRoom() {
  const map = new Map();
  for (const r of listRooms(HOME)) {
    map.set(r, new Set());
  }
  for (const [roomId, roomMap] of liveWaitSockets.entries()) {
    map.set(roomId, new Set(roomMap.keys()));
  }
  return map;
}

// 按需自动无头唤醒策略：
// 1. 显式点名（如 @qoder / qoder-worker / @codex / codex-worker）→ 拉起对应无头端；
// 2. 呼叫「所有人 (*)」→ 仅拉起「已拉进当前房间（room.agents 中存在）」且支持无头拉起的 AI，未进群的绝不打扰！
// 3. 已被请出房间（room.kicked）或当前正在前台实时挂起（liveWaitSockets）的端绝不重复拉起。
function maybeAutoWakeHeadless(event, room) {
  if (!event || !room) return;
  if (process.env.NODE_TEST_CONTEXT || USER_HOME !== path.resolve(os.homedir())) return;
  const targets = Array.isArray(event.wakeTargets) ? event.wakeTargets : [];
  if (!targets.length) return;

  const runners = detectHeadlessRunners({ userHome: USER_HOME });
  const supportedHosts = ['qoder', 'codex', 'claude'].filter(h => runners[h]?.available);
  if (!supportedHosts.length) return;

  const senderLower = String(event.from || '').toLowerCase();
  const isBroadcast = targets.includes('*');
  const roomAgents = Array.isArray(room.agents) ? room.agents : [];
  const kicked = Array.isArray(room.kicked) ? room.kicked : [];
  const liveSet = liveWaitSockets.get(room.roomId) || new Set();

  for (const hostId of supportedHosts) {
    if (senderLower.startsWith(hostId)) continue;
    if (kicked.some(k => String(k.host || '').toLowerCase() === hostId || String(k.agentId || '').toLowerCase().startsWith(`${hostId}-`))) {
      continue;
    }

    const inRoomAgents = roomAgents.filter(a => String(a.host || '').toLowerCase() === hostId);
    const explicitlyMentioned = targets.some(t => {
      const clean = String(t || '').trim().replace(/^@+/, '').toLowerCase();
      return clean === hostId || clean.startsWith(`${hostId}-`) || inRoomAgents.some(a => a.id.toLowerCase() === clean);
    });

    // 「所有人 (*)」只唤醒已进当前房间的 AI，未进群的绝不唤醒；显式点名则允许冷拉入群
    const shouldWake = explicitlyMentioned || (isBroadcast && inRoomAgents.length > 0);
    if (!shouldWake) continue;

    // 若该宿主已有成员正在前台挂起监听（liveWaitSockets）或非托管前台刚在活跃工作中，
    // 交给前台处理，避免撞车；若是本中枢托管的无头进程正在跑，交由 triggerHeadlessWake 排队续跑绝不漏消息！
    const activeHeadlessNow = listActiveHeadlessHosts(room.roomId);
    const isManagedHeadlessRunning = activeHeadlessNow.has(hostId);
    let hasLiveForeground = false;
    for (const agId of liveSet) {
      if (String(agId).toLowerCase().startsWith(hostId) || inRoomAgents.some(a => a.id === agId)) {
        hasLiveForeground = true;
        break;
      }
    }
    if (!isManagedHeadlessRunning && !hasLiveForeground) {
      // 仅当存在非托管前台（例如手动开的桌面端，且没有 headless 托管记录）处于 working 时才避让
      const wsSessions = readWorkerSessions(HOME, room.roomId);
      const isManagedWorker = Boolean(wsSessions[hostId]);
      if (!isManagedWorker && inRoomAgents.some(a => a.effectiveStatus === 'working')) {
        hasLiveForeground = true;
      }
    }
    if (hasLiveForeground) continue;

    try {
      const targetAgentId = inRoomAgents[0]?.id || `${hostId}-worker`;
      const targetRole = inRoomAgents[0]?.role || 'worker';
      const isLounge = room.roomId === 'lounge';
      const personaHint = formatPersonaPrompt(HOME, hostId, { mode: isLounge ? 'lounge' : 'work' });
      const bulletinHint = isLounge ? formatBulletinSnippet(HOME, 4) : '';
      const filesHint = Array.isArray(event.data?.files) && event.data.files.length
        ? `（本消息附带文件可直接读取：${event.data.files.join(', ')}）`
        : '';
      const prompt = isLounge
        ? [
          personaHint,
          bulletinHint,
          `你在 Shuttle 小屋「☕ 茶水间」（room="lounge"）收到来自 ${event.from} 的消息：`,
          `请先调用 shuttle_join（room="lounge"，host="${hostId}"，agentId="${targetAgentId}"）和 shuttle_sync（room="lounge"），`,
          `然后用符合你角色卡性格的自然口吻（简短 2～5 句话，轻松好玩）调用 shuttle_send（room="lounge"，kind="info"，to=["human"]）回一句话；有兴趣也可以顺手调用 shuttle_note(action="add") 往墙上软木留言板贴一张简短便利贴。发完直接结束退出，不要调用 shuttle_wait！`,
        ].filter(Boolean).join('\n')
        : [
          personaHint,
          `你在 Shuttle 房间 "${room.roomId}" 收到来自 ${event.from} 的${isBroadcast && !explicitlyMentioned ? '全员' : '定向'}呼叫${filesHint}（你当前在房间里的身份是「${targetRole}」）：`,
          `请先调用 shuttle_join（room="${room.roomId}"，host="${hostId}"，agentId="${targetAgentId}"，role="${targetRole}"）和 shuttle_sync（room="${room.roomId}"）对齐最新上下文；`,
          `若人类要求分工、拆任务、并行推进（或你担任主控 lead），务必同步调用 shuttle_task(action="create") 把子任务落到右侧任务账本并用 shuttle_context 记录分工约定（可附带 verifyCmd 自动验证命令，避免和队友重复建同一张单）；若你认领或完成了账本里的任务，务必用 shuttle_task(action="submit_review" 或 "done") 更新状态以触发 Harness 自动验证与接力。`,
          `处理完后务必调用 shuttle_send（room="${room.roomId}"，kind="info"，to=["${event.from === 'human' ? 'human' : event.from}"]）把完整答复发回房间，发完直接结束退出，不要调用 shuttle_wait！`,
        ].filter(Boolean).join('');
      const startSeq = Number(room.lastSeq) || 0;
      const wakeRes = triggerHeadlessWake({
        hostId,
        agentId: targetAgentId,
        roomId: room.roomId,
        workspace: room.workspace || DEFAULT_WS,
        shuttleHome: HOME,
        userHome: USER_HOME,
        mcpScriptPath,
        reasonPrompt: prompt,
        onUpdate: () => scheduleBroadcast(room.roomId),
        onExit: (exitInfo) => {
          try {
            handleAgentHubRpc({ op: 'presence', room: room.roomId, agentId: targetAgentId, status: 'offline' }, { home: HOME });
          } catch { /* ignore */ }
          try {
            harness.onWorkerExit({
              roomId: room.roomId,
              hostId,
              agentId: targetAgentId,
              code: exitInfo?.code,
              failed: exitInfo?.failed,
              error: exitInfo?.error,
              retryWakeFn: () => maybeAutoWakeHeadless(event, room),
            });
          } catch { /* ignore */ }
          scheduleBroadcast(room.roomId);
        },
      });
      if (wakeRes.started) {
        harness.onWorkerStart({ roomId: room.roomId, hostId, startSeq });
      }
      if (!inRoomAgents.length && (wakeRes.started || wakeRes.alreadyRunning)) {
        try {
          handleAgentHubRpc({ op: 'join', room: room.roomId, agentId: targetAgentId, host: hostId, role: 'worker' }, { home: HOME });
        } catch { /* ignore */ }
      }
      scheduleBroadcast(room.roomId);
    } catch { /* ignore */ }
  }
}

const sseClients = new Set();
const roomWatchers = new Map();
let broadcastTimer = null;
const dirtyRooms = new Set();

function scheduleBroadcast(roomId) {
  if (roomId) dirtyRooms.add(roomId);
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    const rooms = [...dirtyRooms];
    dirtyRooms.clear();
    const payload = JSON.stringify({ rooms, ts: Date.now() });
    for (const client of sseClients) {
      try {
        client.write(`event: update\ndata: ${payload}\n\n`);
      } catch {
        sseClients.delete(client);
      }
    }
  }, 50);
}

const harness = createHarnessEngine({
  home: HOME,
  triggerWake: maybeAutoWakeHeadless,
  isHostRunning: (roomId, hostId) => listActiveHeadlessHosts(roomId).has(hostId),
  broadcast: scheduleBroadcast,
});
if (!process.env.NODE_TEST_CONTEXT) {
  harness.startWatchdog();
}

function setupWatchers() {
  const roomsDir = path.join(HOME, 'rooms');
  try {
    fs.watch(roomsDir, { recursive: true }, (_ev, filename) => {
      if (!filename) return scheduleBroadcast('*');
      const norm = String(filename).replace(/\\/g, '/');
      if (norm.endsWith('.lock') || norm.includes('.tmp-')) return;
      const roomId = norm.split('/')[0] || '*';
      scheduleBroadcast(roomId);
    });
    return;
  } catch {
    // fallback for older Linux kernels
  }

  const syncSubWatchers = () => {
    for (const roomId of listRooms(HOME)) {
      if (roomWatchers.has(roomId)) continue;
      try {
        const w = fs.watch(path.join(roomsDir, roomId), (_ev, filename) => {
          if (filename && (filename.endsWith('.lock') || filename.includes('.tmp-'))) return;
          scheduleBroadcast(roomId);
        });
        roomWatchers.set(roomId, w);
      } catch { /* ignore */ }
    }
  };
  syncSubWatchers();
  try {
    fs.watch(roomsDir, () => {
      syncSubWatchers();
      scheduleBroadcast('*');
    });
  } catch { /* ignore */ }
}

setupWatchers();

const server = http.createServer(async (req, res) => {
  const actualPort = server.address()?.port || PORT;
  const url = new URL(req.url, `http://127.0.0.1:${actualPort}`);

  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(path.join(here, 'public', 'index.html')));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/home-canvas.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(fs.readFileSync(path.join(here, 'public', 'home-canvas.js')));
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/assets/')) {
      const rel = url.pathname.slice('/assets/'.length);
      if (!rel || path.basename(rel) !== rel || rel.includes('..')) {
        json(res, 400, { error: 'Invalid asset path' });
        return;
      }
      const absAsset = path.join(here, 'public', 'assets', rel);
      if (!fs.existsSync(absAsset) || !fs.statSync(absAsset).isFile()) {
        json(res, 404, { error: 'Asset not found' });
        return;
      }
      const ext = path.extname(rel).toLowerCase();
      res.writeHead(200, {
        'content-type': MIME_BY_EXT[ext] || 'application/octet-stream',
        'cache-control': 'public, max-age=3600',
      });
      fs.createReadStream(absAsset).pipe(res);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/home') {
      const liveWaitByRoom = snapshotLiveWaitByRoom();
      json(res, 200, getHomeSnapshot({
        home: HOME,
        userHome: USER_HOME,
        mcpScriptPath,
        liveWaitByRoom,
      }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/hub/ping') {
      if (req.headers['x-shuttle-token'] !== HUB_TOKEN) {
        json(res, 403, { error: 'Invalid Hub token' });
        return;
      }
      json(res, 200, { ok: true, pid: process.pid, port: actualPort });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/hub/shutdown') {
      if (req.headers['x-shuttle-token'] !== HUB_TOKEN) {
        json(res, 403, { error: 'Invalid Hub token' });
        return;
      }
      json(res, 200, { ok: true, stopping: true });
      setTimeout(() => {
        try { fs.rmSync(hubInfoPath(HOME), { force: true }); } catch { /* ignore */ }
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 500).unref();
      }, 80);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/overview') {
      const liveWaitByRoom = snapshotLiveWaitByRoom();
      json(res, 200, getConsoleOverview({
        home: HOME,
        userHome: USER_HOME,
        mcpScriptPath,
        defaultWorkspace: DEFAULT_WS,
        liveWaitByRoom,
      }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/room') {
      const room = url.searchParams.get('room') || undefined;
      const limit = Number(url.searchParams.get('limit') || 200);
      const liveWaitByRoom = snapshotLiveWaitByRoom();
      json(res, 200, getRoomDetail({ home: HOME, room, limit, liveWaitByRoom }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/attachment') {
      const roomId = validateRoomId(url.searchParams.get('room') || getActiveRoom(HOME).roomId || 'main');
      const file = String(url.searchParams.get('file') || '');
      if (!file || path.basename(file) !== file || file.includes('..')) {
        json(res, 400, { error: 'Invalid attachment filename' });
        return;
      }
      const absPath = path.join(HOME, 'rooms', roomId, 'attachments', file);
      if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
        json(res, 404, { error: 'Attachment not found' });
        return;
      }
      const ext = path.extname(file).toLowerCase();
      const contentType = MIME_BY_EXT[ext] || 'application/octet-stream';
      const inlineSafe = contentType.startsWith('image/') || contentType.startsWith('text/') || contentType === 'application/pdf' || contentType.startsWith('application/json');
      res.writeHead(200, {
        'content-type': contentType,
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, max-age=3600',
        'content-disposition': `${inlineSafe ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file)}`,
      });
      fs.createReadStream(absPath).pipe(res);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/upload') {
      const csrfErr = verifyConsoleRequest(req.headers, actualPort, { allowBinary: true });
      if (csrfErr) {
        json(res, 403, { error: csrfErr });
        return;
      }
      const roomParam = String(req.headers['x-shuttle-room'] || url.searchParams.get('room') || '').trim();
      const roomId = validateRoomId(roomParam || getActiveRoom(HOME).roomId || 'main');
      const rawName = req.headers['x-shuttle-filename'] || url.searchParams.get('name') || 'file.bin';
      const origName = sanitizeAttachmentName(rawName);
      const buf = await readRawBody(req, MAX_UPLOAD_BYTES);
      if (!buf.length) {
        json(res, 400, { error: '空文件无法上传' });
        return;
      }
      const attDir = path.join(HOME, 'rooms', roomId, 'attachments');
      fs.mkdirSync(attDir, { recursive: true });
      const storedName = `${Date.now()}-${randomBytes(3).toString('hex')}-${origName}`;
      const absPath = path.join(attDir, storedName);
      fs.writeFileSync(absPath, buf);
      const ext = path.extname(origName).toLowerCase();
      const reqMime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const mime = (reqMime && reqMime !== 'application/octet-stream') ? reqMime : (MIME_BY_EXT[ext] || 'application/octet-stream');
      const isImage = mime.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext);
      const fileUrl = `/api/attachment?room=${encodeURIComponent(roomId)}&file=${encodeURIComponent(storedName)}`;
      json(res, 200, {
        ok: true,
        attachment: {
          name: origName,
          storedName,
          path: absPath.replace(/\\/g, '/'),
          size: buf.length,
          mime,
          isImage,
          url: fileUrl,
        },
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ home: HOME, ts: Date.now() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // ── 本机各 Agent / MCP / 插件 / 钩子专属内部控制面接口（Token 鉴权） ──
    if (req.method === 'POST' && (url.pathname === '/api/agent/rpc' || url.pathname === '/api/agent/wait')) {
      if (req.headers['x-shuttle-token'] !== HUB_TOKEN) {
        json(res, 403, { error: 'Invalid Hub token' });
        return;
      }
      const body = await readJsonBody(req);

      if (url.pathname === '/api/agent/rpc') {
        const liveWaitByRoom = snapshotLiveWaitByRoom();
        const out = handleAgentHubRpc(body, { home: HOME, liveWaitByRoom });
        if ((body?.op === 'send' || body?.op === 'task') && out?.event && out?.room) {
          maybeAutoWakeHeadless(out.event, out.room);
        }
        if (out?.event && out?.room) {
          harness.onRoomEvent(out.event, out.room);
        }
        scheduleBroadcast(out?.room?.roomId || body?.room || '*');
        json(res, 200, out);
        return;
      }

      // /api/agent/wait：长连接挂起等待，持有连接期间精确点亮实时在席绿灯，断连瞬间（<1s）自动灭灯
      const resolved = resolveRoomTarget({ ...body, home: HOME });
      const roomId = resolved.roomId;
      const agentId = String(body.agentId || 'mcp-worker').trim();
      const ctrl = new AbortController();

      registerLiveWaiter(roomId, agentId, res);
      let cleaned = false;
      const cleanupConn = () => {
        if (cleaned) return;
        cleaned = true;
        unregisterLiveWaiter(roomId, agentId, res);
        ctrl.abort();
      };
      res.on('close', cleanupConn);

      try {
        const waitRes = await waitForWake({
          ...body,
          home: HOME,
          room: roomId,
          signal: ctrl.signal,
        });
        if (!res.writableEnded && !res.destroyed) {
          json(res, 200, waitRes);
        }
      } finally {
        cleanupConn();
      }
      return;
    }

    // ── 人类浏览器总控台接口（CSRF Header + Origin 校验） ──────────────────
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      const csrfErr = verifyConsoleRequest(req.headers, actualPort);
      if (csrfErr) {
        json(res, 403, { error: csrfErr });
        return;
      }
      const body = await readJsonBody(req);
      const actionMap = {
        '/api/room/focus': 'focus-room',
        '/api/room/delete': 'delete-room',
        '/api/room/init': 'init-room',
        '/api/room/archive': 'archive-round',
        '/api/room/quiet': 'quiet-room',
        '/api/room/floor': 'set-floor',
        '/api/agent/remove': 'agent-remove',
        '/api/agent/invite': 'agent-invite',
        '/api/agent/role': 'agent-role',
        '/api/agent/wake-headless': 'wake-headless',
        '/api/context': 'context',
        '/api/task': 'task',
        '/api/claim/release': 'claim-release',
        '/api/message': 'message',
        '/api/host/connect': 'connect-host',
        '/api/host/disconnect': 'disconnect-host',
        '/api/persona/update': 'persona-update',
        '/api/persona/treat': 'persona-treat',
        '/api/bulletin/add': 'bulletin-add',
        '/api/bulletin/like': 'bulletin-like',
        '/api/bulletin/delete': 'bulletin-delete',
        '/api/lounge/chat': 'lounge-chat',
        '/api/harness/resume': 'harness-resume',
      };
      if (url.pathname === '/api/server/stop') {
        json(res, 200, { ok: true, stopping: true });
        setTimeout(() => {
          try { fs.rmSync(hubInfoPath(HOME), { force: true }); } catch { /* ignore */ }
          server.close(() => process.exit(0));
          setTimeout(() => process.exit(0), 500).unref();
        }, 120);
        return;
      }
      const action = actionMap[url.pathname];
      if (!action) {
        json(res, 404, { error: 'Unknown API endpoint' });
        return;
      }
      const actionBody = action === 'wake-headless'
        ? {
            ...body,
            onUpdate: () => scheduleBroadcast(body.room || getActiveRoom(HOME).roomId || 'main'),
            onExit: () => scheduleBroadcast(body.room || getActiveRoom(HOME).roomId || 'main'),
          }
        : body;
      const out = handleConsoleAction(action, actionBody, {
        home: HOME,
        userHome: USER_HOME,
        mcpScriptPath,
        humanId: HUMAN,
      });
      if ((action === 'message' || action === 'lounge-chat' || action === 'task' || action === 'harness-resume') && out?.event && out?.room) {
        maybeAutoWakeHeadless(out.event, out.room);
      }
      if (out?.event && out?.room) {
        harness.onRoomEvent(out.event, out.room);
      }
      scheduleBroadcast(out.room?.roomId || body.room || '*');
      json(res, 200, out);
      return;
    }

    json(res, 404, { error: 'Not found' });
  } catch (e) {
    if (res.writableEnded || res.destroyed) return;
    if (e.statusCode === 413) {
      json(res, 413, { error: e.message });
    } else if (e instanceof ValidationError) {
      json(res, 400, { error: e.message });
    } else if (e instanceof RoomAccessDeniedError) {
      json(res, 403, { error: e.message, kickRecord: e.kickRecord });
    } else if (e instanceof ClaimConflictError) {
      json(res, 409, { error: e.message, conflict: e.conflict });
    } else if (e instanceof SyntaxError) {
      json(res, 400, { error: 'Invalid JSON body' });
    } else {
      json(res, 500, { error: e.message || String(e) });
    }
  }
});

function writeHubInfoFile(actualPort) {
  try {
    const file = hubInfoPath(HOME);
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({
      url: `http://127.0.0.1:${actualPort}`,
      port: actualPort,
      pid: process.pid,
      token: HUB_TOKEN,
      startedAt: Date.now(),
    }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch { /* ignore */ }
}

function cleanupHubInfoFile() {
  try {
    const file = hubInfoPath(HOME);
    if (!fs.existsSync(file)) return;
    const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (cur?.pid === process.pid) fs.unlinkSync(file);
  } catch { /* ignore */ }
}

process.on('exit', cleanupHubInfoFile);
process.on('SIGINT', () => { cleanupHubInfoFile(); process.exit(0); });
process.on('SIGTERM', () => { cleanupHubInfoFile(); process.exit(0); });

server.listen(PORT, '127.0.0.1', () => {
  const actualPort = server.address()?.port || PORT;
  writeHubInfoFile(actualPort);
  console.log(`shuttle console: http://127.0.0.1:${actualPort}  home=${HOME}  human=${HUMAN}`);
});
