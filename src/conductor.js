import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ValidationError } from './errors.js';
import { defaultShuttleHome, getActiveRoom, DEFAULT_MAIN_ROOM } from './workspace.js';
import { readRoomSnapshot } from './room.js';
import {
  runGitSafe,
  getWorkspaceGitDiff,
  createIsolatedWorktree,
  removeIsolatedWorktree,
  syncWorktreeChangesToMain,
  runVerifyCommand,
  readWorktreeBaseline,
  snapshotWorktreeCheckpoint,
} from './git-sandbox.js';
import {
  CLI_PEER_HOSTS,
  SUPPORTED_PEER_HOSTS,
  HOST_LABELS,
  detectHeadlessRunners,
} from './cli-runner.js';
import { invokePeerModel } from './peer-bridge.js';
import {
  readProfiles,
  selectRolesByProfile,
  formatProfilesPromptTable,
} from './profiles.js';
import {
  setLiveWorkflowRun,
  readRoomWorkflows,
  saveWorkflowRun,
  beginRunAbortController,
  endRunAbortController,
  isRunAborted,
} from './workflow-store.js';

export function extractJsonObject(rawText) {
  const s = String(rawText || '').trim();
  if (!s) return null;

  // 1. 优先匹配 ```json ... ``` 代码块
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fenced && fenced[1]) {
    try {
      const obj = JSON.parse(fenced[1].trim());
      if (obj && typeof obj === 'object') return obj;
    } catch { /* try brace scan */ }
  }

  // 2. 扫描最外层平衡花括号 { ... }
  const first = s.indexOf('{');
  if (first < 0) return null;
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = first; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const candidate = s.slice(first, i + 1);
        try {
          const obj = JSON.parse(candidate);
          if (obj && typeof obj === 'object') return obj;
        } catch { /* keep scanning if nested malformed */ }
      }
    }
  }
  return null;
}

function resolveSupervisedPool({ peers, userHome = os.homedir(), excludeHost = '', runnerFn = null }) {
  const ex = String(excludeHost || '').toLowerCase();
  const detected = runnerFn ? null : detectHeadlessRunners({ userHome });
  const worktreePeers = runnerFn
    ? [...CLI_PEER_HOSTS]
    : CLI_PEER_HOSTS.filter(h => detected[h]?.available);

  if (Array.isArray(peers) && peers.length) {
    const valid = [...new Set(peers.map(p => String(p || '').trim().replace(/^@+/, '').toLowerCase()).filter(h => SUPPORTED_PEER_HOSTS.includes(h)))];
    if (valid.length) return { pool: valid, worktreePeers };
  }
  if (runnerFn) {
    return { pool: CLI_PEER_HOSTS.slice(0, 3).filter(h => h !== ex), worktreePeers };
  }
  const avail = CLI_PEER_HOSTS.filter(h => h !== ex && detected[h]?.available);
  if (avail.length) return { pool: avail, worktreePeers };
  if (!worktreePeers.length) {
    throw new ValidationError('本机未检测到可用的 CLI 模型（Codex / Claude Code / Qoder CLI / agy CLI）');
  }
  return { pool: worktreePeers, worktreePeers };
}

function normalizeRunbook(parsed, { taskPrompt, workers, reviewer }) {
  const fallbackWorker = workers[0];
  const anchorGoal = typeof parsed?.anchorGoal === 'string' && parsed.anchorGoal.trim()
    ? parsed.anchorGoal.trim().slice(0, 260)
    : taskPrompt.slice(0, 220);

  const rawSteps = Array.isArray(parsed?.steps) && parsed.steps.length ? parsed.steps.slice(0, 5) : [
    {
      title: '完成核心需求实现与自检',
      assignee: fallbackWorker,
      whyAssignee: '主力编码推进',
      acceptance: '满足用户需求且不破坏既有功能',
    },
  ];

  const steps = rawSteps.map((st, idx) => {
    const candHost = String(st?.assignee || '').trim().toLowerCase();
    const assignee = SUPPORTED_PEER_HOSTS.includes(candHost) && workers.includes(candHost)
      ? candHost
      : workers[idx % workers.length];
    return {
      id: `S${idx + 1}`,
      title: String(st?.title || `步骤 ${idx + 1}`).trim().slice(0, 140),
      assignee,
      assigneeName: HOST_LABELS[assignee] || assignee,
      whyAssignee: String(st?.whyAssignee || '按模型特点分配').trim().slice(0, 140),
      acceptance: String(st?.acceptance || '代码改动符合本步目标且无越界修改').trim().slice(0, 220),
      status: 'pending', // 'pending' | 'running' | 'supervising' | 'reworking' | 'done' | 'flagged'
      attempts: 0,
      summary: '',
      supervisorNotes: [],
    };
  });

  const candRev = String(parsed?.reviewer || '').trim().toLowerCase();
  const finalReviewer = SUPPORTED_PEER_HOSTS.includes(candRev) ? candRev : reviewer;

  return {
    anchorGoal,
    rationale: typeof parsed?.rationale === 'string' ? parsed.rationale.trim().slice(0, 300) : '',
    reviewer: finalReviewer,
    steps,
  };
}

function markCancelled(runObj, home, roomId, onUpdate) {
  runObj.status = 'cancelled';
  runObj.phase = 'cancelled';
  runObj.error = '已被用户中止';
  runObj.activity = '已被用户中止';
  runObj.finishedAt = Date.now();
  saveWorkflowRun(home, roomId, runObj);
  setLiveWorkflowRun(runObj.id, null);
  onUpdate?.(runObj);
  return runObj;
}

// ── 阶段 1：碰头议事 + 督办按特点排《事件进行谱》 ────────────────────

export async function startSupervisedRun({
  home = defaultShuttleHome(),
  userHome = os.homedir(),
  room,
  workspace,
  from = 'human',
  excludeHost = '',
  peers,
  prompt,
  verifyCmd = '',
  supervisor: overrideSupervisor = null,
  reviewer: overrideReviewer = null,
  discussBeforePlan,
  pauseAfterPlan,
  maxStepRetries,
  syncDirty = true,
  runnerFn = null,
  onUpdate = null,
} = {}) {
  const taskPrompt = String(prompt || '').trim();
  if (!taskPrompt) {
    throw new ValidationError('请填写任务目标或需求描述 (prompt)');
  }
  const roomId = room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const snap = readRoomSnapshot({ home, room: roomId });
  const rawWs = workspace || snap?.workspace || process.cwd();
  if (!rawWs || !fs.existsSync(rawWs)) {
    throw new ValidationError('当前房间未绑定有效的项目目录，请先在顶部绑定项目路径');
  }

  const profiles = readProfiles(home);
  const { pool, worktreePeers } = resolveSupervisedPool({ peers, userHome, excludeHost, runnerFn });
  const roles = selectRolesByProfile({
    peers: pool,
    worktreePeers,
    profiles,
    overrideSupervisor,
    overrideReviewer,
  });

  const shouldDiscuss = discussBeforePlan !== undefined ? Boolean(discussBeforePlan) : Boolean(profiles.tuning.discussBeforePlan);
  const shouldPause = pauseAfterPlan !== undefined ? Boolean(pauseAfterPlan) : Boolean(profiles.tuning.pauseAfterPlan);
  const retryCap = maxStepRetries !== undefined
    ? Math.min(3, Math.max(0, Number(maxStepRetries)))
    : profiles.tuning.maxStepRetries;

  const top = runGitSafe(path.resolve(rawWs), ['rev-parse', '--show-toplevel']);
  const isGit = Boolean(top.ok && top.stdout.trim());
  const repoRoot = isGit ? path.resolve(top.stdout.trim()) : path.resolve(rawWs);

  const runId = `S-${randomBytes(3).toString('hex')}`;
  const wtDir = isGit
    ? path.join(path.resolve(home), 'worktrees', roomId, runId, 'stage')
    : repoRoot;

  if (isGit) {
    createIsolatedWorktree({ repoRoot, worktreeDir: wtDir, syncDirty });
  }
  const baselineSha = isGit ? (readWorktreeBaseline(wtDir)?.baselineSha || null) : null;

  const runObj = {
    id: runId,
    kind: 'supervised',
    roomId,
    workspace: repoRoot.replace(/\\/g, '/'),
    worktreeDir: wtDir.replace(/\\/g, '/'),
    baselineSha,
    isGit,
    from,
    prompt: taskPrompt,
    verifyCmd: String(verifyCmd || '').trim(),
    peers: roles.pool,
    supervisor: roles.supervisor,
    supervisorName: HOST_LABELS[roles.supervisor] || roles.supervisor,
    workers: roles.workers,
    reviewer: roles.reviewer,
    reviewerName: HOST_LABELS[roles.reviewer] || roles.reviewer,
    maxStepRetries: retryCap,
    pauseAfterPlan: shouldPause,
    phase: shouldDiscuss && roles.pool.length >= 2 ? 'discussing' : 'planning',
    status: 'running', // 'running' | 'awaiting_plan' | 'awaiting_decision' | 'done' | 'cancelled' | 'error'
    activity: shouldDiscuss && roles.pool.length >= 2 ? '各模型正在碰头讨论拆解思路…' : '督办正在制定《事件进行谱》…',
    discussions: [],
    runbook: null,
    verify: null,
    finalReview: null,
    decisionBrief: null,
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
    diff: '',
    appliedAt: !isGit ? Date.now() : null,
    cleanedUp: !isGit,
    createdAt: Date.now(),
    finishedAt: null,
    error: null,
  };

  const abortCtrl = beginRunAbortController(runId);
  const { signal } = abortCtrl;
  setLiveWorkflowRun(runId, runObj);
  saveWorkflowRun(home, roomId, runObj);
  onUpdate?.(runObj);

  const callModel = (hostId, modelPrompt, phaseTag, round = 1, { readOnly = true } = {}) => {
    const timeoutMs = ((profiles.models?.[hostId]?.timeoutSec) || 240) * 1000;
    if (runnerFn) {
      return runnerFn({
        hostId,
        prompt: modelPrompt,
        cwd: wtDir,
        mode: 'supervised',
        phase: phaseTag,
        round,
        readOnly,
        signal,
        onActivity: (act) => {
          runObj.activity = `${HOST_LABELS[hostId] || hostId}: ${act}`;
          onUpdate?.(runObj);
        },
      });
    }
    return invokePeerModel({
      home,
      room: roomId,
      hostId,
      prompt: modelPrompt,
      cwd: wtDir,
      userHome,
      timeoutMs,
      readOnly,
      signal,
      onActivity: (act) => {
        runObj.activity = `${HOST_LABELS[hostId] || hostId}: ${act}`;
        onUpdate?.(runObj);
      },
    });
  };

  let handedOff = false;
  try {
    // 1A. 碰头议事（若有 >=2 个模型且开启讨论，强制只读）
    if (shouldDiscuss && roles.pool.length >= 2) {
      const traitsTable = formatProfilesPromptTable(profiles, roles.pool);
      const proposals = await Promise.all(roles.pool.map(async (hostId) => {
        const p = [
          '你们团队刚接到人类发布的新任务，现在是【开局碰头讨论分工阶段】（只读快速扫一眼相关文件，严禁修改任何文件！）。',
          `【本次参与团队及各自特点】\n${traitsTable}`,
          `\n【人类任务】\n${taskPrompt}`,
          '\n请用 150 字以内精炼提出：1) 你建议分哪 1～3 步推进；2) 结合各成员快慢与特长，哪步适合交给谁；3) 最容易踩偏的一个风险点。',
        ].join('\n');
        try {
          const r = await callModel(hostId, p, 'discuss', 1, { readOnly: true });
          return { hostId, name: HOST_LABELS[hostId] || hostId, ok: Boolean(r.ok), text: r.text || r.error || '' };
        } catch (err) {
          return { hostId, name: HOST_LABELS[hostId] || hostId, ok: false, text: `（未返回建议：${err.message}）` };
        }
      }));
      if (signal.aborted || isRunAborted(runId)) {
        return markCancelled(runObj, home, roomId, onUpdate);
      }
      runObj.discussions = proposals.filter(x => x.text);
    }

    // 1B. 督办模型综合讨论与成员特点，拍板生成《事件进行谱》（强制只读）
    runObj.phase = 'planning';
    runObj.activity = `督办 ${runObj.supervisorName} 正在综合各方意见制定《事件进行谱》…`;
    onUpdate?.(runObj);

    const traitsTable = formatProfilesPromptTable(profiles, roles.pool);
    const discussionBlock = runObj.discussions.length
      ? `\n【团队成员碰头分工建议】\n${runObj.discussions.map(d => `- ${d.name} (${d.hostId}): ${d.text}`).join('\n')}`
      : '';

    const planPrompt = [
      `你是本次任务的【专门监督模型（Supervisor）：${runObj.supervisorName}】。你本人只负责定谱、盯盘纠偏与最终总结，不亲自下场改业务代码，以保持注意力锚点绝对清醒不跑偏。`,
      '请只读浏览项目结构（严禁修改文件！），综合成员特点与讨论意见，制定一份精炼的《事件进行谱》（1～4 个有序步骤，不要过度拆碎）。',
      `\n【可调遣执行成员（assignee 只能从以下列表中选）：${roles.workers.join(', ')}】`,
      `【团队全部成员特点画像】\n${traitsTable}`,
      discussionBlock,
      `\n【人类原始任务】\n${taskPrompt}`,
      '\n请**仅输出一个合法的 JSON 对象**（不要包裹多余解释），严格符合以下字段：',
      '```json',
      '{',
      '  "anchorGoal": "一句话写死本次任务的核心目标与绝对不能跑偏的边界红线",',
      '  "rationale": "一句话说明为什么这样按成员特点排兵布阵",',
      `  "reviewer": "${roles.reviewer}",`,
      '  "steps": [',
      '    {',
      '      "title": "步骤具体要完成的事",',
      `      "assignee": "${roles.workers[0]}",`,
      '      "whyAssignee": "结合该模型快慢/思考/编码特点说明指派理由",',
      '      "acceptance": "督办验收这一步时的硬标准（改什么、不准乱动什么）"',
      '    }',
      '  ]',
      '}',
      '```',
    ].filter(Boolean).join('\n');

    const planRes = await callModel(roles.supervisor, planPrompt, 'plan', 1, { readOnly: true });
    if (signal.aborted || isRunAborted(runId) || planRes.aborted) {
      return markCancelled(runObj, home, roomId, onUpdate);
    }
    if (!planRes.ok && !planRes.text?.trim()) {
      throw new Error(`督办 ${runObj.supervisorName} 制定《事件进行谱》失败：${planRes.error || '模型未返回任何内容'}`);
    }

    const parsedPlan = extractJsonObject(planRes.text);
    if (!parsedPlan || !Array.isArray(parsedPlan.steps) || !parsedPlan.steps.length) {
      if (!planRes.ok) {
        throw new Error(`督办 ${runObj.supervisorName} 定谱异常：${planRes.error || '返回格式无效'}`);
      }
    }

    runObj.runbook = normalizeRunbook(parsedPlan, {
      taskPrompt,
      workers: roles.workers,
      reviewer: roles.reviewer,
    });
    if (!parsedPlan) {
      runObj.runbook.rationale = `⚠️ 督办未返回标准 JSON，已自动兜底为单步推进（原始输出：${String(planRes.text || '').slice(0, 80)}）`;
    }
    runObj.reviewer = runObj.runbook.reviewer;
    runObj.reviewerName = HOST_LABELS[runObj.reviewer] || runObj.reviewer;
    saveWorkflowRun(home, roomId, runObj);
    onUpdate?.(runObj);

    if (shouldPause) {
      runObj.phase = 'awaiting_plan';
      runObj.status = 'awaiting_plan';
      runObj.activity = '《事件进行谱》已就绪，等待你确认或调整分工后开干';
      saveWorkflowRun(home, roomId, runObj);
      setLiveWorkflowRun(runId, null);
      onUpdate?.(runObj);
      return runObj;
    }

    handedOff = true;
    return await executeSupervisedRunbook({
      home,
      userHome,
      room: roomId,
      runId,
      runnerFn,
      onUpdate,
    });
  } catch (err) {
    if (signal.aborted || isRunAborted(runId)) {
      return markCancelled(runObj, home, roomId, onUpdate);
    }
    runObj.status = 'error';
    runObj.phase = 'error';
    runObj.error = err.message || String(err);
    runObj.activity = runObj.error;
    runObj.finishedAt = Date.now();
    saveWorkflowRun(home, roomId, runObj);
    setLiveWorkflowRun(runId, null);
    onUpdate?.(runObj);
    return runObj;
  } finally {
    if (!handedOff) endRunAbortController(runId);
  }
}

// ── 阶段 2–4：按谱督办盯盘 → 异构终审 → 督办呈交《结案决策单》 ──────

export async function executeSupervisedRunbook({
  home = defaultShuttleHome(),
  userHome = os.homedir(),
  room,
  runId,
  stepOverrides = null, // 可选：人类确认谱子时手动调整的 steps [{ id, assignee, title, acceptance }]
  reworkInstruction = '', // 可选：人类看完结案单后要求补充返工的一句话指令
  runnerFn = null,
  onUpdate = null,
} = {}) {
  const roomId = room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const runs = readRoomWorkflows(home, roomId);
  const runObj = runs.find(r => r.id === runId && r.kind === 'supervised');
  if (!runObj) {
    throw new ValidationError(`未找到督办记录 "${runId}"`);
  }
  if (!runObj.runbook || !Array.isArray(runObj.runbook.steps)) {
    throw new ValidationError('该督办记录尚未生成《事件进行谱》');
  }

  const profiles = readProfiles(home);
  const wtDir = path.resolve(runObj.worktreeDir);
  if (!fs.existsSync(wtDir)) {
    throw new ValidationError('该任务的隔离沙箱目录已清理，请重新发起任务');
  }

  // 应用人类在谱子确认阶段调整的指派或标题
  if (Array.isArray(stepOverrides) && stepOverrides.length) {
    for (const ov of stepOverrides) {
      const target = runObj.runbook.steps.find(s => s.id === ov.id);
      if (!target) continue;
      if (ov.assignee && SUPPORTED_PEER_HOSTS.includes(String(ov.assignee).toLowerCase())) {
        const h = String(ov.assignee).toLowerCase();
        target.assignee = h;
        target.assigneeName = HOST_LABELS[h] || h;
      }
      if (typeof ov.title === 'string' && ov.title.trim()) target.title = ov.title.trim();
      if (typeof ov.acceptance === 'string' && ov.acceptance.trim()) target.acceptance = ov.acceptance.trim();
    }
  }

  // 若是人类在结案单上提了补充返工指令，往进行谱末尾追加一步定向返工
  if (reworkInstruction && reworkInstruction.trim()) {
    const worker = runObj.workers?.[0] || runObj.runbook.steps[0]?.assignee || runObj.supervisor;
    const nextIdx = runObj.runbook.steps.length + 1;
    runObj.runbook.steps.push({
      id: `S${nextIdx}`,
      title: `按人类拍板反馈补充调整：${reworkInstruction.trim().slice(0, 100)}`,
      assignee: worker,
      assigneeName: HOST_LABELS[worker] || worker,
      whyAssignee: '响应人类拍板返工要求',
      acceptance: reworkInstruction.trim(),
      status: 'pending',
      attempts: 0,
      summary: '',
      supervisorNotes: [],
    });
  }

  const abortCtrl = beginRunAbortController(runId);
  const { signal } = abortCtrl;

  runObj.status = 'running';
  runObj.phase = 'executing';
  runObj.error = null;
  setLiveWorkflowRun(runId, runObj);
  saveWorkflowRun(home, roomId, runObj);
  onUpdate?.(runObj);

  const callModel = (hostId, modelPrompt, phaseTag, round = 1, { readOnly = true } = {}) => {
    const timeoutMs = ((profiles.models?.[hostId]?.timeoutSec) || 240) * 1000;
    if (runnerFn) {
      return runnerFn({
        hostId,
        prompt: modelPrompt,
        cwd: wtDir,
        mode: 'supervised',
        phase: phaseTag,
        round,
        readOnly,
        signal,
        onActivity: (act) => {
          runObj.activity = `${HOST_LABELS[hostId] || hostId}: ${act}`;
          onUpdate?.(runObj);
        },
      });
    }
    return invokePeerModel({
      home,
      room: roomId,
      hostId,
      prompt: modelPrompt,
      cwd: wtDir,
      userHome,
      timeoutMs,
      readOnly,
      signal,
      onActivity: (act) => {
        runObj.activity = `${HOST_LABELS[hostId] || hostId}: ${act}`;
        onUpdate?.(runObj);
      },
    });
  };

  try {
    const baselineSha = runObj.baselineSha || (runObj.isGit ? readWorktreeBaseline(wtDir)?.baselineSha : null) || null;

    // 2. 按《事件进行谱》逐拍执行 + 督办盯盘纠偏（每步独立基线，督办只看本步真增量 Diff）
    for (const step of runObj.runbook.steps) {
      if (step.status === 'done') continue;
      if (signal.aborted || isRunAborted(runId)) {
        return markCancelled(runObj, home, roomId, onUpdate);
      }

      const stepBaseSha = runObj.isGit
        ? (snapshotWorktreeCheckpoint(wtDir, `shuttle:before-${step.id}`) || baselineSha)
        : null;

      let fixHint = '';
      let passed = false;
      const maxAttempts = 1 + Math.max(0, Number(runObj.maxStepRetries) || 0);

      while (step.attempts < maxAttempts && !passed) {
        if (signal.aborted || isRunAborted(runId)) {
          return markCancelled(runObj, home, roomId, onUpdate);
        }
        step.attempts += 1;
        step.status = step.attempts > 1 ? 'reworking' : 'running';
        runObj.activity = `[${step.id}] ${step.assigneeName} ${step.attempts > 1 ? '正在按督办意见纠偏重做' : '正在执行'}：${step.title}`;
        saveWorkflowRun(home, roomId, runObj);
        onUpdate?.(runObj);

        const completedDigest = runObj.runbook.steps
          .filter(s => s.status === 'done')
          .map(s => `- ${s.id} (${s.assigneeName}): ${s.title} -> ${s.summary || '已完成'}`)
          .join('\n');

        const execPrompt = [
          `你正在按团队《事件进行谱》执行第 ${step.id} 步编码任务（严禁执行 git commit / git push，只专注完成本步职责，不要越界乱改无关模块！）。`,
          `【总目标初心红线】\n${runObj.runbook.anchorGoal}`,
          completedDigest ? `\n【前序已完成步骤】\n${completedDigest}` : '',
          `\n【你当前负责的步骤 ${step.id}】\n标题：${step.title}\n验收红线：${step.acceptance}`,
          fixHint ? `\n【⚠️ 监督模型打回纠偏指令（请务必修正）】\n${fixHint}` : '',
          '\n修改完成后，请用 3 句话以内总结你修改了哪些文件及关键改动点。',
        ].filter(Boolean).join('\n');

        const execRes = await callModel(step.assignee, execPrompt, `exec:${step.id}`, step.attempts, { readOnly: false });
        if (signal.aborted || isRunAborted(runId) || execRes.aborted) {
          return markCancelled(runObj, home, roomId, onUpdate);
        }
        step.summary = (execRes.text || '').trim().slice(0, 500);

        // 执行成员本身进程失败/超时：绝不走督办橡皮图章，直接记账并决定重试或标存疑
        if (!execRes.ok) {
          const errMsg = execRes.error || '编码执行异常退出';
          step.supervisorNotes.push(`✗ 执行异常 (#${step.attempts})：${errMsg}`);
          if (step.attempts < maxAttempts) {
            fixHint = `上次执行失败（${errMsg}），请重新检查代码并完成本步改动`;
            saveWorkflowRun(home, roomId, runObj);
            onUpdate?.(runObj);
            continue;
          }
          step.status = 'flagged';
          saveWorkflowRun(home, roomId, runObj);
          onUpdate?.(runObj);
          break;
        }

        // 督办盯盘核验（强制只读，只看初心红线 + 本步要求 + 本步真实增量 Diff）
        step.status = 'supervising';
        runObj.activity = `[${step.id}] 督办 ${runObj.supervisorName} 正在核验本步增量改动与是否跑偏…`;
        onUpdate?.(runObj);

        const curDiff = getWorkspaceGitDiff({ workspace: wtDir, baseRef: stepBaseSha, maxDiffBytes: 42_000 });
        const checkPrompt = [
          `你是【专门监督模型 ${runObj.supervisorName}】，请严格对着《事件进行谱》核验执行成员刚交上来的步骤 ${step.id}（只读核验，严禁修改任何文件！）。`,
          `【总目标初心红线】\n${runObj.runbook.anchorGoal}`,
          `【本步要求 (${step.id})】\n标题：${step.title}\n验收红线：${step.acceptance}`,
          `【执行成员 (${step.assigneeName}) 汇报】\n${step.summary || '（无文字汇报）'}`,
          curDiff.isGitRepo ? `\n【本步真实增量 Git Diff (+${curDiff.totalAdditions}/-${curDiff.totalDeletions})】\n\`\`\`diff\n${curDiff.diff || '（本步尚未产生文件变更）'}\n\`\`\`` : '',
          '\n请判断该步是否达成目标且没有注意力跑偏/越界破坏。仅输出如下 JSON：',
          '```json',
          '{ "verdict": "pass 或 rework", "note": "一句话核验评语", "fixInstruction": "若为 rework，给出具体的一句话纠偏指令；若 pass 则留空" }',
          '```',
        ].filter(Boolean).join('\n');

        const supRes = await callModel(runObj.supervisor, checkPrompt, `supervise:${step.id}`, step.attempts, { readOnly: true });
        if (signal.aborted || isRunAborted(runId) || supRes.aborted) {
          return markCancelled(runObj, home, roomId, onUpdate);
        }

        // 督办模型失败或返回非标准 verdict 时，绝不默认判 pass，必须显式标为存疑待人工复核！
        if (!supRes.ok) {
          step.status = 'flagged';
          step.supervisorNotes.push(`⚠ 督办核验异常（未自动放行）：${supRes.error || '督办未返回有效结果'}`);
          saveWorkflowRun(home, roomId, runObj);
          onUpdate?.(runObj);
          break;
        }

        const verdictObj = extractJsonObject(supRes.text);
        const verdictVal = String(verdictObj?.verdict || '').trim().toLowerCase();
        if (verdictVal !== 'pass' && verdictVal !== 'rework') {
          step.status = 'flagged';
          step.supervisorNotes.push(`⚠ 督办未返回标准 verdict JSON（已标存疑，请人工复核）：${String(supRes.text || '').slice(0, 140)}`);
          saveWorkflowRun(home, roomId, runObj);
          onUpdate?.(runObj);
          break;
        }

        if (verdictVal === 'pass') {
          passed = true;
          step.status = 'done';
          if (verdictObj.note) step.supervisorNotes.push(`✓ 督办放行：${String(verdictObj.note).trim()}`);
        } else {
          fixHint = String(verdictObj.fixInstruction || verdictObj.note || '请严格按本步验收红线修正').trim();
          step.supervisorNotes.push(`↺ 督办纠偏 (#${step.attempts})：${fixHint}`);
          if (step.attempts >= maxAttempts) {
            step.status = 'flagged';
          }
        }
        saveWorkflowRun(home, roomId, runObj);
        onUpdate?.(runObj);
      }
    }

    if (signal.aborted || isRunAborted(runId)) {
      return markCancelled(runObj, home, roomId, onUpdate);
    }

    // 3. 确定性硬验证 verifyCmd + 异构终审挑刺（基于任务总基线 baselineSha 计算纯净总 Diff）
    runObj.phase = 'reviewing';
    if (runObj.verifyCmd) {
      runObj.activity = `正在实跑自动验证命令：${runObj.verifyCmd}`;
      onUpdate?.(runObj);
      runObj.verify = await runVerifyCommand(runObj.verifyCmd, { cwd: wtDir, timeoutMs: 90_000, signal });
      if (signal.aborted || isRunAborted(runId) || runObj.verify.aborted) {
        return markCancelled(runObj, home, roomId, onUpdate);
      }
    }

    const finalDiff = getWorkspaceGitDiff({ workspace: wtDir, baseRef: baselineSha, maxDiffBytes: 100_000 });
    runObj.files = finalDiff.files || [];
    runObj.totalAdditions = finalDiff.totalAdditions || 0;
    runObj.totalDeletions = finalDiff.totalDeletions || 0;
    runObj.diff = finalDiff.diff || '';

    runObj.activity = `终审官 ${runObj.reviewerName} 正在对总改动做异构挑刺审查…`;
    onUpdate?.(runObj);

    const revPrompt = [
      `你是本次任务的【异构终审官 ${runObj.reviewerName}】（只读审查，严禁修改任何文件！）。`,
      `【人类原始需求】\n${runObj.prompt}`,
      `【初心红线】\n${runObj.runbook.anchorGoal}`,
      runObj.verify ? `【自动测试命令结果】${runObj.verify.summary}\n${runObj.verify.outputTail || ''}` : '',
      finalDiff.isGitRepo ? `\n【最终总 Git Diff】\n\`\`\`diff\n${(finalDiff.diff || '').slice(0, 45_000)}\n\`\`\`` : '',
      '\n请用 200 字以内直接挑刺：是否存在漏掉的边界条件、回归隐患或未完成项？若确实扎实无硬伤也请直说。',
    ].filter(Boolean).join('\n');

    const revRes = await callModel(runObj.reviewer, revPrompt, 'review', 1, { readOnly: true });
    if (signal.aborted || isRunAborted(runId) || revRes.aborted) {
      return markCancelled(runObj, home, roomId, onUpdate);
    }
    const reviewFailed = !revRes.ok && !revRes.text?.trim();
    runObj.finalReview = {
      reviewer: runObj.reviewer,
      reviewerName: runObj.reviewerName,
      ok: !reviewFailed,
      error: reviewFailed ? (revRes.error || '终审执行失败') : null,
      text: (revRes.text || '').trim(),
    };

    // 4. 督办浓缩输出《结案决策单》端给人类拍板（强制只读）
    runObj.phase = 'summarizing';
    runObj.activity = `督办 ${runObj.supervisorName} 正在为你浓缩《结案决策单》…`;
    onUpdate?.(runObj);

    const stepsReport = runObj.runbook.steps.map(s =>
      `- ${s.id} [${s.status === 'done' ? '通过' : '存疑'}] (${s.assigneeName}, ${s.attempts}次): ${s.title} | 督办记录: ${s.supervisorNotes.join(' ; ') || '顺畅'}`
    ).join('\n');

    const reviewDigest = reviewFailed
      ? `⚠️ 终审官执行失败（未完成独立终审）：${runObj.finalReview.error}`
      : (runObj.finalReview.text || '（终审官未返回意见）');

    const briefPrompt = [
      `你是【专门监督模型 ${runObj.supervisorName}】。团队已跑完《事件进行谱》与终审，请把全过程杂音滤掉，为人类浓缩一份清爽拍板的《结案决策单》（严禁修改文件！）。`,
      `【人类原始任务】\n${runObj.prompt}`,
      `【进行谱执行账单】\n${stepsReport}`,
      runObj.verify ? `【验证命令结果】${runObj.verify.summary}` : '',
      `【终审官 (${runObj.reviewerName}) 挑刺意见】\n${reviewDigest}`,
      '\n请**仅输出一个合法的 JSON 对象**：',
      '```json',
      '{',
      '  "headline": "一句话向人类汇报最终成果与状态",',
      '  "recommendation": "adopt 或 caution 或 rework",',
      '  "completed": ["已完成的核心点1", "已完成的核心点2"],',
      '  "supervisionFixes": "简述督办中途是否拦住了跑偏或做了什么纠偏（若一次顺畅通过则写：全程按谱一次通过，未发生方向漂移）",',
      '  "risksOrNotes": ["需要人类拍板前留意的风险或终审指出的注意点（无则留空数组）"]',
      '}',
      '```',
    ].filter(Boolean).join('\n');

    const briefRes = await callModel(runObj.supervisor, briefPrompt, 'brief', 1, { readOnly: true });
    if (signal.aborted || isRunAborted(runId) || briefRes.aborted) {
      return markCancelled(runObj, home, roomId, onUpdate);
    }
    const parsedBrief = extractJsonObject(briefRes.text);
    const hasFlagged = runObj.runbook.steps.some(s => s.status !== 'done');
    const verifyFailed = Boolean(runObj.verify && !runObj.verify.ok);

    let recommendation = ['adopt', 'caution', 'rework'].includes(parsedBrief?.recommendation)
      ? parsedBrief.recommendation
      : (verifyFailed ? 'rework' : (hasFlagged || reviewFailed || !briefRes.ok ? 'caution' : 'adopt'));
    // 硬性守卫：有存疑步骤、自动验证失败、终审挂掉或结案汇总失败时，禁止盲目推荐 adopt
    if (verifyFailed && recommendation === 'adopt') recommendation = 'rework';
    if ((hasFlagged || reviewFailed || !briefRes.ok) && recommendation === 'adopt') recommendation = 'caution';

    const risksOrNotes = Array.isArray(parsedBrief?.risksOrNotes)
      ? parsedBrief.risksOrNotes.map(x => String(x)).filter(Boolean)
      : [];
    if (hasFlagged) risksOrNotes.push('存在督办标为「存疑待审」的步骤，采纳前请仔细检查 Diff');
    if (reviewFailed) risksOrNotes.push(`异构终审未能完成：${runObj.finalReview.error}`);
    if (!briefRes.ok) risksOrNotes.push(`督办结案摘要生成失败：${briefRes.error || '未知错误'}`);

    runObj.decisionBrief = {
      headline: String(parsedBrief?.headline || (briefRes.text || '已完成进行谱流程，请审阅 Diff 后拍板').slice(0, 140)).trim(),
      recommendation,
      completed: Array.isArray(parsedBrief?.completed) ? parsedBrief.completed.map(x => String(x)) : [],
      supervisionFixes: String(parsedBrief?.supervisionFixes || '').trim(),
      risksOrNotes: [...new Set(risksOrNotes)],
    };

    runObj.phase = 'awaiting_decision';
    runObj.status = runObj.isGit ? 'awaiting_decision' : 'done';
    runObj.finishedAt = Date.now();
    runObj.activity = '《结案决策单》已呈交，等待你拍板';
    saveWorkflowRun(home, roomId, runObj);
    setLiveWorkflowRun(runId, null);
    onUpdate?.(runObj);
    return runObj;
  } catch (err) {
    if (signal.aborted || isRunAborted(runId)) {
      return markCancelled(runObj, home, roomId, onUpdate);
    }
    runObj.status = 'error';
    runObj.phase = 'error';
    runObj.error = err.message || String(err);
    runObj.activity = runObj.error;
    runObj.finishedAt = Date.now();
    saveWorkflowRun(home, roomId, runObj);
    setLiveWorkflowRun(runId, null);
    onUpdate?.(runObj);
    return runObj;
  } finally {
    endRunAbortController(runId);
  }
}

export function applySupervisedRun({
  home = defaultShuttleHome(),
  room,
  runId,
  cleanupAfterApply = true,
  force = false,
} = {}) {
  const roomId = room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const runs = readRoomWorkflows(home, roomId);
  const runObj = runs.find(r => r.id === runId && r.kind === 'supervised');
  if (!runObj) throw new ValidationError(`未找到督办记录 "${runId}"`);

  const repoRoot = path.resolve(runObj.workspace);
  const wtDir = path.resolve(runObj.worktreeDir);
  const syncRes = runObj.isGit
    ? syncWorktreeChangesToMain({ repoRoot, worktreeDir: wtDir, force })
    : { appliedFiles: [], deletedFiles: [] };

  runObj.status = 'done';
  runObj.phase = 'adopted';
  runObj.appliedAt = Date.now();

  if (cleanupAfterApply && runObj.isGit) {
    removeIsolatedWorktree({ repoRoot, worktreeDir: wtDir });
    try { fs.rmSync(path.join(path.resolve(home), 'worktrees', roomId, runId), { recursive: true, force: true }); } catch { /* ignore */ }
    runObj.cleanedUp = true;
  }

  saveWorkflowRun(home, roomId, runObj);
  return { ok: true, run: runObj, ...syncRes };
}

export function cleanupSupervisedRun({
  home = defaultShuttleHome(),
  room,
  runId,
} = {}) {
  const roomId = room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const runs = readRoomWorkflows(home, roomId);
  const runObj = runs.find(r => r.id === runId && r.kind === 'supervised');
  if (!runObj) throw new ValidationError(`未找到督办记录 "${runId}"`);

  if (runObj.isGit && runObj.worktreeDir) {
    removeIsolatedWorktree({
      repoRoot: runObj.workspace ? path.resolve(runObj.workspace) : null,
      worktreeDir: runObj.worktreeDir,
    });
    try { fs.rmSync(path.join(path.resolve(home), 'worktrees', roomId, runId), { recursive: true, force: true }); } catch { /* ignore */ }
  }
  runObj.cleanedUp = true;
  runObj.status = 'done';
  runObj.phase = 'discarded';
  saveWorkflowRun(home, roomId, runObj);
  return { ok: true, run: runObj };
}
