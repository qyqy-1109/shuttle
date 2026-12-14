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
  createWorktreeFromRef,
  removeIsolatedWorktree,
  syncWorktreeChangesToMain,
  mergeWorktreeIntoTarget,
  runVerifyCommand,
  readWorktreeBaseline,
  snapshotWorktreeCheckpoint,
  checkScopeViolations,
} from './git-sandbox.js';
import {
  CLI_PEER_HOSTS,
  SUPPORTED_PEER_HOSTS,
  HOST_LABELS,
  detectHeadlessRunners,
} from './cli-runner.js';
import { invokePeerModel } from './peer-bridge.js';
import {
  assertSubagentDepthAllowed,
  computeDagWaves,
  DEFAULT_SUBAGENT_CONCURRENCY,
} from './subagent.js';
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
  registerSubtaskAbortController,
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

function normScopeArray(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[,，\n]+/);
  return [...new Set(arr.map(s => String(s || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')).filter(Boolean))].slice(0, 10);
}

function normalizeRunbook(parsed, { taskPrompt, pool = [], workers, reviewer }) {
  const fallbackWorker = workers[0];
  const anchorGoal = typeof parsed?.anchorGoal === 'string' && parsed.anchorGoal.trim()
    ? parsed.anchorGoal.trim().slice(0, 260)
    : taskPrompt.slice(0, 220);

  const rawSteps = Array.isArray(parsed?.steps) && parsed.steps.length ? parsed.steps.slice(0, 6) : [
    {
      title: '完成核心需求实现与自检',
      assignee: fallbackWorker,
      whyAssignee: '主力编码推进',
      acceptance: '满足用户需求且不破坏既有功能',
    },
  ];

  const hasExplicitDag = rawSteps.some(st => Array.isArray(st?.dependsOn));
  const researchPool = pool.length ? pool : workers;
  const seenIds = new Set();

  const steps = rawSteps.map((st, idx) => {
    let id = typeof st?.id === 'string' && /^[A-Za-z0-9_-]{1,16}$/.test(st.id.trim())
      ? st.id.trim()
      : `S${idx + 1}`;
    while (seenIds.has(id)) id = `S${idx + 1}_${seenIds.size}`;
    seenIds.add(id);

    const rawKind = String(st?.kind || 'code').trim().toLowerCase();
    const kind = (rawKind === 'research' || rawKind === 'read' || rawKind === 'scout') ? 'research' : 'code';

    const candHost = String(st?.assignee || '').trim().toLowerCase();
    let assignee;
    if (kind === 'research') {
      assignee = SUPPORTED_PEER_HOSTS.includes(candHost) && researchPool.includes(candHost)
        ? candHost
        : (workers[idx % workers.length] || researchPool[0]);
    } else {
      assignee = SUPPORTED_PEER_HOSTS.includes(candHost) && workers.includes(candHost)
        ? candHost
        : workers[idx % workers.length];
    }

    return {
      id,
      kind, // 'research' | 'code'
      title: String(st?.title || `步骤 ${idx + 1}`).trim().slice(0, 140),
      assignee,
      assigneeName: HOST_LABELS[assignee] || assignee,
      whyAssignee: String(st?.whyAssignee || '按模型特点分配').trim().slice(0, 140),
      acceptance: String(st?.acceptance || (kind === 'research' ? '输出带文件路径的高密度摸底结论' : '代码改动符合本步目标且无越界修改')).trim().slice(0, 220),
      scope: kind === 'code' ? normScopeArray(st?.scope) : [],
      dependsOn: Array.isArray(st?.dependsOn)
        ? [...new Set(st.dependsOn.map(d => String(d || '').trim()).filter(Boolean))]
        : [],
      wave: 1,
      status: 'pending', // 'pending' | 'running' | 'supervising' | 'reworking' | 'done' | 'flagged' | 'cancelled'
      attempts: 0,
      summary: '',
      scopeViolations: [],
      supervisorNotes: [],
    };
  });

  // 向后兼容：若模型未显式给出 dependsOn，默认按声明顺序串行；若显式给出，则过滤无效依赖后按波次 DAG 调度
  const validIds = new Set(steps.map(s => s.id));
  if (!hasExplicitDag) {
    for (let i = 1; i < steps.length; i++) {
      steps[i].dependsOn = [steps[i - 1].id];
    }
  } else {
    for (const st of steps) {
      st.dependsOn = st.dependsOn.filter(d => d !== st.id && validIds.has(d));
    }
  }

  const waves = computeDagWaves(steps, { splitOverlappingCodeScopes: true });
  waves.forEach((waveSteps, wIdx) => {
    for (const st of waveSteps) st.wave = wIdx + 1;
  });

  const candRev = String(parsed?.reviewer || '').trim().toLowerCase();
  const finalReviewer = SUPPORTED_PEER_HOSTS.includes(candRev) ? candRev : reviewer;

  return {
    anchorGoal,
    rationale: typeof parsed?.rationale === 'string' ? parsed.rationale.trim().slice(0, 300) : '',
    reviewer: finalReviewer,
    waveCount: waves.length,
    steps,
  };
}

function linkStepAbort(parentSignal) {
  const ctrl = new AbortController();
  let cleanup = () => {};
  if (parentSignal) {
    if (parentSignal.aborted) {
      ctrl.abort();
    } else {
      const fn = () => ctrl.abort();
      parentSignal.addEventListener('abort', fn, { once: true });
      cleanup = () => {
        try { parentSignal.removeEventListener('abort', fn); } catch { /* ignore */ }
      };
    }
  }
  return { ctrl, cleanup };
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

// ── 阶段 1：碰头议事 + 督办按特点排《事件进行谱》（支持波次并行 DAG + 探路子 Agent） ──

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
  maxConcurrency = DEFAULT_SUBAGENT_CONCURRENCY,
  syncDirty = true,
  runnerFn = null,
  onUpdate = null,
} = {}) {
  assertSubagentDepthAllowed();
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
    maxConcurrency: Math.min(5, Math.max(1, Number(maxConcurrency) || DEFAULT_SUBAGENT_CONCURRENCY)),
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

  const callModel = (hostId, modelPrompt, phaseTag, round = 1, { readOnly = true, targetCwd = wtDir, stepSignal = signal } = {}) => {
    const timeoutMs = ((profiles.models?.[hostId]?.timeoutSec) || 240) * 1000;
    if (runnerFn) {
      return runnerFn({
        hostId,
        prompt: modelPrompt,
        cwd: targetCwd,
        mode: 'supervised',
        phase: phaseTag,
        round,
        readOnly,
        signal: stepSignal,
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
      cwd: targetCwd,
      userHome,
      timeoutMs,
      readOnly,
      signal: stepSignal,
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
          '\n请用 150 字以内精炼提出：1) 你建议分哪 1～4 步（哪些可先只读探路、哪些模块互相独立可并行写码）；2) 结合各成员特点，哪步适合交给谁；3) 最容易踩偏的一个风险点。',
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

    // 1B. 督办模型综合讨论与成员特点，拍板生成《事件进行谱》（支持 research 探路步 + dependsOn 并行波次 + scope 边界）
    runObj.phase = 'planning';
    runObj.activity = `督办 ${runObj.supervisorName} 正在综合各方意见制定《事件进行谱》…`;
    onUpdate?.(runObj);

    const traitsTable = formatProfilesPromptTable(profiles, roles.pool);
    const discussionBlock = runObj.discussions.length
      ? `\n【团队成员碰头分工建议】\n${runObj.discussions.map(d => `- ${d.name} (${d.hostId}): ${d.text}`).join('\n')}`
      : '';

    const planPrompt = [
      `你是本次任务的【专门监督模型（Supervisor）：${runObj.supervisorName}】。你本人只负责定谱、盯盘纠偏与最终总结，不亲自下场改业务代码，以保持注意力锚点绝对清醒不跑偏。`,
      '请只读浏览项目结构（严禁修改文件！），综合成员特点与讨论意见，制定一份精炼的《事件进行谱》（1～5 个步骤，不要过度拆碎）。',
      '【支持受控子 Agent 并发波次】：',
      '- 若任务涉及大仓摸底，可安排 1 步 `kind: "research"`（只读探路子 Agent）先摸清相关文件，再让后续编码步通过 `dependsOn` 依赖它；',
      '- 若多个编码步改的是**互不重叠的文件/目录**，可填写各自的 `scope` 白名单并共享相同 `dependsOn`（如 `[]` 或 `["S1"]`），系统会自动在同一波次用独立子 Worktree 并行写码并在验收后自动三方合流！',
      `\n【可调遣写码成员（code 步的 assignee 只能从以下列表中选）：${roles.workers.join(', ')}】`,
      `【团队全部成员特点画像】\n${traitsTable}`,
      discussionBlock,
      `\n【人类原始任务】\n${taskPrompt}`,
      '\n请**仅输出一个合法的 JSON 对象**（不要包裹多余解释），严格符合以下字段：',
      '```json',
      '{',
      '  "anchorGoal": "一句话写死本次任务的核心目标与绝对不能跑偏的边界红线",',
      '  "rationale": "一句话说明为什么这样按成员特点排兵布阵（含是否并行）",',
      `  "reviewer": "${roles.reviewer}",`,
      '  "steps": [',
      '    {',
      '      "id": "S1",',
      '      "kind": "code 或 research",',
      '      "title": "步骤具体要完成的事",',
      `      "assignee": "${roles.workers[0]}",`,
      '      "whyAssignee": "结合该模型特点说明指派理由",',
      '      "acceptance": "督办验收这一步时的硬标准（改什么、不准乱动什么）",',
      '      "scope": ["可选：本步允许改动的文件或目录路径"],',
      '      "dependsOn": []',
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
      pool: roles.pool,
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

// ── 阶段 2–4：波次并行子 Agent 执行 + 督办盯盘 + 三方合流 → 异构终审 → 《结案决策单》 ──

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
  assertSubagentDepthAllowed();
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

  // 若是人类在结案单上提了补充返工指令，往进行谱末尾追加一步定向返工（依赖之前所有步骤）
  if (reworkInstruction && reworkInstruction.trim()) {
    const worker = runObj.workers?.[0] || runObj.runbook.steps.find(s => s.kind !== 'research')?.assignee || runObj.supervisor;
    const prevIds = runObj.runbook.steps.map(s => s.id);
    const nextIdx = runObj.runbook.steps.length + 1;
    const prevMaxWave = Math.max(0, ...runObj.runbook.steps.map(s => Number(s.wave) || 1));
    runObj.runbook.steps.push({
      id: `S${nextIdx}`,
      kind: 'code',
      title: `按人类拍板反馈补充调整：${reworkInstruction.trim().slice(0, 100)}`,
      assignee: worker,
      assigneeName: HOST_LABELS[worker] || worker,
      whyAssignee: '响应人类拍板返工要求',
      acceptance: reworkInstruction.trim(),
      scope: [],
      dependsOn: prevIds,
      wave: prevMaxWave + 1,
      status: 'pending',
      attempts: 0,
      summary: '',
      scopeViolations: [],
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

  const callModel = (hostId, modelPrompt, phaseTag, round = 1, { readOnly = true, targetCwd = wtDir, stepSignal = signal } = {}) => {
    const timeoutMs = ((profiles.models?.[hostId]?.timeoutSec) || 240) * 1000;
    if (runnerFn) {
      return runnerFn({
        hostId,
        prompt: modelPrompt,
        cwd: targetCwd,
        mode: 'supervised',
        phase: phaseTag,
        round,
        readOnly,
        signal: stepSignal,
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
      cwd: targetCwd,
      userHome,
      timeoutMs,
      readOnly,
      signal: stepSignal,
      onActivity: (act) => {
        runObj.activity = `${HOST_LABELS[hostId] || hostId}: ${act}`;
        onUpdate?.(runObj);
      },
    });
  };

  const buildCompletedDigest = () => runObj.runbook.steps
    .filter(s => s.status === 'done')
    .map(s => {
      const tag = s.kind === 'research' ? '🔎 探路情报' : '💻 已改代码';
      return `- ${s.id} [${tag}] (${s.assigneeName}): ${s.title} -> ${s.summary || '已完成'}`;
    })
    .join('\n');

  const runSingleStep = async (step, { targetDir, stepBaseSha, stepSignal }) => {
    // 1. 只读探路子 Agent 步骤（零 Worktree 拷贝，直出精炼情报给下游步骤）
    if (step.kind === 'research') {
      step.attempts += 1;
      step.status = 'running';
      runObj.activity = `[${step.id}] 🔎 探路子 Agent ${step.assigneeName} 正在只读摸底：${step.title}`;
      saveWorkflowRun(home, roomId, runObj);
      onUpdate?.(runObj);

      const digest = buildCompletedDigest();
      const researchPrompt = [
        `你正在按团队《事件进行谱》执行第 ${step.id} 步【只读探路子 Agent】任务（严禁修改任何文件！）。`,
        `【总目标初心红线】\n${runObj.runbook.anchorGoal}`,
        digest ? `\n【前序已完成步骤】\n${digest}` : '',
        `\n【本步探路目标 (${step.id})】\n标题：${step.title}\n交付标准：${step.acceptance}`,
        '\n请输出 400 字以内的高密度摸底结论（列出关键文件路径、函数/数据结构位置与注意事项），供下游写码成员直接复用。',
      ].filter(Boolean).join('\n');

      const res = await callModel(step.assignee, researchPrompt, `research:${step.id}`, step.attempts, {
        readOnly: true,
        targetCwd: targetDir,
        stepSignal,
      });
      if (stepSignal.aborted || res.aborted) {
        step.status = 'cancelled';
        step.supervisorNotes.push('⏹ 该探路步骤已被中止');
        saveWorkflowRun(home, roomId, runObj);
        onUpdate?.(runObj);
        return { passed: false, aborted: true };
      }
      step.summary = (res.text || '').trim().slice(0, 1200);
      if (!res.ok && !step.summary) {
        step.status = 'flagged';
        step.supervisorNotes.push(`✗ 探路子 Agent 异常：${res.error || '无返回'}`);
      } else {
        step.status = 'done';
        step.supervisorNotes.push('✓ 只读探路完成，情报已注入下游步骤');
      }
      saveWorkflowRun(home, roomId, runObj);
      onUpdate?.(runObj);
      return { passed: step.status === 'done', aborted: false };
    }

    // 2. 编码子 Agent 步骤 + 督办盯盘 + scope 硬检 + 自动纠偏
    let fixHint = '';
    let passed = false;
    const maxAttempts = 1 + Math.max(0, Number(runObj.maxStepRetries) || 0);

    while (step.attempts < maxAttempts && !passed) {
      if (stepSignal.aborted || signal.aborted || isRunAborted(runId)) {
        step.status = 'cancelled';
        saveWorkflowRun(home, roomId, runObj);
        onUpdate?.(runObj);
        return { passed: false, aborted: true };
      }
      step.attempts += 1;
      step.status = step.attempts > 1 ? 'reworking' : 'running';
      runObj.activity = `[${step.id}] ${step.assigneeName} ${step.attempts > 1 ? '正在按督办意见纠偏重做' : '正在执行'}：${step.title}`;
      saveWorkflowRun(home, roomId, runObj);
      onUpdate?.(runObj);

      const completedDigest = buildCompletedDigest();
      const scopeHint = step.scope?.length
        ? `\n【允许改动的文件范围白名单（严禁越界改动范围外文件）】\n${step.scope.join(', ')}`
        : '';

      const execPrompt = [
        `你正在按团队《事件进行谱》执行第 ${step.id} 步编码任务（严禁执行 git commit / git push，只专注完成本步职责，不要越界乱改无关模块！）。`,
        `【总目标初心红线】\n${runObj.runbook.anchorGoal}`,
        completedDigest ? `\n【前序已完成步骤与探路情报】\n${completedDigest}` : '',
        `\n【你当前负责的步骤 ${step.id}】\n标题：${step.title}\n验收红线：${step.acceptance}`,
        scopeHint,
        fixHint ? `\n【⚠️ 监督模型打回纠偏指令（请务必修正）】\n${fixHint}` : '',
        '\n修改完成后，请用 3 句话以内总结你修改了哪些文件及关键改动点。',
      ].filter(Boolean).join('\n');

      const execRes = await callModel(step.assignee, execPrompt, `exec:${step.id}`, step.attempts, {
        readOnly: false,
        targetCwd: targetDir,
        stepSignal,
      });
      if (stepSignal.aborted || signal.aborted || isRunAborted(runId) || execRes.aborted) {
        step.status = 'cancelled';
        saveWorkflowRun(home, roomId, runObj);
        onUpdate?.(runObj);
        return { passed: false, aborted: true };
      }
      step.summary = (execRes.text || '').trim().slice(0, 500);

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

      // 督办盯盘核验（只读 + 本步真实增量 Diff + scope 越界硬检）
      step.status = 'supervising';
      runObj.activity = `[${step.id}] 督办 ${runObj.supervisorName} 正在核验本步增量改动与是否跑偏…`;
      onUpdate?.(runObj);

      const curDiff = getWorkspaceGitDiff({ workspace: targetDir, baseRef: stepBaseSha, maxDiffBytes: 42_000 });
      const violations = checkScopeViolations(curDiff.files || [], step.scope || []);
      step.scopeViolations = violations;

      const scopeViolationBlock = violations.length
        ? `\n【🚨 机器硬检发现越界改动（触碰了本步 scope 白名单之外的文件）】\n允许范围：${step.scope.join(', ')}\n实际越界文件：${violations.join(', ')}\n除非确有必要，否则请打回要求还原越界文件！`
        : '';

      const checkPrompt = [
        `你是【专门监督模型 ${runObj.supervisorName}】，请严格对着《事件进行谱》核验执行成员刚交上来的步骤 ${step.id}（只读核验，严禁修改任何文件！）。`,
        `【总目标初心红线】\n${runObj.runbook.anchorGoal}`,
        `【本步要求 (${step.id})】\n标题：${step.title}\n验收红线：${step.acceptance}`,
        `【执行成员 (${step.assigneeName}) 汇报】\n${step.summary || '（无文字汇报）'}`,
        scopeViolationBlock,
        curDiff.isGitRepo ? `\n【本步真实增量 Git Diff (+${curDiff.totalAdditions}/-${curDiff.totalDeletions})】\n\`\`\`diff\n${curDiff.diff || '（本步尚未产生文件变更）'}\n\`\`\`` : '',
        '\n请判断该步是否达成目标且没有注意力跑偏/越界破坏。仅输出如下 JSON：',
        '```json',
        '{ "verdict": "pass 或 rework", "note": "一句话核验评语", "fixInstruction": "若为 rework，给出具体的一句话纠偏指令；若 pass 则留空" }',
        '```',
      ].filter(Boolean).join('\n');

      const supRes = await callModel(runObj.supervisor, checkPrompt, `supervise:${step.id}`, step.attempts, {
        readOnly: true,
        targetCwd: targetDir,
        stepSignal,
      });
      if (stepSignal.aborted || signal.aborted || isRunAborted(runId) || supRes.aborted) {
        step.status = 'cancelled';
        saveWorkflowRun(home, roomId, runObj);
        onUpdate?.(runObj);
        return { passed: false, aborted: true };
      }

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
        if (violations.length) {
          step.supervisorNotes.push(`⚠ 范围提示：触碰了 scope 外文件 ${violations.join(', ')}`);
        }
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

    return { passed, aborted: false };
  };

  try {
    const baselineSha = runObj.baselineSha || (runObj.isGit ? readWorktreeBaseline(wtDir)?.baselineSha : null) || null;
    const waves = computeDagWaves(runObj.runbook.steps, { splitOverlappingCodeScopes: true });
    waves.forEach((ws, idx) => { for (const s of ws) s.wave = idx + 1; });
    runObj.runbook.waveCount = waves.length;

    const concurrencyCap = Math.min(5, Math.max(1, Number(runObj.maxConcurrency) || DEFAULT_SUBAGENT_CONCURRENCY));

    // 2. 按波次调度《事件进行谱》：单步波次直跑主沙箱；多步波次并发子 Agent 扇出 + 自动三方合流 + 消冲突！
    for (let wIdx = 0; wIdx < waves.length; wIdx++) {
      if (signal.aborted || isRunAborted(runId)) {
        return markCancelled(runObj, home, roomId, onUpdate);
      }
      const pendingInWave = waves[wIdx].filter(s => s.status !== 'done' && s.status !== 'cancelled');
      if (!pendingInWave.length) continue;

      const waveNum = wIdx + 1;

      // Case A：单步波次 或 非 Git 仓库（零额外子 Worktree 开销）
      if (pendingInWave.length === 1 || !runObj.isGit) {
        for (const step of pendingInWave) {
          if (signal.aborted || isRunAborted(runId)) {
            return markCancelled(runObj, home, roomId, onUpdate);
          }
          const { ctrl, cleanup } = linkStepAbort(signal);
          registerSubtaskAbortController(runId, step.id, ctrl);
          try {
            const stepBaseSha = (runObj.isGit && step.kind !== 'research')
              ? (snapshotWorktreeCheckpoint(wtDir, `shuttle:before-${step.id}`) || baselineSha)
              : null;
            await runSingleStep(step, { targetDir: wtDir, stepBaseSha, stepSignal: ctrl.signal });
          } finally {
            registerSubtaskAbortController(runId, step.id, null);
            cleanup();
          }
        }
        continue;
      }

      // Case B：多步并行波次（Wave Fan-out -> 各自隔离执行 & 督办验收 -> 顺序三方合入 stage + 冲突自动消解）
      const waveBaseSha = snapshotWorktreeCheckpoint(wtDir, `shuttle:wave-${waveNum}-base`) || baselineSha;
      const subWtRoot = path.join(path.resolve(home), 'worktrees', roomId, runId, `wave-${waveNum}`);
      runObj.activity = `Wave ${waveNum} · 并行派出 ${pendingInWave.length} 个子 Agent（${pendingInWave.map(s => `${s.id}:${s.assigneeName}`).join(' / ')}）…`;
      saveWorkflowRun(home, roomId, runObj);
      onUpdate?.(runObj);

      const waveResults = new Array(pendingInWave.length);
      let cursor = 0;

      const runSlot = async () => {
        while (cursor < pendingInWave.length) {
          const i = cursor++;
          const step = pendingInWave[i];
          const { ctrl, cleanup } = linkStepAbort(signal);
          registerSubtaskAbortController(runId, step.id, ctrl);

          let subWtDir = null;
          try {
            if (step.kind === 'research') {
              const r = await runSingleStep(step, { targetDir: wtDir, stepBaseSha: waveBaseSha, stepSignal: ctrl.signal });
              waveResults[i] = { step, subWtDir: null, ...r };
            } else {
              const created = createWorktreeFromRef({
                repoRoot: wtDir,
                ref: waveBaseSha,
                worktreeDir: path.join(subWtRoot, step.id),
                envSourceRoot: runObj.workspace,
              });
              subWtDir = created.worktreeDir;
              const r = await runSingleStep(step, { targetDir: subWtDir, stepBaseSha: created.baselineSha, stepSignal: ctrl.signal });
              waveResults[i] = { step, subWtDir, baseSha: created.baselineSha, ...r };
            }
          } catch (err) {
            step.status = 'flagged';
            step.supervisorNotes.push(`✗ 并行子任务异常：${err.message || err}`);
            waveResults[i] = { step, subWtDir, passed: false, aborted: false };
          } finally {
            registerSubtaskAbortController(runId, step.id, null);
            cleanup();
          }
        }
      };

      try {
        await Promise.all(Array.from({ length: Math.min(concurrencyCap, pendingInWave.length) }, runSlot));

        if (signal.aborted || isRunAborted(runId)) {
          return markCancelled(runObj, home, roomId, onUpdate);
        }

        // Fan-in：依次把本波次验收通过的并行写码子沙箱三方合入共享 stage 沙箱
        for (const wr of waveResults) {
          if (!wr || !wr.subWtDir || wr.step.kind === 'research' || wr.aborted) continue;
          if (wr.step.status !== 'done' && wr.step.status !== 'flagged') continue;
          const step = wr.step;
          runObj.activity = `Wave ${waveNum} · 正在三方合流 [${step.id}] ${step.assigneeName} 的并行改动…`;
          onUpdate?.(runObj);

          const mergeRes = mergeWorktreeIntoTarget({
            targetDir: wtDir,
            sourceDir: wr.subWtDir,
            baseRef: wr.baseSha || waveBaseSha,
            label: `shuttle:merge-${step.id}`,
          });

          if (mergeRes.ok) {
            if (mergeRes.mergedFiles.length) {
              step.supervisorNotes.push(`🔀 并行合流成功（自动三方合入 ${mergeRes.mergedFiles.length} 个文件）`);
            }
          } else {
            // 发现行级合并冲突：自动在干净 stage 上发起一次定向消冲突融合，再由督办复核！
            step.supervisorNotes.push(`⚠ 并行合流存在行级冲突（${mergeRes.conflicts.join(', ')}），正在自动消冲突融合…`);
            step.status = 'reworking';
            runObj.activity = `[${step.id}] ${step.assigneeName} 正在融合同波次并行冲突（${mergeRes.conflicts.join(', ')}）…`;
            saveWorkflowRun(home, roomId, runObj);
            onUpdate?.(runObj);

            const preResolveSha = snapshotWorktreeCheckpoint(wtDir, `shuttle:pre-resolve-${step.id}`) || waveBaseSha;
            const resolvePrompt = [
              `你刚完成的步骤 ${step.id}（${step.title}）在与同波次其他并行子 Agent 合并时，在以下文件发生了行级冲突：${mergeRes.conflicts.join(', ')}。`,
              '当前目录已经是融合了同波次其他步骤成果的最新干净代码，请你在**保留同波次队友全部改动**的前提下，将你的以下改动干净地手工融合进当前目录（严禁 git commit / git push）：',
              `【总目标初心红线】\n${runObj.runbook.anchorGoal}`,
              `【你原计划合入的补丁 Diff】\n\`\`\`diff\n${(mergeRes.sourceDiff || '').slice(0, 36_000)}\n\`\`\``,
              '\n融合完成后用 2 句话说明冲突已如何兼容处理。',
            ].join('\n');

            const resMerge = await callModel(step.assignee, resolvePrompt, `merge-resolve:${step.id}`, 1, {
              readOnly: false,
              targetCwd: wtDir,
              stepSignal: signal,
            });
            if (signal.aborted || isRunAborted(runId) || resMerge.aborted) {
              return markCancelled(runObj, home, roomId, onUpdate);
            }
            if (!resMerge.ok) {
              step.status = 'flagged';
              step.supervisorNotes.push(`✗ 自动消冲突失败：${resMerge.error || '无返回'}`);
            } else {
              const resolvedDiff = getWorkspaceGitDiff({ workspace: wtDir, baseRef: preResolveSha, maxDiffBytes: 36_000 });
              const supCheck = await callModel(
                runObj.supervisor,
                [
                  `你是【专门监督模型 ${runObj.supervisorName}】，步骤 ${step.id} 刚刚完成了并行合并消冲突，请只读复核融合后的改动是否完整且未破坏队友改动。`,
                  `【融合后增量 Diff】\n\`\`\`diff\n${resolvedDiff.diff || '（无变更）'}\n\`\`\``,
                  '仅输出 JSON：`{ "verdict": "pass 或 rework", "note": "一句话评语" }`',
                ].join('\n'),
                `supervise-merge:${step.id}`,
                1,
                { readOnly: true, targetCwd: wtDir, stepSignal: signal },
              );
              const vObj = extractJsonObject(supCheck.text);
              if (supCheck.ok && String(vObj?.verdict || '').toLowerCase() === 'pass') {
                snapshotWorktreeCheckpoint(wtDir, `shuttle:merged-resolved-${step.id}`);
                step.status = 'done';
                step.supervisorNotes.push(`✓ 冲突已融合并通过督办复核：${vObj.note || '无损融合'}`);
              } else {
                step.status = 'flagged';
                step.supervisorNotes.push(`⚠ 消冲突后督办未放行（已标存疑）：${vObj?.note || supCheck.error || '请人工检查冲突文件'}`);
              }
            }
          }
          saveWorkflowRun(home, roomId, runObj);
          onUpdate?.(runObj);
        }
      } finally {
        // 清理该波次全部短命子 Worktree
        for (const wr of waveResults) {
          if (wr?.subWtDir) {
            removeIsolatedWorktree({ repoRoot: wtDir, worktreeDir: wr.subWtDir });
          }
        }
        try { fs.rmSync(subWtRoot, { recursive: true, force: true }); } catch { /* ignore */ }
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
      `- ${s.id} [Wave ${s.wave || 1} · ${s.kind === 'research' ? '探路' : '编码'} · ${s.status === 'done' ? '通过' : s.status}] (${s.assigneeName}, ${s.attempts}次): ${s.title} | 督办记录: ${s.supervisorNotes.join(' ; ') || '顺畅'}`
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
    if (verifyFailed && recommendation === 'adopt') recommendation = 'rework';
    if ((hasFlagged || reviewFailed || !briefRes.ok) && recommendation === 'adopt') recommendation = 'caution';

    const risksOrNotes = Array.isArray(parsedBrief?.risksOrNotes)
      ? parsedBrief.risksOrNotes.map(x => String(x)).filter(Boolean)
      : [];
    if (hasFlagged) risksOrNotes.push('存在督办标为「存疑待审」或已中止的步骤，采纳前请仔细检查 Diff');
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
