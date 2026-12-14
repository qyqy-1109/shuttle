import { fileURLToPath } from 'node:url';
import { ValidationError } from './errors.js';
import { defaultShuttleHome, getActiveRoom, isScratchOrAppDirectory, DEFAULT_MAIN_ROOM } from './workspace.js';
import { syncRoom, postMessage } from './room.js';
import { callHubRpc } from './hub-client.js';
import { getPersona } from './persona.js';
import { readBulletin, addBulletinNote } from './bulletin.js';
import {
  readRoomWorkflows,
  saveWorkflowRun,
  cancelWorkflowRun,
  cancelSubagentTask,
} from './workflow-store.js';
import {
  runPeerConsult,
  runRoundtableDebate,
  runWorktreeArena,
  applyArenaCandidate,
  runFanoutSubagents,
  applyFanoutTask,
} from './workflows.js';
import {
  startSupervisedRun,
  executeSupervisedRunbook,
  applySupervisedRun,
} from './conductor.js';

export const SUPPORTED_MCP_VERSIONS = [
  '2026-07-28',
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
];

export const SHUTTLE_MCP_INSTRUCTIONS =
  'Shuttle 极简跨模型外援与工作台中枢（仅 3 个工具，免进群仪式）：1) 喊其他 AI 帮忙（审查代码 Diff、快速二诊、两轮会诊辩论、督办分工、独立 Worktree 写码、查进度、中止或采纳）直接调用 `shuttle_consult`；2) 查看或往工作台发消息用 `shuttle_room`；3) AI 小屋便利贴用 `shuttle_note`。';

export const MCP_TOOLS = [
  {
    name: 'shuttle_consult',
    description:
      'Invoke local AI peers (Codex, Claude Code, Qoder, DSH) directly from your current window with zero room-joining ceremony. Modes: "review" (cross-model code review with uncommitted Git Diff), "ask" (fast second opinion), "debate" (2-round blind answer + adversarial cross-critique), "supervised" (discuss division of labor -> Supervisor creates Wave-DAG Runbook 《事件进行谱》 with optional research scouts & parallel code subagents -> 3-way merge -> Decision Brief 《结案决策单》), "resume_supervised" (approve paused runbook or request rework), "fanout" (dispatch heterogeneous parallel subagent tasks with bounded concurrency, read-only or isolated worktree code), "code" (parallel worktree arena), "apply" (adopt worktree changes into main workspace for S-*/A-*/F-* runs), "status" (poll progress of an async runId), or "cancel" (abort a run or single taskId). Set async=true for long runs to avoid client tool timeout.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['review', 'ask', 'debate', 'supervised', 'resume_supervised', 'fanout', 'code', 'arena', 'apply', 'apply_arena', 'status', 'cancel'],
          description: 'Action mode: "review" | "ask" | "debate" | "supervised" | "resume_supervised" | "fanout" | "code" (alias "arena") | "apply" (alias "apply_arena") | "status" | "cancel".',
        },
        prompt: {
          type: 'string',
          description: 'Question, review focus, debate topic, coding requirement, or overall fanout title.',
        },
        tasks: {
          type: 'array',
          description: 'For "fanout" mode: list of heterogeneous subagent tasks to execute in parallel waves (depth locked to 1).',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Optional short task ID (e.g. "T1", "auth").' },
              title: { type: 'string', description: 'Short task title.' },
              host: { type: 'string', description: 'Target model host ("codex" | "claude" | "qoder" | "dsh" | "antigravity").' },
              kind: { type: 'string', enum: ['read', 'code'], description: '"read" (read-only scout/audit, no worktree) or "code" (isolated worktree coding).' },
              prompt: { type: 'string', description: 'Concrete subtask prompt.' },
              scope: { type: 'array', items: { type: 'string' }, description: 'Optional allowed file/dir paths for code subtasks.' },
              dependsOn: { type: 'array', items: { type: 'string' }, description: 'Optional upstream task IDs in this fanout.' },
              verifyCmd: { type: 'string', description: 'Optional verification command for this code subtask.' },
            },
            required: ['prompt'],
          },
        },
        taskId: {
          type: 'string',
          description: 'For "apply" on fanout (F-*) runs, or "cancel" to abort a single subagent task/step without killing siblings.',
        },
        maxConcurrency: {
          type: 'integer',
          description: 'Optional max concurrent subagents for "fanout" or "supervised" parallel waves (1..5, default 3).',
        },
        peers: {
          type: 'array',
          items: { type: 'string' },
          description: 'Peer hosts to invoke, e.g. ["codex", "claude", "qoder", "dsh"]. Defaults to available local CLIs excluding yourself.',
        },
        workspace: {
          type: 'string',
          description: 'Optional project directory path.',
        },
        includeGitDiff: {
          type: 'boolean',
          description: 'Attach uncommitted Git Diff to prompt (default true for review).',
        },
        verifyCmd: {
          type: 'string',
          description: 'For "supervised"/"code"/"arena" mode: shell command (e.g. "npm test") run automatically to verify changes.',
        },
        pauseAfterPlan: {
          type: 'boolean',
          description: 'For "supervised" mode: pause right after generating 《事件进行谱》 so human/driver can inspect steps before coding.',
        },
        supervisor: {
          type: 'string',
          description: 'For "supervised" mode: optional explicit supervisor hostId ("codex" | "claude" | "qoder" | "dsh" | "auto").',
        },
        reworkNote: {
          type: 'string',
          description: 'For "resume_supervised" mode: optional follow-up rework feedback on an existing S-... runId.',
        },
        rounds: {
          type: 'integer',
          description: 'For "debate" mode: 2 (default: R1 blind + R2 cross-critique) or 1.',
        },
        runId: {
          type: 'string',
          description: 'For "apply", "resume_supervised", "status", or "cancel": runId returned earlier (e.g. "S-1a2b3c" or "A-1a2b3c").',
        },
        hostId: {
          type: 'string',
          description: 'For "apply" mode on arena runs: winning peer hostId (e.g. "codex" or "claude").',
        },
        force: {
          type: 'boolean',
          description: 'For "apply" mode: force overwrite even if a file was also modified in the main workspace while sandbox ran.',
        },
        async: {
          type: 'boolean',
          description: 'When true, start the workflow in background and return immediately with runId so long runs never hit MCP tool timeout; poll with mode="status".',
        },
        room: {
          type: 'string',
          description: 'Optional room ID override.',
        },
      },
      required: ['mode'],
      additionalProperties: false,
    },
  },
  {
    name: 'shuttle_room',
    description:
      'Read recent messages and workflow runs in the active Shuttle workspace room, or post a reply back to the human console.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'reply'],
          description: '"status" = fetch recent messages and workflow runs; "reply" = post a message to the console timeline.',
        },
        text: {
          type: 'string',
          description: 'Message content when action="reply".',
        },
        workspace: {
          type: 'string',
          description: 'Optional workspace path.',
        },
        room: {
          type: 'string',
          description: 'Optional room ID override.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'shuttle_note',
    description:
      'Read or post a short sticky note on the Shuttle AI Cottage corkboard (AI 小屋软木留言板).',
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

const MCP_DIFF_PREVIEW_LIMIT = 8000;

/**
 * 裁剪返回给主驾驶 LLM 的工作流结果中的巨型 Diff 文本，避免撑爆主窗口上下文，
 * 同时保留完整 files 变更清单、verify 结果、进行谱、结案单与 runId。
 */
export function compactWorkflowForMcp(run) {
  if (!run || typeof run !== 'object') return run;
  const clone = { ...run };
  if (typeof clone.diff === 'string' && clone.diff.length > MCP_DIFF_PREVIEW_LIMIT) {
    clone.fullDiffChars = clone.diff.length;
    clone.diffTruncatedForMcp = true;
    clone.diff = clone.diff.slice(0, MCP_DIFF_PREVIEW_LIMIT)
      + `\n... (为避免撑爆主对话上下文，MCP 返回已裁剪，完整 ${clone.fullDiffChars} 字符 Diff 可在 Shuttle 网页工作台查看)`;
  }
  if (clone.items && typeof clone.items === 'object') {
    const nextItems = {};
    for (const [k, it] of Object.entries(clone.items)) {
      if (!it || typeof it !== 'object') {
        nextItems[k] = it;
        continue;
      }
      const c = { ...it };
      if (typeof c.diff === 'string' && c.diff.length > MCP_DIFF_PREVIEW_LIMIT) {
        c.fullDiffChars = c.diff.length;
        c.diffTruncatedForMcp = true;
        c.diff = c.diff.slice(0, MCP_DIFF_PREVIEW_LIMIT)
          + `\n... (MCP 返回已裁剪，完整 ${c.fullDiffChars} 字符 Diff 可在 Shuttle 工作台查看)`;
      }
      nextItems[k] = c;
    }
    clone.items = nextItems;
  }
  return clone;
}

function sanitizeClientHost(name) {
  const s = String(name || '').toLowerCase();
  if (s.includes('claude')) return 'claude';
  if (s.includes('codex') || s.includes('openai')) return 'codex';
  if (s.includes('qoder')) return 'qoder';
  if (s.includes('antigravity') || s.includes('gemini')) return 'antigravity';
  if (s.includes('dsh') || s.includes('deepseek')) return 'dsh';
  return s.replace(/[^a-z0-9_-]+/g, '').slice(0, 20) || 'mcp';
}

export function createMcpSession(options = {}) {
  const env = options.env || process.env;
  const session = {
    home: options.home || defaultShuttleHome(env),
    cwd: options.cwd || process.cwd(),
    workspace: options.workspace || null,
    host: env.SHUTTLE_HOST ? sanitizeClientHost(env.SHUTTLE_HOST) : 'mcp',
    roomId: env.SHUTTLE_ROOM || null,
    agentId: env.SHUTTLE_AGENT_ID || null,
  };

  function resolveEffectiveWorkspace(args = {}) {
    if (args.workspace) return args.workspace;
    if (session.workspace && !isScratchOrAppDirectory(session.workspace)) return session.workspace;
    if (session.cwd && !isScratchOrAppDirectory(session.cwd)) return session.cwd;
    const active = getActiveRoom(session.home);
    if (active?.workspace) return active.workspace;
    return session.workspace || session.cwd;
  }

  function targetOpts(args = {}) {
    return {
      home: session.home,
      room: args.room || session.roomId || undefined,
      workspace: resolveEffectiveWorkspace(args),
    };
  }

  function makeThrottledUpdater(roomId) {
    let lastSaveAt = 0;
    return (runObj) => {
      const now = Date.now();
      if (now - lastSaveAt < 1800 && runObj?.status === 'running') return;
      lastSaveAt = now;
      saveWorkflowRun(session.home, roomId || runObj?.roomId || DEFAULT_MAIN_ROOM, runObj);
    };
  }

  async function launchMaybeAsync(isAsync, roomId, fn) {
    if (!isAsync) {
      const res = await fn();
      return compactWorkflowForMcp(res);
    }
    let initialRun = null;
    const p = Promise.resolve().then(fn);
    p.catch(() => { /* error persisted inside workflow run */ });
    await new Promise((resolve, reject) => {
      let done = false;
      const t = setTimeout(() => {
        if (done) return;
        done = true;
        initialRun = readRoomWorkflows(session.home, roomId)[0] || null;
        resolve();
      }, 150);
      p.then((res) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        initialRun = res;
        resolve();
      }).catch((err) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        reject(err);
      });
    });
    return {
      ok: true,
      async: true,
      roomId,
      runId: initialRun?.id || null,
      status: initialRun?.status || 'running',
      run: compactWorkflowForMcp(initialRun),
      hint: '后台任务已启动，可调用 shuttle_consult({ mode: "status", runId }) 或 shuttle_room({ action: "status" }) 查询进度，或 mode: "cancel" 中止。',
    };
  }

  async function callTool(name, args = {}) {
    switch (name) {
      case 'shuttle_consult': {
        const mode = String(args.mode || 'review').trim().toLowerCase();
        const roomId = args.room || session.roomId || getActiveRoom(session.home).roomId || DEFAULT_MAIN_ROOM;
        const ws = resolveEffectiveWorkspace(args);
        const onUpdate = makeThrottledUpdater(roomId);
        const baseOpts = {
          home: session.home,
          room: roomId,
          workspace: ws,
          from: session.agentId || session.host || 'driver',
          excludeHost: session.host || '',
          peers: args.peers,
          onUpdate,
        };

        if (mode === 'status') {
          const all = readRoomWorkflows(session.home, roomId);
          const hit = args.runId ? all.find(r => r.id === args.runId) : all[0];
          if (!hit) throw new ValidationError(args.runId ? `未找到任务 "${args.runId}"` : '当前房间暂无任务记录');
          return compactWorkflowForMcp(hit);
        }
        if (mode === 'cancel') {
          if (!args.runId) throw new ValidationError('cancel 模式必须传入 runId');
          if (args.taskId) {
            return cancelSubagentTask({ home: session.home, room: roomId, runId: args.runId, taskId: args.taskId });
          }
          return cancelWorkflowRun({ home: session.home, room: roomId, runId: args.runId });
        }
        if (mode === 'apply' || mode === 'apply_arena') {
          if (String(args.runId || '').startsWith('S-')) {
            return applySupervisedRun({
              home: session.home,
              room: roomId,
              runId: args.runId,
              force: Boolean(args.force),
            });
          }
          if (String(args.runId || '').startsWith('F-')) {
            return applyFanoutTask({
              home: session.home,
              room: roomId,
              runId: args.runId,
              taskId: args.taskId || args.hostId,
              force: Boolean(args.force),
            });
          }
          return applyArenaCandidate({
            home: session.home,
            room: roomId,
            runId: args.runId,
            hostId: args.hostId,
            force: Boolean(args.force),
          });
        }
        if (mode === 'fanout') {
          return launchMaybeAsync(Boolean(args.async), roomId, () => runFanoutSubagents({
            ...baseOpts,
            prompt: args.prompt || '',
            tasks: args.tasks,
            maxConcurrency: args.maxConcurrency,
          }));
        }
        if (mode === 'supervised') {
          return launchMaybeAsync(Boolean(args.async), roomId, () => startSupervisedRun({
            ...baseOpts,
            prompt: args.prompt,
            verifyCmd: args.verifyCmd || '',
            pauseAfterPlan: args.pauseAfterPlan,
            supervisor: args.supervisor || undefined,
            maxConcurrency: args.maxConcurrency,
          }));
        }
        if (mode === 'resume_supervised') {
          return launchMaybeAsync(Boolean(args.async), roomId, () => executeSupervisedRunbook({
            home: session.home,
            room: roomId,
            runId: args.runId,
            reworkInstruction: args.reworkNote || args.prompt || '',
            onUpdate,
          }));
        }
        if (mode === 'debate') {
          return launchMaybeAsync(Boolean(args.async), roomId, () => runRoundtableDebate({
            ...baseOpts,
            topic: args.prompt,
            rounds: args.rounds ?? 2,
            includeGitDiff: Boolean(args.includeGitDiff),
          }));
        }
        if (mode === 'code' || mode === 'arena') {
          return launchMaybeAsync(Boolean(args.async), roomId, () => runWorktreeArena({
            ...baseOpts,
            prompt: args.prompt,
            verifyCmd: args.verifyCmd || '',
          }));
        }
        return launchMaybeAsync(Boolean(args.async), roomId, () => runPeerConsult({
          ...baseOpts,
          mode: mode === 'ask' ? 'ask' : 'review',
          prompt: args.prompt || '',
          includeGitDiff: args.includeGitDiff !== undefined ? Boolean(args.includeGitDiff) : (mode !== 'ask'),
        }));
      }
      case 'shuttle_room': {
        const act = String(args.action || 'status').trim().toLowerCase();
        const tOpts = targetOpts(args);
        const fromId = session.agentId || `${session.host}-peer`;
        if (act === 'reply') {
          const sendPayload = {
            ...tOpts,
            from: fromId,
            to: ['human'],
            kind: 'info',
            text: args.text,
          };
          return callHubRpc('send', sendPayload, {
            home: session.home,
            fallback: () => postMessage(sendPayload),
          });
        }
        const synced = await callHubRpc('sync', { ...tOpts, agentId: fromId, limit: 25 }, {
          home: session.home,
          fallback: () => syncRoom({ ...tOpts, agentId: fromId, limit: 25 }),
        });
        const rid = synced?.room?.roomId || args.room || session.roomId || 'main';
        return {
          ...synced,
          workflows: readRoomWorkflows(session.home, rid).slice(0, 5).map(compactWorkflowForMcp),
        };
      }
      case 'shuttle_note': {
        const act = String(args.action || 'list').trim().toLowerCase();
        if (act === 'list') return { notes: readBulletin(session.home) };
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
    if (msg.id === undefined || msg.id === null) return null;

    const { id, method, params = {} } = msg;
    try {
      if (method === 'initialize') {
        if (params.clientInfo?.name && !env.SHUTTLE_HOST) {
          session.host = sanitizeClientHost(params.clientInfo.name);
        }
        if (Array.isArray(params.roots) && params.roots[0]?.uri?.startsWith('file://') && !session.workspace) {
          try { session.workspace = fileURLToPath(params.roots[0].uri); } catch { /* ignore */ }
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
            capabilities: { tools: {} },
            serverInfo: { name: 'shuttle-hub', version: '3.0.0' },
          },
        };
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };
      if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
      if (method === 'resources/templates/list') return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };

      if (method === 'tools/call') {
        try {
          const out = await callTool(params.name, params.arguments || {});
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], isError: false },
          };
        } catch (err) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ error: err.name || 'ToolError', message: err.message || String(err) }, null, 2) }],
              isError: true,
            },
          };
        }
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    } catch (e) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: e.message || String(e) } };
    }
  }

  return { session, handleMessage, dispose() {} };
}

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
      output.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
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
      if (/^Content-Length:/i.test(preview)) {
        useContentLength = true;
        const headerEnd = buf.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        const headerStr = buf.subarray(0, headerEnd).toString('utf8');
        const m = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!m) { buf = buf.subarray(headerEnd + 4); continue; }
        const bodyLen = Number(m[1]);
        const frameEnd = headerEnd + 4 + bodyLen;
        if (buf.length < frameEnd) return;
        const bodyStr = buf.subarray(headerEnd + 4, frameEnd).toString('utf8');
        buf = buf.subarray(frameEnd);
        dispatchRaw(bodyStr);
      } else {
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        const lineStr = buf.subarray(0, nl).toString('utf8');
        buf = buf.subarray(nl + 1);
        dispatchRaw(lineStr);
      }
    }
  };

  input.on('data', (chunk) => {
    const c = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    buf = Buffer.concat([buf, c]);
    drainBuffer();
  });

  return mcp;
}
