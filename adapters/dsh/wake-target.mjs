// 唤醒目标绑定的守卫：会话 → 工作区反查 + 同树判断。
//
// 为什么单独一个文件（2026-12-01 事故）：
// 唤醒自绑定靠 `DSH_SESSION_ID`——它跟着 shell 环境走，不跟着 cwd 走。谁的回合里跑一次
// `bus.mjs`，唤醒目标就绑到谁那个会话。于是「在 yu-migration-pack 工作区的会话里干 shuttle 的活」
// 会把 shuttle 的唤醒目标绑到那个会话上：通道消息一直去叫醒另一个工作区的我，
// 本工作区的会话从头到尾不醒（wake-log 两次 wake 的 sessionId 都是那个外来会话）。
// 绑错不是提醒级别的事：被叫醒的一方 cwd 是别的树，它照着这条通道的消息去改文件，改的就是错的仓库。
//
// 所以绑之前先问一句「这个会话属于哪个工作区」。答案不用猜，DSH 自己有一张表：
//   <DSH_HOME>/storages/workspace.json → tables.workspaces.<id> = { path, sessionIds }
// 读不到、格式变了、会话还没登记 → 返回 null（未知）。未知**不拦**：
// 宁可漏拦一次，也不要因为反查失败把唤醒彻底关掉——那是更坏的静默失败。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function dshHome(env = process.env) {
  return env.SHUTTLE_DSH_HOME || env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

export function workspaceOfSession(sessionId, { home = dshHome() } = {}) {
  if (!sessionId) return null;
  let registry;
  try {
    registry = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'));
  } catch {
    return null;
  }
  const table = registry && registry.tables && registry.tables.workspaces;
  if (!table || typeof table !== 'object') return null;
  for (const ws of Object.values(table)) {
    if (!ws || typeof ws.path !== 'string' || !Array.isArray(ws.sessionIds)) continue;
    if (ws.sessionIds.includes(sessionId)) return ws.path;
  }
  return null;
}

// 同一棵树：相等，或一个是另一个的祖先。子目录里开会话（repo/sub）不该被拦。
// Windows 路径大小写不敏感，按平台归一。
export function sameTree(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const norm = (p) => {
    const abs = path.resolve(p).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  };
  const x = norm(a);
  const y = norm(b);
  if (x === y) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  return x.startsWith(y + sep) || y.startsWith(x + sep);
}

// 纯判断，不做 IO 副作用：调用方拿 reason 决定要不要出声。
export function decideBinding({ sessionId, repoRoot, home, allowForeign = false } = {}) {
  if (!sessionId) return { bind: false, workspace: null, reason: 'no-session' };
  const workspace = workspaceOfSession(sessionId, { home });
  if (!workspace) return { bind: true, workspace: null, reason: 'workspace-unknown' };
  if (sameTree(workspace, repoRoot)) return { bind: true, workspace, reason: 'in-workspace' };
  if (allowForeign) return { bind: true, workspace, reason: 'foreign-allowed' };
  return { bind: false, workspace, reason: 'foreign-workspace' };
}
