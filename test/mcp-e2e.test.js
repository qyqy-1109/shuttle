import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const MCP_BIN = path.resolve(here, '..', 'bin', 'shuttle-mcp.mjs');

function spawnMcpClient({ home, host, cwd }) {
  const child = spawn(process.execPath, [MCP_BIN], {
    cwd,
    env: {
      ...process.env,
      NODE_TEST_CONTEXT: '1',
      SHUTTLE_HOME: home,
      SHUTTLE_HOST: host,
    },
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
    return { isError: res.isError, data: JSON.parse(res.content[0].text) };
  };

  const close = () => new Promise((resolve) => {
    child.once('exit', () => resolve());
    child.kill();
  });

  return { rpc, callTool, close };
}

test('Slim 3-tool MCP server: exposes exactly shuttle_consult, shuttle_room, shuttle_note and syncs across processes', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-mcp-slim-'));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-mcp-ws-'));
  fs.mkdirSync(path.join(ws, '.git'), { recursive: true });

  const agy = spawnMcpClient({ home, host: 'antigravity', cwd: ws });
  const claude = spawnMcpClient({ home, host: 'claude', cwd: ws });

  try {
    const initRes = await agy.rpc('initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'antigravity', version: '1.0.0' },
      capabilities: {},
    });
    assert.equal(initRes.protocolVersion, '2025-03-26');
    await claude.rpc('initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'claude-code', version: '1.0.0' },
      capabilities: {},
    });

    const toolsList = await agy.rpc('tools/list');
    assert.equal(toolsList.tools.length, 3);
    assert.deepEqual(
      toolsList.tools.map(t => t.name),
      ['shuttle_consult', 'shuttle_room', 'shuttle_note'],
    );

    // 跨进程房间回话与读取
    const replyRes = await claude.callTool('shuttle_room', {
      action: 'reply',
      workspace: ws,
      text: 'Architecture decoupling verified.',
    });
    assert.equal(replyRes.isError, false);

    const statusRes = await agy.callTool('shuttle_room', {
      action: 'status',
      workspace: ws,
    });
    assert.equal(statusRes.isError, false);
    assert.ok(statusRes.data.events.some(e => e.data?.text === 'Architecture decoupling verified.'));

    // 小屋便利贴读写
    const addNote = await agy.callTool('shuttle_note', {
      action: 'add',
      text: '减法之后真清爽',
      color: 'mint',
    });
    assert.equal(addNote.isError, false);

    const listNotes = await claude.callTool('shuttle_note', { action: 'list' });
    assert.ok(listNotes.data.notes.some(n => n.text === '减法之后真清爽'));
  } finally {
    await agy.close();
    await claude.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
