import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  assertSubagentDepthAllowed,
  computeDagWaves,
  checkScopeViolations,
  runFanoutSubagents,
  applyFanoutTask,
  cleanupFanoutRun,
  cancelSubagentTask,
  startSupervisedRun,
  applySupervisedRun,
} from '../src/index.js';

function initTempGitRepo() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-sub-repo-'));
  execFileSync('git', ['init'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@shuttle.local'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Shuttle Test'], { cwd: ws, stdio: 'ignore' });
  fs.writeFileSync(path.join(ws, 'a.js'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'b.js'), 'export const b = 1;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'shared.js'), 'export const version = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });
  return ws;
}

test('Subagent depth guard blocks depth >= 1 and DAG wave scheduler parallelizes, splits overlapping code scopes, and breaks cycles', () => {
  assert.doesNotThrow(() => assertSubagentDepthAllowed({ SHUTTLE_SUBAGENT_DEPTH: '0' }));
  assert.throws(() => assertSubagentDepthAllowed({ SHUTTLE_SUBAGENT_DEPTH: '1' }), /递归深度已达上限/);

  // 1. 无重叠 scope 的两个编码步编入同波次；有重叠 scope 的自动拆波次防撞车
  const waves = computeDagWaves([
    { id: 'R1', kind: 'research', dependsOn: [], scope: [] },
    { id: 'C1', kind: 'code', dependsOn: ['R1'], scope: ['src/a.js'] },
    { id: 'C2', kind: 'code', dependsOn: ['R1'], scope: ['src/b.js'] },
    { id: 'C3', kind: 'code', dependsOn: ['R1'], scope: ['src/a.js'] },
  ], { splitOverlappingCodeScopes: true });

  assert.deepEqual(waves.map(w => w.map(x => x.id)), [
    ['R1'],
    ['C1', 'C2'],
    ['C3'],
  ]);

  // 2. 依赖成环时安全破环不死循环
  const cyclic = computeDagWaves([
    { id: 'X', kind: 'read', dependsOn: ['Y'] },
    { id: 'Y', kind: 'read', dependsOn: ['X'] },
  ]);
  assert.equal(cyclic.flat().length, 2);

  // 3. scope 越界硬检
  assert.deepEqual(
    checkScopeViolations([{ path: 'src/a.js' }, { path: 'src/secret.js' }], ['src/a.js']),
    ['src/secret.js'],
  );
});

test('runFanoutSubagents: bounded concurrency, multi-wave context passing, scope violation detection, single-task cancel, and selective adoption', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-fanout-home-'));
  const ws = initTempGitRepo();
  try {
    let activeNow = 0;
    let peakActive = 0;
    let t3PromptSeen = '';

    const run = await runFanoutSubagents({
      home,
      room: 'main',
      workspace: ws,
      prompt: '并发探路 + 隔离写码扇出测试',
      maxConcurrency: 2,
      tasks: [
        { id: 'scout', host: 'qoder', kind: 'read', title: '摸底 a.js 与 b.js', prompt: '读取 a.js 与 b.js' },
        { id: 'editA', host: 'claude', kind: 'code', title: '升级 a.js', scope: ['a.js'], prompt: '把 a 改成 10' },
        { id: 'editB', host: 'codex', kind: 'code', title: '升级 b.js（依赖 scout）', dependsOn: ['scout'], scope: ['b.js'], prompt: '把 b 改成 20' },
      ],
      runnerFn: async ({ phase, cwd, prompt, readOnly }) => {
        activeNow += 1;
        peakActive = Math.max(peakActive, activeNow);
        await new Promise(r => setTimeout(r, 40));
        try {
          if (phase === 'subagent:scout') {
            assert.equal(readOnly, true);
            return { ok: true, text: 'SCOUT_REPORT: a.js=1, b.js=1' };
          }
          if (phase === 'subagent:editA') {
            assert.equal(readOnly, false);
            fs.writeFileSync(path.join(cwd, 'a.js'), 'export const a = 10;\n', 'utf8');
            // 故意越界改了 shared.js，验证 scopeViolations 机器硬检能抓到
            fs.writeFileSync(path.join(cwd, 'shared.js'), 'export const version = 999;\n', 'utf8');
            return { ok: true, text: '已修改 a.js' };
          }
          if (phase === 'subagent:editB') {
            t3PromptSeen = prompt;
            fs.writeFileSync(path.join(cwd, 'b.js'), 'export const b = 20;\n', 'utf8');
            return { ok: true, text: '已修改 b.js' };
          }
          return { ok: true, text: 'ok' };
        } finally {
          activeNow -= 1;
        }
      },
    });

    assert.equal(run.status, 'done');
    assert.ok(peakActive <= 2, `concurrency must respect maxConcurrency=2 (got ${peakActive})`);
    assert.match(t3PromptSeen, /SCOUT_REPORT: a\.js=1, b\.js=1/, 'Wave 2 task must receive Wave 1 scout context');
    assert.deepEqual(run.items.editA.scopeViolations, ['shared.js']);
    assert.deepEqual(run.items.editB.scopeViolations, []);

    // 只采纳守规矩的 editB，放弃越界的 editA 并清理剩余沙箱
    const appB = applyFanoutTask({ home, room: 'main', runId: run.id, taskId: 'editB' });
    assert.deepEqual(appB.appliedFiles, ['b.js']);
    assert.equal(fs.readFileSync(path.join(ws, 'b.js'), 'utf8'), 'export const b = 20;\n');
    assert.equal(fs.readFileSync(path.join(ws, 'a.js'), 'utf8'), 'export const a = 1;\n');

    const cleaned = cleanupFanoutRun({ home, room: 'main', runId: run.id });
    assert.equal(cleaned.run.cleanedUp, true);

    // 验证单子任务中止不影响兄弟子任务正常完成
    let runIdForCancel = null;
    const partialCancelRun = await runFanoutSubagents({
      home,
      room: 'main',
      workspace: ws,
      tasks: [
        { id: 'fast', host: 'claude', kind: 'read', prompt: '快速任务' },
        { id: 'slow', host: 'codex', kind: 'read', prompt: '慢任务将被单独中止' },
      ],
      onUpdate: (r) => {
        if (!runIdForCancel && r?.id) {
          runIdForCancel = r.id;
          setTimeout(() => cancelSubagentTask({ home, room: 'main', runId: runIdForCancel, taskId: 'slow' }), 35);
        }
      },
      runnerFn: ({ phase, signal }) => new Promise((resolve) => {
        if (phase === 'subagent:fast') {
          setTimeout(() => resolve({ ok: true, text: 'FAST_OK' }), 20);
          return;
        }
        const t = setTimeout(() => resolve({ ok: true, text: 'SLOW_OK' }), 4000);
        signal?.addEventListener('abort', () => {
          clearTimeout(t);
          resolve({ ok: false, text: '', error: '已中止', aborted: true });
        }, { once: true });
      }),
    });
    assert.equal(partialCancelRun.items.fast.status, 'done');
    assert.equal(partialCancelRun.items.fast.text, 'FAST_OK');
    assert.equal(partialCancelRun.items.slow.status, 'cancelled');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Supervised Wave DAG: research scout -> parallel code sub-worktrees -> clean 3-way merge -> adopt', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-sup-wave-'));
  const ws = initTempGitRepo();
  try {
    let parallelPeak = 0;
    let inCodeWave = 0;
    let sawScoutInCode = false;

    const run = await startSupervisedRun({
      home,
      room: 'main',
      workspace: ws,
      peers: ['codex', 'claude', 'qoder'],
      prompt: '先探路再并行升级 a.js 和 b.js',
      discussBeforePlan: false,
      pauseAfterPlan: false,
      runnerFn: async ({ phase, cwd, prompt, readOnly }) => {
        if (phase === 'plan') {
          return {
            ok: true,
            text: JSON.stringify({
              anchorGoal: '并行升级 a.js=100 与 b.js=200',
              rationale: '先探路再两路并行写码合流',
              reviewer: 'codex',
              steps: [
                { id: 'S1', kind: 'research', title: '摸底导出结构', assignee: 'qoder', acceptance: '列出导出变量', dependsOn: [] },
                { id: 'S2', kind: 'code', title: '升级 a.js', assignee: 'claude', acceptance: 'a=100', scope: ['a.js'], dependsOn: ['S1'] },
                { id: 'S3', kind: 'code', title: '升级 b.js', assignee: 'qoder', acceptance: 'b=200', scope: ['b.js'], dependsOn: ['S1'] },
              ],
            }),
          };
        }
        if (phase === 'research:S1') {
          assert.equal(readOnly, true);
          return { ok: true, text: 'MAP: a.js exports a, b.js exports b' };
        }
        if (phase === 'exec:S2' || phase === 'exec:S3') {
          if (prompt.includes('MAP: a.js exports a')) sawScoutInCode = true;
          inCodeWave += 1;
          parallelPeak = Math.max(parallelPeak, inCodeWave);
          await new Promise(r => setTimeout(r, 60));
          if (phase === 'exec:S2') fs.writeFileSync(path.join(cwd, 'a.js'), 'export const a = 100;\n', 'utf8');
          if (phase === 'exec:S3') fs.writeFileSync(path.join(cwd, 'b.js'), 'export const b = 200;\n', 'utf8');
          inCodeWave -= 1;
          return { ok: true, text: `done ${phase}` };
        }
        if (phase.startsWith('supervise:')) {
          return { ok: true, text: JSON.stringify({ verdict: 'pass', note: '合规通过' }) };
        }
        if (phase === 'review') return { ok: true, text: 'LGTM' };
        if (phase === 'brief') {
          return { ok: true, text: JSON.stringify({ headline: '波次并行完成', recommendation: 'adopt', completed: ['a=100', 'b=200'] }) };
        }
        return { ok: true, text: '{}' };
      },
    });

    assert.equal(run.status, 'awaiting_decision');
    assert.equal(run.runbook.waveCount, 2);
    assert.equal(parallelPeak, 2, 'S2 and S3 must run concurrently in Wave 2');
    assert.equal(sawScoutInCode, true, 'Wave 2 code steps must receive Wave 1 research findings');

    const applied = applySupervisedRun({ home, room: 'main', runId: run.id });
    assert.equal(applied.ok, true);
    assert.equal(fs.readFileSync(path.join(ws, 'a.js'), 'utf8'), 'export const a = 100;\n');
    assert.equal(fs.readFileSync(path.join(ws, 'b.js'), 'utf8'), 'export const b = 200;\n');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Supervised Wave DAG: detects line-level parallel merge conflict, keeps stage clean, and auto-resolves via merge-resolve pass', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-sup-conflict-'));
  const ws = initTempGitRepo();
  try {
    let sawConflictResolve = false;

    const run = await startSupervisedRun({
      home,
      room: 'main',
      workspace: ws,
      peers: ['codex', 'claude', 'qoder'],
      prompt: '两步并行误撞同一行 shared.js 触发自动消冲突',
      discussBeforePlan: false,
      pauseAfterPlan: false,
      runnerFn: async ({ phase, cwd, prompt }) => {
        if (phase === 'plan') {
          return {
            ok: true,
            text: JSON.stringify({
              anchorGoal: '同时更新 shared.js 的 version 和 tag',
              reviewer: 'codex',
              steps: [
                { id: 'S1', kind: 'code', title: '改 version=2', assignee: 'claude', acceptance: 'version=2', dependsOn: [] },
                { id: 'S2', kind: 'code', title: '加 tag="pro"', assignee: 'qoder', acceptance: 'tag=pro', dependsOn: [] },
              ],
            }),
          };
        }
        if (phase === 'exec:S1') {
          fs.writeFileSync(path.join(cwd, 'shared.js'), 'export const version = 2;\n', 'utf8');
          return { ok: true, text: 'set version=2' };
        }
        if (phase === 'exec:S2') {
          // 同样修改第 1 行，制造必然的行级三方合并冲突
          fs.writeFileSync(path.join(cwd, 'shared.js'), 'export const version = 1; export const tag = "pro";\n', 'utf8');
          return { ok: true, text: 'added tag' };
        }
        if (phase === 'merge-resolve:S2') {
          sawConflictResolve = true;
          // 确认 stage 里没有被污染的 <<<<<<< 冲突标记，而是干净的 S1 成果
          const cur = fs.readFileSync(path.join(cwd, 'shared.js'), 'utf8');
          assert.doesNotMatch(cur, /<<<<<<</);
          assert.match(cur, /version = 2/);
          assert.match(prompt, /shared\.js/);
          fs.writeFileSync(path.join(cwd, 'shared.js'), 'export const version = 2;\nexport const tag = "pro";\n', 'utf8');
          return { ok: true, text: '已融合保留 version=2 并补充 tag="pro"' };
        }
        if (phase.startsWith('supervise')) {
          return { ok: true, text: JSON.stringify({ verdict: 'pass', note: '融合无损通过' }) };
        }
        if (phase === 'review') return { ok: true, text: 'ok' };
        if (phase === 'brief') {
          return { ok: true, text: JSON.stringify({ headline: '冲突已自动消解', recommendation: 'adopt', completed: ['version=2', 'tag=pro'] }) };
        }
        return { ok: true, text: '{}' };
      },
    });

    assert.equal(sawConflictResolve, true, 'must trigger merge-resolve on line conflict');
    assert.equal(run.status, 'awaiting_decision');
    const applied = applySupervisedRun({ home, room: 'main', runId: run.id });
    assert.equal(applied.ok, true);
    const merged = fs.readFileSync(path.join(ws, 'shared.js'), 'utf8');
    assert.match(merged, /version = 2/);
    assert.match(merged, /tag = "pro"/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
