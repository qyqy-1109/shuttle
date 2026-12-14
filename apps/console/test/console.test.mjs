import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork, execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  readHubInfo,
  callHubRpc,
  runWorktreeArena,
  startSupervisedRun,
} from '../../../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(here, '..', 'server.mjs');
const INDEX_HTML = path.resolve(here, '..', 'public', 'index.html');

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
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Exited early: ${code}`)); });
  });
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    stop: () => new Promise((resolve) => {
      child.once('exit', () => resolve());
      child.kill();
    }),
  };
}

test('Slim Console API: 5-host installer, CSRF guard, Git Diff, arena adoption, and AI Cottage endpoints', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-console-home-'));
  const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-console-user-'));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-console-repo-'));

  // 伪造 5 大宿主目录以测试一键接入/断开与旧钩子清理
  fs.mkdirSync(path.join(userHome, '.dsh', 'profiles', 'desktop'), { recursive: true });
  fs.mkdirSync(path.join(userHome, '.qoder-cn'), { recursive: true });
  fs.writeFileSync(path.join(userHome, '.qoder-cn', 'settings.json'), JSON.stringify({
    hooks: {
      FileChanged: [{ hooks: [{ name: 'shuttle-qoder-legacy' }] }],
    },
  }), 'utf8');
  fs.mkdirSync(path.join(userHome, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(userHome, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(userHome, '.gemini', 'config'), { recursive: true });

  // 初始化真实临时 Git 仓库
  execFileSync('git', ['init'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@shuttle.local'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Shuttle Test'], { cwd: ws, stdio: 'ignore' });
  fs.writeFileSync(path.join(ws, 'app.js'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });
  fs.writeFileSync(path.join(ws, 'app.js'), 'export const v = 2;\n', 'utf8');

  const srv = await startConsoleServer(home, userHome, ws);
  try {
    const headers = {
      'content-type': 'application/json',
      'x-shuttle-ui': '1',
      origin: srv.baseUrl,
    };

    // 1. CSRF 拦截无 X-Shuttle-UI 请求
    const blocked = await fetch(`${srv.baseUrl}/api/context`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectName: 'hacked' }),
    });
    assert.equal(blocked.status, 403);

    // 2. 5 大软件一键接入（含自动清除 Qoder 旧版 shuttle-qoder-* 钩子）与断开
    for (const hostId of ['dsh', 'qoder', 'claude', 'codex', 'antigravity']) {
      const conn = await (await fetch(`${srv.baseUrl}/api/host/connect`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ hostId }),
      })).json();
      assert.equal(conn.ok, true);
      assert.equal(conn.connected, true);
    }
    const qoderSettings = JSON.parse(fs.readFileSync(path.join(userHome, '.qoder-cn', 'settings.json'), 'utf8'));
    assert.equal(qoderSettings.hooks, undefined, 'legacy shuttle-qoder hooks must be stripped cleanly');

    const overview = await (await fetch(`${srv.baseUrl}/api/overview`)).json();
    assert.equal(overview.hosts.filter(h => h.connected).length, 5);

    const disc = await (await fetch(`${srv.baseUrl}/api/host/disconnect`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ hostId: 'codex' }),
    })).json();
    assert.equal(disc.connected, false);

    // 3. 绑定工作区与实时 Git Diff 查看
    await fetch(`${srv.baseUrl}/api/context`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'main', targetWorkspace: ws }),
    });
    const diffRes = await (await fetch(`${srv.baseUrl}/api/git/diff?room=main`)).json();
    assert.equal(diffRes.isGitRepo, true);
    assert.match(diffRes.diff, /\+export const v = 2;/);

    // 4. Worktree 比武产物通过网页 /api/workflow/arena-apply 一键采纳回主工作区
    const arenaRun = await runWorktreeArena({
      home,
      room: 'main',
      workspace: ws,
      peers: ['codex'],
      prompt: 'bump v to 99',
      runnerFn: async ({ hostId, cwd }) => {
        fs.writeFileSync(path.join(cwd, 'app.js'), 'export const v = 99;\n', 'utf8');
        return { ok: true, hostId, durationMs: 10, text: 'Updated v to 99' };
      },
    });
    const applyRes = await (await fetch(`${srv.baseUrl}/api/workflow/arena-apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'main', runId: arenaRun.id, hostId: 'codex' }),
    })).json();
    assert.equal(applyRes.ok, true);
    assert.match(fs.readFileSync(path.join(ws, 'app.js'), 'utf8'), /v = 99/);

    // 5. Hub 内部鉴权 RPC 与房间创建/删除/清空
    const hubInfo = readHubInfo(home);
    assert.ok(hubInfo?.token);
    const rpcSend = await callHubRpc('send', { room: 'main', from: 'dsh-worker', text: 'Hello from DSH' }, { home });
    assert.equal(rpcSend.event.data.text, 'Hello from DSH');

    const newRm = await (await fetch(`${srv.baseUrl}/api/room/init`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'sub-proj', projectName: '子项目' }),
    })).json();
    assert.equal(newRm.room.roomId, 'sub-proj');

    const delRm = await (await fetch(`${srv.baseUrl}/api/room/delete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'sub-proj' }),
    })).json();
    assert.equal(delRm.activeRoomId, 'main');

    // 6. 🏡 AI 小屋（角色卡、投喂、留言板、茶水间）100% 完好
    const homeSnap = await (await fetch(`${srv.baseUrl}/api/home`)).json();
    assert.ok(homeSnap.personas.claude);

    const updP = await (await fetch(`${srv.baseUrl}/api/persona/update`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ hostId: 'claude', patch: { nickname: '克总' } }),
    })).json();
    assert.equal(updP.persona.nickname, '克总');

    const treatP = await (await fetch(`${srv.baseUrl}/api/persona/treat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ hostId: 'dsh' }),
    })).json();
    assert.equal(treatP.persona.treats, 1);

    const noteRes = await (await fetch(`${srv.baseUrl}/api/bulletin/add`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ author: '我', text: '小屋依然温暖', color: 'mint' }),
    })).json();
    assert.equal(noteRes.ok, true);

    const loungeRes = await (await fetch(`${srv.baseUrl}/api/lounge/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: ['@dsh'], text: '茶水间集合' }),
    })).json();
    assert.equal(loungeRes.room.roomId, 'lounge');

    // 7. 协同手感调优画像 (/api/profiles/update) 与督办《结案决策单》一键采纳 (/api/workflow/arena-apply 支持 S-*)
    const tuneRes = await (await fetch(`${srv.baseUrl}/api/profiles/update`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        models: { qoder: { speed: 'fast', tags: '快手探路, 胶水测试' } },
        tuning: { pauseAfterPlan: true, maxStepRetries: 2 },
      }),
    })).json();
    assert.equal(tuneRes.ok, true);
    assert.equal(tuneRes.profiles.tuning.pauseAfterPlan, true);
    assert.deepEqual(tuneRes.profiles.models.qoder.tags, ['快手探路', '胶水测试']);

    const supRun = await startSupervisedRun({
      home,
      room: 'main',
      workspace: ws,
      peers: ['codex', 'claude'],
      prompt: 'set v = 777 under supervision',
      discussBeforePlan: false,
      pauseAfterPlan: false,
      runnerFn: async ({ phase, cwd }) => {
        if (phase === 'plan') {
          return { ok: true, text: JSON.stringify({ anchorGoal: 'v=777', steps: [{ title: 'update v', assignee: 'claude', acceptance: 'v=777' }] }) };
        }
        if (phase === 'exec:S1') {
          fs.writeFileSync(path.join(cwd, 'app.js'), 'export const v = 777;\n', 'utf8');
          return { ok: true, text: 'updated v to 777' };
        }
        if (phase.startsWith('supervise:')) {
          return { ok: true, text: JSON.stringify({ verdict: 'pass', note: 'good' }) };
        }
        if (phase === 'brief') {
          return { ok: true, text: JSON.stringify({ headline: 'v=777 ready', recommendation: 'adopt', completed: ['v=777'] }) };
        }
        return { ok: true, text: 'LGTM' };
      },
    });
    assert.ok(supRun.id.startsWith('S-'));
    const supApply = await (await fetch(`${srv.baseUrl}/api/workflow/arena-apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: 'main', runId: supRun.id }),
    })).json();
    assert.equal(supApply.ok, true);
    assert.match(fs.readFileSync(path.join(ws, 'app.js'), 'utf8'), /v = 777/);
  } finally {
    await srv.stop();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(userHome, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Console index.html inline module script passes Node ESM syntax check', () => {
  const html = fs.readFileSync(INDEX_HTML, 'utf8');
  const match = /<script type="module">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match && match[1], 'index.html must contain <script type="module">');
  const chk = spawnSync(process.execPath, ['--check', '--input-type=module'], {
    input: match[1],
    encoding: 'utf8',
  });
  assert.equal(chk.status, 0, `Frontend JS syntax error:\n${chk.stderr}`);
});
