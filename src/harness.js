import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_NO_PROGRESS_TURNS,
  emitHarnessAlert,
  readRoomSnapshot,
  recordTaskVerifyResult,
} from './room.js';
import { listRooms } from './workspace.js';

export const DEFAULT_VERIFY_TIMEOUT_MS = 60_000;
export const TASK_STALL_MS = 8 * 60_000;
export const DSH_NO_RESPONSE_MS = 90_000;
export const WATCHDOG_INTERVAL_MS = 15_000;

/**
 * 茶水间（lounge）是自由聊天区，完全豁免 Harness 任务验证与讨论预算约束。
 */
export function isHarnessRoom(roomId) {
  const id = String(roomId || '').trim().toLowerCase();
  return Boolean(id && id !== 'lounge');
}

function tailOutput(text, maxLines = 40, maxChars = 2200) {
  const raw = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!raw) return '';
  const lines = raw.split('\n');
  const sliced = lines.slice(-maxLines).join('\n');
  return sliced.length > maxChars ? sliced.slice(-maxChars) : sliced;
}

/**
 * 确定性硬验证器：在房间绑定的 workspace 内运行任务自带的 verifyCmd。
 */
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
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, 1500).unref();
    }, limitMs);
    timer.unref();

    const finish = (code, errMsg = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      const combined = [stdout, stderr, errMsg].filter(Boolean).join('\n');
      const outputTail = tailOutput(combined);
      const exitCode = timedOut ? 124 : (typeof code === 'number' ? code : 1);
      const ok = !timedOut && exitCode === 0;
      const firstLine = outputTail.split('\n').filter(Boolean).slice(-1)[0] || '';
      const summary = ok
        ? `验证通过（${durationMs}ms）${firstLine ? ` · ${firstLine.slice(0, 80)}` : ''}`
        : (timedOut
          ? `验证超时（>${Math.round(limitMs / 1000)}s）`
          : `验证失败（exit ${exitCode}）${firstLine ? ` · ${firstLine.slice(0, 80)}` : ''}`);

      resolve({
        ok,
        exitCode,
        timedOut,
        durationMs,
        summary,
        outputTail,
        ranAt: Date.now(),
      });
    };

    child.stdout?.on('data', chunk => {
      stdout += chunk.toString('utf8');
      if (stdout.length > 32_000) stdout = stdout.slice(-24_000);
    });
    child.stderr?.on('data', chunk => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 32_000) stderr = stderr.slice(-24_000);
    });
    child.on('error', err => finish(1, err.message));
    child.on('close', code => finish(code));
  });
}

/**
 * Shuttle 纯确定性 Harness 编排与监督引擎（Phase 1–3）：
 * 1. 显式告警：熔断、进程异常/静默退出、任务假死、DSH 失联全都有清晰系统卡片；
 * 2. 防空转闸门：纯讨论达到 MAX_NO_PROGRESS_TURNS 自动锁死讨论并转主控单轮拍板或交人类；
 * 3. 硬验证器：submit_review 带 verifyCmd 时自动实跑测试，挂了附 stderr 打回，过了自动唤醒 Reviewer。
 */
export function createHarnessEngine({
  home,
  triggerWake = null,
  isHostRunning = null,
  broadcast = null,
  verifyRunner = runVerifyCommand,
  taskStallMs = TASK_STALL_MS,
  dshNoResponseMs = DSH_NO_RESPONSE_MS,
  watchdogIntervalMs = WATCHDOG_INTERVAL_MS,
} = {}) {
  const workerRuns = new Map();       // "roomId:hostId" -> { startSeq, startedAt, retried }
  const verifyingTasks = new Set();   // "roomId:taskId"
  const alertedStalls = new Set();    // "roomId:taskId:updatedAt"
  const pendingDsh = new Map();       // roomId -> { seq, ts, alerted }
  let watchdogTimer = null;

  function notify(roomId) {
    try { broadcast?.(roomId); } catch { /* ignore */ }
  }

  function wakeIfNeeded(event, room) {
    if (!event || !room) return;
    if (Array.isArray(event.wakeTargets) && event.wakeTargets.length > 0) {
      try { triggerWake?.(event, room); } catch { /* ignore */ }
    }
  }

  function onWorkerStart({ roomId, hostId, startSeq = 0 }) {
    if (!isHarnessRoom(roomId)) return;
    const key = `${roomId}:${String(hostId || '').toLowerCase()}`;
    const prev = workerRuns.get(key);
    workerRuns.set(key, {
      startSeq: Number(startSeq) || 0,
      startedAt: Date.now(),
      retried: prev?.retried ? prev.retried : false,
    });
  }

  function onWorkerExit({ roomId, hostId, agentId, code, failed, error, retryWakeFn = null }) {
    if (!isHarnessRoom(roomId)) return;
    const h = String(hostId || '').toLowerCase();
    const key = `${roomId}:${h}`;
    const run = workerRuns.get(key);
    const snap = readRoomSnapshot({ home, room: roomId });
    const silentExit = Boolean(run && snap && snap.lastSeq <= run.startSeq);
    const abnormal = Boolean(failed || (typeof code === 'number' && code !== 0));

    if (!abnormal && !silentExit) {
      workerRuns.delete(key);
      return;
    }

    // 首次异常/静默退出：若提供 retryWakeFn，自动退避重试 1 次
    if (run && !run.retried && typeof retryWakeFn === 'function') {
      run.retried = true;
      workerRuns.set(key, run);
      const alertOut = emitHarnessAlert({
        home,
        room: roomId,
        code: abnormal ? 'worker_retry' : 'worker_silent_retry',
        severity: 'warn',
        hostId: h,
        message: abnormal
          ? `⚠️ ${agentId || h} 进程异常退出（code=${code ?? 'err'}），Harness 正在自动重试 1 次…`
          : `⚠️ ${agentId || h} 静默退出且未回群/未更新任务，Harness 正在自动重唤 1 次…`,
        detail: error || '',
      });
      notify(roomId);
      setTimeout(() => {
        try { retryWakeFn(); } catch { /* ignore */ }
      }, 1200).unref();
      return alertOut;
    }

    workerRuns.delete(key);
    const alertOut = emitHarnessAlert({
      home,
      room: roomId,
      code: abnormal ? 'worker_crash' : 'worker_silent_exit',
      severity: 'error',
      hostId: h,
      harnessMode: 'paused_for_human',
      message: abnormal
        ? `❌ ${agentId || h} 连续异常退出（code=${code ?? 'err'}），已暂停等待人类处理`
        : `❌ ${agentId || h} 连续静默退出且零产出，已暂停等待人类介入`,
      detail: error || '',
    });
    notify(roomId);
    return alertOut;
  }

  async function runTaskVerification({ roomId, taskId, workspace }) {
    if (!isHarnessRoom(roomId)) return null;
    const vKey = `${roomId}:${taskId}`;
    if (verifyingTasks.has(vKey)) return null;
    verifyingTasks.add(vKey);

    try {
      const snap = readRoomSnapshot({ home, room: roomId });
      const task = snap?.tasks?.find(t => t.id === taskId);
      if (!task || !task.verifyCmd || task.status !== 'verifying') return null;

      const vr = await verifyRunner(task.verifyCmd, {
        cwd: workspace || snap.workspace || process.cwd(),
        timeoutMs: task.verifyTimeoutMs || DEFAULT_VERIFY_TIMEOUT_MS,
      });

      const out = recordTaskVerifyResult({
        home,
        room: roomId,
        taskId,
        ok: vr.ok,
        verifyResult: vr,
      });
      notify(roomId);

      if (out.escalated) {
        emitHarnessAlert({
          home,
          room: roomId,
          code: 'verify_max_retries',
          severity: 'error',
          taskId,
          harnessMode: 'paused_for_human',
          message: `⚠️ 任务 ${taskId} 连续验证失败达上限（${out.task.retryCount}/${out.task.maxRetries}），已升级待人类拍板`,
          detail: vr.outputTail || vr.summary,
        });
        notify(roomId);
      } else {
        wakeIfNeeded(out.event, out.room);
      }
      return out;
    } catch (err) {
      emitHarnessAlert({
        home,
        room: roomId,
        code: 'verify_error',
        severity: 'error',
        taskId,
        harnessMode: 'paused_for_human',
        message: `❌ 任务 ${taskId} 执行自动验证出错：${err.message}`,
      });
      notify(roomId);
      return null;
    } finally {
      verifyingTasks.delete(vKey);
    }
  }

  function onRoomEvent(event, room) {
    if (!event || !room || !isHarnessRoom(room.roomId)) return null;
    const roomId = room.roomId;
    const fromLow = String(event.from || '').toLowerCase();
    const isHuman = fromLow === 'human' || fromLow.includes('human');
    const isSystem = fromLow === 'system';

    // 1. 追踪 DSH 被点名，用于 90s 无响应提醒
    if (fromLow.startsWith('dsh')) {
      pendingDsh.delete(roomId);
    } else if (event.type === 'message' && !isSystem) {
      const targets = Array.isArray(event.to) ? event.to.map(x => String(x || '').toLowerCase()) : [];
      const mentionsDsh = targets.some(t => t === 'dsh' || t === '@dsh' || t.startsWith('dsh-') || t.startsWith('@dsh-'));
      if (mentionsDsh) {
        pendingDsh.set(roomId, { seq: event.seq, ts: event.ts || Date.now(), alerted: false });
      }
    }

    // 2. 显式播报 Hop 熔断（彻底治掉“突然安静”）
    if (event.type === 'message' && event.data?.circuitBreakerTripped) {
      const out = emitHarnessAlert({
        home,
        room: roomId,
        code: 'hop_breaker',
        severity: 'warn',
        harnessMode: 'paused_for_human',
        message: '⚠️ 已触发防雪崩熔断（连续 AI 互唤达 4 轮），已暂停自动唤醒，点「恢复继续」或直接发指令即可继续。',
      });
      notify(roomId);
      return out;
    }

    // 3. 确定性硬验证器（submit_review 且带 verifyCmd）
    if (event.type === 'task.submit_review' && event.data?.needsVerify && event.data?.taskId) {
      runTaskVerification({ roomId, taskId: event.data.taskId, workspace: room.workspace }).catch(() => {});
      return null;
    }

    // 4. 返工达上限升级（task.escalate）补一条显式卡片
    if (event.type === 'task.escalate' && !isSystem) {
      const out = emitHarnessAlert({
        home,
        room: roomId,
        code: 'task_escalated',
        severity: 'error',
        taskId: event.data?.taskId || null,
        harnessMode: 'paused_for_human',
        message: `⚠️ ${event.summary || '任务达到返工上限，已升级待人类拍板'}`,
      });
      notify(roomId);
      return out;
    }

    // 5. 防空转纯讨论预算闸门（连续 3 轮无真实进展自动收敛）
    if (
      event.type === 'message' &&
      !isHuman &&
      !isSystem &&
      (room.noProgressTurns || 0) >= MAX_NO_PROGRESS_TURNS &&
      room.harnessMode !== 'converging' &&
      room.harnessMode !== 'paused_for_human'
    ) {
      const leadAg = (room.agents || []).find(a => String(a.role || '').toLowerCase() === 'lead' && a.effectiveStatus !== 'offline');
      const wakeLead = leadAg && leadAg.id !== event.from ? [leadAg.id] : [];
      const out = emitHarnessAlert({
        home,
        room: roomId,
        code: 'discussion_budget',
        severity: 'warn',
        harnessMode: wakeLead.length ? 'converging' : 'paused_for_human',
        wakeTargets: wakeLead,
        message: wakeLead.length
          ? `🛑 已连续 ${room.noProgressTurns} 轮讨论无新测试通过或结单，已锁死横向讨论并请主控 ${leadAg.id} 单轮拍板收口。`
          : `🛑 已连续 ${room.noProgressTurns} 轮讨论无新测试通过或结单，已暂停自动互唤，请人类拍板或点「恢复继续」。`,
      });
      notify(roomId);
      if (wakeLead.length) wakeIfNeeded(out.event, out.room);
      return out;
    }

    return null;
  }

  function runWatchdogTick(now = Date.now()) {
    const alerts = [];
    let rooms = [];
    try { rooms = listRooms(home); } catch { return alerts; }

    for (const roomId of rooms) {
      if (!isHarnessRoom(roomId)) continue;
      const snap = readRoomSnapshot({ home, room: roomId });
      if (!snap) continue;

      // A) 检查 in_progress 任务是否假死超时
      for (const t of snap.tasks || []) {
        if (t.status !== 'in_progress') continue;
        const idleMs = now - (t.updatedAt || t.createdAt || now);
        if (idleMs < taskStallMs) continue;
        const assigneeHost = String(t.assignee || '').split('-')[0].toLowerCase();
        if (assigneeHost && isHostRunning?.(roomId, assigneeHost)) continue;
        const stallKey = `${roomId}:${t.id}:${t.updatedAt || t.createdAt || 0}`;
        if (alertedStalls.has(stallKey)) continue;
        alertedStalls.add(stallKey);
        const mins = Math.max(1, Math.round(idleMs / 60_000));
        const out = emitHarnessAlert({
          home,
          room: roomId,
          code: 'task_stalled',
          severity: 'warn',
          taskId: t.id,
          message: `⏱️ 任务 ${t.id}（${t.title}）已处于进行中 ${mins} 分钟且无活跃进程，可点「重试」重新唤醒负责人或改派。`,
        });
        notify(roomId);
        alerts.push(out);
      }

      // B) 检查 @dsh 超过 90 秒无响应
      const dshWait = pendingDsh.get(roomId);
      if (dshWait && !dshWait.alerted && (now - dshWait.ts) >= dshNoResponseMs) {
        dshWait.alerted = true;
        const out = emitHarnessAlert({
          home,
          room: roomId,
          code: 'dsh_no_response',
          severity: 'warn',
          hostId: 'dsh',
          message: '⏱️ 已呼叫 DSH 超过 90 秒暂未收到回群（可能前台窗口未打开或工作区未命中绑定），请检查 DSH 或改派其他 AI。',
        });
        notify(roomId);
        alerts.push(out);
      }
    }
    return alerts;
  }

  function startWatchdog() {
    if (watchdogTimer) return;
    watchdogTimer = setInterval(() => {
      try { runWatchdogTick(); } catch { /* ignore */ }
    }, watchdogIntervalMs);
    watchdogTimer.unref();
  }

  function stopWatchdog() {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  }

  return {
    onWorkerStart,
    onWorkerExit,
    onRoomEvent,
    runTaskVerification,
    runWatchdogTick,
    startWatchdog,
    stopWatchdog,
  };
}
