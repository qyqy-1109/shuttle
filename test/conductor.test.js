import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  readProfiles,
  updateProfiles,
  selectRolesByProfile,
  extractJsonObject,
  startSupervisedRun,
  executeSupervisedRunbook,
  applySupervisedRun,
  cleanupSupervisedRun,
  invokePeerModel,
  postMessage,
  readRoomWorkflows,
} from '../src/index.js';

function initTempGitRepo() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-cond-repo-'));
  execFileSync('git', ['init'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@shuttle.local'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Shuttle Test'], { cwd: ws, stdio: 'ignore' });
  fs.writeFileSync(path.join(ws, 'math.js'), 'export function add(a, b) { return a + b; }\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });
  return ws;
}

test('profiles: readProfiles, updateProfiles, and trait-based selectRolesByProfile keep Supervisor out of coding pool', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-prof-home-'));
  try {
    const def = readProfiles(home);
    assert.equal(def.models.codex.speed, 'deep');
    assert.equal(def.models.qoder.speed, 'fast');
    assert.equal(def.models.dsh.speed, 'deep');
    assert.equal(def.models.antigravity.speed, 'balanced');

    // 当 DSH（桌面插件唤醒）与 Qoder（CLI 沙箱写手）搭档时，DSH 自动担任督办，把唯一 CLI 写手 Qoder 留给沙箱执行池
    const dshCombo = selectRolesByProfile({
      peers: ['dsh', 'qoder'],
      worktreePeers: ['qoder'],
      profiles: def,
    });
    assert.equal(dshCombo.supervisor, 'dsh');
    assert.deepEqual(dshCombo.workers, ['qoder']);

    // 默认情况下：Codex 标签含「铁面督办/深度思考」，自动被推举为 Supervisor，且不进入 workers 亲自改代码
    const roles1 = selectRolesByProfile({ peers: ['codex', 'claude', 'qoder'], profiles: def });
    assert.equal(roles1.supervisor, 'codex');
    assert.deepEqual(roles1.workers, ['claude', 'qoder']);
    assert.notEqual(roles1.reviewer, 'claude', 'reviewer avoids being the primary worker');

    // 用户根据使用感调优：把 Claude 改成慢思考铁面督办、Codex 改成主力编码 + 边界挑刺
    const updated = updateProfiles(home, {
      models: {
        claude: { speed: 'deep', tags: '铁面督办, 统筹把控', traits: '专门盯盘防止跑偏' },
        codex: { speed: 'balanced', tags: '主力编码, 边界挑刺', traits: '攻坚写码与挑刺' },
      },
      tuning: { pauseAfterPlan: true, maxStepRetries: 2 },
    });
    assert.equal(updated.tuning.pauseAfterPlan, true);
    assert.equal(updated.tuning.maxStepRetries, 2);

    const roles2 = selectRolesByProfile({ peers: ['codex', 'claude', 'qoder'], profiles: updated });
    assert.equal(roles2.supervisor, 'claude');
    assert.deepEqual(roles2.workers, ['codex', 'qoder']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('extractJsonObject parses fenced JSON and raw balanced JSON with surrounding commentary', () => {
  const fenced = extractJsonObject('好的，进行谱如下：\n```json\n{"anchorGoal":"不改接口","steps":[{"title":"S1"}]}\n```\n请过目');
  assert.equal(fenced.anchorGoal, '不改接口');
  const raw = extractJsonObject('思考过程... {"verdict":"rework","note":"漏了负数处理","fixInstruction":"补上负数判断"} 完毕');
  assert.equal(raw.verdict, 'rework');
  assert.equal(raw.fixInstruction, '补上负数判断');
});

test('Supervised Runbook lifecycle: discuss -> plan (pause & reassign) -> supervisor catches drift & auto-reworks -> final review -> decision brief -> human rework -> adopt', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-sup-home-'));
  const ws = initTempGitRepo();
  try {
    const phaseCalls = [];
    const mockRunner = async ({ hostId, cwd, phase, round, prompt }) => {
      phaseCalls.push(`${phase}:${hostId}#${round}`);

      if (phase === 'discuss') {
        return {
          ok: true,
          hostId,
          text: `${hostId} 建议：先由快手探路补 sub 函数，再由主力补齐导出与边界检查。`,
        };
      }

      if (phase === 'plan') {
        // 督办（codex）排《事件进行谱》，自己不下场写代码
        return {
          ok: true,
          hostId,
          text: JSON.stringify({
            anchorGoal: '在 math.js 新增 sub(a, b) 与 clamp(x, min, max)，严禁破坏原有 add(a, b)',
            rationale: 'Qoder 速度快负责基础函数，Claude 稳健负责边界收敛',
            reviewer: 'codex',
            steps: [
              {
                title: '实现 sub(a, b) 减法函数',
                assignee: 'qoder',
                whyAssignee: '快手敏捷，适合快速落盘基础函数',
                acceptance: '正确返回 a - b 且保留 add',
              },
              {
                title: '实现 clamp(x, min, max) 区间收敛函数',
                assignee: 'claude',
                whyAssignee: '多分支边界细致稳健',
                acceptance: '正确将 x 限制在 [min, max] 之间',
              },
            ],
          }),
        };
      }

      if (phase === 'exec:S1') {
        if (round === 1) {
          // 第一次故意注意力跑偏写错成 a + b，验证监督模型能否自动打回纠偏！
          fs.writeFileSync(
            path.join(cwd, 'math.js'),
            'export function add(a, b) { return a + b; }\nexport function sub(a, b) { return a + b; }\n',
            'utf8',
          );
          return { ok: true, hostId, text: '已添加 sub 函数' };
        }
        // 第二次收到督办打回的 fixInstruction 后正确修正为 a - b
        assert.match(prompt, /监督模型打回纠偏指令/);
        fs.writeFileSync(
          path.join(cwd, 'math.js'),
          'export function add(a, b) { return a + b; }\nexport function sub(a, b) { return a - b; }\n',
          'utf8',
        );
        return { ok: true, hostId, text: '已按督办纠偏意见将 sub 修正为 a - b' };
      }

      if (phase === 'supervise:S1') {
        if (round === 1) {
          return {
            ok: true,
            hostId,
            text: JSON.stringify({
              verdict: 'rework',
              note: 'sub 函数误写成了加法 a + b，偏离本步验收红线',
              fixInstruction: '将 sub(a, b) 返回值改为 a - b',
            }),
          };
        }
        return {
          ok: true,
          hostId,
          text: JSON.stringify({ verdict: 'pass', note: 'sub(a, b) 已修正为减法且未破坏 add' }),
        };
      }

      if (phase === 'exec:S2') {
        const cur = fs.readFileSync(path.join(cwd, 'math.js'), 'utf8');
        fs.writeFileSync(
          path.join(cwd, 'math.js'),
          cur + 'export function clamp(x, min, max) { return Math.min(max, Math.max(min, x)); }\n',
          'utf8',
        );
        return { ok: true, hostId, text: '已补充 clamp(x, min, max)' };
      }

      if (phase.startsWith('exec:S3')) {
        // 人类看完结案单要求追加一步返工：导出 VERSION = 3
        const cur = fs.readFileSync(path.join(cwd, 'math.js'), 'utf8');
        fs.writeFileSync(path.join(cwd, 'math.js'), cur + 'export const VERSION = 3;\n', 'utf8');
        return { ok: true, hostId, text: '已按人类补充意见导出 VERSION = 3' };
      }

      if (phase.startsWith('supervise:')) {
        return { ok: true, hostId, text: JSON.stringify({ verdict: 'pass', note: '符合验收红线' }) };
      }

      if (phase === 'review') {
        return { ok: true, hostId, text: '终审通过：add、sub、clamp 均清晰无越界修改。' };
      }

      if (phase === 'brief') {
        return {
          ok: true,
          hostId,
          text: JSON.stringify({
            headline: '已完成 sub 与 clamp 实现并通过自动测试',
            recommendation: 'adopt',
            completed: ['新增 sub(a, b)', '新增 clamp(x, min, max)'],
            supervisionFixes: 'S1 初稿误写成加法，已被督办当场拦下并自动打回修正',
            risksOrNotes: [],
          }),
        };
      }

      return { ok: true, hostId, text: '{}' };
    };

    // 1. 发起督办任务（开启 pauseAfterPlan 先停在谱子确认态）
    const paused = await startSupervisedRun({
      home,
      room: 'main',
      workspace: ws,
      peers: ['codex', 'claude', 'qoder'],
      prompt: '新增 sub 和 clamp 函数',
      pauseAfterPlan: true,
      verifyCmd: `${JSON.stringify(process.execPath)} -e "import('./math.js').then(m => { if (m.sub(9, 4) !== 5 || m.clamp(15, 0, 10) !== 10) process.exit(1); })"`,
      runnerFn: mockRunner,
    });

    assert.equal(paused.status, 'awaiting_plan');
    assert.equal(paused.supervisor, 'codex');
    assert.equal(paused.discussions.length, 3);
    assert.equal(paused.runbook.steps.length, 2);
    assert.equal(paused.runbook.steps[0].assignee, 'qoder');

    // 2. 人类过目《事件进行谱》，把 S1 改派给 claude 并点击开干
    const decided = await executeSupervisedRunbook({
      home,
      room: 'main',
      runId: paused.id,
      stepOverrides: [{ id: 'S1', assignee: 'claude' }],
      runnerFn: mockRunner,
    });

    assert.equal(decided.status, 'awaiting_decision');
    assert.equal(decided.runbook.steps[0].assignee, 'claude');
    assert.equal(decided.runbook.steps[0].attempts, 2, 'Supervisor caught drift on attempt 1 and auto-reworked on attempt 2');
    assert.ok(decided.runbook.steps[0].supervisorNotes.some(n => n.includes('督办纠偏')));
    assert.equal(decided.verify.ok, true);
    assert.equal(decided.decisionBrief.recommendation, 'adopt');
    assert.match(decided.decisionBrief.supervisionFixes, /被督办当场拦下/);

    // 采纳前主工作区依然干净未动
    assert.doesNotMatch(fs.readFileSync(path.join(ws, 'math.js'), 'utf8'), /sub/);

    // 3. 人类在《结案决策单》提一句话补充返工意见
    const reworked = await executeSupervisedRunbook({
      home,
      room: 'main',
      runId: paused.id,
      reworkInstruction: '顺便导出常量 VERSION = 3',
      runnerFn: mockRunner,
    });
    assert.equal(reworked.status, 'awaiting_decision');
    assert.equal(reworked.runbook.steps.length, 3);
    assert.match(reworked.diff, /\+export const VERSION = 3;/);

    // 4. 人类拍板批准采纳回主项目目录，临时沙箱自动销毁
    const adopted = applySupervisedRun({ home, room: 'main', runId: paused.id });
    assert.equal(adopted.ok, true);
    const mainMath = fs.readFileSync(path.join(ws, 'math.js'), 'utf8');
    assert.match(mainMath, /export function sub\(a, b\) \{ return a - b; \}/);
    assert.match(mainMath, /export function clamp/);
    assert.match(mainMath, /export const VERSION = 3;/);
    assert.equal(fs.existsSync(paused.worktreeDir), false);

    const saved = readRoomWorkflows(home, 'main')[0];
    assert.equal(saved.phase, 'adopted');
    assert.equal(saved.cleanedUp, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('cleanupSupervisedRun discards unapplied sandbox cleanly without touching main workspace', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-sup-clean-'));
  const ws = initTempGitRepo();
  try {
    const run = await startSupervisedRun({
      home,
      room: 'main',
      workspace: ws,
      peers: ['codex', 'qoder'],
      prompt: '试探性重构',
      pauseAfterPlan: true,
      runnerFn: async () => ({
        ok: true,
        text: JSON.stringify({ anchorGoal: '测试放弃', steps: [{ title: '步骤1', assignee: 'qoder', acceptance: 'ok' }] }),
      }),
    });
    assert.equal(fs.existsSync(run.worktreeDir), true);
    const cleaned = cleanupSupervisedRun({ home, room: 'main', runId: run.id });
    assert.equal(cleaned.run.phase, 'discarded');
    assert.equal(cleaned.run.cleanedUp, true);
    assert.equal(fs.existsSync(run.worktreeDir), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('invokePeerModel bridges DSH via live room wakeup and resolves when DSH replies', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-dsh-bridge-'));
  try {
    setTimeout(() => {
      postMessage({
        home,
        room: 'main',
        from: 'dsh-worker',
        to: ['human'],
        kind: 'info',
        text: '{"verdict":"pass","note":"DSH 桌面插件复核通过"}',
      });
    }, 80);

    const res = await invokePeerModel({
      home,
      room: 'main',
      hostId: 'dsh',
      prompt: '请作为监督模型核验当前改动',
      timeoutMs: 4000,
    });
    assert.equal(res.ok, true);
    assert.match(res.text, /DSH 桌面插件复核通过/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
