import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { ValidationError } from './errors.js';

export const DEFAULT_VERIFY_TIMEOUT_MS = 60_000;

export function runGitSafe(cwd, args, { maxBuffer = 4 * 1024 * 1024, timeout = 8000 } = {}) {
  try {
    return {
      ok: true,
      stdout: execFileSync('git', args, {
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

function matchesAnyScopePath(filePath, scopePaths) {
  if (!Array.isArray(scopePaths) || !scopePaths.length) return true;
  const f = normRelPath(filePath).toLowerCase();
  return scopePaths.some(raw => {
    const s = normRelPath(raw).toLowerCase();
    if (!s) return false;
    return f === s || f.startsWith(`${s}/`) || s.startsWith(`${f}/`);
  });
}

export function getWorkspaceGitDiff({ workspace, paths = [], maxDiffBytes = 120_000 } = {}) {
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

  const statusRes = runGitSafe(repoRoot, ['status', '--porcelain=v1', '-uall']);
  const rawLines = statusRes.ok ? statusRes.stdout.split(/\r?\n/).filter(Boolean) : [];

  const cleanScopePaths = (Array.isArray(paths) ? paths : [])
    .map(normRelPath)
    .filter(Boolean);

  const hasHead = runGitSafe(repoRoot, ['rev-parse', '--verify', 'HEAD']).ok;
  const numstatArgs = hasHead ? ['diff', '--numstat', 'HEAD'] : ['diff', '--numstat'];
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

  const allFiles = [];
  for (const ln of rawLines) {
    if (ln.length < 4) continue;
    const code = ln.slice(0, 2);
    let fp = ln.slice(3).trim();
    if (fp.includes(' -> ')) fp = fp.split(' -> ').pop().trim();
    if (fp.startsWith('"') && fp.endsWith('"')) fp = fp.slice(1, -1);
    fp = normRelPath(fp);
    if (!fp) continue;
    const st = statsByPath.get(fp) || { additions: 0, deletions: 0 };
    allFiles.push({
      path: fp,
      code: code.trim() || 'M',
      untracked: code === '??',
      additions: st.additions,
      deletions: st.deletions,
    });
  }

  const files = cleanScopePaths.length
    ? allFiles.filter(f => matchesAnyScopePath(f.path, cleanScopePaths))
    : allFiles;

  const diffArgs = hasHead ? ['diff', 'HEAD', '--no-color'] : ['diff', '--no-color'];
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
        if (!rel || rel.startsWith('node_modules/') || rel.startsWith('.git/')) continue;
        const srcFile = path.join(root, rel);
        const dstFile = path.join(wt, rel);
        try {
          if (code.includes('D') && !fs.existsSync(srcFile)) {
            fs.rmSync(dstFile, { force: true });
          } else if (fs.existsSync(srcFile) && fs.statSync(srcFile).isFile()) {
            fs.mkdirSync(path.dirname(dstFile), { recursive: true });
            fs.copyFileSync(srcFile, dstFile);
          }
        } catch { /* ignore */ }
      }
    }
  }

  const srcNm = path.join(root, 'node_modules');
  const dstNm = path.join(wt, 'node_modules');
  if (fs.existsSync(srcNm) && !fs.existsSync(dstNm)) {
    try {
      fs.symlinkSync(srcNm, dstNm, 'junction');
    } catch { /* ignore */ }
  }
  return wt;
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

export function syncWorktreeChangesToMain({ repoRoot, worktreeDir } = {}) {
  const root = path.resolve(repoRoot);
  const wt = path.resolve(worktreeDir);
  if (!fs.existsSync(wt)) {
    throw new ValidationError('该候选版本的临时 Worktree 目录已不存在，无法自动应用');
  }
  const st = runGitSafe(wt, ['status', '--porcelain=v1', '-uall']);
  if (!st.ok) {
    throw new ValidationError(`读取候选 Worktree 状态失败：${st.stderr}`);
  }
  const appliedFiles = [];
  const deletedFiles = [];
  for (const ln of st.stdout.split(/\r?\n/).filter(Boolean)) {
    if (ln.length < 4) continue;
    const code = ln.slice(0, 2);
    let rel = ln.slice(3).trim();
    if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim();
    if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1);
    rel = normRelPath(rel);
    if (!rel || rel === 'node_modules' || rel.startsWith('node_modules/') || rel.startsWith('.git/')) continue;

    const srcFile = path.join(wt, rel);
    const dstFile = path.join(root, rel);
    if (!dstFile.startsWith(root + path.sep) && dstFile !== root) continue;

    if (code.includes('D') && !fs.existsSync(srcFile)) {
      if (fs.existsSync(dstFile)) {
        fs.rmSync(dstFile, { force: true });
        deletedFiles.push(rel);
      }
    } else if (fs.existsSync(srcFile) && fs.statSync(srcFile).isFile()) {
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

export function runVerifyCommand(cmd, { cwd, timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS } = {}) {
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

  const workDir = cwd && fs.existsSync(cwd) ? path.resolve(cwd) : process.cwd();
  const limitMs = Math.min(300_000, Math.max(5_000, Number(timeoutMs) || DEFAULT_VERIFY_TIMEOUT_MS));

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const child = spawn(command, {
      cwd: workDir,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
    }, limitMs);
    timer.unref?.();

    child.stdout?.on('data', (c) => {
      stdout = (stdout + c.toString('utf8')).slice(-8000);
    });
    child.stderr?.on('data', (c) => {
      stderr = (stderr + c.toString('utf8')).slice(-8000);
    });

    const finish = (code, err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      const exitCode = typeof code === 'number' ? code : (err ? 1 : 0);
      const ok = !timedOut && !err && exitCode === 0;
      const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n');
      resolve({
        ok,
        exitCode,
        timedOut,
        durationMs,
        summary: ok
          ? `验证通过 (${Math.round(durationMs / 100) / 10}s)`
          : (timedOut ? `验证超时 (>${Math.round(limitMs / 1000)}s)` : `验证失败 (exit ${exitCode})`),
        outputTail: tailOutput(err?.message ? `${err.message}\n${combined}` : combined),
        ranAt: startedAt,
      });
    };

    child.once('exit', (code) => finish(code, null));
    child.once('error', (err) => finish(1, err));
  });
}
