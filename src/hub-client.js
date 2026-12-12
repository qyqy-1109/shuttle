import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { defaultShuttleHome } from './workspace.js';
import { ValidationError } from './errors.js';

export function hubInfoPath(home = defaultShuttleHome()) {
  return path.join(path.resolve(home), 'hub.json');
}

export function readHubInfo(home = defaultShuttleHome()) {
  const f = hubInfoPath(home);
  try {
    if (!fs.existsSync(f)) return null;
    const data = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (data && typeof data.port === 'number' && typeof data.token === 'string') {
      return data;
    }
  } catch { /* ignore */ }
  return null;
}

function httpJsonRequest({ port, pathname, method = 'POST', token, body, timeoutMs = 15_000, signal }) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : Buffer.alloc(0);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathname,
      method,
      headers: {
        'content-type': 'application/json',
        'content-length': payload.length,
        ...(token ? { 'x-shuttle-token': token } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = {};
        try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = { raw }; }
        resolve({ status: res.statusCode || 500, data: parsed });
      });
    });

    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { req.destroy(); } catch { /* ignore */ }
      reject(err);
    };

    req.setTimeout(timeoutMs, () => {
      const err = new Error(`Hub request timeout after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      fail(err);
    });
    req.on('error', fail);

    if (signal) {
      if (signal.aborted) {
        const err = new Error('Aborted');
        err.code = 'ABORT_ERR';
        return fail(err);
      }
      signal.addEventListener('abort', () => {
        const err = new Error('Aborted');
        err.code = 'ABORT_ERR';
        fail(err);
      }, { once: true });
    }

    if (payload.length > 0) req.write(payload);
    req.end();
  });
}

async function isHubAlive(info) {
  if (!info?.port) return false;
  try {
    const res = await httpJsonRequest({
      port: info.port,
      pathname: '/api/hub/ping',
      method: 'GET',
      token: info.token,
      timeoutMs: 350,
    });
    return res.status === 200 && res.data?.ok === true;
  } catch {
    return false;
  }
}

export async function ensureHubConnection({ home = defaultShuttleHome() } = {}) {
  const info = readHubInfo(path.resolve(home));
  if (info && await isHubAlive(info)) {
    return info;
  }
  return null;
}

export async function callHubRpc(op, params = {}, { home = defaultShuttleHome(), fallback } = {}) {
  const hub = await ensureHubConnection({ home });
  if (!hub) {
    if (typeof fallback === 'function') return fallback();
    throw new Error('Shuttle Hub daemon is unavailable');
  }

  let res;
  try {
    res = await httpJsonRequest({
      port: hub.port,
      pathname: '/api/agent/rpc',
      method: 'POST',
      token: hub.token,
      body: { op, ...params },
      timeoutMs: 20_000,
    });
  } catch (err) {
    if (typeof fallback === 'function') return fallback();
    throw err;
  }

  if (res.status >= 400) {
    if (res.status === 400) throw new ValidationError(res.data?.error || 'Bad request');
    throw new Error(res.data?.error || `Hub RPC failed with HTTP ${res.status}`);
  }
  return res.data;
}
