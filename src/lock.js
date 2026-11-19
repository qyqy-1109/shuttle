import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

export class LockTimeoutError extends Error {
  constructor(lockPath) {
    super(`lock timeout: ${lockPath}`);
    this.name = 'LockTimeoutError';
    this.lockPath = lockPath;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withLock(lockPath, fn, { staleMs = 10_000, waitMs = 5_000, retryMs = 20 } = {}) {
  const token = randomUUID();
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, JSON.stringify({ token, pid: process.pid, ts: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (e) {
      // Windows 下锁文件被他进程持有或处于 delete-pending 时返回 EPERM/EBUSY 而非 EEXIST
      if (e.code !== 'EEXIST' && e.code !== 'EPERM' && e.code !== 'EBUSY') throw e;
      let st;
      try {
        st = fs.statSync(lockPath);
      } catch {
        continue;
      }
      if (Date.now() - st.mtimeMs > staleMs) {
        // stat→unlink 之间锁可能被别人抢先重建；staleMs 远大于正常持锁时间，窗口可忽略
        try { fs.unlinkSync(lockPath); } catch { /* 已被别人清掉 */ }
        continue;
      }
      if (Date.now() > deadline) throw new LockTimeoutError(lockPath);
      sleepSync(retryMs);
    }
  }
  try {
    return fn();
  } finally {
    try {
      const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (cur.token === token) fs.unlinkSync(lockPath);
    } catch { /* 锁已失效或被偷，不动 */ }
  }
}