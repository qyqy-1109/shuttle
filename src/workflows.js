import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ValidationError } from './errors.js';
import { defaultShuttleHome, getActiveRoom, DEFAULT_MAIN_ROOM } from './workspace.js';
import { readRoomSnapshot, postMessage, joinRoom } from './room.js';
import {
  runGitSafe,
  getWorkspaceGitDiff,
  createIsolatedWorktree,
  removeIsolatedWorktree,
  syncWorktreeChangesToMain,
  runVerifyCommand,
  readWorktreeBaseline,
} from './git-sandbox.js';
import {
  CLI_PEER_HOSTS,
  SUPPORTED_PEER_HOSTS,
  HOST_LABELS,
  detectHeadlessRunners,
  runDirectPeerCli,
} from './cli-runner.js';
import { invokePeerModel } from './peer-bridge.js';
import {
  assertSubagentDepthAllowed,
  normalizeSubagentTasks,
  computeDagWaves,
  runSubagentPool,
  resolveDefaultSubagentHosts,
  DEFAULT_SUBAGENT_CONCURRENCY,
} from './subagent.js';
import { formatPersonaPrompt } from './persona.js';
import { formatBulletinSnippet } from './bulletin.js';
import {
  setLiveWorkflowRun,
  readRoomWorkflows,
  saveWorkflowRun,
  clearRoomWorkflows,
  beginRunAbortController,
  endRunAbortController,
  isRunAborted,
  cancelWorkflowRun,
  cancelSubagentTask,
  reconcileStaleWorkflowRuns,
} from './workflow-store.js';

export { readRoomWorkflows, clearRoomWorkflows, cancelWorkflowRun, cancelSubagentTask, reconcileStaleWorkflowRuns };

function resolveAvailablePeers({ peers, userHome = os.homedir(), excludeHost = '', runnerFn = null, requireCli = false }) {
  const ex = String(excludeHost || '').toLowerCase();
  const allowedList = requireCli ? CLI_PEER_HOSTS : SUPPORTED_PEER_HOSTS;
  if (Array.isArray(peers) && peers.length) {
    const norm = [...new Set(peers.map(p => String(p || '').trim().replace(/^@+/, '').toLowerCase()).filter(Boolean))];
    const valid = norm.filter(h => allowedList.includes(h));
    if (!valid.length) {
      throw new ValidationError(
        requireCli
          ? `同题沙箱写码比武需要支持独立 CLI 的模型（codex / claude / qoder / agy CLI；收到：${peers.join(', ')}）`
          : `未指定有效的外援模型（可选：codex, claude, qoder, dsh, antigravity；收到：${peers.join(', ')}）`,
      );
    }
    return valid;
  }
  if (runnerFn) {
    return CLI_PEER_HOSTS.filter(h => h !== ex).slice(0, 2);
  }
  const detected = detectHeadlessRunners({ userHome });
  const avail = CLI_PEER_HOSTS.filter(h => h !== ex && detected[h]?.available);
  if (!avail.length) {
    const anyAvail = CLI_PEER_HOSTS.filter(h => detected[h]?.available);
    if (!anyAvail.length) {
      throw new ValidationError('本机未检测到可用的无头 CLI（Codex / Claude Code / Qoder CLI / agy CLI）');
    }
    return anyAvail;
  }
  return avail;
}

function recordPeerRoomMessage({ home, roomId, hostId, role = 'reviewer', text }) {
  const agentId = `${hostId}-peer`;
  try { joinRoom({ home, room: roomId, agentId, host: hostId, role }); } catch { /* ignore */ }
  try {
    postMessage({
      home,
      room: roomId,
      from: agentId,
      to: ['human'],
      kind: 'info',
      text,
    });
  } catch { /* ignore */ }
}

// ── 模式 1：零切屏「喊外援」（交叉审查 / 快速咨询） ──────────────────

export async function runPeerConsult({
  home = defaultShuttleHome(),
  userHome = os.homedir(),
  room,
  workspace,
  from = 'human',
  excludeHost = '',
  peers,
  mode = 'review',
  prompt,
  includeGitDiff = true,
  timeoutMs = 240_000,
  runnerFn = null,
  onUpdate = null,
} = {}) {
  const question = String(prompt || '').trim();
  if (!question && mode !== 'review') {
    throw new ValidationError('请提供咨询或审查的问题内容 (prompt)');
  }
  const roomId = room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const snap = readRoomSnapshot({ home, room: roomId });
  const ws = workspace || snap?.workspace || process.cwd();
  const chosenPeers = resolveAvailablePeers({ peers, userHome, excludeHost, runnerFn });

  let diffSnippet = '';
  let diffMeta = null;
  if (includeGitDiff || mode === 'review') {
    const diffRes = getWorkspaceGitDiff({ workspace: ws, maxDiffBytes: 36_000 });
    if (diffRes.isGitRepo && diffRes.diff.trim()) {
      diffMeta = {
        branch: diffRes.branch,
        filesCount: diffRes.files.length,
        totalAdditions: diffRes.totalAdditions,
        totalDeletions: diffRes.totalDeletions,
        truncated: diffRes.truncated,
      };
      diffSnippet = `\n\n【当前工作区未提交 Git Diff（分支 ${diffRes.branch}，+${diffRes.totalAdditions}/-${diffRes.totalDeletions}）】\n\`\`\`diff\n${diffRes.diff}\n\`\`\``;
    }
  }

  const runId = `C-${randomBytes(3).toString('hex')}`;
  const abortCtrl = beginRunAbortController(runId);
  const { signal } = abortCtrl;

  const runObj = {
    id: runId,
    kind: mode === 'review' ? 'review' : 'consult',
    roomId,
    workspace: ws ? path.resolve(ws).replace(/\\/g, '/') : null,
    from,
    prompt: question || '请审查当前代码改动，指出潜在 Bug、边界遗漏与改进建议。',
    diffMeta,
    peers: chosenPeers,
    status: 'running',
    createdAt: Date.now(),
    finishedAt: null,
    items: Object.fromEntries(chosenPeers.map(h => [h, {
      hostId: h,
      name: HOST_LABELS[h] || h,
      status: 'running',
      activity: '正在独立分析…',
      text: '',
      error: null,
      durationMs: 0,
    }])),
  };
  setLiveWorkflowRun(runId, runObj);
  saveWorkflowRun(home, roomId, runObj);
  onUpdate?.(runObj);

  const execRunner = runnerFn || ((opts) => invokePeerModel({ ...opts, home, room: roomId, userHome, timeoutMs, readOnly: true, signal }));

  try {
    await Promise.all(chosenPeers.map(async (hostId) => {
      const item = runObj.items[hostId];
      const fullPrompt = [
        mode === 'review'
          ? '你正在作为独立外援架构师进行严格的代码审查（只读分析，不要修改任何文件）。请直接指出真实 Bug、并发/边界风险、回归隐患与具体修复建议，少说客套话：'
          : '你正在作为独立技术外援回答主驾驶的问题（只读分析，不要修改文件），请直接给出高密度结论：',
        `\n【任务/问题】\n${runObj.prompt}`,
        diffSnippet,
      ].filter(Boolean).join('\n');

      try {
        const res = await execRunner({
          hostId,
          prompt: fullPrompt,
          cwd: ws,
          mode: runObj.kind,
          round: 1,
          readOnly: true,
          signal,
          onActivity: (act) => {
            item.activity = act;
            onUpdate?.(runObj);
          },
        });
        item.status = res.ok ? 'done' : 'error';
        item.text = res.text || '';
        item.error = res.error || null;
        item.durationMs = res.durationMs || 0;
        item.activity = res.ok ? '已完成' : (res.error || '执行失败');
        if (res.text && !signal.aborted) {
          recordPeerRoomMessage({
            home,
            roomId,
            hostId,
            role: 'reviewer',
            text: `【外援${mode === 'review' ? '审查' : '咨询'} · ${HOST_LABELS[hostId] || hostId}】\n${res.text}`,
          });
        }
      } catch (err) {
        item.status = 'error';
        item.error = err.message || String(err);
        item.activity = item.error;
      }
      onUpdate?.(runObj);
    }));

    runObj.status = (signal.aborted || isRunAborted(runId)) ? 'cancelled' : 'done';
    runObj.finishedAt = Date.now();
    saveWorkflowRun(home, roomId, runObj);
    setLiveWorkflowRun(runId, null);
    onUpdate?.(runObj);
    return runObj;
  } finally {
    endRunAbortController(runId);
  }
}

// ── 模式 2：「智囊团圆桌会诊」（R1 独立盲评 + R2 交叉挑刺） ──────────

export async function runRoundtableDebate({
  home = defaultShuttleHome(),
  userHome = os.homedir(),
  room,
  workspace,
  from = 'human',
  excludeHost = '',
  peers,
  topic,
  rounds = 2,
  includeGitDiff = false,
  timeoutMs = 240_000,
  runnerFn = null,
  onUpdate = null,
} = {}) {
  const cleanTopic = String(topic || '').trim();
  if (!cleanTopic) {
    throw new ValidationError('请填写圆桌会诊议题或难题描述 (topic)');
  }
  const roomId = room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const snap = readRoomSnapshot({ home, room: roomId });
  const ws = workspace || snap?.workspace || process.cwd();
  const chosenPeers = resolveAvailablePeers({ peers, userHome, excludeHost, runnerFn });
  const totalRounds = chosenPeers.length >= 2 && Number(rounds) >= 2 ? 2 : 1;

  let diffSnippet = '';
  if (includeGitDiff) {
    const diffRes = getWorkspaceGitDiff({ workspace: ws, maxDiffBytes: 28_000 });
    if (diffRes.isGitRepo && diffRes.diff.trim()) {
      diffSnippet = `\n\n【关联代码 Git Diff】\n\`\`\`diff\n${diffRes.diff}\n\`\`\``;
    }
  }

  const runId = `D-${randomBytes(3).toString('hex')}`;
  const abortCtrl = beginRunAbortController(runId);
  const { signal } = abortCtrl;

  const runObj = {
    id: runId,
    kind: 'debate',
    roomId,
    workspace: ws ? path.resolve(ws).replace(/\\/g, '/') : null,
    from,
    prompt: cleanTopic,
    peers: chosenPeers,
    rounds: totalRounds,
    currentRound: 1,
    status: 'running',
    createdAt: Date.now(),
    finishedAt: null,
    items: Object.fromEntries(chosenPeers.map(h => [h, {
      hostId: h,
      name: HOST_LABELS[h] || h,
      status: 'running',
      activity: '第 1 轮：独立盲评中…',
      round1: '',
      round2: '',
      error: null,
      durationMs: 0,
    }])),
  };
  setLiveWorkflowRun(runId, runObj);
  saveWorkflowRun(home, roomId, runObj);
  onUpdate?.(runObj);

  const execRunner = runnerFn || ((opts) => invokePeerModel({ ...opts, home, room: roomId, userHome, timeoutMs, readOnly: true, signal }));

  try {
    await Promise.all(chosenPeers.map(async (hostId) => {
      const item = runObj.items[hostId];
      const r1Prompt = [
        '你正在参加异构多模型「智囊团圆桌会诊」第 1 轮（独立盲评阶段）。只读分析项目与问题，严禁修改任何文件！',
        '请直接亮明你的核心诊断、技术判断与具体方案（条理清晰，控制在 400 字以内）：',
        `\n【会诊议题】\n${cleanTopic}`,
        diffSnippet,
      ].filter(Boolean).join('\n');

      try {
        const res = await execRunner({
          hostId,
          prompt: r1Prompt,
          cwd: ws,
          mode: 'debate',
          round: 1,
          readOnly: true,
          signal,
          onActivity: (act) => {
            item.activity = `R1 · ${act}`;
            onUpdate?.(runObj);
          },
        });
        item.round1 = res.text || '';
        item.durationMs += res.durationMs || 0;
        if (!res.ok && !res.text) {
          item.status = 'error';
          item.error = res.error || '第 1 轮盲评失败';
          item.activity = item.error;
        } else {
          item.activity = totalRounds > 1 ? '等待其他成员完成 R1…' : '已完成';
          if (totalRounds === 1) item.status = 'done';
          if (!signal.aborted) {
            recordPeerRoomMessage({
              home,
              roomId,
              hostId,
              role: 'lead',
              text: `【🧠 会诊 R1 · 独立盲评（${item.name}）】\n${item.round1}`,
            });
          }
        }
      } catch (err) {
        item.status = 'error';
        item.error = err.message || String(err);
        item.activity = item.error;
      }
      onUpdate?.(runObj);
    }));

    const r1Survivors = chosenPeers.filter(h => runObj.items[h].round1);
    if (!signal.aborted && !isRunAborted(runId) && totalRounds >= 2 && r1Survivors.length >= 2) {
      runObj.currentRound = 2;
      onUpdate?.(runObj);

      await Promise.all(r1Survivors.map(async (hostId) => {
        const item = runObj.items[hostId];
        item.activity = '第 2 轮：交叉挑刺与收敛中…';
        onUpdate?.(runObj);

        const othersText = r1Survivors
          .filter(other => other !== hostId)
          .map(other => `--- 来自 ${HOST_LABELS[other] || other} 的第 1 轮方案 ---\n${runObj.items[other].round1}`)
          .join('\n\n');

        const r2Prompt = [
          '你正在参加「智囊团圆桌会诊」第 2 轮（交叉挑刺与拍板阶段）。严禁修改文件。',
          `【原始议题】\n${cleanTopic}`,
          `\n【你（${item.name}）在第 1 轮的观点】\n${item.round1}`,
          `\n【其他模型在第 1 轮的独立观点】\n${othersText}`,
          '\n请严格按以下 3 点给出高密度回复（拒绝和稀泥客套）：',
          '1. **挑刺与盲区**：直接指出其他模型方案里的漏洞、过度设计或忽略的边界；',
          '2. **自我修正**：对方哪一点说得比你准、你愿意吸收修正？',
          '3. **最终拍板建议**：给人类的一锤定音落地建议。',
        ].join('\n');

        try {
          const res = await execRunner({
            hostId,
            prompt: r2Prompt,
            cwd: ws,
            mode: 'debate',
            round: 2,
            readOnly: true,
            signal,
            onActivity: (act) => {
              item.activity = `R2 · ${act}`;
              onUpdate?.(runObj);
            },
          });
          item.round2 = res.text || '';
          item.durationMs += res.durationMs || 0;
          item.status = res.ok || res.text ? 'done' : 'error';
          if (!res.ok && !res.text) item.error = res.error || '第 2 轮挑刺失败';
          item.activity = item.status === 'done' ? '已完成两轮会诊' : item.error;
          if (item.round2 && !signal.aborted) {
            recordPeerRoomMessage({
              home,
              roomId,
              hostId,
              role: 'reviewer',
              text: `【🔥 会诊 R2 · 交叉挑刺与最终建议（${item.name}）】\n${item.round2}`,
            });
          }
        } catch (err) {
          item.status = 'error';
          item.error = err.message || String(err);
          item.activity = item.error;
        }
        onUpdate?.(runObj);
      }));
    } else if (!signal.aborted && totalRounds >= 2) {
      // R1 仅剩 <2 位幸存者时，把幸存者状态收口为 done 而非停在 running
      for (const h of r1Survivors) {
        runObj.items[h].status = 'done';
        runObj.items[h].activity = '已完成 R1（其他成员未返回，跳过 R2）';
      }
    }

    runObj.status = (signal.aborted || isRunAborted(runId)) ? 'cancelled' : 'done';
    runObj.finishedAt = Date.now();
    saveWorkflowRun(home, roomId, runObj);
    setLiveWorkflowRun(runId, null);
    onUpdate?.(runObj);
    return runObj;
  } finally {
    endRunAbortController(runId);
  }
}

// ── 模式 3：「独立 Worktree 隔离写码 / 同题比武」 ────────────────────

export async function runWorktreeArena({
  home = defaultShuttleHome(),
  userHome = os.homedir(),
  room,
  workspace,
  from = 'human',
  excludeHost = '',
  peers,
  prompt,
  verifyCmd = '',
  syncDirty = true,
  timeoutMs = 300_000,
  runnerFn = null,
  onUpdate = null,
} = {}) {
  const taskPrompt = String(prompt || '').trim();
  if (!taskPrompt) {
    throw new ValidationError('请填写开发需求描述 (prompt)');
  }
  const roomId = room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const snap = readRoomSnapshot({ home, room: roomId });
  const rawWs = workspace || snap?.workspace || process.cwd();
  if (!rawWs || !fs.existsSync(rawWs)) {
    throw new ValidationError('当前房间未绑定有效的项目目录，请先在顶部绑定项目路径');
  }
  const chosenPeers = resolveAvailablePeers({ peers, userHome, excludeHost, runnerFn, requireCli: true });
  const top = runGitSafe(path.resolve(rawWs), ['rev-parse', '--show-toplevel']);
  const isGit = Boolean(top.ok && top.stdout.trim());
  if (!isGit && chosenPeers.length > 1) {
    throw new ValidationError('多模型同时写码比武要求目标目录是 Git 仓库（至少有 1 次初始 commit），以便物理隔离防撞车');
  }
  const repoRoot = isGit ? path.resolve(top.stdout.trim()) : path.resolve(rawWs);
  const useDirectInPlace = !isGit;

  const runId = `A-${randomBytes(3).toString('hex')}`;
  const wtBaseDir = path.join(path.resolve(home), 'worktrees', roomId, runId);
  const abortCtrl = beginRunAbortController(runId);
  const { signal } = abortCtrl;

  const runObj = {
    id: runId,
    kind: 'arena',
    roomId,
    workspace: repoRoot.replace(/\\/g, '/'),
    from,
    prompt: taskPrompt,
    verifyCmd: String(verifyCmd || '').trim(),
    peers: chosenPeers,
    status: 'running',
    appliedHost: useDirectInPlace ? chosenPeers[0] : null,
    appliedAt: useDirectInPlace ? Date.now() : null,
    cleanedUp: useDirectInPlace,
    createdAt: Date.now(),
    finishedAt: null,
    items: Object.fromEntries(chosenPeers.map(h => [h, {
      hostId: h,
      name: HOST_LABELS[h] || h,
      worktreeDir: (useDirectInPlace ? repoRoot : path.join(wtBaseDir, h)).replace(/\\/g, '/'),
      status: 'running',
      activity: useDirectInPlace ? '正在直接修改项目代码…' : '正在创建独立 Git Worktree 沙箱…',
      summary: '',
      verify: null,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      diff: '',
      error: null,
      durationMs: 0,
    }])),
  };
  setLiveWorkflowRun(runId, runObj);
  saveWorkflowRun(home, roomId, runObj);
  onUpdate?.(runObj);

  const execRunner = runnerFn || ((opts) => runDirectPeerCli({ ...opts, userHome, timeoutMs, readOnly: false, signal }));

  try {
    await Promise.all(chosenPeers.map(async (hostId) => {
      const item = runObj.items[hostId];
      const wtDir = useDirectInPlace ? repoRoot : path.join(wtBaseDir, hostId);
      const t0 = Date.now();
      try {
        if (signal.aborted) {
          item.status = 'error';
          item.error = '任务已被中止';
          item.activity = '已中止';
          return;
        }
        if (!useDirectInPlace) {
          createIsolatedWorktree({ repoRoot, worktreeDir: wtDir, syncDirty });
        }
        const baseSha = !useDirectInPlace ? (readWorktreeBaseline(wtDir)?.baselineSha || null) : null;
        item.activity = useDirectInPlace ? '正在项目中编码…' : '已在独立沙箱开始编码…';
        onUpdate?.(runObj);

        const arenaPrompt = [
          '你正在目录中执行编码任务（严禁执行 git commit / git push，直接修改代码文件即可）。',
          runObj.verifyCmd ? `完成后系统会自动运行验证命令：\`${runObj.verifyCmd}\`（你也可以自行运行测试确认通过）。` : '',
          `\n【开发任务】\n${taskPrompt}`,
          '\n完成后请用简短几句话总结修改了哪些文件与核心实现思路。',
        ].filter(Boolean).join('\n');

        const res = await execRunner({
          hostId,
          prompt: arenaPrompt,
          cwd: wtDir,
          mode: 'arena',
          round: 1,
          readOnly: false,
          signal,
          onActivity: (act) => {
            item.activity = act;
            onUpdate?.(runObj);
          },
        });

        item.summary = res.text || '';
        if (!res.ok && !res.text) {
          item.error = res.error || '编码进程异常退出';
        }
        if (signal.aborted || res.aborted) {
          item.status = 'error';
          item.error = '任务已被中止';
          item.activity = '已中止';
          item.durationMs = Date.now() - t0;
          return;
        }

        if (runObj.verifyCmd) {
          item.status = 'verifying';
          item.activity = `正在实跑验证：${runObj.verifyCmd}`;
          onUpdate?.(runObj);
          item.verify = await runVerifyCommand(runObj.verifyCmd, { cwd: wtDir, timeoutMs: 90_000, signal });
        }

        const diffRes = getWorkspaceGitDiff({ workspace: wtDir, baseRef: baseSha, maxDiffBytes: 100_000 });
        item.files = diffRes.files || [];
        item.totalAdditions = diffRes.totalAdditions || 0;
        item.totalDeletions = diffRes.totalDeletions || 0;
        item.diff = diffRes.diff || '';
        item.durationMs = Date.now() - t0;
        item.status = item.error && !item.files.length ? 'error' : 'done';
        item.activity = item.verify
          ? (item.verify.ok ? '✓ 验证通过 · 待对比采纳' : `✗ 验证未通过 (exit ${item.verify.exitCode})`)
          : `改动 ${item.files.length} 个文件 (+${item.totalAdditions}/-${item.totalDeletions})`;

        const vBadge = item.verify ? (item.verify.ok ? '✅ 验证通过' : `❌ 验证失败 (exit ${item.verify.exitCode})`) : '📦 已生成改动';
        recordPeerRoomMessage({
          home,
          roomId,
          hostId,
          role: 'worker',
          text: `【⚔️ 比武沙箱交付 · ${item.name}】${vBadge} · 变更 ${item.files.length} 个文件 (+${item.totalAdditions}/-${item.totalDeletions})\n${item.summary || ''}`,
        });
      } catch (err) {
        item.status = 'error';
        item.error = err.message || String(err);
        item.activity = item.error;
        item.durationMs = Date.now() - t0;
      }
      onUpdate?.(runObj);
    }));

    runObj.status = (signal.aborted || isRunAborted(runId)) ? 'cancelled' : 'done';
    runObj.finishedAt = Date.now();
    saveWorkflowRun(home, roomId, runObj);
    setLiveWorkflowRun(runId, null);
    onUpdate?.(runObj);
    return runObj;
  } finally {
    endRunAbortController(runId);
  }
}

export function applyArenaCandidate({
  home = defaultShuttleHome(),
  room,
  runId,
  hostId,
  cleanupAfterApply = true,
  force = false,
} = {}) {
  const roomId = room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const h = String(hostId || '').toLowerCase();
  const runs = readRoomWorkflows(home, roomId);
  const runObj = runs.find(r => r.id === runId && r.kind === 'arena');
  if (!runObj) throw new ValidationError(`未找到比武记录 "${runId}"`);
  const cand = runObj.items?.[h];
  if (!cand) throw new ValidationError(`比武记录 "${runId}" 中不存在候选模型 "${hostId}"`);

  const repoRoot = path.resolve(runObj.workspace);
  const wtDir = path.resolve(cand.worktreeDir);
  const syncRes = syncWorktreeChangesToMain({ repoRoot, worktreeDir: wtDir, force });

  runObj.appliedHost = h;
  runObj.appliedAt = Date.now();

  if (cleanupAfterApply) {
    for (const item of Object.values(runObj.items || {})) {
      if (item?.worktreeDir) removeIsolatedWorktree({ repoRoot, worktreeDir: item.worktreeDir });
    }
    try { fs.rmSync(path.join(path.resolve(home), 'worktrees', roomId, runId), { recursive: true, force: true }); } catch { /* ignore */ }
    runObj.cleanedUp = true;
  }

  saveWorkflowRun(home, roomId, runObj);
  return { ok: true, run: runObj, appliedHost: h, ...syncRes };
}

export function cleanupArenaRun({
  home = defaultShuttleHome(),
  room,
  runId,
} = {}) {
  const roomId = room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const runs = readRoomWorkflows(home, roomId);
  const runObj = runs.find(r => r.id === runId && r.kind === 'arena');
  if (!runObj) throw new ValidationError(`未找到比武记录 "${runId}"`);
  const repoRoot = runObj.workspace ? path.resolve(runObj.workspace) : null;
  for (const item of Object.values(runObj.items || {})) {
    if (item?.worktreeDir) removeIsolatedWorktree({ repoRoot, worktreeDir: item.worktreeDir });
  }
  try { fs.rmSync(path.join(path.resolve(home), 'worktrees', roomId, runId), { recursive: true, force: true }); } catch { /* ignore */ }
  runObj.cleanedUp = true;
  saveWorkflowRun(home, roomId, runObj);
  return { ok: true, run: runObj };
}

// ── 模式 4：受控异构子 Agent 扇出分治（Fan-out / Fan-in，支持混合 read/code 与波次依赖） ──

export async function runFanoutSubagents({
  home = defaultShuttleHome(),
  userHome = os.homedir(),
  room,
  workspace,
  from = 'human',
  excludeHost = '',
  peers,
  prompt = '',
  tasks = [],
  maxConcurrency = DEFAULT_SUBAGENT_CONCURRENCY,
  syncDirty = true,
  timeoutMs = 240_000,
  runnerFn = null,
  onUpdate = null,
} = {}) {
  assertSubagentDepthAllowed();
  const roomId = room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const snap = readRoomSnapshot({ home, room: roomId });
  const rawWs = workspace || snap?.workspace || process.cwd();
  const wsExists = Boolean(rawWs && fs.existsSync(rawWs));
  const top = wsExists ? runGitSafe(path.resolve(rawWs), ['rev-parse', '--show-toplevel']) : { ok: false, stdout: '' };
  const isGit = Boolean(top.ok && top.stdout.trim());
  const repoRoot = isGit ? path.resolve(top.stdout.trim()) : (wsExists ? path.resolve(rawWs) : process.cwd());

  const fallbackHosts = (Array.isArray(peers) && peers.length)
    ? peers.map(p => String(p || '').trim().replace(/^@+/, '').toLowerCase()).filter(h => SUPPORTED_PEER_HOSTS.includes(h))
    : resolveDefaultSubagentHosts({ userHome, excludeHost, runnerFn });

  const normTasks = normalizeSubagentTasks(tasks, { fallbackHosts, defaultHost: fallbackHosts[0] || 'claude' });
  const hasCodeTask = normTasks.some(t => t.kind === 'code');
  if (hasCodeTask && !wsExists) {
    throw new ValidationError('包含写码子任务时，当前房间必须绑定有效的本地项目目录');
  }
  const codeCount = normTasks.filter(t => t.kind === 'code').length;
  if (codeCount > 1 && !isGit) {
    throw new ValidationError('多个并行写码子任务要求目标目录是 Git 仓库（至少有 1 次初始 commit），以便物理隔离防撞车');
  }

  const waves = computeDagWaves(normTasks, { splitOverlappingCodeScopes: false });
  waves.forEach((ws, idx) => { for (const t of ws) t.wave = idx + 1; });

  const runId = `F-${randomBytes(3).toString('hex')}`;
  const wtBaseDir = path.join(path.resolve(home), 'worktrees', roomId, runId);
  const abortCtrl = beginRunAbortController(runId);
  const { signal } = abortCtrl;

  const summaryTitle = String(prompt || '').trim()
    || `并发子 Agent 扇出（${normTasks.length} 项：${normTasks.map(t => t.title).slice(0, 3).join(' / ')}）`;

  const runObj = {
    id: runId,
    kind: 'fanout',
    roomId,
    workspace: repoRoot.replace(/\\/g, '/'),
    isGit,
    from,
    prompt: summaryTitle,
    peers: [...new Set(normTasks.map(t => t.host))],
    waveCount: waves.length,
    maxConcurrency: Math.min(5, Math.max(1, Number(maxConcurrency) || DEFAULT_SUBAGENT_CONCURRENCY)),
    status: 'running',
    appliedTasks: [],
    cleanedUp: !hasCodeTask || !isGit,
    createdAt: Date.now(),
    finishedAt: null,
    items: Object.fromEntries(normTasks.map(t => [t.id, {
      taskId: t.id,
      title: t.title,
      hostId: t.host,
      name: t.hostName,
      kind: t.kind,
      wave: t.wave,
      dependsOn: t.dependsOn,
      scope: t.scope,
      verifyCmd: t.verifyCmd,
      worktreeDir: null,
      status: 'pending',
      activity: t.wave > 1 ? `等待 Wave ${t.wave - 1} 完成…` : '排队启动…',
      text: '',
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      diff: '',
      scopeViolations: [],
      verify: null,
      appliedAt: null,
      error: null,
      durationMs: 0,
    }])),
  };

  setLiveWorkflowRun(runId, runObj);
  saveWorkflowRun(home, roomId, runObj);
  onUpdate?.(runObj);

  try {
    for (let wIdx = 0; wIdx < waves.length; wIdx++) {
      if (signal.aborted || isRunAborted(runId)) break;
      const waveTasks = waves[wIdx].map((t) => {
        if (!t.dependsOn?.length) return t;
        const depContext = t.dependsOn
          .map(depId => runObj.items[depId])
          .filter(it => it && it.text)
          .map(it => `- [${it.taskId} · ${it.name}] ${it.title}:\n${it.text.slice(0, 1200)}`)
          .join('\n\n');
        return depContext
          ? { ...t, prompt: `${t.prompt}\n\n【前置子 Agent 输出上下文】\n${depContext}` }
          : t;
      });

      const resList = await runSubagentPool({
        home,
        roomId,
        runId,
        tasks: waveTasks,
        cwd: repoRoot,
        repoRoot,
        isGit,
        syncDirty,
        wtBaseDir,
        userHome,
        maxConcurrency: runObj.maxConcurrency,
        timeoutMs,
        signal,
        runnerFn,
        onTaskUpdate: (tid, patch) => {
          const item = runObj.items[tid];
          if (!item) return;
          Object.assign(item, patch);
          onUpdate?.(runObj);
        },
      });

      for (const r of resList) {
        if (!r) continue;
        const item = runObj.items[r.id];
        if (!item) continue;
        item.text = r.text || '';
        item.error = r.error || null;
        item.durationMs = r.durationMs || 0;
        if (r.worktreeDir) item.worktreeDir = r.worktreeDir;
        if (r.kind === 'code') {
          item.files = r.files || [];
          item.totalAdditions = r.totalAdditions || 0;
          item.totalDeletions = r.totalDeletions || 0;
          item.diff = r.diff || '';
          item.scopeViolations = r.scopeViolations || [];
          item.verify = r.verify || null;
        }
        if (r.aborted) {
          item.status = 'cancelled';
          item.activity = '已中止';
        } else if (!r.ok) {
          item.status = 'error';
          item.activity = r.error || '执行失败';
        } else {
          item.status = 'done';
          if (r.kind === 'code') {
            item.activity = r.verify
              ? (r.verify.ok ? '✓ 验证通过 · 待采纳' : `✗ 验证失败 (exit ${r.verify.exitCode})`)
              : `改动 ${item.files.length} 个文件 (+${item.totalAdditions}/-${item.totalDeletions})`;
          } else {
            item.activity = '已完成';
          }
        }
        if (item.text && !r.aborted) {
          recordPeerRoomMessage({
            home,
            roomId,
            hostId: item.hostId,
            role: item.kind === 'code' ? 'worker' : 'reviewer',
            text: `【🧩 子 Agent [${item.taskId}] · ${item.name} · ${item.title}】\n${item.text}`,
          });
        }
      }
      saveWorkflowRun(home, roomId, runObj);
      onUpdate?.(runObj);
    }

    runObj.status = (signal.aborted || isRunAborted(runId)) ? 'cancelled' : 'done';
    runObj.finishedAt = Date.now();
    saveWorkflowRun(home, roomId, runObj);
    setLiveWorkflowRun(runId, null);
    onUpdate?.(runObj);
    return runObj;
  } finally {
    endRunAbortController(runId);
  }
}

export function applyFanoutTask({
  home = defaultShuttleHome(),
  room,
  runId,
  taskId,
  cleanupTaskAfterApply = true,
  force = false,
} = {}) {
  const roomId = room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const runs = readRoomWorkflows(home, roomId);
  const runObj = runs.find(r => r.id === runId && r.kind === 'fanout');
  if (!runObj) throw new ValidationError(`未找到子 Agent 扇出记录 "${runId}"`);
  const item = runObj.items?.[taskId];
  if (!item) throw new ValidationError(`扇出记录 "${runId}" 中不存在子任务 "${taskId}"`);
  if (item.kind !== 'code' || !item.worktreeDir) {
    throw new ValidationError(`子任务 "${taskId}" 不是隔离写码沙箱，无需采纳`);
  }

  const repoRoot = path.resolve(runObj.workspace);
  const wtDir = path.resolve(item.worktreeDir);
  const syncRes = syncWorktreeChangesToMain({ repoRoot, worktreeDir: wtDir, force });

  item.appliedAt = Date.now();
  runObj.appliedTasks = [...new Set([...(runObj.appliedTasks || []), taskId])];

  if (cleanupTaskAfterApply) {
    removeIsolatedWorktree({ repoRoot, worktreeDir: wtDir });
    item.worktreeDir = null;
  }
  const hasRemainingWt = Object.values(runObj.items || {}).some(it => it?.kind === 'code' && it?.worktreeDir);
  if (!hasRemainingWt) {
    try { fs.rmSync(path.join(path.resolve(home), 'worktrees', roomId, runId), { recursive: true, force: true }); } catch { /* ignore */ }
    runObj.cleanedUp = true;
  }

  saveWorkflowRun(home, roomId, runObj);
  return { ok: true, run: runObj, taskId, ...syncRes };
}

export function cleanupFanoutRun({
  home = defaultShuttleHome(),
  room,
  runId,
} = {}) {
  const roomId = room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const runs = readRoomWorkflows(home, roomId);
  const runObj = runs.find(r => r.id === runId && r.kind === 'fanout');
  if (!runObj) throw new ValidationError(`未找到子 Agent 扇出记录 "${runId}"`);
  const repoRoot = runObj.workspace ? path.resolve(runObj.workspace) : null;
  for (const item of Object.values(runObj.items || {})) {
    if (item?.worktreeDir) {
      removeIsolatedWorktree({ repoRoot, worktreeDir: item.worktreeDir });
      item.worktreeDir = null;
    }
  }
  try { fs.rmSync(path.join(path.resolve(home), 'worktrees', roomId, runId), { recursive: true, force: true }); } catch { /* ignore */ }
  runObj.cleanedUp = true;
  saveWorkflowRun(home, roomId, runObj);
  return { ok: true, run: runObj };
}

// ── 🏡 AI 小屋茶水间免握手秒回（同时支持无头 CLI + DSH 桌面唤醒） ────

export async function runLoungeChatReplies({
  home = defaultShuttleHome(),
  userHome = os.homedir(),
  targets = ['*'],
  text = '',
  runnerFn = null,
  onReply = null,
} = {}) {
  const cleanText = String(text || '').trim();
  if (!cleanText || process.env.NODE_TEST_CONTEXT) return [];
  const isAll = targets.includes('*');
  const detected = runnerFn ? { codex: { available: true }, claude: { available: true }, qoder: { available: true }, dsh: { available: true } } : detectHeadlessRunners({ userHome });

  const explicitDsh = targets.some(t => String(t || '').replace(/^@+/, '').toLowerCase().startsWith('dsh'));
  const mainSnap = readRoomSnapshot({ home, room: getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM });
  const dshRecentlyOnline = Boolean((mainSnap?.agents || []).some(a => String(a.host || '').toLowerCase() === 'dsh' && a.effectiveStatus !== 'offline'));

  const wantedHosts = SUPPORTED_PEER_HOSTS.filter(h => {
    if (h === 'dsh') {
      return explicitDsh || (isAll && dshRecentlyOnline);
    }
    if (!detected[h]?.available) return false;
    if (isAll) return true;
    return targets.some(t => String(t || '').replace(/^@+/, '').toLowerCase().startsWith(h));
  });
  if (!wantedHosts.length) return [];

  const bulletinHint = formatBulletinSnippet(home, 4);
  const execRunner = runnerFn || ((opts) => invokePeerModel({
    ...opts,
    home,
    room: 'lounge',
    userHome,
    timeoutMs: opts.hostId === 'dsh' ? 45_000 : 90_000,
    readOnly: true,
  }));

  return Promise.all(wantedHosts.map(async (hostId) => {
    const personaHint = formatPersonaPrompt(home, hostId, { mode: 'lounge' });
    const prompt = [
      personaHint,
      bulletinHint,
      `人类在 Shuttle 小屋「☕ 茶水间」对大家说：「${cleanText}」`,
      '请完全按你的角色卡性格口吻，轻松简短回 2～4 句话（纯文本直接输出你的台词，不要修改任何文件，不要加标题前缀）：',
    ].filter(Boolean).join('\n');

    try {
      const res = await execRunner({ hostId, prompt, cwd: os.tmpdir(), readOnly: true });
      // DSH 已通过 shuttle_room(reply) 写入 lounge 房间，无需再重复发一条
      if (res.ok && res.text && hostId !== 'dsh') {
        postMessage({
          home,
          room: 'lounge',
          from: `${hostId}-lounge`,
          to: ['human'],
          kind: 'info',
          text: res.text,
        });
        onReply?.(hostId);
      } else if (res.ok && hostId === 'dsh') {
        onReply?.(hostId);
      }
      return res;
    } catch {
      return null;
    }
  }));
}
