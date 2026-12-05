import fs from 'node:fs';
import path from 'node:path';

// ── Shuttle v2：多项目协同房间与定向唤醒核心导出 ──────────────────────
export {
  ROOM_ID_RE,
  DEFAULT_MAIN_ROOM,
  validateRoomId,
  defaultShuttleHome,
  mainWorktreeRoot,
  normalizeWorkspacePath,
  isScratchOrAppDirectory,
  hasGitMarker,
  getActiveRoom,
  setActiveRoom,
  deriveRoomForWorkspace,
  resolveRoomTarget,
  listRooms,
} from './workspace.js';

export {
  DEFAULT_CLAIM_LEASE_MS,
  STALE_AGENT_MS,
  TASK_STATUSES,
  MESSAGE_KINDS,
  normalizeRole,
  validateAgentId,
  normalizeTargets,
  emptyRoomState,
  areDependenciesMet,
  applyEventToState,
  readRoomEvents,
  rebuildRoomState,
  formatRoomView,
  readRoomSnapshot,
  listRoomSummaries,
  joinRoom,
  setAgentPresence,
  syncRoom,
  updateContext,
  mutateTask,
  archiveRoomRound,
  removeRoomAgent,
  manageClaim,
  postMessage,
  eventWakesAgent,
  waitForWake,
} from './room.js';

export {
  SUPPORTED_MCP_VERSIONS,
  MCP_TOOLS,
  MCP_PROMPTS,
  createMcpSession,
  startMcpStdioServer,
  generateSetupGuide,
} from './mcp.js';

// ── 底层原语与 v1 通道兼容导出 ────────────────────────────────────────
export { canonical, hashLine, GENESIS_HASH } from './canonical.js';
export { withLock, LockTimeoutError } from './lock.js';
export { ACTS, OPS, ValidationError, validateMessageShape } from './message.js';
export { send, readMessages, channelPath, CHANNEL_NAME_RE, MAX_LINE_BYTES, ClaimConflictError, LineTooLargeError } from './channel.js';
export { normClaimPath, pathsOverlap, pruneExpiredClaims, findRoomClaimConflict, activeClaims, claimConflict, rebuildClaims } from './claims.js';
export { validate } from './audit.js';
export { saveCard, loadCards } from './card.js';

export function ensureRoot(root) {
  for (const d of ['cards', 'channels', 'archive', 'adapters']) {
    fs.mkdirSync(path.join(root, d), { recursive: true });
  }
  return root;
}

export function listChannels(root) {
  const dir = path.join(root, 'channels');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => f.slice(0, -6)).sort();
}
