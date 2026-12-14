import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { ValidationError } from './errors.js';
import { killProcessTree, readJsonSafe, writeJsonAtomic } from './runtime-utils.js';

export const DEFAULT_VERIFY_TIMEOUT_MS = 60_000;
const MAX_SYNC_UNTRACKED_BYTES = 5 * 1024 * 1024;
const MAX_ENV_COPY_BYTES = 64 * 1024;

export function runGitSafe(cwd, args, { maxBuffer = 4 * 1024 * 1024, timeout = 8000 } = {}) {
  try {
    return {
      ok: true,
      stdout: execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
        cwd,
        encoding: 'utf8',
        timeout,
        maxBuffer,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    };
  } catch (e) {
    return {
      ok: false,
      stdout: typeof e?.stdout === 'string' ? e.stdout : '',
      stderr: typeof e?.stderr === 'string' ? e.stderr : (e?.message || ''),
    };
  }
}

function normRelPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function sha256File(absPath) {
  try {
    if (!fs.existsSync(absPath)) return null;
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size > MAX_SYNC_UNTRACKED_BYTES) return null;
    return createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
  } catch {
    return null;
  }
}

function worktreeMetaPath(worktreeDir) {
  const res = runGitSafe(path.resolve(worktreeDir), ['rev-parse', '--git-dir']);
  if (!res.ok || !res.stdout.trim()) return null;
  const gitDir = path.resolve(worktreeDir, res.stdout.trim());
  return path.join(gitDir, 'shuttle-baseline.json');
}

export function readWorktreeBaseline(worktreeDir) {
  try {
    const metaPath = worktreeMetaPath(worktreeDir);
    if (!metaPath) return null;
    return readJsonSafe(metaPath);
  } catch {
    return null;
  }
}

export function snapshotWorktreeCheckpoint(worktreeDir, label = 'shuttle:step') {
  const wt = path.resolve(worktreeDir);
  if (!fs.existsSync(wt)) return null;
  const nm = path.join(wt, 'node_modules');
  let hadJunction = false;
  let junctionTarget = null;
  try {
    const st = fs.lstatSync(nm);
    if (st.isSymbolicLink()) {
      hadJunction = true;
      junctionTarget = fs.readlinkSync(nm);
      fs.unlinkSync(nm);
    }
  } catch { /* ignore */ }

  try {
    const st = runGitSafe(wt, ['status', '--porcelain=v1', '-uall']);
    if (st.ok && st.stdout.trim()) {
      runGitSafe(wt, ['add', '-A'], { timeout: 15_000 });
      runGitSafe(wt, [
        '-c', 'user.name=Shuttle',
        '-c', 'user.email=shuttle@local',
        'commit', '--no-verify', '-m', label,
      ], { timeout: 15_000 });
    }
    const head = runGitSafe(wt, ['rev-parse', 'HEAD']);
    return head.ok ? head.stdout.trim() : null;
  } finally {
    if (hadJunction && junctionTarget && !fs.existsSync(nm)) {
      try { fs.symlinkSync(junctionTarget, nm, 'junction'); } catch { /* ignore */ }
    }
  }
}

export function matchesAnyScopePath(filePath, scopePaths) {
  if (!Array.isArray(scopePaths) || !scopePaths.length) return true;
  const f = normRelPath(filePath).toLowerCase();
  return scopePaths.some(raw => {
    const s = normRelPath(raw).toLowerCase();
    if (!s) return false;
    return f === s || f.startsWith(`${s}/`) || s.startsWith(`${f}/`);
  });
}

export function checkScopeViolations(files = [], scopePaths = []) {
  if (!Array.isArray(scopePaths) || !scopePaths.length) return [];
  const cleanScope = scopePaths.map(normRelPath).filter(Boolean);
  if (!cleanScope.length) return [];
  const violations = [];
  for (const f of files) {
    const p = typeof f === 'string' ? normRelPath(f) : normRelPath(f?.path);
    if (!p || p === 'node_modules' || p.startsWith('node_modules/') || p.startsWith('.git/')) continue;
    if (!matchesAnyScopePath(p, cleanScope)) {
      violations.push(p);
    }
  }
  return [...new Set(violations)];
}

export function getWorkspaceGitDiff({ workspace, paths = [], baseRef = null, maxDiffBytes = 120_000 } = {}) {
  if (!workspace || typeof workspace !== 'string' || !fs.existsSync(workspace)) {
    return { isGitRepo: false, error: '当前房间未关联有效的本地项目路径', branch: '', files: [], diff: '', truncated: false };
  }
  const cwd = path.resolve(workspace);
  const top = runGitSafe(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !top.stdout.trim()) {
    return { isGitRepo: false, error: '当前工作区不是 Git 仓库，无法生成 Diff', branch: '', files: [], diff: '', truncated: false };
  }
  const repoRoot = path.resolve(top.stdout.trim());
  const branchRes = runGitSafe(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = branchRes.ok ? branchRes.stdout.trim() : 'HEAD';

  const cleanScopePaths = (Array.isArray(paths) ? paths : [])
    .map(normRelPath)
    .filter(Boolean);

  const hasHead = runGitSafe(repoRoot, ['rev-parse', '--verify', 'HEAD']).ok;
  const effectiveBase = baseRef && runGitSafe(repoRoot, ['rev-parse', '--verify', baseRef]).ok
    ? baseRef
    : (hasHead ? 'HEAD' : null);

  const numstatArgs = effectiveBase ? ['diff', '--numstat', effectiveBase] : ['diff', '--numstat'];
  const numstatRes = runGitSafe(repoRoot, numstatArgs);
  const statsByPath = new Map();
  if (numstatRes.ok) {
    for (const ln of numstatRes.stdout.split(/\r?\n/)) {
      const parts = ln.split('\t');
      if (parts.length < 3) continue;
      const add = parts[0] === '-' ? null : Number(parts[0]) || 0;
      const del = parts[1] === '-' ? null : Number(parts[1]) || 0;
      const fp = normRelPath(parts.slice(2).join('\t'));
      statsByPath.set(fp, { additions: add, deletions: del });
    }
  }

  const fileMap = new Map();
  if (effectiveBase && effectiveBase !== 'HEAD') {
    const nsRes = runGitSafe(repoRoot, ['diff', '--name-status', effectiveBase]);
    if (nsRes.ok) {
      for (const ln of nsRes.stdout.split(/\r?\n/).filter(Boolean)) {
        const parts = ln.split('\t');
        if (parts.length < 2) continue;
        const code = parts[0].trim() || 'M';
        const fp = normRelPath(parts[parts.length - 1]);
        if (!fp || fp === 'node_modules' || fp.startsWith('node_modules/')) continue;
        const st = statsByPath.get(fp) || { additions: 0, deletions: 0 };
        fileMap.set(fp, {
          path: fp,
          code,
          untracked: false,
          additions: st.additions,
          deletions: st.deletions,
        });
      }
    }
  }

  const statusRes = runGitSafe(repoRoot, ['status', '--porcelain=v1', '-uall']);
  const rawLines = statusRes.ok ? statusRes.stdout.split(/\r?\n/).filter(Boolean) : [];
  for (const ln of rawLines) {
    if (ln.length < 4) continue;
    const code = ln.slice(0, 2);
    let fp = ln.slice(3).trim();
    if (fp.includes(' -> ')) fp = fp.split(' -> ').pop().trim();
    if (fp.startsWith('"') && fp.endsWith('"')) fp = fp.slice(1, -1);
    fp = normRelPath(fp);
    if (!fp || fp === 'node_modules' || fp.startsWith('node_modules/')) continue;
    const isUntracked = code === '??';
    if (effectiveBase && effectiveBase !== 'HEAD' && !isUntracked) continue;
    if (!fileMap.has(fp)) {
      const st = statsByPath.get(fp) || { additions: 0, deletions: 0 };
      fileMap.set(fp, {
        path: fp,
        code: code.trim() || 'M',
        untracked: isUntracked,
        additions: st.additions,
        deletions: st.deletions,
      });
    }
  }

  const allFiles = [...fileMap.values()];
  const files = cleanScopePaths.length
    ? allFiles.filter(f => matchesAnyScopePath(f.path, cleanScopePaths))
    : allFiles;

  const diffArgs = effectiveBase ? ['diff', effectiveBase, '--no-color'] : ['diff', '--no-color'];
  const trackedInScope = files.filter(f => !f.untracked).map(f => f.path);
  let diffText = '';
  if (trackedInScope.length || !cleanScopePaths.length) {
    const argsWithPaths = cleanScopePaths.length
      ? [...diffArgs, '--', ...trackedInScope]
      : diffArgs;
    if (!cleanScopePaths.length || trackedInScope.length) {
      const dRes = runGitSafe(repoRoot, argsWithPaths, { maxBuffer: 4 * 1024 * 1024 });
      if (dRes.ok) diffText = dRes.stdout || '';
    }
  }

  const untrackedFiles = files.filter(f => f.untracked).slice(0, 8);
  for (const uf of untrackedFiles) {
    if (diffText.length >= maxDiffBytes) break;
    try {
      const abs = path.join(repoRoot, uf.path);
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > 32 * 1024) continue;
      const buf = fs.readFileSync(abs);
      if (buf.includes(0)) continue;
      const contentLines = buf.toString('utf8').replace(/\r\n/g, '\n').split('\n');
      uf.additions = contentLines.length;
      const preview = [
        `diff --git a/${uf.path} b/${uf.path}`,
        'new file mode 100644',
        '--- /dev/null',
        `+++ b/${uf.path}`,
        `@@ -0,0 +1,${contentLines.length} @@`,
        ...contentLines.slice(0, 120).map(l => `+${l}`),
        ...(contentLines.length > 120 ? [`+... (已截断，共 ${contentLines.length} 行)`] : []),
        '',
      ].join('\n');
      diffText += (diffText && !diffText.endsWith('\n') ? '\n' : '') + preview;
    } catch { /* ignore */ }
  }

  let truncated = false;
  if (diffText.length > maxDiffBytes) {
    diffText = diffText.slice(0, maxDiffBytes) + '\n... (Diff 过长已截断，可在本地编辑器查看完整改动)';
    truncated = true;
  }

  const totalAdditions = files.reduce((s, f) => s + (Number(f.additions) || 0), 0);
  const totalDeletions = files.reduce((s, f) => s + (Number(f.deletions) || 0), 0);

  return {
    isGitRepo: true,
    repoRoot: repoRoot.replace(/\\/g, '/'),
    branch,
    files,
    totalFilesInRepo: allFiles.length,
    totalAdditions,
    totalDeletions,
    diff: diffText,
    truncated,
  };
}

function unlinkNodeModulesJunction(worktreeDir) {
  const nm = path.join(worktreeDir, 'node_modules');
  try {
    const st = fs.lstatSync(nm);
    if (st.isSymbolicLink()) {
      fs.unlinkSync(nm);
    }
  } catch { /* ignore */ }
}

export function createIsolatedWorktree({ repoRoot, worktreeDir, syncDirty = true } = {}) {
  const root = path.resolve(repoRoot);
  const wt = path.resolve(worktreeDir);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  if (fs.existsSync(wt)) {
    removeIsolatedWorktree({ repoRoot: root, worktreeDir: wt });
  }
  const addRes = runGitSafe(root, ['worktree', 'add', '--detach', wt, 'HEAD'], { timeout: 15_000 });
  if (!addRes.ok) {
    throw new ValidationError(`创建 Git Worktree 失败（请确认仓库至少有 1 次初始 commit）：${addRes.stderr.trim() || 'git worktree add failed'}`);
  }

  const dirtyHashes = {};
  if (syncDirty) {
    const st = runGitSafe(root, ['status', '--porcelain=v1', '-uall']);
    if (st.ok && st.stdout.trim()) {
      for (const ln of st.stdout.split(/\r?\n/).filter(Boolean)) {
        if (ln.length < 4) continue;
        const code = ln.slice(0, 2);
        let rel = ln.slice(3).trim();
        if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim();
        if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1);
        rel = normRelPath(rel);
        if (!rel || rel === 'node_modules' || rel.startsWith('node_modules/') || rel.startsWith('.git/')) continue;
        const srcFile = path.join(root, rel);
        const dstFile = path.join(wt, rel);
        try {
          if (code.includes('D') && !fs.existsSync(srcFile)) {
            fs.rmSync(dstFile, { force: true });
            dirtyHashes[rel] = '__DELETED__';
          } else if (fs.existsSync(srcFile)) {
            const stat = fs.statSync(srcFile);
            if (!stat.isFile()) continue;
            if (code === '??' && stat.size > MAX_SYNC_UNTRACKED_BYTES) continue;
            fs.mkdirSync(path.dirname(dstFile), { recursive: true });
            fs.copyFileSync(srcFile, dstFile);
            const h = sha256File(srcFile);
            if (h) dirtyHashes[rel] = h;
          }
        } catch { /* ignore */ }
      }
    }
  }

  // 在隔离沙箱内打一个本地基线快照 commit（不污染主仓任何分支），
  // 从而严格区分「开工前已有脏改动」与「AI 在沙箱中真正做出的新增改动」。
  const baselineSha = snapshotWorktreeCheckpoint(wt, 'shuttle:baseline')
    || (runGitSafe(wt, ['rev-parse', 'HEAD']).stdout || '').trim()
    || 'HEAD';

  const metaPath = worktreeMetaPath(wt);
  if (metaPath) {
    try {
      writeJsonAtomic(metaPath, {
        baselineSha,
        dirtyHashes,
        createdAt: Date.now(),
      });
    } catch { /* ignore */ }
  }

  // 复制根目录常见的轻量 .env*（被 gitignore 忽略但测试命令可能依赖），放在基线之后不入 git
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!/^\.env(\.|$)/i.test(entry.name)) continue;
      const srcEnv = path.join(root, entry.name);
      const dstEnv = path.join(wt, entry.name);
      if (fs.existsSync(dstEnv)) continue;
      const st = fs.statSync(srcEnv);
      if (st.size <= MAX_ENV_COPY_BYTES) {
        fs.copyFileSync(srcEnv, dstEnv);
      }
    }
  } catch { /* ignore */ }

  const srcNm = path.join(root, 'node_modules');
  const dstNm = path.join(wt, 'node_modules');
  if (fs.existsSync(srcNm) && !fs.existsSync(dstNm)) {
    try {
      fs.symlinkSync(srcNm, dstNm, 'junction');
    } catch { /* ignore */ }
  }
  return wt;
}

/**
 * 基于已有的 Git 提交 ref（如波次基线 waveBaseSha）派生一个轻量短命子 Worktree，
 * 供同波次并行写码的子 Agent 各自物理隔离执行，互不干扰。
 */
export function createWorktreeFromRef({
  repoRoot,
  ref = 'HEAD',
  worktreeDir,
  envSourceRoot = null,
} = {}) {
  const root = path.resolve(repoRoot);
  const wt = path.resolve(worktreeDir);
  const envRoot = envSourceRoot ? path.resolve(envSourceRoot) : root;
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  if (fs.existsSync(wt)) {
    removeIsolatedWorktree({ repoRoot: root, worktreeDir: wt });
  }
  const addRes = runGitSafe(root, ['worktree', 'add', '--detach', wt, ref], { timeout: 15_000 });
  if (!addRes.ok) {
    throw new ValidationError(`创建子 Agent 隔离 Worktree 失败：${addRes.stderr.trim() || 'git worktree add failed'}`);
  }

  const baselineSha = (runGitSafe(wt, ['rev-parse', 'HEAD']).stdout || '').trim() || ref;
  const metaPath = worktreeMetaPath(wt);
  if (metaPath) {
    try {
      writeJsonAtomic(metaPath, { baselineSha, dirtyHashes: {}, createdAt: Date.now() });
    } catch { /* ignore */ }
  }

  // 复制轻量 .env*（被 gitignore 忽略）并软链共享 node_modules
  try {
    for (const entry of fs.readdirSync(envRoot, { withFileTypes: true })) {
      if (!entry.isFile() || !/^\.env(\.|$)/i.test(entry.name)) continue;
      const srcEnv = path.join(envRoot, entry.name);
      const dstEnv = path.join(wt, entry.name);
      if (fs.existsSync(dstEnv)) continue;
      if (fs.statSync(srcEnv).size <= MAX_ENV_COPY_BYTES) fs.copyFileSync(srcEnv, dstEnv);
    }
  } catch { /* ignore */ }

  const srcNm = path.join(envRoot, 'node_modules');
  const dstNm = path.join(wt, 'node_modules');
  if (fs.existsSync(srcNm) && !fs.existsSync(dstNm)) {
    try { fs.symlinkSync(srcNm, dstNm, 'junction'); } catch { /* ignore */ }
  }
  return { worktreeDir: wt, baselineSha };
}

/**
 * 将子 Agent 在短命子 Worktree 中相对 baseRef 产生的改动，通过 Git 三方 cherry-pick 安全合入共享目标 Worktree。
 * - 无冲突：自动落盘并打检查点 commit，返回 { ok: true, mergedFiles, conflicts: [] }；
 * - 有行级冲突：立即 reset 保持目标沙箱绝对干净（绝不残留冲突标记），返回 { ok: false, conflicts, sourceDiff } 交由上层消冲突。
 */
export function mergeWorktreeIntoTarget({
  targetDir,
  sourceDir,
  baseRef,
  label = 'shuttle:merge-subagent',
} = {}) {
  const target = path.resolve(targetDir);
  const source = path.resolve(sourceDir);
  if (!fs.existsSync(target) || !fs.existsSync(source)) {
    throw new ValidationError('合并源或目标 Worktree 不存在');
  }

  // 先捕获子 Worktree 相对 baseRef 的完整 diff（若发生冲突时供消冲突步骤参考）
  const srcDiffRes = getWorkspaceGitDiff({ workspace: source, baseRef, maxDiffBytes: 80_000 });
  if (!srcDiffRes.files?.length) {
    return { ok: true, mergedFiles: [], conflicts: [], sourceDiff: '' };
  }

  // 将子 Worktree 所有改动（含新增未跟踪文件、删除、重命名）打包为单个隔离 commit
  const srcCommit = snapshotWorktreeCheckpoint(source, label);
  if (!srcCommit || srcCommit === baseRef) {
    return { ok: true, mergedFiles: [], conflicts: [], sourceDiff: srcDiffRes.diff || '' };
  }

  // 合并前确保目标沙箱工作区处于干净检查点
  snapshotWorktreeCheckpoint(target, `${label}:pre-target`);

  // 合并前先临时摘掉 target 的 node_modules junction（防止 git reset/clean 误碰）
  const targetNm = path.join(target, 'node_modules');
  let hadTargetNm = false;
  let targetNmDest = null;
  try {
    if (fs.lstatSync(targetNm).isSymbolicLink()) {
      hadTargetNm = true;
      targetNmDest = fs.readlinkSync(targetNm);
      fs.unlinkSync(targetNm);
    }
  } catch { /* ignore */ }

  try {
    const cp = runGitSafe(target, ['cherry-pick', '--no-commit', srcCommit], { timeout: 15_000 });
    if (cp.ok) {
      snapshotWorktreeCheckpoint(target, label);
      return {
        ok: true,
        mergedFiles: srcDiffRes.files.map(f => f.path),
        conflicts: [],
        sourceDiff: srcDiffRes.diff || '',
      };
    }

    // 读取冲突文件列表并立刻回滚 target 到合并前的干净状态，杜绝残留 <<<<<<< 标记
    const uRes = runGitSafe(target, ['diff', '--name-only', '--diff-filter=U']);
    const conflicts = uRes.ok
      ? uRes.stdout.split(/\r?\n/).map(normRelPath).filter(Boolean)
      : srcDiffRes.files.map(f => f.path);

    runGitSafe(target, ['cherry-pick', '--abort'], { timeout: 8000 });
    runGitSafe(target, ['reset', '--hard', 'HEAD'], { timeout: 8000 });
    runGitSafe(target, ['clean', '-fd'], { timeout: 8000 });

    return {
      ok: false,
      mergedFiles: [],
      conflicts: conflicts.length ? conflicts : srcDiffRes.files.map(f => f.path),
      sourceDiff: srcDiffRes.diff || '',
      error: cp.stderr?.trim() || '并行写码改动存在行级合并冲突',
    };
  } finally {
    if (hadTargetNm && targetNmDest && !fs.existsSync(targetNm)) {
      try { fs.symlinkSync(targetNmDest, targetNm, 'junction'); } catch { /* ignore */ }
    }
  }
}

export function removeIsolatedWorktree({ repoRoot, worktreeDir } = {}) {
  const wt = path.resolve(worktreeDir);
  unlinkNodeModulesJunction(wt);
  if (repoRoot && fs.existsSync(repoRoot)) {
    runGitSafe(path.resolve(repoRoot), ['worktree', 'remove', '--force', wt], { timeout: 10_000 });
    runGitSafe(path.resolve(repoRoot), ['worktree', 'prune'], { timeout: 5_000 });
  }
  try {
    unlinkNodeModulesJunction(wt);
    fs.rmSync(wt, { recursive: true, force: true });
  } catch { /* ignore */ }
}

export function syncWorktreeChangesToMain({ repoRoot, worktreeDir, force = false } = {}) {
  const root = path.resolve(repoRoot);
  const wt = path.resolve(worktreeDir);
  if (!fs.existsSync(wt)) {
    throw new ValidationError('该候选版本的临时 Worktree 目录已不存在，无法自动应用');
  }

  const meta = readWorktreeBaseline(wt);
  const baseRef = meta?.baselineSha && runGitSafe(wt, ['rev-parse', '--verify', meta.baselineSha]).ok
    ? meta.baselineSha
    : 'HEAD';
  const dirtyHashes = meta?.dirtyHashes || {};

  // 汇总沙箱相对基线真正变动的文件：tracked diff (baseline..working-tree) + 新增 untracked 文件
  const changed = new Map(); // rel -> 'A' | 'M' | 'D'
  const nsRes = runGitSafe(wt, ['diff', '--name-status', baseRef]);
  if (!nsRes.ok) {
    throw new ValidationError(`读取候选 Worktree 改动清单失败：${nsRes.stderr}`);
  }
  for (const ln of nsRes.stdout.split(/\r?\n/).filter(Boolean)) {
    const parts = ln.split('\t');
    if (parts.length < 2) continue;
    const rawCode = parts[0].trim();
    if (rawCode.startsWith('R') && parts.length >= 3) {
      const oldRel = normRelPath(parts[1]);
      const newRel = normRelPath(parts[2]);
      if (oldRel) changed.set(oldRel, 'D');
      if (newRel) changed.set(newRel, 'M');
      continue;
    }
    const rel = normRelPath(parts[parts.length - 1]);
    if (!rel) continue;
    changed.set(rel, rawCode.startsWith('D') ? 'D' : 'M');
  }

  const st = runGitSafe(wt, ['status', '--porcelain=v1', '-uall']);
  if (st.ok) {
    for (const ln of st.stdout.split(/\r?\n/).filter(Boolean)) {
      if (ln.length < 4) continue;
      const code = ln.slice(0, 2);
      if (code !== '??') continue;
      let rel = ln.slice(3).trim();
      if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1);
      rel = normRelPath(rel);
      if (!rel) continue;
      changed.set(rel, 'A');
    }
  }

  // 冲突保护：如果 AI 修改的某个文件，在沙箱运行期间你在主工作区里也改过它，先拦截防静默覆盖
  if (!force) {
    const conflicts = [];
    for (const rel of changed.keys()) {
      if (rel === 'node_modules' || rel.startsWith('node_modules/') || rel.startsWith('.git/')) continue;
      const dstFile = path.join(root, rel);
      const baseHash = dirtyHashes[rel];
      if (baseHash === '__DELETED__') {
        if (fs.existsSync(dstFile)) conflicts.push(rel);
      } else if (typeof baseHash === 'string') {
        const curHash = sha256File(dstFile);
        if (curHash !== baseHash) conflicts.push(rel);
      }
    }
    if (conflicts.length) {
      throw new ValidationError(
        `检测到以下文件在沙箱运行期间被你在主工作区修改过，已暂停采纳以防覆盖：${conflicts.join(', ')}（如确认要以沙箱版本覆盖，请再试或先暂存主目录改动）`,
      );
    }
  }

  const appliedFiles = [];
  const deletedFiles = [];
  for (const [rel, action] of changed.entries()) {
    if (!rel || rel === 'node_modules' || rel.startsWith('node_modules/') || rel.startsWith('.git/')) continue;
    const srcFile = path.join(wt, rel);
    const dstFile = path.join(root, rel);
    if (!dstFile.startsWith(root + path.sep) && dstFile !== root) continue;

    if (action === 'D' || !fs.existsSync(srcFile)) {
      if (fs.existsSync(dstFile)) {
        fs.rmSync(dstFile, { force: true });
        deletedFiles.push(rel);
      }
    } else if (fs.statSync(srcFile).isFile()) {
      fs.mkdirSync(path.dirname(dstFile), { recursive: true });
      fs.copyFileSync(srcFile, dstFile);
      appliedFiles.push(rel);
    }
  }
  return { appliedFiles, deletedFiles };
}

function tailOutput(text, maxLines = 40, maxChars = 2200) {
  const raw = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!raw) return '';
  const lines = raw.split('\n');
  const sliced = lines.slice(-maxLines).join('\n');
  return sliced.length > maxChars ? sliced.slice(-maxChars) : sliced;
}

export function runVerifyCommand(cmd, { cwd, timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS, signal = null } = {}) {
  const command = String(cmd || '').trim();
  const startedAt = Date.now();
  if (!command) {
    return Promise.resolve({
      ok: true,
      exitCode: 0,
      timedOut: false,
      durationMs: 0,
      summary: '无验证命令，跳过',
      outputTail: '',
      ranAt: startedAt,
    });
  }
  if (signal?.aborted) {
    return Promise.resolve({
      ok: false,
      exitCode: 1,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      summary: '验证已中止',
      outputTail: '',
      ranAt: startedAt,
    });
  }

  const workDir = cwd && fs.existsSync(cwd) ? path.resolve(cwd) : process.cwd();
  const limitMs = Math.min(300_000, Math.max(5_000, Number(timeoutMs) || DEFAULT_VERIFY_TIMEOUT_MS));

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let child = null;

    const finish = (code, err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      }
      const durationMs = Date.now() - startedAt;
      const exitCode = typeof code === 'number' ? code : (err ? 1 : 0);
      const ok = !aborted && !timedOut && !err && exitCode === 0;
      const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n');
      resolve({
        ok,
        exitCode,
        timedOut,
        ...(aborted ? { aborted: true } : {}),
        durationMs,
        summary: aborted
          ? '验证已中止'
          : (ok
            ? `验证通过 (${Math.round(durationMs / 100) / 10}s)`
            : (timedOut ? `验证超时 (>${Math.round(limitMs / 1000)}s)` : `验证失败 (exit ${exitCode})`)),
        outputTail: tailOutput(err?.message ? `${err.message}\n${combined}` : combined),
        ranAt: startedAt,
      });
    };

    const onAbort = () => {
      aborted = true;
      killProcessTree(child);
      finish(1, null);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, limitMs);
    timer.unref?.();

    try {
      child = spawn(command, {
        cwd: workDir,
        shell: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (spawnErr) {
      finish(1, spawnErr);
      return;
    }

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (c) => {
      stdout = (stdout + c.toString('utf8')).slice(-8000);
    });
    child.stderr?.on('data', (c) => {
      stderr = (stderr + c.toString('utf8')).slice(-8000);
    });

    child.once('exit', (code) => finish(code, null));
    child.once('error', (err) => finish(1, err));
  });
}
