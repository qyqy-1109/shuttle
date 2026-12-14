import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  parseWorkerStreamLine,
  getWorkspaceGitDiff,
  createIsolatedWorktree,
  syncWorktreeChangesToMain,
  removeIsolatedWorktree,
  startSupervisedRun,
  cancelWorkflowRun,
  reconcileStaleWorkflowRuns,
  readRoomWorkflows,
  compactWorkflowForMcp,
} from '../src/index.js';
import { saveWorkflowRun } from '../src/workflow-store.js';

function initTempGitRepo() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-hard-repo-'));
  execFileSync('git', ['init'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@shuttle.local'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Shuttle Test'], { cwd: ws, stdio: 'ignore' });
  fs.writeFileSync(path.join(ws, 'base.js'), 'export const base = 1;\n', 'utf8');
  fs.writeFileSync(path.join(ws, '中文说明.txt'), '初始内容\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });
  return ws;
}

test('Codex stream-json parser surfaces thread/turn/file_change/turn.failed lifecycle events', () => {
  assert.match(parseWorkerStreamLine(JSON.stringify({ type: 'thread.started', thread_id: 't1' })).activity, /已连接/);
  assert.match(parseWorkerStreamLine(JSON.stringify({ type: 'turn.started' })).activity, /思考/);
  assert.match(parseWorkerStreamLine(JSON.stringify({ type: 'item.completed', item: { type: 'file_change' } })).activity, /已更新代码/);
  assert.equal(parseWorkerStreamLine(JSON.stringify({ type: 'turn.completed' })).done, true);
  const failed = parseWorkerStreamLine(JSON.stringify({ type: 'turn.failed', error: { message: 'rate limit' } }));
  assert.equal(failed.isError, true);
  assert.match(failed.errorText, /rate limit/);
});

test('Git sandbox preserves Chinese filenames, isolates baseline dirty files, and guards main-workspace conflicts', () => {
  const ws = initTempGitRepo();
  const wtDir = path.join(os.tmpdir(), `shuttle-hard-wt-${Date.now()}`);
  try {
    // 主工作区已有未提交脏改动：修改中文文件 + 修改 base.js
    fs.writeFileSync(path.join(ws, '中文说明.txt'), '人类主目录旧脏改动\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'base.js'), 'export const base = 2;\n', 'utf8');

    const diff = getWorkspaceGitDiff({ workspace: ws });
    assert.ok(diff.files.some(f => f.path === '中文说明.txt'), 'Chinese filename must not be octal-escaped');

    createIsolatedWorktree({ repoRoot: ws, worktreeDir: wtDir, syncDirty: true });

    // AI 在沙箱里只新增 feature.js，不碰 中文说明.txt
    fs.writeFileSync(path.join(wtDir, 'feature.js'), 'export const ok = true;\n', 'utf8');

    // 沙箱运行期间，人类在主工作区又更新了 中文说明.txt
    fs.writeFileSync(path.join(ws, '中文说明.txt'), '人类最新保存的心血\n', 'utf8');

    // 采纳沙箱改动：只回写 AI 改过的 feature.js，绝不覆盖主目录的 中文说明.txt！
    const sync1 = syncWorktreeChangesToMain({ repoRoot: ws, worktreeDir: wtDir });
    assert.deepEqual(sync1.appliedFiles, ['feature.js']);
    assert.equal(fs.readFileSync(path.join(ws, '中文说明.txt'), 'utf8'), '人类最新保存的心血\n');
    assert.equal(fs.readFileSync(path.join(ws, 'feature.js'), 'utf8'), 'export const ok = true;\n');

    // 冲突保护：如果 AI 也修改了开工时就是脏文件的 中文说明.txt，而人类期间在主目录又改过它
    fs.writeFileSync(path.join(wtDir, '中文说明.txt'), 'AI 修改的版本\n', 'utf8');
    assert.throws(
      () => syncWorktreeChangesToMain({ repoRoot: ws, worktreeDir: wtDir }),
      /被你在主工作区修改过/,
    );
    // 人类显式确认 force: true 后允许覆盖
    const syncForce = syncWorktreeChangesToMain({ repoRoot: ws, worktreeDir: wtDir, force: true });
    assert.ok(syncForce.appliedFiles.includes('中文说明.txt'));
    assert.equal(fs.readFileSync(path.join(ws, '中文说明.txt'), 'utf8'), 'AI 修改的版本\n');
  } finally {
    removeIsolatedWorktree({ repoRoot: ws, worktreeDir: wtDir });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Supervised conductor never defaults failed supervisor/worker to pass and sends per-step incremental diff only', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-hard-sup-'));
  const ws = initTempGitRepo();
  try {
    // 预先制造主目录脏文件，验证每步督办不会把旧脏改动和前一步 Diff 混进来
    fs.writeFileSync(path.join(ws, 'dirty-preexisting.txt'), 'preexisting dirty line\n', 'utf8');

    const supPrompts = {};
    const run = await startSupervisedRun({
      home,
      room: 'main',
      workspace: ws,
      peers: ['codex', 'claude'],
      prompt: '两步小改动',
      discussBeforePlan: false,
      pauseAfterPlan: false,
      maxStepRetries: 0,
      runnerFn: async ({ phase, cwd, prompt }) => {
        if (phase === 'plan') {
          return {
            ok: true,
            text: JSON.stringify({
              anchorGoal: '两步独立改动',
              steps: [
                { title: '写 s1.js', assignee: 'claude', acceptance: '新增 s1.js' },
                { title: '写 s2.js', assignee: 'claude', acceptance: '新增 s2.js' },
              ],
            }),
          };
        }
        if (phase === 'exec:S1') {
          fs.writeFileSync(path.join(cwd, 's1.js'), 'export const s1 = 1;\n', 'utf8');
          return { ok: true, text: 'added s1.js' };
        }
        if (phase === 'supervise:S1') {
          supPrompts.S1 = prompt;
          return { ok: true, text: JSON.stringify({ verdict: 'pass', note: 'S1 ok' }) };
        }
        if (phase === 'exec:S2') {
          fs.writeFileSync(path.join(cwd, 's2.js'), 'export const s2 = 2;\n', 'utf8');
          return { ok: true, text: 'added s2.js' };
        }
        if (phase === 'supervise:S2') {
          supPrompts.S2 = prompt;
          // 模拟督办模型超时失败 —— 绝对不能被当成 pass！
          return { ok: false, text: '', error: '执行超时（>240s）' };
        }
        if (phase === 'review') {
          return { ok: true, text: 'ok' };
        }
        if (phase === 'brief') {
          return { ok: true, text: JSON.stringify({ headline: '完成', recommendation: 'adopt', completed: ['s1', 's2'] }) };
        }
        return { ok: true, text: '' };
      },
    });

    // S1 督办只看得到 s1.js，看不到 dirty-preexisting.txt
    assert.match(supPrompts.S1, /s1\.js/);
    assert.doesNotMatch(supPrompts.S1, /dirty-preexisting\.txt/);
    // S2 督办只看得到 s2.js，看不到 S1 的 s1.js 和旧脏文件
    assert.match(supPrompts.S2, /s2\.js/);
    assert.doesNotMatch(supPrompts.S2, /s1\.js/);
    assert.doesNotMatch(supPrompts.S2, /dirty-preexisting\.txt/);

    // S2 督办超时必须标为 flagged，且结案单 recommendation 不允许保持 adopt！
    assert.equal(run.runbook.steps[0].status, 'done');
    assert.equal(run.runbook.steps[1].status, 'flagged');
    assert.notEqual(run.decisionBrief.recommendation, 'adopt');
    assert.ok(run.decisionBrief.risksOrNotes.some(r => r.includes('存疑')));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Supervised conductor fails explicitly if planning fails and supports live cancellation + stale run reconciliation', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-hard-cancel-'));
  const ws = initTempGitRepo();
  try {
    // 1. 定谱失败不得静默跑假谱
    const failedPlan = await startSupervisedRun({
      home,
      room: 'main',
      workspace: ws,
      peers: ['codex', 'claude'],
      prompt: '测试定谱失败',
      discussBeforePlan: false,
      runnerFn: async ({ phase }) => {
        if (phase === 'plan') return { ok: false, text: '', error: 'CLI crashed' };
        throw new Error('should never execute steps after failed plan');
      },
    });
    assert.equal(failedPlan.status, 'error');
    assert.match(failedPlan.error, /定谱|制定/);

    // 2. 运行中实时中止
    let runIdSeen = null;
    const runPromise = startSupervisedRun({
      home,
      room: 'main',
      workspace: ws,
      peers: ['codex', 'claude'],
      prompt: '测试运行中取消',
      discussBeforePlan: false,
      onUpdate: (r) => {
        if (!runIdSeen && r?.id) {
          runIdSeen = r.id;
          setTimeout(() => cancelWorkflowRun({ home, room: 'main', runId: runIdSeen }), 40);
        }
      },
      runnerFn: ({ signal }) => new Promise((resolve) => {
        const t = setTimeout(() => resolve({ ok: true, text: '{}' }), 5000);
        signal?.addEventListener('abort', () => {
          clearTimeout(t);
          resolve({ ok: false, text: '', error: '任务已被中止', aborted: true });
        }, { once: true });
      }),
    });
    const cancelled = await runPromise;
    assert.equal(cancelled.status, 'cancelled');

    // 3. 模拟服务重启：磁盘残留 status=running 任务与孤儿 worktree 被自动回收
    const orphanDir = path.join(home, 'worktrees', 'main', 'A-orphan');
    fs.mkdirSync(path.join(orphanDir, 'codex'), { recursive: true });
    saveWorkflowRun(home, 'main', {
      id: 'C-stale1',
      kind: 'review',
      roomId: 'main',
      status: 'running',
      createdAt: Date.now() - 60_000,
      items: { codex: { hostId: 'codex', status: 'running' } },
    });
    const recovered = reconcileStaleWorkflowRuns(home);
    assert.ok(recovered.includes('C-stale1'));
    const reloaded = readRoomWorkflows(home, 'main').find(r => r.id === 'C-stale1');
    assert.equal(reloaded.status, 'error');
    assert.equal(fs.existsSync(orphanDir), false, 'orphan worktree dir should be pruned on reconcile');

    // 4. MCP 结果大 Diff 裁剪保护
    const huge = compactWorkflowForMcp({ id: 'S-1', diff: 'x'.repeat(30_000), files: [{ path: 'a.js' }] });
    assert.equal(huge.diffTruncatedForMcp, true);
    assert.equal(huge.fullDiffChars, 30_000);
    assert.ok(huge.diff.length < 9000);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
