// 共享根解析：一处定义，bus.mjs 与 isolation-check.mjs 共用。
//
// 为什么需要这个文件（踩出来的，不是想出来的）：
// worktree 里 `here/../..` 指向 `.wt/<agent>`，而 `bus/` 是 gitignore 的、只存在于主工作树。
// 于是默认根会静默解析到 `.wt/<agent>/bus` —— 一个不存在的空目录。第一次发消息就在那儿
// 建出一条全新的空通道，seq 从 1 重新开始，两端审计当场分叉，而且**不报错**。
//
// 为什么不用 `git rev-parse --git-common-dir`：DSH 沙箱禁止子进程管道，
// execFileSync/exec 在宿主内直接 EPERM。所以纯 fs 反推：
//   普通仓库  → `.git` 是目录，主工作树就是它的父目录
//   linked worktree → `.git` 是文件，内容 `gitdir: …/.git/worktrees/<name>`，
//                     砍掉 `/.git/worktrees/…` 就是主工作树
import fs from 'node:fs';
import path from 'node:path';

export function naiveRoot(here) {
  return path.resolve(here, '..', '..', 'bus');
}

export function mainWorktreeRoot(here) {
  let dir = path.resolve(here);
  for (let i = 0; i < 16; i++) {
    const dotgit = path.join(dir, '.git');
    if (fs.existsSync(dotgit)) {
      if (fs.statSync(dotgit).isDirectory()) return dir;
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, 'utf8'));
      if (m) {
        const gitdir = path.resolve(dir, m[1].trim()).replace(/\\/g, '/');
        const cut = gitdir.indexOf('/.git/worktrees/');
        if (cut >= 0) return gitdir.slice(0, cut);
      }
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(here, '..', '..');
}

export function resolveRoot(here, env = process.env) {
  if (env.SHUTTLE_ROOT) return path.resolve(env.SHUTTLE_ROOT);
  return path.join(mainWorktreeRoot(here), 'bus');
}
