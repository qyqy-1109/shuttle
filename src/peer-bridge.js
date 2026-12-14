import fs from 'node:fs';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { defaultShuttleHome, resolveRoomTarget } from './workspace.js';
import { readRoomSnapshot, readRoomEvents, postMessage } from './room.js';
import {
  CLI_PEER_HOSTS,
  HOST_LABELS,
  detectHeadlessRunners,
  runDirectPeerCli,
} from './cli-runner.js';

// 防止同一房间内并发唤醒 DSH 时多个等待方抢消费同一条回复事件
const claimedRoomEventSeqs = new Map(); // roomDir -> Set<number>
const activeDshWaitersByRoom = new Map(); // roomDir -> number

function claimEventSeq(roomDir, seq) {
  let set = claimedRoomEventSeqs.get(roomDir);
  if (!set) {
    set = new Set();
    claimedRoomEventSeqs.set(roomDir, set);
  }
  if (set.has(seq)) return false;
  set.add(seq);
  if (set.size > 200) {
    const oldest = [...set].slice(0, set.size - 100);
    for (const s of oldest) set.delete(s);
  }
  return true;
}

/**
 * 统一跨宿主单轮调用桥（L1.5 单一真源）：
 * - 若目标宿主在本机具备无头 CLI（Codex / Claude / Qoder / agy CLI），直接拉起子进程在 cwd 执行；
 * - 若目标宿主是 DSH（挂载了 shuttle-hub 原生唤醒插件的桌面端），通过房间事件唤醒 @dsh 并等待其 shuttle_room(reply) 回传。
 */
export async function invokePeerModel({
  home = defaultShuttleHome(),
  room = 'main',
  hostId,
  prompt,
  cwd,
  userHome = os.homedir(),
  timeoutMs = 240_000,
  readOnly = false,
  signal = null,
  onActivity = null,
} = {}) {
  const h = String(hostId || '').trim().toLowerCase();
  if (signal?.aborted) {
    return { ok: false, hostId: h, durationMs: 0, text: '', error: '任务已被中止', aborted: true };
  }
  const runners = detectHeadlessRunners({ userHome });

  if (CLI_PEER_HOSTS.includes(h)) {
    if (!runners[h]?.available) {
      const errText = h === 'antigravity'
        ? '本机未安装反重力命令行 (agy CLI)；反重力桌面端当前作为主控窗口使用，安装 agy CLI 后即可从后台无头调用'
        : `本机未检测到 ${HOST_LABELS[h] || h} CLI`;
      return { ok: false, hostId: h, durationMs: 0, text: '', error: errText };
    }
    return runDirectPeerCli({ hostId: h, prompt, cwd, userHome, timeoutMs, readOnly, signal, onActivity });
  }

  if (h === 'dsh') {
    return invokeRoomWakeupPeer({
      home,
      room,
      hostId: 'dsh',
      prompt,
      cwd,
      timeoutMs: Math.min(Number(timeoutMs) || 180_000, 180_000),
      signal,
      onActivity,
    });
  }

  return {
    ok: false,
    hostId: h,
    durationMs: 0,
    text: '',
    error: `未知的模型宿主 "${hostId}"`,
  };
}

function invokeRoomWakeupPeer({
  home,
  room,
  hostId,
  prompt,
  cwd = null,
  timeoutMs = 150_000,
  signal = null,
  onActivity = null,
}) {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, hostId, durationMs: 0, text: '', error: '任务已被中止', aborted: true });
  }
  const startedAt = Date.now();
  const resolved = resolveRoomTarget({ home, room });
  fs.mkdirSync(resolved.roomDir, { recursive: true });

  const snapBefore = readRoomSnapshot(resolved);
  const baselineSeq = snapBefore?.lastSeq || 0;
  const reqId = `R-${randomBytes(3).toString('hex')}`;
  const reqTag = `[req:${reqId}]`;

  // 若当前是在隔离 Worktree 沙箱中核验/终审，把沙箱目录显式告知 DSH，避免它误读主目录旧文件
  const cwdHint = cwd && snapBefore?.workspace && String(cwd).replace(/\\/g, '/').toLowerCase() !== String(snapBefore.workspace).replace(/\\/g, '/').toLowerCase()
    ? `\n【当前隔离沙箱目录（如需查看代码文件请优先读此路径）】\n${String(cwd).replace(/\\/g, '/')}`
    : '';

  // from 包含 "human" 以同时兼容 shuttle-hub 插件的冷启动唤醒 (checkColdHumanCall) 与在席唤醒 (ensureIdleWatcher)
  const bridgePrompt = [
    prompt,
    cwdHint,
    `\n⚠️ 请求编号 ${reqTag}：请处理完毕后立即调用 \`shuttle_room(action="reply", text="...")\` 把你的完整回答发回房间 "${resolved.roomId}"（若能带上 ${reqTag} 更佳，便于并发去重）。`,
  ].filter(Boolean).join('\n');

  postMessage({
    home,
    room: resolved.roomId,
    from: 'human-bridge',
    to: [`@${hostId}`],
    kind: 'question',
    text: bridgePrompt,
  });

  const hasDshSeen = (snapBefore?.agents || []).some(a => String(a.host || '').toLowerCase() === hostId && a.effectiveStatus !== 'offline');
  onActivity?.(
    hasDshSeen
      ? `已向 ${HOST_LABELS[hostId] || hostId} 桌面端发送唤醒请求 (${reqId})，等待回传…`
      : `已发送 ${HOST_LABELS[hostId] || hostId} 唤醒请求 (${reqId})（请确认 DSH 窗口已打开，可随时中止）…`,
  );

  const prevCount = activeDshWaitersByRoom.get(resolved.roomDir) || 0;
  activeDshWaitersByRoom.set(resolved.roomDir, prevCount + 1);

  return new Promise((resolve) => {
    let settled = false;
    let watcher = null;
    let pollTimer = null;
    let deadlineTimer = null;

    const cleanupAndResolve = (payload) => {
      if (settled) return;
      settled = true;
      const cur = activeDshWaitersByRoom.get(resolved.roomDir) || 1;
      if (cur <= 1) activeDshWaitersByRoom.delete(resolved.roomDir);
      else activeDshWaitersByRoom.set(resolved.roomDir, cur - 1);
      if (watcher) { try { watcher.close(); } catch { /* ignore */ } }
      if (pollTimer) clearInterval(pollTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      }
      resolve(payload);
    };

    const onAbort = () => {
      cleanupAndResolve({
        ok: false,
        hostId,
        durationMs: Date.now() - startedAt,
        text: '',
        error: '任务已被中止',
        aborted: true,
      });
    };

    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const checkReply = () => {
      try {
        const fresh = readRoomEvents(resolved, { fromSeq: baselineSeq + 1, limit: 80 });
        const candidates = fresh.filter((ev) => {
          if (ev.type !== 'message') return false;
          if ((claimedRoomEventSeqs.get(resolved.roomDir))?.has(ev.seq)) return false;
          const sender = String(ev.from || '').toLowerCase();
          if (sender === 'human' || sender === 'human-bridge' || sender.endsWith('-peer')) return false;
          return sender === hostId || sender.startsWith(`${hostId}-`);
        });
        if (!candidates.length) return;

        // 优先精确匹配带 [req:R-xxxxxx] 的回复；若仅本请求在等或对方省略了标签，则按顺序认领第一条未消费回复
        const concurrentWaiters = activeDshWaitersByRoom.get(resolved.roomDir) || 1;
        let hit = candidates.find(ev => String(ev.data?.text || '').includes(reqTag));
        if (!hit && concurrentWaiters <= 1) {
          hit = candidates[0];
        } else if (!hit) {
          hit = candidates.find(ev => !/\[req:R-[a-f0-9]+\]/i.test(String(ev.data?.text || '')));
        }

        if (hit && hit.data?.text && claimEventSeq(resolved.roomDir, hit.seq)) {
          const cleanText = String(hit.data.text).replace(reqTag, '').trim();
          onActivity?.(`${HOST_LABELS[hostId] || hostId} 已回传结果`);
          cleanupAndResolve({
            ok: true,
            hostId,
            durationMs: Date.now() - startedAt,
            text: cleanText,
            error: null,
          });
        }
      } catch { /* ignore transient read lock */ }
    };

    try {
      watcher = fs.watch(resolved.roomDir, (_ev, filename) => {
        if (filename && (filename.endsWith('.lock') || filename.includes('.tmp-'))) return;
        checkReply();
      });
    } catch { /* fallback to interval */ }

    pollTimer = setInterval(checkReply, 600);
    pollTimer.unref?.();

    deadlineTimer = setTimeout(() => {
      checkReply();
      cleanupAndResolve({
        ok: false,
        hostId,
        durationMs: Date.now() - startedAt,
        text: '',
        error: `等待 ${HOST_LABELS[hostId] || hostId} 桌面端回复超时（请确认 DSH 桌面端已打开当前项目并处于空闲可唤醒状态）`,
      });
    }, Math.max(2000, timeoutMs));
    deadlineTimer.unref?.();
  });
}
