import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (e) {
      lastErr = e;
      if (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES') {
        sleepSync(15 * (i + 1));
        continue;
      }
      break;
    }
  }
  try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  throw lastErr;
}

export function readJsonSafe(filePath) {
  for (let i = 0; i < 5; i++) {
    try {
      if (!fs.existsSync(filePath)) return null;
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
      if (i < 4 && (e.code === 'EPERM' || e.code === 'EBUSY' || e instanceof SyntaxError)) {
        sleepSync(12 * (i + 1));
        continue;
      }
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }
  return null;
}

/**
 * 跨平台强杀子进程及其整个进程树，防止 Windows 下孙进程残留锁死 Git Worktree 文件句柄。
 */
export function killProcessTree(child) {
  if (!child) return;
  const pid = Number(child.pid);
  if (process.platform === 'win32' && pid > 0) {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref?.();
    } catch { /* fallback below */ }
  } else if (pid > 0) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* fallback below */ }
  }
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
}
