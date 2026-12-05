#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultShuttleHome, listRooms, ValidationError, ClaimConflictError, RoomAccessDeniedError } from '../../src/index.js';
import {
  MAX_REQUEST_BYTES,
  verifyConsoleRequest,
  getConsoleOverview,
  getRoomDetail,
  handleConsoleAction,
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

fs.mkdirSync(path.join(HOME, 'rooms'), { recursive: true });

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
  }, 60);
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

    if (req.method === 'GET' && url.pathname === '/api/overview') {
      json(res, 200, getConsoleOverview({ home: HOME, userHome: USER_HOME, mcpScriptPath, defaultWorkspace: DEFAULT_WS }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/room') {
      const room = url.searchParams.get('room') || undefined;
      const limit = Number(url.searchParams.get('limit') || 200);
      json(res, 200, getRoomDetail({ home: HOME, room, limit }));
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
        '/api/agent/remove': 'agent-remove',
        '/api/agent/invite': 'agent-invite',
        '/api/context': 'context',
        '/api/task': 'task',
        '/api/claim/release': 'claim-release',
        '/api/message': 'message',
        '/api/host/connect': 'connect-host',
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
      });
      scheduleBroadcast(out.room?.roomId || body.room || '*');
      json(res, 200, out);
      return;
    }

    json(res, 404, { error: 'Not found' });
  } catch (e) {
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

server.listen(PORT, '127.0.0.1', () => {
  const actualPort = server.address()?.port || PORT;
  console.log(`shuttle console: http://127.0.0.1:${actualPort}  home=${HOME}  human=${HUMAN}`);
});
