#!/usr/bin/env node
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  defaultShuttleHome,
  listRoomSummaries,
  readHubInfo,
  readRoomWorkflows,
  startMcpStdioServer,
  generateSetupGuide,
} from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);

function opt(name, fallback) {
  const idx = argv.indexOf('--' + name);
  return idx >= 0 && argv[idx + 1] !== undefined ? argv[idx + 1] : fallback;
}

function printHelp() {
  console.log(`Shuttle — 极简跨模型审查、会诊与隔离写码工作台

常用命令:
  shuttle console [--port 7317]    启动网页工作台与 AI 小屋（http://127.0.0.1:7317）
  shuttle stop                     关闭后台运行的 Shuttle 服务
  shuttle setup                    打印本机 AI 软件的 MCP 接入配置片段
  shuttle status [--room <id>]     查看当前项目房间与最近会诊/比武记录
  shuttle mcp                      以 stdio MCP 服务模式运行（仅暴露 3 个极简工具）`);
}

if (!argv.length || argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') {
  printHelp();
  process.exit(0);
}

const cmd = argv[0];
const home = opt('home', defaultShuttleHome());
const room = opt('room', undefined);
const workspace = opt('workspace', process.cwd());

try {
  if (cmd === 'mcp') {
    startMcpStdioServer({ home, cwd: workspace });
  } else if (cmd === 'stop') {
    const info = readHubInfo(home);
    if (!info) {
      console.log('未检测到正在运行的 Shuttle 后台服务。');
      process.exit(0);
    }
    let stopped = false;
    try {
      const res = await fetch(`${info.url}/api/hub/shutdown`, {
        method: 'POST',
        headers: { 'x-shuttle-token': info.token },
      });
      if (res.ok) stopped = true;
    } catch { /* fallback to pid */ }
    if (!stopped && info.pid) {
      try {
        process.kill(info.pid);
        stopped = true;
      } catch { /* already dead */ }
    }
    console.log(stopped ? `已关闭 Shuttle 后台服务（端口 ${info.port || 7317}）。` : 'Shuttle 后台服务已停止。');
  } else if (cmd === 'setup') {
    const guide = generateSetupGuide({
      mcpScriptPath: path.join(here, 'shuttle-mcp.mjs'),
      shuttleHome: home,
    });
    console.log('推荐打开网页工作台（shuttle console）在左侧「本机 AI 软件」里一键接入。\n手动配置参考：');
    console.log('\n=== 1. Claude Code ===\n' + guide.claudeCmd);
    console.log('\n=== 2. Codex (~/.codex/config.toml) ===\n' + guide.codexToml);
    console.log('\n=== 3. Antigravity / Qoder (.mcp.json) ===\n' + guide.jsonSnippet);
  } else if (cmd === 'console') {
    const port = Number(opt('port', 7317));
    const noOpen = argv.includes('--no-open');
    const foreground = argv.includes('--foreground');
    const url = `http://127.0.0.1:${port}`;
    const openBrowser = () => new Promise((resolve) => {
      if (noOpen) return resolve();
      try {
        let p;
        if (process.platform === 'win32') {
          p = spawn('cmd.exe', ['/c', 'start', '', url], { stdio: 'ignore', windowsHide: true });
        } else if (process.platform === 'darwin') {
          p = spawn('open', [url], { detached: true, stdio: 'ignore' });
        } else {
          p = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
        }
        p.on('error', () => resolve());
        p.on('close', () => resolve());
        setTimeout(resolve, 1000);
      } catch {
        resolve();
      }
    });

    const isServerUp = async () => {
      try {
        const res = await fetch(`${url}/api/overview`);
        return res.ok;
      } catch {
        return false;
      }
    };

    if (await isServerUp()) {
      console.log(`\n✔ Shuttle 工作台已在运行：${url}`);
      await openBrowser();
      process.exit(0);
    }

    const serverScript = path.resolve(here, '..', 'apps', 'console', 'server.mjs');
    if (foreground) {
      const child = spawn(process.execPath, [serverScript, '--home', home, '--workspace', workspace, '--port', String(port)], {
        stdio: 'inherit',
      });
      setTimeout(() => { openBrowser(); }, 600);
      child.on('exit', (code) => process.exit(code ?? 0));
    } else {
      const child = spawn(process.execPath, [serverScript, '--home', home, '--workspace', workspace, '--port', String(port)], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();

      const deadline = Date.now() + 5000;
      let ready = false;
      while (Date.now() < deadline) {
        if (await isServerUp()) { ready = true; break; }
        await new Promise(r => setTimeout(r, 120));
      }
      if (!ready) {
        console.error(`✘ 启动超时，请检查端口 ${port} 是否被占用。`);
        process.exit(1);
      }
      console.log(`\n✔ Shuttle 工作台已启动：${url}\n`);
      await openBrowser();
      process.exit(0);
    }
  } else if (cmd === 'status' || cmd === 'rooms') {
    const rooms = listRoomSummaries(home);
    console.log(`Rooms (${rooms.length}):`);
    for (const r of rooms) {
      const wfs = readRoomWorkflows(home, r.roomId);
      console.log(`  • ${r.roomId} (${r.projectName}) ws=${r.workspace || '-'} runs=${wfs.length}`);
    }
  } else {
    printHelp();
    process.exit(1);
  }
} catch (err) {
  console.error(`Error: ${err.message || err}`);
  process.exit(1);
}
