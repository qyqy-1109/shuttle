import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { ValidationError } from './errors.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MCP_SCRIPT = path.resolve(here, '..', 'bin', 'shuttle-mcp.mjs');
const activeProcs = new Map(); // `${roomId}:${hostId}` -> { child, startedAt, hostId, roomId }

function findNewestExecutable(baseDir, exeName) {
  try {
    if (!fs.existsSync(baseDir)) return null;
    const entries = fs.readdirSync(baseDir, { withFileTypes: true });
    const hits = [];
    for (const e of entries) {
      const full = path.join(baseDir, e.name);
      if (e.isFile() && e.name.toLowerCase() === exeName.toLowerCase()) {
        hits.push({ full, mtime: fs.statSync(full).mtimeMs });
      } else if (e.isDirectory()) {
        const sub = path.join(full, exeName);
        if (fs.existsSync(sub)) hits.push({ full: sub, mtime: fs.statSync(sub).mtimeMs });
      }
    }
    hits.sort((a, b) => b.mtime - a.mtime);
    return hits[0]?.full || null;
  } catch {
    return null;
  }
}

export function detectHeadlessRunners({ userHome = os.homedir() } = {}) {
  const u = path.resolve(userHome);

  // 1. 探测 Codex CLI（优先读 ~/.codex/config.toml 中的 CODEX_CLI_PATH，其次找 AppData\Local\OpenAI\Codex\bin）
  let codexBin = null;
  try {
    const toml = path.join(u, '.codex', 'config.toml');
    if (fs.existsSync(toml)) {
      const m = /CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/.exec(fs.readFileSync(toml, 'utf8'));
      if (m && fs.existsSync(m[1])) codexBin = m[1];
    }
  } catch { /* ignore */ }
  if (!codexBin) {
    const localAppData = process.env.LOCALAPPDATA || path.join(u, 'AppData', 'Local');
    codexBin = findNewestExecutable(path.join(localAppData, 'OpenAI', 'Codex', 'bin'), 'codex.exe');
  }

  // 2. 探测 Claude Code CLI
  let claudeBin = null;
  const appData = process.env.APPDATA || path.join(u, 'AppData', 'Roaming');
  const claudeCandidates = [
    path.join(appData, 'npm', process.platform === 'win32' ? 'claude.cmd' : 'claude'),
    path.join(u, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude'),
    path.join(u, '.claude', 'local', process.platform === 'win32' ? 'claude.cmd' : 'claude'),
  ];
  for (const c of claudeCandidates) {
    if (fs.existsSync(c)) {
      claudeBin = c;
      break;
    }
  }

  // 3. 探测 Qoder CLI（优先直调 bundle/qodercli.js 彻底避免 cmd.exe 参数转义坑）
  let qoderBin = null;
  let qoderScript = null;
  const nodeDir = path.dirname(process.execPath);
  const qoderScriptCandidates = [
    path.join(nodeDir, 'node_modules', '@qoder-ai', 'qodercli', 'bundle', 'qodercli.js'),
    path.join(appData, 'npm', 'node_modules', '@qoder-ai', 'qodercli', 'bundle', 'qodercli.js'),
  ];
  for (const s of qoderScriptCandidates) {
    if (fs.existsSync(s)) {
      qoderScript = s;
      qoderBin = s;
      break;
    }
  }
  if (!qoderBin) {
    const qoderCandidates = [
      path.join(nodeDir, process.platform === 'win32' ? 'qodercli.cmd' : 'qodercli'),
      path.join(appData, 'npm', process.platform === 'win32' ? 'qodercli.cmd' : 'qodercli'),
      path.join(u, '.local', 'bin', process.platform === 'win32' ? 'qodercli.exe' : 'qodercli'),
    ];
    for (const c of qoderCandidates) {
      if (fs.existsSync(c)) {
        qoderBin = c;
        break;
      }
    }
  }

  return {
    codex: { available: Boolean(codexBin), binPath: codexBin ? codexBin.replace(/\\/g, '/') : null },
    claude: { available: Boolean(claudeBin), binPath: claudeBin ? claudeBin.replace(/\\/g, '/') : null },
    qoder: {
      available: Boolean(qoderBin),
      binPath: qoderBin ? qoderBin.replace(/\\/g, '/') : null,
      isNodeScript: Boolean(qoderScript),
    },
  };
}

export function listActiveHeadlessHosts(roomId) {
  const out = new Set();
  for (const item of activeProcs.values()) {
    if (!roomId || item.roomId === roomId) out.add(item.hostId);
  }
  return out;
}

export function listActiveHeadlessInfo(roomId) {
  const out = [];
  for (const item of activeProcs.values()) {
    if (!roomId || item.roomId === roomId) {
      out.push({ hostId: item.hostId, roomId: item.roomId, startedAt: item.startedAt });
    }
  }
  return out;
}

export function killHeadlessForHost(roomId, hostId) {
  const key = `${roomId}:${String(hostId || '').toLowerCase()}`;
  const cur = activeProcs.get(key);
  if (!cur) return false;
  activeProcs.delete(key);
  try { cur.child.kill(); } catch { /* ignore */ }
  return true;
}

export function triggerHeadlessWake({
  hostId,
  roomId = 'main',
  workspace,
  shuttleHome,
  userHome = os.homedir(),
  mcpScriptPath = DEFAULT_MCP_SCRIPT,
  reasonPrompt = '',
  onExit = null,
} = {}) {
  const h = String(hostId || '').toLowerCase();
  if (h !== 'codex' && h !== 'claude' && h !== 'qoder') {
    throw new ValidationError(`Host "${hostId}" does not support headless CLI wake`);
  }

  const runners = detectHeadlessRunners({ userHome });
  const info = runners[h];
  if (!info?.available || !info.binPath) {
    throw new ValidationError(`未在本地检测到 ${h} 命令行可执行文件`);
  }

  const key = `${roomId}:${h}`;
  if (activeProcs.has(key)) {
    return { started: false, alreadyRunning: true, hostId: h, roomId };
  }

  const cwd = (workspace && fs.existsSync(workspace)) ? path.resolve(workspace) : process.cwd();
  const prompt = reasonPrompt || [
    `人类在 Shuttle 总控台房间 "${roomId}" 唤醒了你。`,
    `请立即调用 shuttle_join（若尚未入席）和 shuttle_sync 查看最新消息与任务，`,
    `使用 shuttle_send（kind="info"，to=["human"]）把你的回答发回房间，发完后直接结束本轮退出，不要调用 shuttle_wait！`,
  ].join('');

  const env = {
    ...process.env,
    SHUTTLE_HOME: path.resolve(shuttleHome),
    SHUTTLE_HOST: h,
    SHUTTLE_ROOM: roomId,
  };

  const logFile = path.join(path.resolve(shuttleHome), `headless-${h}.log`);
  let logFd = null;
  try {
    fs.mkdirSync(path.resolve(shuttleHome), { recursive: true });
    logFd = fs.openSync(logFile, 'w');
  } catch { logFd = null; }
  const stdioOpt = logFd !== null ? ['ignore', logFd, logFd] : 'ignore';

  let child;
  if (h === 'codex') {
    child = spawn(info.binPath, [
      'exec',
      '--skip-git-repo-check',
      '--approve-for-me',
      '-C',
      cwd,
      prompt,
    ], {
      cwd,
      env,
      stdio: stdioOpt,
      windowsHide: true,
    });
  } else if (h === 'qoder') {
    const absHome = path.resolve(shuttleHome);
    fs.mkdirSync(absHome, { recursive: true });
    const mcpFile = path.join(absHome, 'qodercli-mcp.json');
    fs.writeFileSync(mcpFile, JSON.stringify({
      mcpServers: {
        shuttle: {
          command: process.execPath.replace(/\\/g, '/'),
          args: [path.resolve(mcpScriptPath).replace(/\\/g, '/')],
          env: {
            SHUTTLE_HOME: absHome.replace(/\\/g, '/'),
            SHUTTLE_HOST: 'qoder',
            SHUTTLE_ROOM: roomId,
          },
        },
      },
    }, null, 2) + '\n', 'utf8');
    const qArgs = [
      '--mcp-config', mcpFile,
      '--dangerously-skip-permissions',
      '--no-session-persistence',
      '-w', cwd,
      '-p', prompt,
    ];
    if (info.isNodeScript) {
      child = spawn(process.execPath, [info.binPath, ...qArgs], { cwd, env, stdio: stdioOpt, windowsHide: true });
    } else {
      const isCmd = info.binPath.toLowerCase().endsWith('.cmd');
      child = isCmd
        ? spawn('cmd.exe', ['/d', '/s', '/c', info.binPath, ...qArgs], { cwd, env, stdio: stdioOpt, windowsHide: true })
        : spawn(info.binPath, qArgs, { cwd, env, stdio: stdioOpt, windowsHide: true });
    }
  } else {
    const isCmd = info.binPath.toLowerCase().endsWith('.cmd');
    child = isCmd
      ? spawn('cmd.exe', ['/d', '/s', '/c', `"${info.binPath}" -p "${prompt.replace(/"/g, '')}"`], { cwd, env, stdio: stdioOpt, windowsHide: true })
      : spawn(info.binPath, ['-p', prompt], { cwd, env, stdio: stdioOpt, windowsHide: true });
  }

  const closeLog = () => {
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch { /* ignore */ }
      logFd = null;
    }
  };

  const record = { child, startedAt: Date.now(), hostId: h, roomId };
  activeProcs.set(key, record);

  // 深度代码/调研任务常需 3-10 分钟，超时兜底放宽至 15 分钟，避免半路砍死正在查表写报告的 AI
  const safetyTimer = setTimeout(() => {
    if (activeProcs.get(key) === record) {
      activeProcs.delete(key);
      try { child.kill(); } catch { /* ignore */ }
      closeLog();
    }
  }, 15 * 60 * 1000);
  safetyTimer.unref?.();

  child.once('exit', () => {
    clearTimeout(safetyTimer);
    closeLog();
    if (activeProcs.get(key) === record) activeProcs.delete(key);
    try { onExit?.(); } catch { /* ignore */ }
  });
  child.once('error', () => {
    clearTimeout(safetyTimer);
    closeLog();
    if (activeProcs.get(key) === record) activeProcs.delete(key);
    try { onExit?.(); } catch { /* ignore */ }
  });

  return { started: true, hostId: h, roomId, pid: child.pid || null };
}
