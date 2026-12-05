#!/usr/bin/env node
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  defaultShuttleHome,
  listRoomSummaries,
  readRoomSnapshot,
  syncRoom,
  postMessage,
} from '../src/index.js';
import { startMcpStdioServer, generateSetupGuide } from '../src/mcp.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);

function opt(name, fallback) {
  const idx = argv.indexOf('--' + name);
  return idx >= 0 && argv[idx + 1] !== undefined ? argv[idx + 1] : fallback;
}

function printHelp() {
  console.log(`Shuttle v2 — Multi-Agent Collaboration & Mutual Wakeup Hub

Usage:
  shuttle console [--port 7317]           Start Warm Atelier web roundtable (http://127.0.0.1:7317)
  shuttle setup                           Print 1-minute MCP config for Qoder, DSH, Claude Code, Codex & Antigravity
  shuttle mcp                             Run stdio MCP server (invoked automatically by MCP hosts)
  shuttle rooms [--home <dir>]            List all collaboration rooms
  shuttle status [--room <id>]            Show room snapshot (goal, online agents, tasks, active claims)
  shuttle post <text> [--to @role]        Send a message / wakeup from CLI into active collaboration room`);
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
  } else if (cmd === 'setup') {
    const guide = generateSetupGuide({
      mcpScriptPath: path.join(here, 'shuttle-mcp.mjs'),
      shuttleHome: home,
    });
    console.log('=== 1. Qoder / Antigravity / DSH (JSON MCP Config) ===\n' + guide.jsonSnippet);
    console.log('\n=== 2. Claude Code (Run Once in Terminal) ===\n' + guide.claudeCmd);
    console.log('\n=== 3. Codex (~/.codex/config.toml) ===\n' + guide.codexToml);
    console.log('\n=== 4. Ready-to-Use Role Prompts ===');
    console.log('• [Lead]:     ' + guide.quickPrompts.lead);
    console.log('• [Worker]:   ' + guide.quickPrompts.worker);
    console.log('• [Reviewer]: ' + guide.quickPrompts.reviewer);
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
      console.log(`\n✔ Shuttle 协同总控台已在运行：${url}`);
      console.log('  已为您打开浏览器页面（后台持续运行中）…\n');
      await openBrowser();
      if (!noOpen) await new Promise(r => setTimeout(r, 1200));
      process.exit(0);
    }

    const serverScript = path.resolve(here, '..', 'apps', 'console', 'server.mjs');
    const childArgs = [serverScript, ...argv.slice(1).filter(a => a !== '--no-open' && a !== '--foreground')];

    if (foreground) {
      const child = spawn(process.execPath, childArgs, { stdio: 'inherit' });
      (async () => {
        for (let i = 0; i < 40; i++) {
          if (await isServerUp()) {
            await openBrowser();
            return;
          }
          await new Promise(r => setTimeout(r, 100));
        }
      })();
      child.on('exit', code => process.exit(code ?? 0));
    } else {
      console.log(`\n正在后台启动 Shuttle 多 Agent 协同总控台 (${url})…`);
      const child = spawn(process.execPath, childArgs, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();

      let ready = false;
      for (let i = 0; i < 50; i++) {
        if (await isServerUp()) {
          ready = true;
          break;
        }
        await new Promise(r => setTimeout(r, 100));
      }

      if (!ready) {
        console.error(`✘ 总控台未能在预期时间内监听 ${url}，请检查端口占用或防火墙设置。`);
        process.exit(1);
      }

      console.log(`✔ Shuttle 协同总控台已在后台就绪：${url}`);
      console.log('  正在打开浏览器（服务已在后台常驻，本窗口将自动收起）…\n');
      await openBrowser();
      if (!noOpen) await new Promise(r => setTimeout(r, 1200));
      process.exit(0);
    }
  } else if (cmd === 'rooms') {
    console.log(JSON.stringify(listRoomSummaries(home), null, 2));
  } else if (cmd === 'status') {
    const snap = readRoomSnapshot({ home, room, workspace });
    if (!snap) {
      console.log(JSON.stringify({ exists: false, message: 'No collaboration room initialized yet.' }, null, 2));
    } else {
      const synced = syncRoom({ home, room: snap.roomId, markRead: false, limit: 10 });
      console.log(JSON.stringify({ exists: true, ...synced.room, recentEvents: synced.events }, null, 2));
    }
  } else if (cmd === 'post') {
    const text = argv[1];
    if (!text || text.startsWith('--')) {
      console.error('Usage: shuttle post "<message>" [--to @role] [--from human] [--kind handoff]');
      process.exit(1);
    }
    const toRaw = opt('to', '*');
    const to = toRaw.split(',').map(s => s.trim()).filter(Boolean);
    const from = opt('from', 'cli-human');
    const kind = opt('kind', 'handoff');
    const out = postMessage({ home, room, workspace, from, to, kind, text });
    console.log(JSON.stringify(out.event, null, 2));
  } else {
    console.error(JSON.stringify({ error: 'UnknownCommand', message: `Unknown command: ${cmd}` }));
    printHelp();
    process.exit(1);
  }
} catch (e) {
  console.error(JSON.stringify({ error: e.name || 'Error', message: e.message }));
  process.exit(1);
}
