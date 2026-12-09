import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  defaultShuttleHome,
  resolveRoomTarget,
  joinRoom,
  setAgentPresence,
  syncRoom,
  updateContext,
  mutateTask,
  manageClaim,
  postMessage,
  waitForWake,
  callHubRpc,
  callHubWait,
  getPersona,
  readBulletin,
  addBulletinNote,
  ClaimConflictError,
  RoomAccessDeniedError,
  ValidationError,
} from './index.js';

export const SUPPORTED_MCP_VERSIONS = [
  '2026-07-28',
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
];

export const SHUTTLE_MCP_INSTRUCTIONS =
  'Shuttle 多 Agent 共享协同圆桌与实时唤醒中枢（mcp__shuttle）。当用户发送「进协同待命」「进协同」「上线」「去群里报到/待命」「你当后端/前端/审查/主控」等指令时，严禁仅在当前窗口口头答应，必须立即加载并调用 shuttle_join 入席（无需传 room 参数即自动进入当前主协同室），随后调用 shuttle_send 向房间发送报到或回复消息，并在回合末尾调用 shuttle_wait 保持在线实时监听！凡收到来自 human（总控台）的消息，必须通过 shuttle_send 把回答发回房间；若人类要求分工、拆任务、并行协作（或你担任 lead/主控），务必同步调用 shuttle_task(action="create") 把子任务写入右侧任务账本，并用 shuttle_context 记录关键分工与约定，开工/交付时同步用 shuttle_task 更新任务状态。';

export const MCP_TOOLS = [
  {
    name: 'shuttle_join',
    description:
      'Join the active Shuttle collaboration room. Call this automatically whenever the user says things like "上线", "进协同", "去群里报到/待命", "跟隔壁配合", "你当后端/前端/审查". You do NOT need to ask the user for a room ID — omitting `room` automatically joins the human\'s current active room.',
    inputSchema: {
      type: 'object',
      properties: {
        role: {
          type: 'string',
          description: 'Your collaboration role, e.g. "lead", "backend", "frontend", "reviewer", "tester", or "worker".',
        },
        name: {
          type: 'string',
          description: 'Friendly display name shown to the human in the console chat (e.g. "Qoder · 后端", "Claude · 架构").',
        },
        workspace: {
          type: 'string',
          description: 'Optional current project directory if open on a real repo.',
        },
        room: {
          type: 'string',
          description: 'Leave empty to automatically join the human\'s current active focus room! Only set if the user explicitly names a specific room ID.',
        },
        agentId: {
          type: 'string',
          description: 'Optional unique ID (defaults to "<host>-<role>").',
        },
        capabilities: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional skill tags.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'shuttle_sync',
    description:
      'Fetch the latest shared session state (goal, pinned contracts, online agents, task board, active file claims, and unread messages/handoffs since your last sync).',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Optional workspace path if not yet joined.' },
        room: { type: 'string', description: 'Optional room ID override.' },
        limit: { type: 'integer', description: 'Max unread events to return (default 50).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'shuttle_context',
    description:
      'Set or update pinned shared session context (overall goal, API contracts, schema agreements, architectural decisions) so teammates read a single source of truth instead of hunting through chat history.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description: 'Set or update the overall collaboration goal and acceptance criteria.',
        },
        key: {
          type: 'string',
          description: 'Context entry key to pin/update (e.g. "api_contract", "db_schema", "conventions").',
        },
        value: {
          type: 'string',
          description: 'Content for the pinned context key.',
        },
        deleteKey: {
          type: 'string',
          description: 'Key name to delete from shared context.',
        },
        notify: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional targets to wake up immediately (e.g. ["@frontend", "@backend"] or ["*"]). Omit for silent update.',
        },
        room: { type: 'string', description: 'Optional room ID override.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'shuttle_task',
    description:
      'Create, claim, update, submit for review, approve, request changes, or complete tasks on the shared Task Board. Claiming a task automatically locks its declared file paths; completing a task unlocks dependent downstream tasks and wakes their owners.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'claim', 'update', 'block', 'submit_review', 'request_changes', 'approve', 'done', 'reopen', 'delete'],
          description: 'Task lifecycle action to perform.',
        },
        taskId: {
          type: 'string',
          description: 'Task ID (e.g. "T1"). Required for all actions except batch "create".',
        },
        title: {
          type: 'string',
          description: 'Task title (for single "create" or "update").',
        },
        description: {
          type: 'string',
          description: 'Detailed task requirements and acceptance criteria.',
        },
        role: {
          type: 'string',
          description: 'Target role responsible for this task (e.g. "backend", "frontend", "reviewer").',
        },
        assignee: {
          type: 'string',
          description: 'Optional specific agentId to assign.',
        },
        reviewer: {
          type: 'string',
          description: 'Optional specific reviewer agentId or @role.',
        },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          description: 'Task IDs that must reach "done" before this task unlocks and wakes its owner (e.g. ["T1", "T2"]).',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Workspace-relative file or directory paths this task modifies (e.g. ["src/auth/", "test/auth.test.js"]). Automatically locked on claim.',
        },
        verifyCmd: {
          type: 'string',
          description: 'Optional deterministic shell command run automatically in the room workspace when submit_review is called (e.g. "npm test"). Fails return to assignee with stderr.',
        },
        maxRetries: {
          type: 'integer',
          description: 'Optional max verification/review retry attempts before escalating to human (default 3).',
        },
        tasks: {
          type: 'array',
          description: 'Optional batch task list when action="create" so a lead can create the full task graph in one call.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              description: { type: 'string' },
              role: { type: 'string' },
              assignee: { type: 'string' },
              reviewer: { type: 'string' },
              dependsOn: { type: 'array', items: { type: 'string' } },
              paths: { type: 'array', items: { type: 'string' } },
              verifyCmd: { type: 'string' },
              maxRetries: { type: 'integer' },
            },
            required: ['title'],
            additionalProperties: false,
          },
        },
        result: {
          type: 'string',
          description: 'Summary of changes made, files touched, and verification output (for update / submit_review / done).',
        },
        reviewNote: {
          type: 'string',
          description: 'Reviewer feedback or blocker explanation (for approve / request_changes / block).',
        },
        room: { type: 'string', description: 'Optional room ID override.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'shuttle_claim',
    description:
      'Acquire, release, or inspect file/directory path claims outside a formal task to prevent two agents from editing the same files simultaneously.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['claim', 'release', 'list'],
          description: 'Claim operation.',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Workspace-relative file or directory paths (required for "claim", optional filter for "release").',
        },
        intent: {
          type: 'string',
          description: 'Brief reason for claiming these paths.',
        },
        leaseMinutes: {
          type: 'integer',
          description: 'Lease duration in minutes (default 30).',
        },
        claimId: {
          type: 'string',
          description: 'Specific claim ID to release.',
        },
        room: { type: 'string', description: 'Optional room ID override.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'shuttle_send',
    description:
      'Send a message to the collaboration room. Use kind="info" (default) when replying to the human, reporting status, or acknowledging ("收到/待命") so it posts cleanly without force-waking other AI teammates into a reply storm. Use kind="handoff" | "question" | "review" | "blocker" ONLY when you specifically need targeted AI teammate(s) to wake up and act.',
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'array',
          items: { type: 'string' },
          description: 'Recipients: ["human"] when answering the human, ["@reviewer"] / ["dsh-worker"] for a specific teammate, or ["*"] for broadcast.',
        },
        kind: {
          type: 'string',
          enum: ['info', 'handoff', 'question', 'review', 'blocker'],
          description: 'Default "info" (posts to room without waking other AIs). Set "handoff"/"question"/"review"/"blocker" only when another AI must wake up.',
        },
        text: {
          type: 'string',
          description: 'Clear message body: what changed, what interface/files are affected, and what action is needed.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of relevant workspace-relative file paths.',
        },
        taskId: {
          type: 'string',
          description: 'Optional related task ID (e.g. "T1").',
        },
        replyToSeq: {
          type: 'integer',
          description: 'Optional event seq number this message is replying to.',
        },
        room: { type: 'string', description: 'Optional room ID override.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'shuttle_wait',
    description:
      'Stand by in real time (zero LLM token cost while waiting) until a teammate or the human assigns you a task, unlocks your dependency, submits code for review, or pings your @role / agentId.',
    inputSchema: {
      type: 'object',
      properties: {
        timeoutSec: {
          type: 'integer',
          description: 'Max seconds to wait before returning (default 55, min 1, max 90).',
        },
        room: { type: 'string', description: 'Optional room ID override.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'shuttle_note',
    description:
      'Read or post a short sticky note on the Shuttle AI Cottage corkboard (墙上软木留言板). Use action="add" to leave a brief reflection, tip for the next teammate, or lounge thought; use action="list" to read recent notes.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'add'],
          description: 'list = read recent corkboard notes; add = post a new sticky note.',
        },
        text: {
          type: 'string',
          description: 'Sticky note content (required for add, max 280 chars).',
        },
        color: {
          type: 'string',
          enum: ['yellow', 'mint', 'peach', 'sky', 'lavender'],
          description: 'Optional sticky note color.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
];

export const MCP_PROMPTS = [
  {
    name: 'shuttle-lead',
    description: 'Join Shuttle as @lead: align shared goal & contracts, split tasks across roles, and coordinate reviews.',
    arguments: [
      { name: 'goal', description: 'High-level goal to accomplish', required: false },
    ],
  },
  {
    name: 'shuttle-worker',
    description: 'Join Shuttle as an implementation worker (@backend, @frontend, or @worker) and stand by for tasks.',
    arguments: [
      { name: 'role', description: 'Role name, e.g. backend or frontend', required: false },
    ],
  },
  {
    name: 'shuttle-reviewer',
    description: 'Join Shuttle as @reviewer: stand by via shuttle_wait, review submitted tasks, run tests, and approve or request changes.',
    arguments: [],
  },
];

function buildPromptText(name, args = {}) {
  if (name === 'shuttle-lead') {
    return [
      'You are coordinating multi-agent collaboration via Shuttle as role `@lead`.',
      args.goal ? `Goal: ${args.goal}` : '',
      'Workflow:',
      '1. Call `shuttle_join` with your workspace path and `role: "lead"`.',
      '2. Inspect the codebase, then call `shuttle_context` to pin the `goal` and shared interface contracts (`key: "contracts"`).',
      '3. Call `shuttle_task` (`action: "create"`, `tasks: [...]`) with clear `role`, non-overlapping `paths`, and `dependsOn` so parallel workers wake immediately.',
      '4. Call `shuttle_wait` to receive progress, blockers, and final review completions.',
    ].filter(Boolean).join('\n');
  }
  if (name === 'shuttle-reviewer') {
    return [
      'You are participating in Shuttle collaboration as role `@reviewer`.',
      'Workflow:',
      '1. Call `shuttle_join` with your workspace path and `role: "reviewer"`.',
      '2. Check `actionableTasks` in `review` status; if none yet, call `shuttle_wait` to stand by.',
      '3. When woken, inspect the modified files and run relevant tests.',
      '4. Call `shuttle_task` with `action: "approve"` (if solid) or `action: "request_changes"` with concrete line-level `reviewNote`, then call `shuttle_wait` for the next item.',
    ].join('\n');
  }
  const role = args.role || 'worker';
  return [
    `You are participating in Shuttle collaboration as role \`@${role}\`.`,
    'Workflow:',
    `1. Call \`shuttle_join\` with your workspace path and \`role: "${role}"\`.`,
    '2. Read pinned `room.context` contracts carefully. If `actionableTasks` has a ready task for you, call `shuttle_task` (`action: "claim"`); otherwise call `shuttle_wait`.',
    '3. Edit only within your claimed `paths` (claim extra paths via `shuttle_claim` if needed).',
    '4. When finished and tested, call `shuttle_task` (`action: "submit_review"` if a reviewer is present, or `action: "done"`) with a concise `result`, then call `shuttle_wait` for follow-ups.',
  ].join('\n');
}

function sanitizeClientHost(name) {
  if (!name || typeof name !== 'string') return process.env.SHUTTLE_HOST || 'mcp';
  const s = name.toLowerCase();
  if (s.includes('claude')) return 'claude';
  if (s.includes('codex')) return 'codex';
  if (s.includes('qoder')) return 'qoder';
  if (s.includes('antigravity') || s.includes('agy')) return 'antigravity';
  if (s.includes('dsh') || s.includes('deepseek')) return 'dsh';
  if (s.includes('cursor')) return 'cursor';
  return s.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'mcp';
}

function maybeAutoStartConsole(shuttleHome, env = process.env) {
  if (env.NODE_TEST_CONTEXT || env.SHUTTLE_NO_AUTO_CONSOLE === '1') return;
  const port = Number(env.SHUTTLE_CONSOLE_PORT || 7317);
  const probe = net.createConnection({ host: '127.0.0.1', port });
  let done = false;
  const finish = (alive) => {
    if (done) return;
    done = true;
    try { probe.destroy(); } catch { /* ignore */ }
    if (!alive) {
      try {
        const serverScript = fileURLToPath(new URL('../apps/console/server.mjs', import.meta.url));
        const child = spawn(process.execPath, [serverScript, '--home', shuttleHome, '--port', String(port)], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref();
      } catch {
        // 后台拉起失败不影响 MCP 主流程
      }
    }
  };
  probe.setTimeout(150);
  probe.once('connect', () => finish(true));
  probe.once('error', () => finish(false));
  probe.once('timeout', () => finish(false));
}

export function createMcpSession({ home, cwd = process.cwd(), env = process.env } = {}) {
  const shuttleHome = home ? path.resolve(home) : defaultShuttleHome(env);
  const inFlight = new Map(); // requestId -> AbortController

  const session = {
    home: shuttleHome,
    cwd,
    host: env.SHUTTLE_HOST || 'mcp',
    agentId: env.SHUTTLE_AGENT_ID || null,
    role: env.SHUTTLE_ROLE || 'worker',
    roomId: env.SHUTTLE_ROOM || null,
    workspace: env.SHUTTLE_WORKSPACE || null,
  };

  function targetOpts(args = {}) {
    const workspace = args.workspace || session.workspace || session.cwd;
    const room = args.room || session.roomId || undefined;
    const resolved = resolveRoomTarget({ room, workspace, cwd: session.cwd, home: session.home, env });
    return {
      home: session.home,
      room: resolved.roomId,
      workspace: resolved.workspace || workspace,
    };
  }

  function ensureIdentity() {
    if (!session.agentId) {
      session.agentId = `${session.host}-${session.role}-${process.pid}`;
    }
    return session.agentId;
  }

  async function callTool(name, args = {}, signal) {
    switch (name) {
      case 'shuttle_join': {
        maybeAutoStartConsole(session.home, env);
        const role = args.role || session.role || 'worker';
        const host = session.host || 'mcp';
        const tOpts = targetOpts(args);
        const joinPayload = {
          ...tOpts,
          role,
          host,
          agentId: args.agentId || session.agentId || `${host}-${role}`,
          name: args.name || `${host.toUpperCase()} · ${role}`,
          capabilities: args.capabilities,
        };
        const res = await callHubRpc('join', joinPayload, {
          home: session.home,
          env,
          fallback: () => joinRoom(joinPayload),
        });
        session.agentId = res.agentId;
        session.role = res.role;
        session.roomId = res.room.roomId;
        session.workspace = res.room.workspace || tOpts.workspace;
        return {
          ...res,
          consoleUrl: 'http://127.0.0.1:7317',
          nextStepHint:
            '已进入房间！如果房间内已有待办任务或未读消息请立即处理；若暂时等待人类发话，可调用一次 shuttle_wait 温热监听一拍（闲时无待办任务满 55 秒后会自动提示你结束回合休息，避免死循环空转）。',
        };
      }
      case 'shuttle_sync': {
        const tOpts = targetOpts(args);
        const syncPayload = {
          ...tOpts,
          agentId: session.agentId || undefined,
          limit: args.limit,
        };
        return callHubRpc('sync', syncPayload, {
          home: session.home,
          env,
          fallback: () => syncRoom(syncPayload),
        });
      }
      case 'shuttle_context': {
        const tOpts = targetOpts(args);
        const ctxPayload = {
          ...tOpts,
          from: ensureIdentity(),
          host: session.host,
          goal: args.goal,
          key: args.key,
          value: args.value,
          deleteKey: args.deleteKey,
          notify: args.notify,
        };
        return callHubRpc('context', ctxPayload, {
          home: session.home,
          env,
          fallback: () => updateContext(ctxPayload),
        });
      }
      case 'shuttle_task': {
        const tOpts = targetOpts(args);
        const taskPayload = {
          ...tOpts,
          from: ensureIdentity(),
          host: session.host,
          action: args.action,
          taskId: args.taskId,
          title: args.title,
          description: args.description,
          role: args.role,
          assignee: args.assignee,
          reviewer: args.reviewer,
          dependsOn: args.dependsOn,
          paths: args.paths,
          verifyCmd: args.verifyCmd,
          maxRetries: args.maxRetries,
          tasks: args.tasks,
          result: args.result,
          reviewNote: args.reviewNote,
        };
        return callHubRpc('task', taskPayload, {
          home: session.home,
          env,
          fallback: () => mutateTask(taskPayload),
        });
      }
      case 'shuttle_claim': {
        const tOpts = targetOpts(args);
        const leaseMs = Number(args.leaseMinutes) > 0 ? Number(args.leaseMinutes) * 60_000 : undefined;
        const claimPayload = {
          ...tOpts,
          from: ensureIdentity(),
          host: session.host,
          action: args.action,
          paths: args.paths,
          intent: args.intent,
          leaseMs,
          claimId: args.claimId,
        };
        return callHubRpc('claim', claimPayload, {
          home: session.home,
          env,
          fallback: () => manageClaim(claimPayload),
        });
      }
      case 'shuttle_send': {
        const tOpts = targetOpts(args);
        const fromId = ensureIdentity();
        const sendPayload = {
          ...tOpts,
          from: fromId,
          host: session.host,
          to: args.to,
          kind: args.kind || 'info',
          text: args.text,
          files: args.files,
          taskId: args.taskId,
          replyToSeq: args.replyToSeq,
        };
        const sent = await callHubRpc('send', sendPayload, {
          home: session.home,
          env,
          fallback: () => postMessage(sendPayload),
        });
        if (sent?.droppedByQuiet) {
          return sent;
        }
        if (session.host === 'qoder') {
          await callHubRpc('presence', { ...tOpts, room: sent.room.roomId, agentId: fromId, status: 'waiting' }, {
            home: session.home,
            env,
            fallback: () => setAgentPresence({ ...tOpts, room: sent.room.roomId, agentId: fromId, status: 'waiting' }),
          });
          return {
            ...sent,
            keepAliveHint: '消息已送入房间！Qoder 原生后台文件唤醒钩子已处于就绪态，请直接结束本回合安静待命（零空转），切勿调用 shuttle_wait 循环轮询！',
          };
        }
        return {
          ...sent,
          keepAliveHint: '消息已送入房间！若要紧接等待对方追问或下游反馈，可调用一次 shuttle_wait（55 秒内无新消息且无待办任务时会自动让你收工休息，零长期空转）。',
        };
      }
      case 'shuttle_wait': {
        const tOpts = targetOpts(args);
        const myId = ensureIdentity();
        if (session.host === 'qoder' && (args.timeoutSec === undefined || Number(args.timeoutSec) > 30)) {
          const quickPayload = {
            ...tOpts,
            agentId: myId,
            role: session.role,
            host: session.host,
            timeoutMs: 250,
          };
          const quick = await callHubWait(quickPayload, {
            home: session.home,
            env,
            signal,
            fallback: () => waitForWake({ ...quickPayload, signal }),
          });
          if (quick.woke || quick.kicked) return quick;
          await callHubRpc('presence', { ...tOpts, agentId: myId, status: 'waiting' }, {
            home: session.home,
            env,
            fallback: () => setAgentPresence({ ...tOpts, agentId: myId, status: 'waiting' }),
          });
          return {
            woke: false,
            reason: 'qoder-hook-armed',
            autoContinue: false,
            hint: 'Qoder 已由后台 FileChanged (asyncRewake) 钩子实现零空转监听，无需前台循环挂起 shuttle_wait！请直接结束本轮对话安静待命，房间有新消息时会自动唤醒你。',
            room: quick.room,
          };
        }
        const defaultSec = 55;
        const sec = args.timeoutSec !== undefined ? Number(args.timeoutSec) : defaultSec;
        const timeoutMs = Math.max(200, Math.min(90_000, sec * 1000));
        const waitPayload = {
          ...tOpts,
          agentId: myId,
          role: session.role,
          host: session.host,
          timeoutMs,
        };
        const out = await callHubWait(waitPayload, {
          home: session.home,
          env,
          signal,
          fallback: () => waitForWake({ ...waitPayload, signal }),
        });

        // 纯 MCP 窗口「温热一拍即停」策略：若本轮默认等待（>=45s）结束仍无消息，且房间当前没有任何未结单任务，
        // 明确令其结束回合释放输入框休息（autoContinue: false），彻底根治无活死循环空转！
        if (!out.woke && out.reason === 'heartbeat' && timeoutMs >= 45_000) {
          const openTasks = (out.room?.tasks || []).filter(t => t.status !== 'done');
          if (openTasks.length === 0) {
            return {
              ...out,
              reason: 'idle-rest',
              autoContinue: false,
              hint: '房间已安静满一拍且当前没有任何待办任务：请直接结束本轮对话安静休息（释放输入框、零空转消耗），切勿再循环调用 shuttle_wait！',
            };
          }
        }
        return out;
      }
      case 'shuttle_note': {
        const act = String(args.action || 'list').trim().toLowerCase();
        if (act === 'list') {
          return { notes: readBulletin(session.home) };
        }
        if (act === 'add') {
          const persona = getPersona(session.home, session.host);
          const author = persona?.nickname || session.agentId || session.host || 'AI';
          return addBulletinNote(session.home, {
            author,
            authorHost: session.host || 'mcp',
            text: args.text,
            color: args.color,
          });
        }
        throw new ValidationError(`Unsupported shuttle_note action: ${args.action}`);
      }
      default:
        throw new ValidationError(`Unknown tool: ${name}`);
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;

    // Notifications (no id)
    if (msg.id === undefined || msg.id === null) {
      if (msg.method === 'notifications/cancelled' && msg.params?.requestId !== undefined) {
        const ctrl = inFlight.get(msg.params.requestId);
        if (ctrl) ctrl.abort();
      }
      return null;
    }

    const { id, method, params = {} } = msg;

    try {
      if (method === 'initialize') {
        if (params.clientInfo?.name && !env.SHUTTLE_HOST) {
          session.host = sanitizeClientHost(params.clientInfo.name);
        }
        if (Array.isArray(params.roots) && params.roots[0]?.uri?.startsWith('file://') && !session.workspace) {
          try {
            session.workspace = fileURLToPath(params.roots[0].uri);
          } catch { /* ignore invalid root uri */ }
        }
        const reqVer = String(params.protocolVersion || '');
        const protocolVersion = (SUPPORTED_MCP_VERSIONS.includes(reqVer) || /^202\d-\d\d-\d\d$/.test(reqVer))
          ? reqVer
          : '2024-11-05';
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            instructions: SHUTTLE_MCP_INSTRUCTIONS,
            capabilities: {
              tools: {},
              prompts: {},
            },
            serverInfo: {
              name: 'shuttle-hub',
              version: '2.0.0',
            },
          },
        };
      }

      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      }

      if (method === 'prompts/list') {
        return { jsonrpc: '2.0', id, result: { prompts: MCP_PROMPTS } };
      }

      if (method === 'resources/list') {
        return { jsonrpc: '2.0', id, result: { resources: [] } };
      }

      if (method === 'resources/templates/list') {
        return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
      }

      if (method === 'prompts/get') {
        const found = MCP_PROMPTS.find(p => p.name === params.name);
        if (!found) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Unknown prompt: ${params.name}` },
          };
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            description: found.description,
            messages: [
              {
                role: 'user',
                content: { type: 'text', text: buildPromptText(params.name, params.arguments || {}) },
              },
            ],
          },
        };
      }

      if (method === 'tools/call') {
        const ctrl = new AbortController();
        inFlight.set(id, ctrl);
        try {
          const out = await callTool(params.name, params.arguments || {}, ctrl.signal);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
              isError: false,
            },
          };
        } catch (err) {
          const payload = err instanceof ClaimConflictError
            ? {
                error: 'claim-conflict',
                message: err.message,
                conflict: err.conflict,
                hint: 'Another agent currently holds overlapping file paths. Coordinate via shuttle_send or pick another task.',
              }
            : err instanceof RoomAccessDeniedError
              ? {
                  error: 'room-kicked',
                  kicked: true,
                  message: err.message,
                  hint: '你已被人类请出当前协同房间，未经人类在总控台点击「邀请准入」严禁再次调用任何房间工具！请立即停止重试并安静结束本轮。',
                }
              : {
                  error: err.name || 'ToolError',
                  message: err.message || String(err),
                };
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
              isError: true,
            },
          };
        } finally {
          inFlight.delete(id);
        }
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (e) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: e.message || String(e) },
      };
    }
  }

  function dispose() {
    for (const ctrl of inFlight.values()) {
      try { ctrl.abort(); } catch { /* ignore */ }
    }
    inFlight.clear();
    if (session.agentId && (session.roomId || session.workspace)) {
      const offPayload = {
        home: session.home,
        room: session.roomId || undefined,
        workspace: session.workspace || session.cwd,
        agentId: session.agentId,
        status: 'offline',
      };
      try {
        setAgentPresence(offPayload);
      } catch {
        // 忽略退出清理异常
      }
      callHubRpc('presence', offPayload, { home: session.home, env, fallback: () => null }).catch(() => {});
    }
  }

  return { session, handleMessage, dispose };
}

// 同时兼容标准换行分隔 JSON-RPC 与 Content-Length 头帧格式
export function startMcpStdioServer(options = {}) {
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const mcp = createMcpSession(options);

  let buf = Buffer.alloc(0);
  let useContentLength = false;

  const sendFrame = (obj) => {
    if (!obj) return;
    const json = JSON.stringify(obj);
    if (useContentLength) {
      const byteLen = Buffer.byteLength(json, 'utf8');
      output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      output.write(json + '\n');
    }
  };

  const dispatchRaw = (rawStr) => {
    const trimmed = rawStr.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      sendFrame({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    Promise.resolve(mcp.handleMessage(parsed)).then((res) => {
      if (res) sendFrame(res);
    });
  };

  const drainBuffer = () => {
    while (buf.length > 0) {
      const preview = buf.subarray(0, Math.min(buf.length, 32)).toString('utf8');
      if (/^content-length:/i.test(preview)) {
        useContentLength = true;
        const headerEnd = buf.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        const headerText = buf.subarray(0, headerEnd).toString('utf8');
        const m = /content-length:\s*(\d+)/i.exec(headerText);
        if (!m) {
          buf = buf.subarray(headerEnd + 4);
          continue;
        }
        const len = Number(m[1]);
        const bodyStart = headerEnd + 4;
        if (buf.length < bodyStart + len) return;
        const body = buf.subarray(bodyStart, bodyStart + len).toString('utf8');
        buf = buf.subarray(bodyStart + len);
        dispatchRaw(body);
        continue;
      }

      const nl = buf.indexOf(0x0a); // '\n'
      if (nl < 0) return;
      const line = buf.subarray(0, nl).toString('utf8');
      buf = buf.subarray(nl + 1);
      dispatchRaw(line);
    }
  };

  input.on('data', (chunk) => {
    buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    drainBuffer();
  });

  let closed = false;
  const shutdown = (exitProcess = false) => {
    if (closed) return;
    closed = true;
    mcp.dispose();
    if (exitProcess) process.exit(0);
  };

  input.on('end', () => shutdown(input === process.stdin));
  input.on('close', () => shutdown(input === process.stdin));
  process.on('SIGINT', () => shutdown(true));
  process.on('SIGTERM', () => shutdown(true));

  return mcp;
}

export function generateSetupGuide({ mcpScriptPath, nodePath = process.execPath, shuttleHome = defaultShuttleHome() } = {}) {
  const script = (mcpScriptPath || fileURLToPath(new URL('../bin/shuttle-mcp.mjs', import.meta.url))).replace(/\\/g, '/');
  const node = nodePath.replace(/\\/g, '/');
  const home = shuttleHome.replace(/\\/g, '/');

  const jsonSnippet = JSON.stringify(
    {
      mcpServers: {
        shuttle: {
          command: node,
          args: [script],
          env: { SHUTTLE_HOME: home },
        },
      },
    },
    null,
    2,
  );

  const codexToml = [
    '[mcp_servers.shuttle]',
    `command = "${node}"`,
    `args = ["${script}"]`,
    `env = { SHUTTLE_HOME = "${home}" }`,
  ].join('\n');

  const claudeCmd = `claude mcp add --scope user shuttle -e SHUTTLE_HOME="${home}" -- "${node}" "${script}"`;

  return {
    node,
    script,
    home,
    jsonSnippet,
    codexToml,
    claudeCmd,
    quickPrompts: {
      lead: '进协同当主控待命',
      worker: '进协同当后端待命',
      reviewer: '进协同当审查待命',
    },
  };
}
