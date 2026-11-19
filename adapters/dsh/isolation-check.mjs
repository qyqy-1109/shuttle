#!/usr/bin/env node
// P1 第 4 项验收（git 隔离无互踩）的读数脚本。只报测量，不下结论。
//
// 验四件事：
//   1) 共享根没被 worktree 分叉：从 worktree 解析出的根 == 主工作树的根，
//      且两边读到的通道文件字节哈希一致（naive 根那条路指向一个不存在的目录，如实标出）
//   2) worktree 里没有另长出 bus/（没有第二条空通道）
//   3) 同一路径的文件在两个树里互不影响（给 --path 就逐个比字节哈希）
//   4) 索引独立：这一步要 git 出场，由调用方在 pwsh 里跑 git status，脚本只把
//      该跑的 commands 打出来（DSH 沙箱禁子进程管道，这里不 fork git）
//
// 用法：
//   node adapters/dsh/isolation-check.mjs [--path <repo相对路径>]... [--channel shuttle-p1]
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolveRoot, naiveRoot, mainWorktreeRoot } from './root.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 ? argv[i + 1] : fallback;
};
const paths = [];
for (let i = 0; i < argv.length; i++) if (argv[i] === '--path') paths.push(argv[i + 1]);
const channel = opt('channel', 'shuttle-p1');

const sha = (buf) => 'sha256:' + createHash('sha256').update(buf).digest('hex');
const fileInfo = (p) => {
  if (!fs.existsSync(p)) return { exists: false };
  const buf = fs.readFileSync(p);
  return { exists: true, bytes: buf.length, sha256: sha(buf) };
};

const main = mainWorktreeRoot(here);
const naive = naiveRoot(here);
const resolved = resolveRoot(here);
const worktree = path.resolve(here, '..', '..');

const chanIn = (root) => {
  const f = path.join(root, 'channels', channel + '.jsonl');
  if (!fs.existsSync(f)) return { file: f, exists: false };
  const buf = fs.readFileSync(f);
  const lines = buf.toString('utf8').split('\n').filter(Boolean);
  const last = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
  return { file: f, exists: true, lines: lines.length, lastSeq: last?.seq ?? null, sha256: sha(buf) };
};

const c1 = chanIn(resolved);
const c2 = chanIn(path.join(main, 'bus'));

const filePairs = paths.map(rel => {
  const a = fileInfo(path.join(worktree, rel));
  const b = fileInfo(path.join(main, rel));
  return {
    rel,
    worktree: a,
    main: b,
    identical: a.exists && b.exists && a.sha256 === b.sha256,
  };
});

const checks = {
  isLinkedWorktree: main !== worktree,
  resolvedIsMainBus: resolved === path.join(main, 'bus'),
  naiveRootMissing: !fs.existsSync(naive),
  noForkedBusInWorktree: !fs.existsSync(path.join(worktree, 'bus')),
  sameChannelBytes: c1.exists && c2.exists && c1.sha256 === c2.sha256,
  filePairsDisjoint: filePairs.length === 0 || filePairs.every(p => !p.identical),
};
const ok = Object.values(checks).every(Boolean);

process.stdout.write(JSON.stringify({
  here,
  worktree,
  mainWorktree: main,
  resolvedRoot: resolved,
  naiveRoot: naive,
  naiveRootExists: fs.existsSync(naive),
  channel: { name: channel, fromWorktree: c1, fromMain: c2 },
  filePairs,
  checks,
  ok,
  gitCommandsForIndexIsolation: [
    `git -C "${worktree}" status --porcelain`,
    `git -C "${main}" status --porcelain`,
  ],
}, null, 2) + '\n');
process.exit(ok ? 0 : 1);
