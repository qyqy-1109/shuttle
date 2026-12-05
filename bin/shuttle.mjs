#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  defaultShuttleHome,
  listRoomSummaries,
  readRoomSnapshot,
  syncRoom,
  postMessage,
  ensureRoot,
  listChannels,
  send,
  readMessages,
  validate,
  rebuildClaims,
  saveCard,
  loadCards,
  ClaimConflictError,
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
  shuttle setup                           Print 1-minute MCP config for Qoder, DSH, Claude Code, Codex & Antigravity
  shuttle console [--port 7317]           Start Mission Control web dashboard (http://127.0.0.1:7317)
  shuttle mcp                             Run stdio MCP server (invoked automatically by MCP hosts)
  shuttle rooms [--home <dir>]            List all collaboration rooms
  shuttle status [--room <id>]            Show room snapshot (goal, online agents, tasks, active claims)
  shuttle post <text> [--to @role]        Send a message / wakeup from CLI into current workspace room

Legacy v1 channel commands (compatible):
  shuttle <root> send|read|validate|claims|card|cards|channels|inbox ...`);
}

function readJsonArg(arg) {
  if (arg === '-') return JSON.parse(fs.readFileSync(0, 'utf8'));
  if (typeof arg === 'string' && arg.startsWith('@')) {
    return JSON.parse(fs.readFileSync(path.resolve(arg.slice(1)), 'utf8'));
  }
  return JSON.parse(arg);
}

const V2_COMMANDS = new Set(['help', '--help', '-h', 'setup', 'mcp', 'console', 'rooms', 'status', 'post']);

if (!argv.length || argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') {
  printHelp();
  process.exit(0);
}

if (V2_COMMANDS.has(argv[0])) {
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
        console.log(JSON.stringify({ exists: false, message: 'No collaboration room initialized yet for this workspace.' }, null, 2));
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
    }
  } catch (e) {
    console.error(JSON.stringify({ error: e.name || 'Error', message: e.message }));
    process.exit(1);
  }
} else {
  // ── v1 <root> <cmd> 兼容模式（修正：只读命令绝不静默新建空目录）──
  const [root, cmd, ...rest] = argv;
  if (!root || !cmd) {
    printHelp();
    process.exit(1);
  }
  const WRITE_CMDS = new Set(['send', 'card', 'init']);
  try {
    if (WRITE_CMDS.has(cmd)) {
      ensureRoot(root);
    } else if (!fs.existsSync(path.join(root, 'channels')) && !fs.existsSync(path.join(root, 'cards'))) {
      console.error(JSON.stringify({ error: 'RootNotFound', message: `Shared root not initialized: ${root}` }));
      process.exit(1);
    }

    if (cmd === 'init') {
      console.log(JSON.stringify({ ok: true, root: path.resolve(root) }));
    } else if (cmd === 'send') {
      const msg = send(root, rest[0], readJsonArg(rest[1]));
      if (process.env.SHUTTLE_SENT_LOG) {
        try {
          fs.mkdirSync(path.dirname(process.env.SHUTTLE_SENT_LOG), { recursive: true });
          fs.appendFileSync(
            process.env.SHUTTLE_SENT_LOG,
            JSON.stringify({ id: msg.id, seq: msg.seq, from: msg.from, channel: msg.channel, ts: msg.ts, at: Date.now() }) + '\n',
            'utf8',
          );
        } catch { /* ignore */ }
      }
      console.log(JSON.stringify(msg));
    } else if (cmd === 'inbox') {
      const ch = rest[0];
      const dir = process.env.SHUTTLE_CURSOR_DIR;
      if (!dir) {
        console.error(JSON.stringify({ error: 'SHUTTLE_CURSOR_DIR required (host-local cursor dir)' }));
        process.exit(1);
      }
      const file = path.join(dir, 'cursor-' + ch.replace(/[^\w.-]/g, '_') + '.json');
      let st = {};
      try { st = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
      if (typeof st.lastSeq !== 'number') {
        const all = readMessages(root, ch);
        const tail = all.length ? all[all.length - 1].seq : 0;
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ channel: ch, lastSeq: tail, wakeSeq: st.wakeSeq ?? 0, updatedAt: Date.now() }) + '\n');
        console.log(JSON.stringify([]));
        process.exit(0);
      }
      const msgs = readMessages(root, ch, { fromSeq: st.lastSeq + 1 });
      if (msgs.length) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ channel: ch, lastSeq: msgs[msgs.length - 1].seq, wakeSeq: st.wakeSeq ?? 0, updatedAt: Date.now() }) + '\n');
      }
      console.log(JSON.stringify(msgs));
    } else if (cmd === 'read') {
      const i = rest.indexOf('--from-seq');
      const fromSeq = i >= 0 ? Number(rest[i + 1]) : 1;
      if (!Number.isInteger(fromSeq) || fromSeq < 1) {
        throw new Error('--from-seq must be a positive integer');
      }
      console.log(JSON.stringify(readMessages(root, rest[0], { fromSeq })));
    } else if (cmd === 'validate') {
      const checkIdentity = rest.includes('--check-identity');
      const result = validate(root, rest[0], { identities: loadCards(root), checkIdentity });
      console.log(JSON.stringify(result));
      process.exit(result.ok ? 0 : 2);
    } else if (cmd === 'claims') {
      console.log(JSON.stringify(rebuildClaims(root, rest[0])));
    } else if (cmd === 'card') {
      console.log(JSON.stringify(saveCard(root, readJsonArg(rest[0]))));
    } else if (cmd === 'cards') {
      console.log(JSON.stringify({ root, cards: loadCards(root) }));
    } else if (cmd === 'channels') {
      console.log(JSON.stringify(listChannels(root)));
    } else {
      console.error(JSON.stringify({ error: 'UnknownCommand', message: `unknown command: ${cmd}` }));
      process.exit(1);
    }
  } catch (e) {
    if (e instanceof ClaimConflictError) {
      console.error(JSON.stringify({ error: 'claim-conflict', conflict: e.conflict }));
      process.exit(3);
    }
    console.error(JSON.stringify({ error: e.name || 'Error', message: e.message }));
    process.exit(1);
  }
}
