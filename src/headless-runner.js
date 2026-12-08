import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { ValidationError } from './errors.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MCP_SCRIPT = path.resolve(here, '..', 'bin', 'shuttle-mcp.mjs');
const IDLE_WATCHDOG_MS = 5 * 60 * 1000;   // 连续 5 分钟零输出才判定卡死回收（干活期间永不误杀）
const HARD_CAP_MS = 30 * 60 * 1000;       // 极端兜底上限 30 分钟

const activeProcs = new Map(); // `${roomId}:${hostId}` -> record

// ── 每房间持久 Worker 会话账本（rooms/<roomId>/worker-sessions.json） ──

function sessionsFilePath(shuttleHome, roomId) {
  return path.join(path.resolve(shuttleHome), 'rooms', String(roomId || 'main'), 'worker-sessions.json');
}

export function readWorkerSessions(shuttleHome, roomId) {
  try {
    const f = sessionsFilePath(shuttleHome, roomId);
    if (!fs.existsSync(f)) return {};
    const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeWorkerSessions(shuttleHome, roomId, data) {
  try {
    const f = sessionsFilePath(shuttleHome, roomId);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, f);
  } catch { /* ignore */ }
}

export function clearWorkerSession(shuttleHome, roomId, hostId = null) {
  try {
    const data = readWorkerSessions(shuttleHome, roomId);
    if (!hostId) {
      writeWorkerSessions(shuttleHome, roomId, {});
      return;
    }
    const h = String(hostId).toLowerCase();
    if (data[h]) {
      delete data[h];
      writeWorkerSessions(shuttleHome, roomId, data);
    }
  } catch { /* ignore */ }
}

// ── 本机无头 CLI 探测 ────────────────────────────────────────────────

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

function collectNodeBinDirs(userHome) {
  const dirs = [];
  const seen = new Set();
  const add = (d) => {
    if (!d) return;
    const norm = path.resolve(d);
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(norm);
  };

  add(path.dirname(process.execPath));
  const appData = process.env.APPDATA || path.join(userHome, 'AppData', 'Roaming');
  add(path.join(appData, 'npm'));
  for (const p of String(process.env.PATH || '').split(path.delimiter)) {
    if (p && p.trim()) add(p.trim());
  }
  add(path.join(userHome, '.nvm', 'current'));
  try {
    const wbBase = path.join(userHome, '.workbuddy', 'binaries', 'node', 'versions');
    if (fs.existsSync(wbBase)) {
      const vers = fs.readdirSync(wbBase, { withFileTypes: true })
        .filter(e => e.isDirectory())
        .map(e => path.join(wbBase, e.name))
        .sort()
        .reverse();
      for (const v of vers) add(v);
    }
  } catch { /* ignore */ }
  return dirs;
}

export function detectHeadlessRunners({ userHome = os.homedir() } = {}) {
  const u = path.resolve(userHome);
  const binDirs = collectNodeBinDirs(u);

  // 1. Codex CLI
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

  // 2. Claude Code CLI（优先直调原生 claude.exe，避免 cmd.exe 参数转义坑；跨任意 node/PATH 目录探测）
  let claudeBin = null;
  const claudeExeName = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const claudeCmdName = process.platform === 'win32' ? 'claude.cmd' : 'claude';
  for (const d of binDirs) {
    const nativeExe = path.join(d, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', claudeExeName);
    if (fs.existsSync(nativeExe)) { claudeBin = nativeExe; break; }
  }
  if (!claudeBin) {
    const claudeFallbacks = [
      ...binDirs.map(d => path.join(d, claudeCmdName)),
      path.join(u, '.local', 'bin', claudeExeName),
      path.join(u, '.claude', 'local', claudeCmdName),
    ];
    for (const c of claudeFallbacks) {
      if (fs.existsSync(c)) { claudeBin = c; break; }
    }
  }

  // 3. Qoder CLI（优先直调 bundle/qodercli.js 彻底避免 cmd.exe 参数转义坑；跨任意 node/PATH 目录探测）
  let qoderBin = null;
  let qoderScript = null;
  for (const d of binDirs) {
    const s = path.join(d, 'node_modules', '@qoder-ai', 'qodercli', 'bundle', 'qodercli.js');
    if (fs.existsSync(s)) {
      qoderScript = s;
      qoderBin = s;
      break;
    }
  }
  if (!qoderBin) {
    const qoderCmdName = process.platform === 'win32' ? 'qodercli.cmd' : 'qodercli';
    const qoderFallbacks = [
      ...binDirs.map(d => path.join(d, qoderCmdName)),
      path.join(u, '.local', 'bin', process.platform === 'win32' ? 'qodercli.exe' : 'qodercli'),
    ];
    for (const c of qoderFallbacks) {
      if (fs.existsSync(c)) { qoderBin = c; break; }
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

// ── 流式 JSON（stream-json / codex --json）活动解析器 ──────────────────

const TOOL_LABELS = {
  Read: '读取文件',
  Grep: '检索代码',
  Glob: '查找文件',
  Bash: '执行命令',
  Edit: '编辑代码',
  Write: '写入文件',
  WebSearch: '联网检索',
  WebFetch: '抓取网页',
  mcp__shuttle__shuttle_join: '入席报到',
  mcp__shuttle__shuttle_sync: '同步群聊上下文',
  mcp__shuttle__shuttle_send: '发送回复到房间',
  mcp__shuttle__shuttle_task: '更新任务账本',
  shuttle_join: '入席报到',
  shuttle_sync: '同步群聊上下文',
  shuttle_send: '发送回复到房间',
  shuttle_task: '更新任务账本',
};

export function parseWorkerStreamLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const out = {};
  if (typeof obj.session_id === 'string' && obj.session_id) out.sessionId = obj.session_id;
  if (typeof obj.thread_id === 'string' && obj.thread_id) out.sessionId = obj.thread_id;

  // Qoder CLI / Claude CLI stream-json 格式
  if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
    for (const blk of obj.message.content) {
      if (blk?.type === 'tool_use' && blk.name) {
        const rawName = String(blk.name);
        const shortName = rawName.replace(/^mcp__[^_]+__/, '');
        out.activity = `正在${TOOL_LABELS[rawName] || TOOL_LABELS[shortName] || `调用 ${shortName}`}`;
      } else if (blk?.type === 'thinking') {
        out.activity = '正在深度思考';
      }
    }
  } else if (obj.type === 'result') {
    out.done = true;
    out.isError = Boolean(obj.is_error);
    if (out.isError && typeof obj.result === 'string' && obj.result.trim()) {
      out.errorText = obj.result.trim().slice(0, 240);
    }
    out.activity = out.isError ? '执行异常' : '已完成本轮';
  } else if (obj.type === 'item.started' && obj.item) {
    // Codex CLI --json 格式
    const t = String(obj.item.type || '');
    if (t === 'command_execution') out.activity = '正在执行命令';
    else if (t === 'mcp_tool_call') out.activity = `正在调用 ${obj.item.tool || 'MCP 工具'}`;
    else if (t === 'reasoning') out.activity = '正在推理分析';
  } else if (obj.type === 'error' && obj.message) {
    out.isError = true;
    out.errorText = String(obj.message).slice(0, 240);
  }

  return Object.keys(out).length ? out : null;
}

// ── 运行态查询与生命周期管理 ──────────────────────────────────────────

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
      out.push({
        hostId: item.hostId,
        agentId: item.agentId,
        roomId: item.roomId,
        startedAt: item.startedAt,
        lastActivityAt: item.lastActivityAt,
        activity: item.activity || '正在启动连接',
        resumed: Boolean(item.resumed),
      });
    }
  }
  return out;
}

export function killHeadlessForHost(roomId, hostId, { shuttleHome = null } = {}) {
  const h = String(hostId || '').toLowerCase();
  const key = `${roomId}:${h}`;
  const cur = activeProcs.get(key);
  if (shuttleHome) clearWorkerSession(shuttleHome, roomId, h);
  if (!cur) return false;
  activeProcs.delete(key);
  cur.killed = true;
  try { cur.child.kill(); } catch { /* ignore */ }
  return true;
}

export function triggerHeadlessWake({
  hostId,
  agentId,
  roomId = 'main',
  workspace,
  shuttleHome,
  userHome = os.homedir(),
  mcpScriptPath = DEFAULT_MCP_SCRIPT,
  reasonPrompt = '',
  onUpdate = null,
  onExit = null,
  onError = null,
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
  const existing = activeProcs.get(key);
  if (existing) {
    // 正在跑上一轮时收到新呼叫：登记 1 条合并后的待续唤醒，上一轮一退出立即接棒，绝不漏接队友消息！
    existing.pendingWake = {
      hostId: h,
      agentId: agentId || existing.agentId,
      roomId,
      workspace,
      shuttleHome,
      userHome,
      mcpScriptPath,
      reasonPrompt,
      onUpdate,
      onExit,
      onError,
    };
    return { started: false, alreadyRunning: true, queued: true, hostId: h, roomId };
  }

  const absHome = path.resolve(shuttleHome);
  fs.mkdirSync(absHome, { recursive: true });
  const cwd = (workspace && fs.existsSync(workspace)) ? path.resolve(workspace) : process.cwd();
  const sessions = readWorkerSessions(absHome, roomId);
  const prevSession = sessions[h] || null;
  const fixedAgentId = String(agentId || prevSession?.agentId || `${h}-worker`).trim();
  const resumeSessionId = prevSession?.sessionId || null;

  const prompt = reasonPrompt || [
    `人类在 Shuttle 总控台房间 "${roomId}" 点击「拉起」唤醒了你（固定身份：${fixedAgentId}）。`,
    `请先调用 shuttle_join（room="${roomId}"，host="${h}"，agentId="${fixedAgentId}"）入席报到，再调用 shuttle_sync（room="${roomId}"）查看最新目标、消息与任务。`,
    `如果房间里已有明确提问或目标，请直接处理并用 shuttle_send（room="${roomId}"，kind="info"，to=["human"]）把回答发回房间；如果暂时还没派具体任务，发一句简短的“已入席待命”即可。发完后直接结束本轮退出，不要调用 shuttle_wait！`,
  ].join('');

  // 强绑定 SHUTTLE_AGENT_ID 环境变量，从源头杜绝跳 join 产生 qoder-worker-17652 之类分身
  const env = {
    ...process.env,
    SHUTTLE_HOME: absHome,
    SHUTTLE_HOST: h,
    SHUTTLE_ROOM: roomId,
    SHUTTLE_AGENT_ID: fixedAgentId,
  };

  let child;
  if (h === 'codex') {
    const codexArgs = [
      'exec',
      '--skip-git-repo-check',
      '--approve-for-me',
      '--json',
      '-C',
      cwd,
      prompt,
    ];
    child = spawn(info.binPath, codexArgs, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } else if (h === 'qoder') {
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
            SHUTTLE_AGENT_ID: fixedAgentId,
          },
        },
      },
    }, null, 2) + '\n', 'utf8');
    const qArgs = [
      '--mcp-config', mcpFile,
      '--dangerously-skip-permissions',
      '-o', 'stream-json',
      '-w', cwd,
      ...(resumeSessionId ? ['--resume', resumeSessionId] : []),
      '-p', prompt,
    ];
    if (info.isNodeScript) {
      child = spawn(process.execPath, [info.binPath, ...qArgs], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } else {
      const isCmd = info.binPath.toLowerCase().endsWith('.cmd');
      child = isCmd
        ? spawn('cmd.exe', ['/d', '/s', '/c', info.binPath, ...qArgs], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
        : spawn(info.binPath, qArgs, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    }
  } else {
    const mcpFile = path.join(absHome, 'claudecli-mcp.json');
    fs.writeFileSync(mcpFile, JSON.stringify({
      mcpServers: {
        shuttle: {
          command: process.execPath.replace(/\\/g, '/'),
          args: [path.resolve(mcpScriptPath).replace(/\\/g, '/')],
          env: {
            SHUTTLE_HOME: absHome.replace(/\\/g, '/'),
            SHUTTLE_HOST: 'claude',
            SHUTTLE_ROOM: roomId,
            SHUTTLE_AGENT_ID: fixedAgentId,
          },
        },
      },
    }, null, 2) + '\n', 'utf8');
    const claudeArgs = [
      '--mcp-config', mcpFile,
      '--dangerously-skip-permissions',
      '--output-format', 'stream-json',
      '--verbose',
      ...(resumeSessionId ? ['--resume', resumeSessionId] : []),
      '-p', prompt,
    ];
    const isCmd = info.binPath.toLowerCase().endsWith('.cmd');
    child = isCmd
      ? spawn('cmd.exe', ['/d', '/s', '/c', info.binPath, ...claudeArgs], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      : spawn(info.binPath, claudeArgs, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  }

  const logFile = path.join(absHome, `headless-${h}.log`);
  let logStream = null;
  try { logStream = fs.createWriteStream(logFile, { flags: 'w' }); } catch { logStream = null; }

  const record = {
    child,
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    hostId: h,
    agentId: fixedAgentId,
    roomId,
    resumed: Boolean(resumeSessionId),
    activity: resumeSessionId ? '正在恢复会话上下文' : '正在启动并接入房间',
    capturedSessionId: resumeSessionId,
    streamError: null,
    stderrTail: '',
    killed: false,
  };
  activeProcs.set(key, record);

  let notifyTimer = null;
  const triggerUpdate = () => {
    if (!onUpdate || notifyTimer) return;
    notifyTimer = setTimeout(() => {
      notifyTimer = null;
      try { onUpdate(); } catch { /* ignore */ }
    }, 350);
  };

  let stdoutBuf = '';
  child.stdout?.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    record.lastActivityAt = Date.now();
    try { logStream?.write(text); } catch { /* ignore */ }
    stdoutBuf += text;
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop() || '';
    for (const ln of lines) {
      const parsed = parseWorkerStreamLine(ln);
      if (!parsed) continue;
      if (parsed.sessionId) record.capturedSessionId = parsed.sessionId;
      if (parsed.activity) {
        record.activity = parsed.activity;
        triggerUpdate();
      }
      if (parsed.isError && parsed.errorText) {
        record.streamError = parsed.errorText;
      }
    }
  });

  child.stderr?.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    record.lastActivityAt = Date.now();
    try { logStream?.write(text); } catch { /* ignore */ }
    record.stderrTail = (record.stderrTail + text).slice(-600);
  });

  // 空闲活动看门狗：只要 stdout/stderr 还在持续吐出工具进度就永不误杀；仅在真正卡死 5 分钟无输出或超 30 分钟硬顶才回收
  const watchdog = setInterval(() => {
    if (activeProcs.get(key) !== record) {
      clearInterval(watchdog);
      return;
    }
    const idleMs = Date.now() - record.lastActivityAt;
    const totalMs = Date.now() - record.startedAt;
    if (idleMs > IDLE_WATCHDOG_MS || totalMs > HARD_CAP_MS) {
      record.streamError = idleMs > IDLE_WATCHDOG_MS
        ? '连续 5 分钟无任何输出，已自动回收卡死进程'
        : '运行超过 30 分钟上限，已自动回收';
      record.killed = true;
      activeProcs.delete(key);
      clearInterval(watchdog);
      try { child.kill(); } catch { /* ignore */ }
    }
  }, 15_000);
  watchdog.unref?.();

  const finalize = (code, errObj = null) => {
    clearInterval(watchdog);
    if (notifyTimer) {
      clearTimeout(notifyTimer);
      notifyTimer = null;
    }
    if (stdoutBuf.trim()) {
      const parsed = parseWorkerStreamLine(stdoutBuf);
      if (parsed?.sessionId) record.capturedSessionId = parsed.sessionId;
      if (parsed?.isError && parsed.errorText) record.streamError = parsed.errorText;
    }
    try { logStream?.end(); } catch { /* ignore */ }
    if (activeProcs.get(key) === record) activeProcs.delete(key);

    const failed = Boolean(errObj) || (typeof code === 'number' && code !== 0) || Boolean(record.streamError);
    const errMsg = errObj?.message || record.streamError || (failed ? (record.stderrTail.trim().split('\n').pop() || `进程异常退出 (code=${code})`).slice(0, 220) : null);

    // 更新房间持久会话账本：成功则记住 sessionId 供下轮续跑；若是 --resume 立刻失败则清除坏会话以便下次重建
    const latestSessions = readWorkerSessions(absHome, roomId);
    if (!failed && record.capturedSessionId) {
      latestSessions[h] = {
        sessionId: record.capturedSessionId,
        agentId: fixedAgentId,
        updatedAt: Date.now(),
        runs: (latestSessions[h]?.runs || 0) + 1,
        lastError: null,
      };
      writeWorkerSessions(absHome, roomId, latestSessions);
    } else if (failed && !record.killed) {
      const dropResume = Boolean(resumeSessionId) && (Date.now() - record.startedAt < 15_000);
      latestSessions[h] = {
        ...(latestSessions[h] || {}),
        sessionId: dropResume ? null : (record.capturedSessionId || latestSessions[h]?.sessionId || null),
        agentId: fixedAgentId,
        updatedAt: Date.now(),
        lastError: errMsg,
      };
      writeWorkerSessions(absHome, roomId, latestSessions);
      try { onError?.({ hostId: h, agentId: fixedAgentId, roomId, error: errMsg }); } catch { /* ignore */ }
    }
    try { onExit?.({ hostId: h, agentId: fixedAgentId, roomId, code, failed, error: errMsg }); } catch { /* ignore */ }
    if (record.pendingWake && !record.killed) {
      const nextWake = record.pendingWake;
      record.pendingWake = null;
      setTimeout(() => {
        try { triggerHeadlessWake(nextWake); } catch { /* ignore */ }
      }, 250);
    }
  };

  child.once('exit', (code) => finalize(code));
  child.once('error', (err) => finalize(1, err));

  return {
    started: true,
    hostId: h,
    agentId: fixedAgentId,
    roomId,
    resumed: Boolean(resumeSessionId),
    pid: child.pid || null,
  };
}
