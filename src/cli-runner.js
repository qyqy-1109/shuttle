import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ValidationError } from './errors.js';

export const SUPPORTED_PEER_HOSTS = ['codex', 'claude', 'qoder'];

export const HOST_LABELS = {
  codex: 'Codex',
  claude: 'Claude',
  qoder: 'Qoder',
  dsh: 'DSH',
  antigravity: 'Antigravity',
};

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

  // 2. Claude Code CLI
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

  // 3. Qoder CLI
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

const TOOL_LABELS = {
  Read: '读取文件',
  Grep: '检索代码',
  Glob: '查找文件',
  Bash: '执行命令',
  Edit: '编辑代码',
  Write: '写入文件',
  WebSearch: '联网检索',
  WebFetch: '抓取网页',
};

function summarizeToolInput(input) {
  if (!input || typeof input !== 'object') return '';
  const cand = input.file_path || input.path || input.command || input.pattern || input.query || input.url;
  if (!cand) return '';
  const s = String(cand).replace(/\s+/g, ' ').trim();
  return s.length > 64 ? `${s.slice(0, 61)}…` : s;
}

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

  if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
    for (const blk of obj.message.content) {
      if (blk?.type === 'tool_use' && blk.name) {
        const rawName = String(blk.name);
        const shortName = rawName.replace(/^mcp__[^_]+__/, '');
        const label = TOOL_LABELS[rawName] || TOOL_LABELS[shortName] || `调用 ${shortName}`;
        const argHint = summarizeToolInput(blk.input);
        out.activity = `正在${label}`;
        out.logLevel = 'tool';
        out.logText = argHint ? `${label} · ${argHint}` : label;
      } else if (blk?.type === 'thinking') {
        out.activity = '正在深度思考';
        out.logLevel = 'think';
        out.logText = '正在深度思考…';
      } else if (blk?.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
        out.logLevel = 'text';
        out.logText = blk.text.trim().replace(/\s+/g, ' ').slice(0, 140);
      }
    }
  } else if (obj.type === 'result') {
    out.done = true;
    out.isError = Boolean(obj.is_error);
    if (out.isError && typeof obj.result === 'string' && obj.result.trim()) {
      out.errorText = obj.result.trim().slice(0, 240);
    }
    out.activity = out.isError ? '执行异常' : '已完成本轮';
    out.logLevel = out.isError ? 'error' : 'done';
    out.logText = out.isError ? `执行异常：${out.errorText || '未知错误'}` : '已完成本轮执行';
  } else if (obj.type === 'item.started' && obj.item) {
    const t = String(obj.item.type || '');
    if (t === 'command_execution') {
      out.activity = '正在执行命令';
      const cmd = String(obj.item.command || '').replace(/\s+/g, ' ').trim();
      out.logLevel = 'tool';
      out.logText = cmd ? `执行命令 · ${cmd.slice(0, 80)}` : '正在执行命令';
    } else if (t === 'mcp_tool_call') {
      out.activity = `正在调用 ${obj.item.tool || '工具'}`;
      out.logLevel = 'tool';
      out.logText = out.activity;
    } else if (t === 'reasoning') {
      out.activity = '正在推理分析';
      out.logLevel = 'think';
      out.logText = '正在推理分析…';
    }
  } else if (obj.type === 'error' && obj.message) {
    out.isError = true;
    out.errorText = String(obj.message).slice(0, 240);
    out.logLevel = 'error';
    out.logText = `错误：${out.errorText}`;
  }

  return Object.keys(out).length ? out : null;
}

export function extractTextFromStreamJsonLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (obj.type === 'result' && typeof obj.result === 'string' && obj.result.trim()) {
    return { kind: 'final', text: obj.result.trim(), isError: Boolean(obj.is_error) };
  }
  if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
    const chunks = [];
    for (const blk of obj.message.content) {
      if (blk?.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
        chunks.push(blk.text.trim());
      }
    }
    if (chunks.length) return { kind: 'chunk', text: chunks.join('\n') };
  }
  if (obj.type === 'item.completed' && obj.item) {
    const it = obj.item;
    if ((it.type === 'agent_message' || it.type === 'message') && typeof it.text === 'string' && it.text.trim()) {
      return { kind: 'chunk', text: it.text.trim() };
    }
    if (Array.isArray(it.content)) {
      const t = it.content.filter(c => typeof c?.text === 'string').map(c => c.text.trim()).filter(Boolean).join('\n');
      if (t) return { kind: 'chunk', text: t };
    }
  }
  return null;
}

export function runDirectPeerCli({
  hostId,
  prompt,
  cwd,
  userHome = os.homedir(),
  timeoutMs = 240_000,
  onActivity = null,
} = {}) {
  const h = String(hostId || '').toLowerCase();
  if (!SUPPORTED_PEER_HOSTS.includes(h)) {
    return Promise.reject(new ValidationError(`不支持直调的外援宿主 "${hostId}"（当前支持 codex / claude / qoder）`));
  }
  const runners = detectHeadlessRunners({ userHome });
  const info = runners[h];
  if (!info?.available || !info.binPath) {
    return Promise.reject(new ValidationError(`本机未检测到 ${HOST_LABELS[h] || h} 命令行可执行文件`));
  }

  const workDir = (cwd && fs.existsSync(cwd)) ? path.resolve(cwd) : process.cwd();
  const startedAt = Date.now();

  return new Promise((resolve) => {
    let child;
    const env = { ...process.env };

    if (h === 'codex') {
      const codexArgs = ['exec', '--skip-git-repo-check', '--approve-for-me', '--json', '-C', workDir, prompt];
      child = spawn(info.binPath, codexArgs, { cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } else if (h === 'qoder') {
      const qArgs = ['--dangerously-skip-permissions', '-o', 'stream-json', '-w', workDir, '-p', prompt];
      if (info.isNodeScript) {
        child = spawn(process.execPath, [info.binPath, ...qArgs], { cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      } else {
        const isCmd = info.binPath.toLowerCase().endsWith('.cmd');
        child = isCmd
          ? spawn('cmd.exe', ['/d', '/s', '/c', info.binPath, ...qArgs], { cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
          : spawn(info.binPath, qArgs, { cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      }
    } else {
      const claudeArgs = ['--dangerously-skip-permissions', '--output-format', 'stream-json', '--verbose', '-p', prompt];
      const isCmd = info.binPath.toLowerCase().endsWith('.cmd');
      child = isCmd
        ? spawn('cmd.exe', ['/d', '/s', '/c', info.binPath, ...claudeArgs], { cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
        : spawn(info.binPath, claudeArgs, { cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    }

    let stdoutBuf = '';
    let finalResultText = '';
    const textChunks = [];
    const plainLines = [];
    let streamErr = '';
    let stderrTail = '';
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
    }, Math.max(10_000, Number(timeoutMs) || 240_000));
    timer.unref?.();

    const handleLine = (ln) => {
      const trimmed = String(ln || '').trim();
      if (!trimmed) return;
      if (!trimmed.startsWith('{')) {
        plainLines.push(trimmed);
        return;
      }
      const parsed = parseWorkerStreamLine(trimmed);
      if (parsed?.activity && onActivity) {
        try { onActivity(parsed.logText || parsed.activity); } catch { /* ignore */ }
      }
      if (parsed?.isError && parsed.errorText) {
        streamErr = parsed.errorText;
      }
      const ext = extractTextFromStreamJsonLine(trimmed);
      if (ext) {
        if (ext.kind === 'final') finalResultText = ext.text;
        else if (ext.text) textChunks.push(ext.text);
      }
    };

    child.stdout?.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() || '';
      for (const ln of lines) handleLine(ln);
    });

    child.stderr?.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-800);
    });

    const finish = (code, errObj = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (stdoutBuf.trim()) handleLine(stdoutBuf);

      const durationMs = Date.now() - startedAt;
      const answer = (finalResultText || textChunks.join('\n\n') || plainLines.join('\n')).trim();
      const ok = !timedOut && !errObj && !streamErr && (code === 0 || Boolean(answer));
      const error = timedOut
        ? `执行超时（>${Math.round(timeoutMs / 1000)}s）`
        : (errObj?.message || streamErr || (!ok ? (stderrTail.trim().split('\n').pop() || `进程退出 code=${code}`) : null));

      resolve({
        ok,
        hostId: h,
        durationMs,
        text: answer,
        error,
      });
    };

    child.once('exit', (code) => finish(code));
    child.once('error', (err) => finish(1, err));
  });
}
