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
  listRooms,
  rebuildRoomState,
  hubInfoPath,
  readRoomWorkflows,
  reconcileStaleWorkflowRuns,
  ValidationError,
} from '../../src/index.js';
import {
  MAX_REQUEST_BYTES,
  verifyConsoleRequest,
  getConsoleOverview,
  getRoomDetail,
  getRoomGitDiff,
  startConsoleWorkflow,
  resumeConsoleSupervisedRun,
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

for (const rid of listRooms(HOME)) {
  try { rebuildRoomState({ home: HOME, room: rid }); } catch { /* ignore */ }
}
try { reconcileStaleWorkflowRuns(HOME); } catch { /* ignore */ }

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
      const err = new Error(`请求内容超过 ${Math.round(MAX_REQUEST_BYTES / 1024)}KB 上限，请精简后再发送`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

const sseClients = new Set();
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

try {
  fs.watch(path.join(HOME, 'rooms'), { recursive: true }, (_ev, filename) => {
    if (!filename) return scheduleBroadcast('*');
    const norm = String(filename).replace(/\\/g, '/');
    if (norm.endsWith('.lock') || norm.includes('.tmp-')) return;
    scheduleBroadcast(norm.split('/')[0] || '*');
  });
} catch { /* ignore */ }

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
      json(res, 200, getHomeSnapshot({ home: HOME, userHome: USER_HOME }));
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
      json(res, 200, getConsoleOverview({
        home: HOME,
        userHome: USER_HOME,
        mcpScriptPath,
        defaultWorkspace: DEFAULT_WS,
      }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/room') {
      const room = url.searchParams.get('room') || undefined;
      const limit = Number(url.searchParams.get('limit') || 200);
      json(res, 200, getRoomDetail({ home: HOME, room, limit }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/git/diff') {
      const room = url.searchParams.get('room') || undefined;
      json(res, 200, getRoomGitDiff({ home: HOME, room, defaultWorkspace: DEFAULT_WS }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/workflows') {
      const room = url.searchParams.get('room') || getActiveRoom(HOME).roomId || 'main';
      json(res, 200, { ok: true, roomId: room, workflows: readRoomWorkflows(HOME, room) });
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

    if (req.method === 'POST' && url.pathname === '/api/agent/rpc') {
      if (req.headers['x-shuttle-token'] !== HUB_TOKEN) {
        json(res, 403, { error: 'Invalid Hub token' });
        return;
      }
      const body = await readJsonBody(req);
      const out = handleAgentHubRpc(body, { home: HOME });
      scheduleBroadcast(out?.room?.roomId || body?.room || '*');
      json(res, 200, out);
      return;
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      const csrfErr = verifyConsoleRequest(req.headers, actualPort);
      if (csrfErr) {
        json(res, 403, { error: csrfErr });
        return;
      }
      const body = await readJsonBody(req);
      if (url.pathname === '/api/server/stop') {
        json(res, 200, { ok: true, stopping: true });
        setTimeout(() => {
          try { fs.rmSync(hubInfoPath(HOME), { force: true }); } catch { /* ignore */ }
          server.close(() => process.exit(0));
          setTimeout(() => process.exit(0), 500).unref();
        }, 120);
        return;
      }
      if (url.pathname === '/api/workflow/start') {
        const targetRoom = body.room || getActiveRoom(HOME).roomId || 'main';
        const out = await startConsoleWorkflow(body, {
          home: HOME,
          userHome: USER_HOME,
          defaultWorkspace: DEFAULT_WS,
          humanId: HUMAN,
          onUpdate: () => scheduleBroadcast(targetRoom),
        });
        scheduleBroadcast(targetRoom);
        json(res, 200, out);
        return;
      }
      if (url.pathname === '/api/workflow/supervised-continue') {
        const targetRoom = body.room || getActiveRoom(HOME).roomId || 'main';
        const out = await resumeConsoleSupervisedRun(body, {
          home: HOME,
          userHome: USER_HOME,
          onUpdate: () => scheduleBroadcast(targetRoom),
        });
        scheduleBroadcast(targetRoom);
        json(res, 200, out);
        return;
      }

      const actionMap = {
        '/api/room/focus': 'focus-room',
        '/api/room/delete': 'delete-room',
        '/api/room/init': 'init-room',
        '/api/room/archive': 'archive-round',
        '/api/context': 'context',
        '/api/message': 'message',
        '/api/host/connect': 'connect-host',
        '/api/host/disconnect': 'disconnect-host',
        '/api/persona/update': 'persona-update',
        '/api/persona/treat': 'persona-treat',
        '/api/profiles/update': 'profiles-update',
        '/api/bulletin/add': 'bulletin-add',
        '/api/bulletin/like': 'bulletin-like',
        '/api/bulletin/delete': 'bulletin-delete',
        '/api/lounge/chat': 'lounge-chat',
        '/api/workflow/cancel': 'workflow-cancel',
        '/api/workflow/cancel-task': 'workflow-cancel-task',
        '/api/workflow/arena-apply': 'arena-apply',
        '/api/workflow/arena-cleanup': 'arena-cleanup',
      };
      const action = actionMap[url.pathname];
      if (!action) {
        json(res, 404, { error: 'Unknown API endpoint' });
        return;
      }
      const out = handleConsoleAction(action, body, {
        home: HOME,
        userHome: USER_HOME,
        mcpScriptPath,
        humanId: HUMAN,
        onUpdate: (r) => scheduleBroadcast(r || body.room || '*'),
      });
      scheduleBroadcast(out.room?.roomId || body.room || '*');
      json(res, 200, out);
      return;
    }

    json(res, 404, { error: 'Not found' });
  } catch (e) {
    if (res.writableEnded || res.destroyed) return;
    if (e.statusCode === 413) json(res, 413, { error: e.message });
    else if (e instanceof ValidationError) json(res, 400, { error: e.message });
    else if (e instanceof SyntaxError) json(res, 400, { error: 'Invalid JSON body' });
    else json(res, 500, { error: e.message || String(e) });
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
