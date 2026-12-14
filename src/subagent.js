import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ValidationError } from './errors.js';
import {
  getWorkspaceGitDiff,
  createIsolatedWorktree,
  createWorktreeFromRef,
  readWorktreeBaseline,
  runVerifyCommand,
  matchesAnyScopePath,
  checkScopeViolations,
} from './git-sandbox.js';
import {
  CLI_PEER_HOSTS,
  SUPPORTED_PEER_HOSTS,
  HOST_LABELS,
  detectHeadlessRunners,
} from './cli-runner.js';
import { invokePeerModel } from './peer-bridge.js';
import { registerSubtaskAbortController } from './workflow-store.js';

export const MAX_SUBAGENT_DEPTH = 1;
export const DEFAULT_SUBAGENT_CONCURRENCY = 3;
export const MAX_SUBAGENT_TASKS = 6;

export function assertSubagentDepthAllowed(env = process.env) {
  const curDepth = Number(env?.SHUTTLE_SUBAGENT_DEPTH || 0);
  if (Number.isFinite(curDepth) && curDepth >= MAX_SUBAGENT_DEPTH) {
    throw new ValidationError(`子 Agent 递归深度已达上限 (${MAX_SUBAGENT_DEPTH})，禁止子 Agent 再次派生子任务`);
  }
}

function normScopeList(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[,，\n]+/);
  return [...new Set(arr.map(s => String(s || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')).filter(Boolean))].slice(0, 12);
}

export function scopesOverlap(scopeA = [], scopeB = []) {
  if (!scopeA.length || !scopeB.length) return false;
  return scopeA.some(a => matchesAnyScopePath(a, scopeB));
}

export function normalizeSubagentTasks(rawTasks = [], {
  fallbackHosts = [],
  defaultHost = 'claude',
  maxTasks = MAX_SUBAGENT_TASKS,
} = {}) {
  if (!Array.isArray(rawTasks) || !rawTasks.length) {
    throw new ValidationError('请至少提供 1 个子任务（tasks 数组不能为空）');
  }
  const pool = fallbackHosts.length ? fallbackHosts : [defaultHost];
  const sliced = rawTasks.slice(0, Math.max(1, maxTasks));
  const seenIds = new Set();

  const tasks = sliced.map((raw, idx) => {
    const obj = typeof raw === 'string' ? { prompt: raw } : (raw && typeof raw === 'object' ? raw : {});
    let id = String(obj.id || `T${idx + 1}`).trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || `T${idx + 1}`;
    while (seenIds.has(id)) id = `${id}_${idx + 1}`;
    seenIds.add(id);

    const rawKind = String(obj.kind || obj.mode || 'read').trim().toLowerCase();
    const kind = (rawKind === 'code' || rawKind === 'write' || rawKind === 'edit') ? 'code' : 'read';

    const rawHost = String(obj.host || obj.assignee || obj.peer || '').trim().replace(/^@+/, '').toLowerCase();
    const host = SUPPORTED_PEER_HOSTS.includes(rawHost)
      ? rawHost
      : pool[idx % pool.length];

    const prompt = String(obj.prompt || obj.task || obj.title || '').trim();
    if (!prompt) {
      throw new ValidationError(`子任务 "${id}" 缺少任务说明 (prompt)`);
    }
    const title = String(obj.title || prompt.split(/\r?\n/)[0] || `子任务 ${id}`).trim().slice(0, 100);
    const scope = normScopeList(obj.scope);
    const dependsOn = Array.isArray(obj.dependsOn)
      ? [...new Set(obj.dependsOn.map(d => String(d || '').trim()).filter(Boolean))]
      : [];

    return {
      id,
      title,
      host,
      hostName: HOST_LABELS[host] || host,
      kind, // 'read' | 'code'
      prompt,
      scope,
      dependsOn,
      verifyCmd: String(obj.verifyCmd || '').trim(),
      timeoutSec: obj.timeoutSec ? Math.min(600, Math.max(30, Number(obj.timeoutSec) || 240)) : null,
    };
  });

  // 清理指向不存在 ID 或指向自身的无效 dependsOn
  const validIds = new Set(tasks.map(t => t.id));
  for (const t of tasks) {
    t.dependsOn = t.dependsOn.filter(dep => dep !== t.id && validIds.has(dep));
  }
  return tasks;
}

/**
 * 拓扑波次调度器（Kahn Wave Scheduler）：
 * - 依赖均已满足的任务编入同一波次并发执行；
 * - 若存在依赖环，安全破环按原始声明顺序推进（永不死循环）；
 * - 可选 splitOverlappingCodeScopes：若同一波次里两个写码任务声明了重叠的文件 scope，自动拆到前后波次以减少无谓冲突。
 */
export function computeDagWaves(tasks = [], { splitOverlappingCodeScopes = true } = {}) {
  if (!Array.isArray(tasks) || !tasks.length) return [];
  const byId = new Map(tasks.map(t => [t.id, t]));
  const remaining = new Set(tasks.map(t => t.id));
  const completed = new Set();
  const waves = [];

  while (remaining.size > 0) {
    let ready = [];
    for (const t of tasks) {
      if (!remaining.has(t.id)) continue;
      const deps = Array.isArray(t.dependsOn) ? t.dependsOn.filter(d => byId.has(d)) : [];
      if (deps.every(d => completed.has(d))) {
        ready.push(t);
      }
    }
    // 检测到循环依赖：取剩余队列首个任务破环
    if (!ready.length) {
      const firstId = [...remaining][0];
      ready = [byId.get(firstId)];
    }

    if (splitOverlappingCodeScopes && ready.length > 1) {
      const batch = [];
      const claimedCodeScopes = [];
      for (const t of ready) {
        const isCode = (t.kind || 'code') !== 'read' && t.kind !== 'research';
        if (isCode && t.scope?.length && claimedCodeScopes.some(s => scopesOverlap(s, t.scope))) {
          continue;
        }
        batch.push(t);
        if (isCode && t.scope?.length) claimedCodeScopes.push(t.scope);
      }
      ready = batch.length ? batch : [ready[0]];
    }

    waves.push(ready);
    for (const t of ready) {
      remaining.delete(t.id);
      completed.add(t.id);
    }
  }
  return waves;
}

function linkAbortController(parentSignal) {
  const ctrl = new AbortController();
  let cleanup = () => {};
  if (parentSignal) {
    if (parentSignal.aborted) {
      ctrl.abort();
    } else {
      const onParentAbort = () => ctrl.abort();
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
      cleanup = () => {
        try { parentSignal.removeEventListener('abort', onParentAbort); } catch { /* ignore */ }
      };
    }
  }
  return { ctrl, cleanup };
}

/**
 * 受控子 Agent 并发池（L1.5 单一真源）：
 * - 信号量限流（默认并发 3，最多 5），防止本机 CLI 进程风暴；
 * - 每个子任务持有独立子 AbortController（支持单任务中止与父级联中止）；
 * - read 任务直连只读沙箱（0 Worktree 开销）；code 任务独占短命隔离 Worktree + scope 越界硬检 + 可选 verifyCmd。
 */
export async function runSubagentPool({
  home,
  roomId = 'main',
  runId = 'pool',
  tasks = [],
  cwd,
  repoRoot = null,
  isGit = false,
  baseRef = null,
  syncDirty = true,
  wtBaseDir = null,
  userHome = os.homedir(),
  maxConcurrency = DEFAULT_SUBAGENT_CONCURRENCY,
  timeoutMs = 240_000,
  signal = null,
  runnerFn = null,
  onTaskUpdate = null,
} = {}) {
  assertSubagentDepthAllowed();
  const limit = Math.min(5, Math.max(1, Number(maxConcurrency) || DEFAULT_SUBAGENT_CONCURRENCY));
  const results = new Array(tasks.length);
  let cursor = 0;

  const execOne = async (task) => {
    const t0 = Date.now();
    const { ctrl, cleanup } = linkAbortController(signal);
    const taskSignal = ctrl.signal;
    registerSubtaskAbortController(runId, task.id, ctrl);

    const notify = (patch) => {
      try { onTaskUpdate?.(task.id, patch); } catch { /* ignore */ }
    };

    const isRead = task.kind === 'read' || task.kind === 'research';
    let workDir = cwd;
    let worktreeDir = null;
    let taskBaseSha = baseRef || null;

    try {
      if (taskSignal.aborted) {
        return {
          ok: false,
          id: task.id,
          host: task.host,
          kind: task.kind,
          text: '',
          error: '该子任务已被中止',
          aborted: true,
          durationMs: 0,
        };
      }

      if (!isRead && !CLI_PEER_HOSTS.includes(task.host)) {
        return {
          ok: false,
          id: task.id,
          host: task.host,
          kind: task.kind,
          text: '',
          error: `写码子任务需要支持无头沙箱的 CLI 模型（收到：${task.host}）；${HOST_LABELS[task.host] || task.host} 仅支持只读探路/审查子任务`,
          durationMs: Date.now() - t0,
        };
      }

      if (!isRead && isGit && wtBaseDir) {
        const subWt = path.join(wtBaseDir, task.id);
        notify({ status: 'running', activity: '正在创建隔离沙箱…' });
        if (baseRef) {
          const created = createWorktreeFromRef({
            repoRoot: cwd || repoRoot,
            ref: baseRef,
            worktreeDir: subWt,
            envSourceRoot: repoRoot || cwd,
          });
          worktreeDir = created.worktreeDir;
          taskBaseSha = created.baselineSha;
        } else {
          worktreeDir = createIsolatedWorktree({
            repoRoot: repoRoot || cwd,
            worktreeDir: subWt,
            syncDirty,
          });
          taskBaseSha = readWorktreeBaseline(worktreeDir)?.baselineSha || null;
        }
        workDir = worktreeDir;
      }

      const scopeLine = !isRead && task.scope?.length
        ? `\n【允许改动的文件范围白名单（严禁越界修改范围外文件）】\n${task.scope.join(', ')}`
        : '';

      const wrappedPrompt = isRead
        ? [
          `你正在作为独立只读子 Agent 执行定向探路/分析任务（只读分析，严禁修改任何文件！）。`,
          `【子任务 (${task.id})：${task.title}】\n${task.prompt}`,
          '\n请直接返回高密度、带具体文件路径与结论的精炼报告（控制在 500 字以内，不要客套）。',
        ].join('\n')
        : [
          `你正在隔离沙箱中作为独立编码子 Agent 执行任务（严禁执行 git commit / git push，直接修改代码文件即可）。`,
          `【子任务 (${task.id})：${task.title}】\n${task.prompt}`,
          scopeLine,
          task.verifyCmd ? `\n完成后系统会自动运行验证命令：\`${task.verifyCmd}\`。` : '',
          '\n完成后请用 3 句话以内总结修改了哪些文件及关键实现思路。',
        ].filter(Boolean).join('\n');

      notify({
        status: 'running',
        activity: isRead ? '只读子 Agent 正在分析…' : '隔离沙箱编码中…',
        ...(worktreeDir ? { worktreeDir: worktreeDir.replace(/\\/g, '/') } : {}),
      });

      const effectiveTimeoutMs = (task.timeoutSec ? task.timeoutSec * 1000 : timeoutMs) || 240_000;
      const callOpts = {
        hostId: task.host,
        prompt: wrappedPrompt,
        cwd: workDir,
        mode: 'subagent',
        phase: `subagent:${task.id}`,
        round: 1,
        readOnly: isRead,
        signal: taskSignal,
        onActivity: (act) => notify({ activity: act }),
      };

      const res = runnerFn
        ? await runnerFn(callOpts)
        : await invokePeerModel({
          ...callOpts,
          home,
          room: roomId,
          userHome,
          timeoutMs: effectiveTimeoutMs,
        });

      if (taskSignal.aborted || res?.aborted) {
        return {
          ok: false,
          id: task.id,
          host: task.host,
          kind: task.kind,
          worktreeDir: worktreeDir ? worktreeDir.replace(/\\/g, '/') : null,
          baseSha: taskBaseSha,
          text: res?.text || '',
          error: '该子任务已被中止',
          aborted: true,
          durationMs: Date.now() - t0,
        };
      }

      if (isRead) {
        const ok = Boolean(res?.ok || res?.text);
        return {
          ok,
          id: task.id,
          host: task.host,
          kind: task.kind,
          text: (res?.text || '').trim(),
          error: ok ? null : (res?.error || '只读子 Agent 执行失败'),
          durationMs: Date.now() - t0,
        };
      }

      // 写码子任务：可选 verifyCmd + 增量 Diff + scope 越界硬检
      let verify = null;
      if (task.verifyCmd && !taskSignal.aborted) {
        notify({ status: 'verifying', activity: `正在实跑验证：${task.verifyCmd}` });
        verify = await runVerifyCommand(task.verifyCmd, { cwd: workDir, timeoutMs: 90_000, signal: taskSignal });
      }

      const diffRes = isGit
        ? getWorkspaceGitDiff({ workspace: workDir, baseRef: taskBaseSha, maxDiffBytes: 100_000 })
        : { files: [], totalAdditions: 0, totalDeletions: 0, diff: '' };
      const files = diffRes.files || [];
      const scopeViolations = checkScopeViolations(files, task.scope);
      const ok = Boolean(res?.ok) || (files.length > 0 && !res?.error);

      return {
        ok,
        id: task.id,
        host: task.host,
        kind: task.kind,
        worktreeDir: worktreeDir ? worktreeDir.replace(/\\/g, '/') : null,
        baseSha: taskBaseSha,
        text: (res?.text || '').trim(),
        files,
        totalAdditions: diffRes.totalAdditions || 0,
        totalDeletions: diffRes.totalDeletions || 0,
        diff: diffRes.diff || '',
        scopeViolations,
        verify,
        error: ok ? null : (res?.error || '编码子 Agent 执行失败'),
        durationMs: Date.now() - t0,
      };
    } catch (err) {
      return {
        ok: false,
        id: task.id,
        host: task.host,
        kind: task.kind,
        worktreeDir: worktreeDir ? worktreeDir.replace(/\\/g, '/') : null,
        baseSha: taskBaseSha,
        text: '',
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        diff: '',
        scopeViolations: [],
        verify: null,
        error: err?.message || String(err),
        durationMs: Date.now() - t0,
      };
    } finally {
      registerSubtaskAbortController(runId, task.id, null);
      cleanup();
    }
  };

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (cursor < tasks.length) {
      const idx = cursor++;
      const task = tasks[idx];
      results[idx] = await execOne(task);
    }
  });
  await Promise.all(workers);
  return results;
}

export function resolveDefaultSubagentHosts({ userHome = os.homedir(), excludeHost = '', runnerFn = null } = {}) {
  const ex = String(excludeHost || '').toLowerCase();
  if (runnerFn) return CLI_PEER_HOSTS.filter(h => h !== ex).slice(0, 3);
  const detected = detectHeadlessRunners({ userHome });
  const avail = CLI_PEER_HOSTS.filter(h => h !== ex && detected[h]?.available);
  if (avail.length) return avail;
  const any = CLI_PEER_HOSTS.filter(h => detected[h]?.available);
  if (!any.length) {
    throw new ValidationError('本机未检测到可用的无头 CLI（Codex / Claude Code / Qoder CLI / agy CLI）');
  }
  return any;
}
