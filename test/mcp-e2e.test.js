import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readRoomSnapshot } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MCP_BIN = path.resolve(here, '..', 'bin', 'shuttle-mcp.mjs');

function startMcpClient({ home, workspace, clientName }) {
  const child = spawn(process.execPath, [MCP_BIN], {
    cwd: workspace,
    env: { ...process.env, SHUTTLE_HOME: home },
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
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error.message));
        else waiter.resolve(msg.result);
      }
    }
  });

  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  const callTool = async (name, args = {}) => {
    const res = await rpc('tools/call', { name, arguments: args });
    const parsed = JSON.parse(res.content[0].text);
    return { isError: res.isError, data: parsed };
  };

  const init = () => rpc('initialize', {
    protocolVersion: '2025-03-26',
    clientInfo: { name: clientName, version: '1.0.0' },
    capabilities: {},
  });

  const close = () => {
    if (child.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        resolve();
      }, 500);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try { child.stdin.end(); } catch { /* ignore */ }
    });
  };

  return { rpc, callTool, init, close };
}

test('3 real MCP processes collaborate and wake each other across Lead -> Worker -> Reviewer loop', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-mcp-home-'));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-mcp-ws-'));
  fs.mkdirSync(path.join(ws, '.git'), { recursive: true });

  const lead = startMcpClient({ home, workspace: ws, clientName: 'Antigravity' });
  const backend = startMcpClient({ home, workspace: ws, clientName: 'claude-code' });
  const reviewer = startMcpClient({ home, workspace: ws, clientName: 'codex-cli' });

  try {
    const initLead = await lead.init();
    assert.equal(initLead.protocolVersion, '2025-03-26');
    await backend.init();
    await reviewer.init();

    const toolsList = await lead.rpc('tools/list');
    assert.equal(toolsList.tools.length, 8);
    assert.ok(toolsList.tools.some(t => t.name === 'shuttle_note'));

    const promptRes = await lead.rpc('prompts/get', { name: 'shuttle-reviewer' });
    assert.match(promptRes.messages[0].content.text, /@reviewer/);

    // 三方各自在自己的 MCP 进程入驻同一工作区房间
    const jLead = await lead.callTool('shuttle_join', { workspace: ws, role: 'lead' });
    const jBack = await backend.callTool('shuttle_join', { workspace: ws, role: 'backend' });
    const jRev = await reviewer.callTool('shuttle_join', { workspace: ws, role: 'reviewer' });
    assert.equal(jLead.data.room.roomId, jBack.data.room.roomId);
    assert.equal(jBack.data.room.roomId, jRev.data.room.roomId);
    assert.equal(jBack.data.agentId, 'claude-backend');
    assert.equal(jRev.data.agentId, 'codex-reviewer');

    // Backend 和 Reviewer 同时进入阻塞待命 shuttle_wait
    const backendWakePromise = backend.callTool('shuttle_wait', { timeoutSec: 10 });
    const reviewerWakePromise = reviewer.callTool('shuttle_wait', { timeoutSec: 10 });

    await new Promise(r => setTimeout(r, 80));

    // Lead 写入接口契约并创建分配给 @backend 的任务 T1
    await lead.callTool('shuttle_context', {
      goal: 'Add /healthz endpoint',
      key: 'health_spec',
      value: 'GET /healthz returns 200 { ok: true }',
    });
    await lead.callTool('shuttle_task', {
      action: 'create',
      title: 'Implement /healthz',
      role: 'backend',
      paths: ['src/health.js'],
    });

    // Backend 立即被唤醒，拿到共享契约和任务 T1
    const backWake1 = await backendWakePromise;
    assert.equal(backWake1.data.woke, true);
    assert.equal(backWake1.data.room.context.health_spec.value, 'GET /healthz returns 200 { ok: true }');
    assert.equal(backWake1.data.room.actionableTasks[0].id, 'T1');

    // Backend 认领 T1 并提交给 Reviewer 审查，同时再次挂起等审查结论
    await backend.callTool('shuttle_task', { action: 'claim', taskId: 'T1' });
    const backendWakeForVerdict = backend.callTool('shuttle_wait', { timeoutSec: 10 });
    await new Promise(r => setTimeout(r, 50));
    await backend.callTool('shuttle_task', {
      action: 'submit_review',
      taskId: 'T1',
      result: 'Implemented src/health.js + unit test',
    });

    // Reviewer 被 submit_review 自动唤醒！
    const revWake = await reviewerWakePromise;
    assert.equal(revWake.data.woke, true);
    assert.equal(revWake.data.events[0].type, 'task.submit_review');

    // Lead 挂起等待任务全部收口，Reviewer 批准 T1 完成 -> 同时唤醒 Backend 与 Lead
    const leadWakeDone = lead.callTool('shuttle_wait', { timeoutSec: 10 });
    await new Promise(r => setTimeout(r, 50));
    await reviewer.callTool('shuttle_task', {
      action: 'approve',
      taskId: 'T1',
      reviewNote: 'Verified 200 response and clean code',
    });

    const [backVerdict, leadDone] = await Promise.all([backendWakeForVerdict, leadWakeDone]);
    assert.equal(backVerdict.data.woke, true);
    assert.equal(leadDone.data.woke, true);
    assert.equal(leadDone.data.room.tasks[0].status, 'done');

    // 关闭 Backend 进程后，房间花名册应自动将其状态置为 offline
    await backend.close();
    await new Promise(r => setTimeout(r, 60));
    const snap = readRoomSnapshot({ home, workspace: ws });
    const backState = snap.agents.find(a => a.id === 'claude-backend');
    assert.equal(backState.effectiveStatus, 'offline');
  } finally {
    await Promise.allSettled([lead.close(), backend.close(), reviewer.close()]);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
