import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { apply as applyDshHub } from '../index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MCP_BIN = path.resolve(here, '..', '..', '..', '..', '..', 'bin', 'shuttle-mcp.mjs');

function createFakeDshHost({ home, dshHome, sessionId }) {
  const registeredTools = new Map();
  const followups = [];
  const disposers = [];

  const ctx = {
    tools: {
      register(def) {
        registeredTools.set(def.name, def);
      },
    },
    agents: {
      list() {
        return [
          {
            session: { id: sessionId },
            followup(msg) {
              followups.push(msg);
            },
          },
        ];
      },
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
    },
  };

  applyDshHub(ctx, { home, dshHome, debounceMs: 40, minWakeIntervalMs: 50 });

  const callTool = async (name, args = {}, signal) => {
    const def = registeredTools.get(name);
    assert.ok(def, `DSH tool ${name} must be registered`);
    const raw = await def.execute(args, { agent: { session: { id: sessionId } }, signal });
    assert.equal(typeof raw, 'string', 'DSH output schema requires string');
    const rendered = def.output.render(args, raw);
    assert.equal(rendered[0].type, 'text');
    return JSON.parse(raw);
  };

  const dispose = () => {
    for (const fn of disposers) fn();
  };

  return { registeredTools, followups, callTool, dispose };
}

function createQoderMcpProcess({ home, workspace }) {
  const child = spawn(process.execPath, [MCP_BIN], {
    cwd: workspace,
    env: { ...process.env, SHUTTLE_HOME: home, SHUTTLE_HOST: 'qoder' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let nextId = 1;
  let buf = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = pending.get(msg.id);
      if (w) {
        pending.delete(msg.id);
        w.resolve(msg.result);
      }
    }
  });
  const rpc = (method, params = {}) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, { resolve });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const callTool = async (name, args = {}) => {
    const res = await rpc('tools/call', { name, arguments: args });
    return JSON.parse(res.content[0].text);
  };
  const close = () => new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.stdin.end();
    setTimeout(() => { try { child.kill(); } catch {} resolve(); }, 400);
  });
  return { rpc, callTool, close };
}

test('DSH shuttle-hub + Qoder MCP collaborate: workspace auto-bind, in-turn wait, and idle followup cold wake', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-qoder-home-'));
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fake-home-'));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-qoder-ws-'));
  fs.mkdirSync(path.join(ws, '.git'), { recursive: true });

  // 模拟 DSH 的 storages/workspace.json 会话归属表
  const sid = 'session-dsh-test-001';
  fs.mkdirSync(path.join(dshHome, 'storages'), { recursive: true });
  fs.writeFileSync(
    path.join(dshHome, 'storages', 'workspace.json'),
    JSON.stringify({ tables: { workspaces: { w1: { path: ws, sessionIds: [sid] } } } }),
    'utf8',
  );

  const dsh = createFakeDshHost({ home, dshHome, sessionId: sid });
  const qoder = createQoderMcpProcess({ home, workspace: ws });

  try {
    assert.equal(dsh.registeredTools.size, 3);
    assert.ok(dsh.registeredTools.has('shuttle_consult'));
    assert.ok(dsh.registeredTools.has('shuttle_room'));
    assert.ok(dsh.registeredTools.has('shuttle_note'));

    // 验证 Qoder 协议版本协商与 resources/list 零报错探测
    const initRes = await qoder.rpc('initialize', {
      protocolVersion: '2026-07-28',
      clientInfo: { name: 'Qoder CN', version: '0.5.21' },
      capabilities: {},
    });
    assert.equal(initRes.protocolVersion, '2026-07-28');
    const resList = await qoder.rpc('resources/list');
    assert.deepEqual(resList.resources, []);

    // DSH 不传 workspace 参数也能通过 sessionId 在调用 shuttle_room 时自动定位并挂载冷唤醒监听！
    const dshStatus = await dsh.callTool('shuttle_room', { action: 'status' });
    const qoderStatus = await qoder.callTool('shuttle_room', { action: 'status', workspace: ws });
    assert.equal(dshStatus.room.roomId, qoderStatus.room.roomId);

    // 1. DSH 处于空闲态：人类/队友发送 @dsh 消息 -> 自动触发 DSH Agent.followup 冷唤醒并指引使用 shuttle_room！
    const { postMessage } = await import('../../../../../src/index.js');
    postMessage({
      home,
      room: dshStatus.room.roomId,
      from: 'human',
      to: ['@dsh'],
      kind: 'question',
      text: 'Login form ready, please expose POST /api/login',
    });

    const deadline = Date.now() + 2500;
    while (dsh.followups.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 30));
    }
    assert.equal(dsh.followups.length, 1);
    assert.equal(dsh.followups[0].role, 'user', 'followup must include role="user" for DSH session persistence');
    assert.equal(dsh.followups[0].source.kind, 'shuttle-wake');
    assert.match(dsh.followups[0].content[0].text, /shuttle_room/);

    // 2. DSH 通过极简 shuttle_room(action="reply") 回传消息，Qoder 通过 shuttle_room(action="status") 即可读取
    await dsh.callTool('shuttle_room', {
      action: 'reply',
      text: 'POST /api/login is live and tested',
    });
    const qoderAfter = await qoder.callTool('shuttle_room', { action: 'status', workspace: ws });
    assert.ok(qoderAfter.events.some(e => e.data?.text === 'POST /api/login is live and tested'));
  } finally {
    dsh.dispose();
    await qoder.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('DSH cold call: clicking @dsh in Console when 0 agents joined auto-enrolls DSH session and wakes via followup', async () => {
  const { postMessage } = await import('../../../../../src/index.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cold-home-'));
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cold-dsh-'));
  const dsh = createFakeDshHost({ home, dshHome, sessionId: 'session-cold-001' });

  try {
    // 此时在岗成员 0/0，人类直接在网页点 @DSH 发消息
    postMessage({ home, room: 'main', from: 'human', to: ['@dsh'], text: '你好 DSH，直接过来帮忙' });

    const deadline = Date.now() + 2500;
    while (dsh.followups.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 30));
    }
    assert.equal(dsh.followups.length, 1);
    assert.equal(dsh.followups[0].role, 'user');
    assert.match(dsh.followups[0].content[0].text, /你好 DSH，直接过来帮忙/);
  } finally {
    dsh.dispose();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
  }
});

test('DSH cold call cross-workspace guard: refuses to wake foreign-workspace session for a room bound to another repo', async () => {
  const { postMessage, updateContext } = await import('../../../../../src/index.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-home-'));
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-dsh-'));
  const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-wsA-'));
  const wsB = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-wsB-'));
  const sid = 'session-foreign-A';
  fs.mkdirSync(path.join(dshHome, 'storages'), { recursive: true });
  fs.writeFileSync(
    path.join(dshHome, 'storages', 'workspace.json'),
    JSON.stringify({ tables: { workspaces: { wA: { path: wsA, sessionIds: [sid] } } } }),
    'utf8',
  );
  updateContext({ home, room: 'main', from: 'human', targetWorkspace: wsB });
  const dsh = createFakeDshHost({ home, dshHome, sessionId: sid });
  try {
    postMessage({ home, room: 'main', from: 'human', to: ['@dsh'], text: '请修改 wsB 代码' });
    await new Promise(r => setTimeout(r, 260));
    assert.equal(dsh.followups.length, 0, 'foreign-workspace DSH session must not be woken for wsB');
  } finally {
    dsh.dispose();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
    fs.rmSync(wsA, { recursive: true, force: true });
    fs.rmSync(wsB, { recursive: true, force: true });
  }
});
