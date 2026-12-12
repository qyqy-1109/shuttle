import { fileURLToPath } from 'node:url';
import { ValidationError } from './errors.js';
import { defaultShuttleHome } from './workspace.js';
import { syncRoom, postMessage } from './room.js';
import { callHubRpc } from './hub-client.js';
import { getPersona } from './persona.js';
import { readBulletin, addBulletinNote } from './bulletin.js';
import {
  readRoomWorkflows,
  runPeerConsult,
  runRoundtableDebate,
  runWorktreeArena,
  applyArenaCandidate,
} from './workflows.js';

export const SUPPORTED_MCP_VERSIONS = [
  '2026-07-28',
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
];

export const SHUTTLE_MCP_INSTRUCTIONS =
  'Shuttle 极简跨模型外援与工作台中枢（仅 3 个工具，免进群仪式）：1) 喊其他 AI 帮忙（审查代码 Diff、快速二诊、两轮会诊辩论、独立 Worktree 隔离写码或采纳方案）直接调用 `shuttle_consult`；2) 查看或往工作台发消息用 `shuttle_room`；3) AI 小屋便利贴用 `shuttle_note`。';

export const MCP_TOOLS = [
  {
    name: 'shuttle_consult',
    description:
      'Invoke local AI peers (Codex, Claude Code, Qoder) directly from your current window with zero room-joining ceremony. Modes: "review" (cross-model code review with uncommitted Git Diff), "ask" (fast second opinion), "debate" (2-round blind answer + adversarial cross-critique), "code" (isolated Git Worktree coding + verifyCmd + Diff), or "apply" (adopt a winning worktree candidate into the main workspace).',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['review', 'ask', 'debate', 'code', 'arena', 'apply', 'apply_arena'],
          description: 'Action mode: "review" | "ask" | "debate" | "code" (alias "arena") | "apply" (alias "apply_arena").',
        },
        prompt: {
          type: 'string',
          description: 'Question, review focus, debate topic, or coding requirement.',
        },
        peers: {
          type: 'array',
          items: { type: 'string' },
          description: 'Peer hosts to invoke, e.g. ["codex", "claude", "qoder"]. Defaults to available local CLIs excluding yourself.',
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
          description: 'For "code"/"arena" mode: shell command (e.g. "npm test") run automatically to verify changes.',
        },
        rounds: {
          type: 'integer',
          description: 'For "debate" mode: 2 (default: R1 blind + R2 cross-critique) or 1.',
        },
        runId: {
          type: 'string',
          description: 'For "apply" mode: runId returned by code/arena (e.g. "A-1a2b3c").',
        },
        hostId: {
          type: 'string',
          description: 'For "apply" mode: winning peer hostId (e.g. "codex" or "claude").',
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

  function targetOpts(args = {}) {
    return {
      home: session.home,
      room: args.room || session.roomId || undefined,
      workspace: args.workspace || session.workspace || session.cwd,
    };
  }

  async function callTool(name, args = {}) {
    switch (name) {
      case 'shuttle_consult': {
        const mode = String(args.mode || 'review').trim().toLowerCase();
        const ws = args.workspace || session.workspace || session.cwd;
        const baseOpts = {
          home: session.home,
          room: args.room || session.roomId || undefined,
          workspace: ws,
          from: session.agentId || session.host || 'driver',
          excludeHost: session.host || '',
          peers: args.peers,
        };
        if (mode === 'apply' || mode === 'apply_arena') {
          return applyArenaCandidate({
            home: session.home,
            room: args.room || session.roomId || undefined,
            runId: args.runId,
            hostId: args.hostId,
          });
        }
        if (mode === 'debate') {
          return runRoundtableDebate({
            ...baseOpts,
            topic: args.prompt,
            rounds: args.rounds ?? 2,
            includeGitDiff: Boolean(args.includeGitDiff),
          });
        }
        if (mode === 'code' || mode === 'arena') {
          return runWorktreeArena({
            ...baseOpts,
            prompt: args.prompt,
            verifyCmd: args.verifyCmd || '',
          });
        }
        return runPeerConsult({
          ...baseOpts,
          mode: mode === 'ask' ? 'ask' : 'review',
          prompt: args.prompt || '',
          includeGitDiff: args.includeGitDiff !== undefined ? Boolean(args.includeGitDiff) : (mode !== 'ask'),
        });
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
          workflows: readRoomWorkflows(session.home, rid).slice(0, 5),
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
