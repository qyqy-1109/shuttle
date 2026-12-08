import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  joinRoom,
  manageClaim,
  waitForWake,
  readHubInfo,
  callHubRpc,
  callHubWait,
} from '../../../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(here, '..', 'server.mjs');

async function startConsoleServer(home, userHome, workspace) {
  const port = 22000 + Math.floor(Math.random() * 20000);
  const child = fork(
    SERVER,
    ['--home', home, '--user-home', userHome, '--workspace', workspace, '--port', String(port)],
    { stdio: 'pipe', execArgv: [] },
  );
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Console server startup timeout')), 5000);
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('shuttle console:')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Console server exited early with code ${code}`));
    });
  });
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    stop: () => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', () => resolve());
      child.kill();
    }),
  };
}

test('Console Cockpit API: main room convergence, 1-click 5-host installer, CSRF protection, archive/lifecycle, and human wakeup', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-console-home-'));
  const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-console-user-'));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-console-ws-'));
  fs.mkdirSync(path.join(ws, '.git'), { recursive: true });

  const srv = await startConsoleServer(home, userHome, ws);
  const headers = {
    'content-type': 'application/json',
    'x-shuttle-ui': '1',
    origin: srv.baseUrl,
  };

  try {
    // 1. GET /api/overview 自动就绪「主协同室(main)」，并返回 5 端体检与配置指南
    const ov = await (await fetch(`${srv.baseUrl}/api/overview`)).json();
    assert.equal(ov.activeRoomId, 'main');
    assert.equal(ov.hosts.length, 5);
    assert.ok(ov.setup.jsonSnippet.includes('shuttle-mcp.mjs'));
    assert.ok(ov.setup.claudeCmd.includes('claude mcp add'));
    assert.ok(ov.setup.codexToml.includes('[mcp_servers.shuttle]'));

    const mainDetail = await (await fetch(`${srv.baseUrl}/api/room`)).json();
    assert.equal(mainDetail.exists, true);
    assert.equal(mainDetail.room.roomId, 'main');
    assert.equal(mainDetail.room.projectName, '主协同室');

    // 2. Drive-by CSRF 防护验证：无自定义头、跨源 Origin 一律 403；超限请求体 413
    const noHeader = await fetch(`${srv.baseUrl}/api/room/init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: 'hack' }),
    });
    assert.equal(noHeader.status, 403);

    const badOrigin = await fetch(`${srv.baseUrl}/api/room/init`, {
      method: 'POST',
      headers: { ...headers, origin: 'https://evil.example.com' },
      body: JSON.stringify({ goal: 'hack' }),
    });
    assert.equal(badOrigin.status, 403);

    const tooBig = await fetch(`${srv.baseUrl}/api/room/init`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ goal: 'x'.repeat(70 * 1024) }),
    });
    assert.equal(tooBig.status, 413);

    // 3. 网页一键接入 5 大宿主（全部在隔离的 userHome 下写入配置并验证 connected === true）
    for (const hostId of ['claude', 'codex', 'antigravity', 'qoder', 'dsh']) {
      const connRes = await (await fetch(`${srv.baseUrl}/api/host/connect`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ hostId }),
      })).json();
      assert.equal(connRes.ok, true);
      assert.equal(connRes.connected, true);
    }
    const ovAfterConnect = await (await fetch(`${srv.baseUrl}/api/overview`)).json();
    assert.ok(ovAfterConnect.hosts.every(h => h.connected === true), 'All 5 hosts must be detected as connected');
    assert.ok(fs.existsSync(path.join(userHome, '.qoder-cn', 'plugins', 'cache', 'local', 'shuttle', '2.0.0', 'skills', 'shuttle', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(userHome, '.codex', 'skills', 'shuttle', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(userHome, '.claude', 'skills', 'shuttle', 'SKILL.md')));
    assert.match(fs.readFileSync(path.join(userHome, '.codex', 'config.toml'), 'utf8'), /tool_timeout_sec = 300/);
    const qoderUserSettings = JSON.parse(fs.readFileSync(path.join(userHome, '.qoder-cn', 'settings.json'), 'utf8'));
    assert.ok(Array.isArray(qoderUserSettings.hooks?.UserPromptSubmit));
    assert.ok(Array.isArray(qoderUserSettings.hooks?.Stop));
    assert.equal(qoderUserSettings.hooks?.FileChanged, undefined);

    // 4. 新建独立项目房间并自动切换焦点，新上线的不传 room 的 Agent 自动进入该焦点房间
    const initRes = await (await fetch(`${srv.baseUrl}/api/room/init`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'shop-v2', projectName: '商城二期', workspace: ws, goal: 'Ship v2 dashboard' }),
    })).json();
    assert.equal(initRes.ok, true);
    assert.equal(initRes.room.roomId, 'shop-v2');

    const joined = joinRoom({ home, agentId: 'qoder-fe', host: 'qoder', role: 'frontend' });
    assert.equal(joined.room.roomId, 'shop-v2', 'Agent joining without explicit room must land in active focused room');

    // 5. 共享约定、任务派发、强制释放锁、归档清理与成员移除
    await fetch(`${srv.baseUrl}/api/context`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'shop-v2', key: 'style_rules', value: 'Zero runtime deps' }),
    });

    const taskRes = await (await fetch(`${srv.baseUrl}/api/task`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'shop-v2', action: 'create', title: 'Build UI', role: 'frontend', paths: ['apps/console/'] }),
    })).json();
    assert.equal(taskRes.tasks[0].id, 'T1');

    const cl = manageClaim({ home, room: 'shop-v2', from: 'qoder-fe', action: 'claim', paths: ['apps/console/index.html'] });
    assert.equal(cl.claims.length, 1);

    const relRes = await (await fetch(`${srv.baseUrl}/api/claim/release`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'shop-v2', claimId: cl.claim.id }),
    })).json();
    assert.equal(relRes.claims.length, 0);

    // 6. 首次调用 waitForWake 会立即捕获刚派发的未读任务 T1（防漏单）；再次挂起后，人类在群聊框发话毫秒级唤醒并携带 replyInstruction
    const immediateWake = await waitForWake({ home, room: 'shop-v2', agentId: 'qoder-fe', role: 'frontend', timeoutMs: 1000 });
    assert.equal(immediateWake.woke, true);
    assert.equal(immediateWake.events[0].type, 'task.create');

    const waitPromise = waitForWake({ home, room: 'shop-v2', agentId: 'qoder-fe', role: 'frontend', timeoutMs: 4000 });
    await new Promise(r => setTimeout(r, 60));

    const msgRes = await (await fetch(`${srv.baseUrl}/api/message`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'shop-v2', to: ['@frontend'], kind: 'handoff', text: 'Please start T1 now' }),
    })).json();
    assert.equal(msgRes.ok, true);

    const woke = await waitPromise;
    assert.equal(woke.woke, true);
    assert.equal(woke.events[0].data.text, 'Please start T1 now');
    assert.match(woke.replyInstruction, /shuttle_send/);

    // 7. 完成任务并归档，禁止删除 main，允许删除自定义房间并回退焦点到 main
    await fetch(`${srv.baseUrl}/api/task`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'shop-v2', action: 'done', taskId: 'T1' }),
    });
    const archRes = await (await fetch(`${srv.baseUrl}/api/room/archive`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'shop-v2', onlyDone: true }),
    })).json();
    assert.equal(archRes.room.tasks.length, 0);

    const quietRes = await (await fetch(`${srv.baseUrl}/api/room/quiet`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'shop-v2' }),
    })).json();
    assert.equal(quietRes.ok, true);
    assert.deepEqual(quietRes.event.wakeTargets, []);

    // 验证网页请出成员后禁止其重进，点击「邀请」接口后恢复准入
    const remRes = await (await fetch(`${srv.baseUrl}/api/agent/remove`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'shop-v2', agentId: 'qoder-fe' }),
    })).json();
    assert.equal(remRes.room.kicked.length, 1);
    assert.throws(() => joinRoom({ home, room: 'shop-v2', agentId: 'qoder-fe', host: 'qoder', role: 'frontend' }));

    const invRes = await (await fetch(`${srv.baseUrl}/api/agent/invite`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'shop-v2', agentId: 'qoder-fe', host: 'qoder' }),
    })).json();
    assert.equal(invRes.room.kicked.length, 0);
    const rejoinAfterInvite = joinRoom({ home, room: 'shop-v2', agentId: 'qoder-fe', host: 'qoder', role: 'frontend' });
    assert.equal(rejoinAfterInvite.room.agents.length, 1);

    const delMain = await fetch(`${srv.baseUrl}/api/room/delete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'main' }),
    });
    assert.equal(delMain.status, 400);

    const delCustom = await (await fetch(`${srv.baseUrl}/api/room/delete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'shop-v2' }),
    })).json();
    assert.equal(delCustom.ok, true);
    assert.equal(delCustom.activeRoomId, 'main');

    // 8. v2.5 Hub-First 控制面鉴权、秒级真实在席感知（Socket = Presence）与发言秩序切换
    const hubInfo = readHubInfo(home);
    assert.ok(hubInfo && hubInfo.token && hubInfo.port === srv.port, 'hub.json must be written by running 7317 daemon');

    const badRpc = await fetch(`${srv.baseUrl}/api/agent/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shuttle-token': 'wrong-token' },
      body: JSON.stringify({ op: 'join', agentId: 'intruder' }),
    });
    assert.equal(badRpc.status, 403);

    // DSH（钩子型宿主）置为 waiting 后，无需长连接即显示 presenceMode === 'hook' 且在线
    await callHubRpc('join', { room: 'main', agentId: 'dsh-worker', host: 'dsh', role: 'worker' }, { home });
    await callHubRpc('presence', { room: 'main', agentId: 'dsh-worker', status: 'waiting' }, { home });

    // Codex（纯 MCP 宿主）置为 waiting 但尚未建立 /api/agent/wait 连接时，立即显示为 resting / offline（消除 10 分钟假绿灯）
    await callHubRpc('join', { room: 'main', agentId: 'codex-worker', host: 'codex', role: 'worker' }, { home });
    await callHubRpc('presence', { room: 'main', agentId: 'codex-worker', status: 'waiting' }, { home });

    const beforeWaitRoom = (await (await fetch(`${srv.baseUrl}/api/room?room=main`)).json()).room;
    const dshAg = beforeWaitRoom.agents.find(a => a.id === 'dsh-worker');
    const codexBefore = beforeWaitRoom.agents.find(a => a.id === 'codex-worker');
    assert.equal(dshAg.presenceMode, 'hook');
    assert.equal(dshAg.effectiveStatus, 'waiting');
    assert.equal(codexBefore.presenceMode, 'resting');
    assert.equal(codexBefore.effectiveStatus, 'offline');

    // 一旦 Codex 挂起 /api/agent/wait 长连接，立即变为 presenceMode === 'live'（真正在席）
    const waitAbort = new AbortController();
    const liveWaitPromise = callHubWait(
      { room: 'main', agentId: 'codex-worker', host: 'codex', role: 'worker', timeoutMs: 15_000 },
      { home, signal: waitAbort.signal },
    ).catch(() => null);

    await new Promise(r => setTimeout(r, 80));
    const duringWaitRoom = (await (await fetch(`${srv.baseUrl}/api/room?room=main`)).json()).room;
    const codexDuring = duringWaitRoom.agents.find(a => a.id === 'codex-worker');
    assert.equal(codexDuring.presenceMode, 'live');
    assert.equal(codexDuring.effectiveStatus, 'waiting');

    // 模拟用户点 Stop 或关掉 Codex 窗口导致连接断开：1 秒内（<150ms）立即灭灯切回 resting！
    waitAbort.abort();
    await liveWaitPromise;
    await new Promise(r => setTimeout(r, 120));
    const afterAbortRoom = (await (await fetch(`${srv.baseUrl}/api/room?room=main`)).json()).room;
    const codexAfter = afterAbortRoom.agents.find(a => a.id === 'codex-worker');
    assert.equal(codexAfter.presenceMode, 'resting');
    assert.equal(codexAfter.effectiveStatus, 'offline');

    // 验证 /api/room/floor 控麦模式切换与 /api/message 的 replyToSeq 透传
    const floorRes = await (await fetch(`${srv.baseUrl}/api/room/floor`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'main', floorMode: 'strict' }),
    })).json();
    assert.equal(floorRes.ok, true);
    assert.equal(floorRes.room.floorMode, 'strict');

    const quoteMsg = await (await fetch(`${srv.baseUrl}/api/message`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'main', to: ['dsh-worker'], kind: 'question', text: '追问第 1 条', replyToSeq: 1 }),
    })).json();
    assert.equal(quoteMsg.event.data.replyToSeq, 1);

    // 9. 附件上传（POST /api/upload）、安全预览（GET /api/attachment）与随消息自动透传绝对路径给全员 AI
    const badUpload = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'x-shuttle-filename': 'hack.txt' },
      body: 'nope',
    });
    assert.equal(badUpload.status, 403);

    const upRes = await (await fetch(`${srv.baseUrl}/api/upload?room=main`, {
      method: 'POST',
      headers: {
        'x-shuttle-ui': '1',
        origin: srv.baseUrl,
        'x-shuttle-room': 'main',
        'x-shuttle-filename': encodeURIComponent('调研笔记.md'),
        'content-type': 'text/markdown',
      },
      body: '# AI 获客样本\nhello shuttle',
    })).json();
    assert.equal(upRes.ok, true);
    assert.equal(upRes.attachment.name, '调研笔记.md');
    assert.ok(fs.existsSync(upRes.attachment.path));

    const fetchAtt = await fetch(`${srv.baseUrl}${upRes.attachment.url}`);
    assert.equal(fetchAtt.status, 200);
    assert.equal(await fetchAtt.text(), '# AI 获客样本\nhello shuttle');

    const badTraversal = await fetch(`${srv.baseUrl}/api/attachment?room=main&file=..%2Fstate.json`);
    assert.equal(badTraversal.status, 400);

    const msgWithAtt = await (await fetch(`${srv.baseUrl}/api/message`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        room: 'main',
        to: ['*'],
        kind: 'handoff',
        text: '请读这份调研笔记',
        attachments: [upRes.attachment],
      }),
    })).json();
    assert.equal(msgWithAtt.ok, true);
    assert.ok(msgWithAtt.event.data.files.includes(upRes.attachment.path));
    assert.equal(msgWithAtt.event.data.attachments[0].name, '调研笔记.md');

    // 10. 新手体验升级：仅填中文名自动生成安全英文房间 ID + 断开软件接入（/api/host/disconnect）
    const cnRoomRes = await (await fetch(`${srv.baseUrl}/api/room/init`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ projectName: '贪吃蛇测试', goal: '快速做个贪吃蛇' }),
    })).json();
    assert.equal(cnRoomRes.ok, true);
    assert.equal(cnRoomRes.room.projectName, '贪吃蛇测试');
    assert.match(cnRoomRes.room.roomId, /^[a-z0-9][a-z0-9_-]{0,63}$/);

    const connCodex = await (await fetch(`${srv.baseUrl}/api/host/connect`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ hostId: 'codex' }),
    })).json();
    assert.equal(connCodex.ok, true);
    assert.equal(connCodex.hosts.find(h => h.id === 'codex').connected, true);

    const discCodex = await (await fetch(`${srv.baseUrl}/api/host/disconnect`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ hostId: 'codex' }),
    })).json();
    assert.equal(discCodex.ok, true);
    assert.equal(discCodex.hosts.find(h => h.id === 'codex').connected, false);

    // 11. 更改在岗成员协作身份（POST /api/agent/role）且重连不覆盖人类指定身份
    const roleRes = await (await fetch(`${srv.baseUrl}/api/agent/role`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'main', agentId: 'dsh-worker', role: '审查' }),
    })).json();
    assert.equal(roleRes.ok, true);
    assert.equal(roleRes.agent.role, 'reviewer');
    const rejoinLocked = joinRoom({ home, room: 'main', agentId: 'dsh-worker', host: 'dsh', role: 'worker' });
    assert.equal(rejoinLocked.room.agents.find(a => a.id === 'dsh-worker').role, 'reviewer');

    // 12. 🏡 AI 像素小屋：角色卡、咖啡投喂、软木留言板、茶水间与 Canvas 引擎静态分发
    const canvasJsRes = await fetch(`${srv.baseUrl}/home-canvas.js`);
    assert.equal(canvasJsRes.status, 200);
    assert.match(canvasJsRes.headers.get('content-type') || '', /javascript/);

    const homeInit = await (await fetch(`${srv.baseUrl}/api/home`)).json();
    assert.equal(homeInit.personas.dsh.nickname, '小鱼');
    assert.ok(Array.isArray(homeInit.bulletin) && homeInit.bulletin.length >= 1);

    const updP = await (await fetch(`${srv.baseUrl}/api/persona/update`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ hostId: 'claude', patch: { nickname: '克总', appearance: { accessory: 'beret' } } }),
    })).json();
    assert.equal(updP.ok, true);
    assert.equal(updP.persona.nickname, '克总');
    assert.equal(updP.persona.appearance.accessory, 'beret');

    const treatP = await (await fetch(`${srv.baseUrl}/api/persona/treat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ hostId: 'dsh' }),
    })).json();
    assert.equal(treatP.ok, true);
    assert.equal(treatP.persona.treats, 1);

    const addNote = await (await fetch(`${srv.baseUrl}/api/bulletin/add`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ author: '我', text: '今晚茶水间喝热茶', color: 'mint' }),
    })).json();
    assert.equal(addNote.ok, true);
    const likedNote = await (await fetch(`${srv.baseUrl}/api/bulletin/like`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ noteId: addNote.note.id }),
    })).json();
    assert.equal(likedNote.note.likes, 1);
    const delNote = await (await fetch(`${srv.baseUrl}/api/bulletin/delete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ noteId: addNote.note.id }),
    })).json();
    assert.equal(delNote.ok, true);

    const loungeRes = await (await fetch(`${srv.baseUrl}/api/lounge/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: ['@dsh'], text: '来茶水间摸会儿鱼' }),
    })).json();
    assert.equal(loungeRes.ok, true);
    assert.equal(loungeRes.room.roomId, 'lounge');
  } finally {
    await srv.stop();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(userHome, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
