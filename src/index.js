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
  MAX_AUTONOMOUS_WAKE_HOPS,
  MAX_NO_PROGRESS_TURNS,
  TASK_STATUSES,
  MESSAGE_KINDS,
  FLOOR_MODES,
  QODER_DOORBELL_FILENAME,
  ensureDoorbellFile,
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
  quietRoom,
  setFloorMode,
  removeRoomAgent,
  inviteRoomAgent,
  setRoomAgentRole,
  findKickRecord,
  manageClaim,
  postMessage,
  emitHarnessAlert,
  recordTaskVerifyResult,
  resumeHarness,
  eventWakesAgent,
  waitForWake,
} from './room.js';

export {
  DEFAULT_VERIFY_TIMEOUT_MS,
  TASK_STALL_MS,
  DSH_NO_RESPONSE_MS,
  WATCHDOG_INTERVAL_MS,
  isHarnessRoom,
  runVerifyCommand,
  createHarnessEngine,
} from './harness.js';

export {
  SUPPORTED_MCP_VERSIONS,
  MCP_TOOLS,
  MCP_PROMPTS,
  createMcpSession,
  startMcpStdioServer,
  generateSetupGuide,
} from './mcp.js';

export { canonical, hashLine, GENESIS_HASH } from './canonical.js';
export { withLock, LockTimeoutError } from './lock.js';
export { ValidationError, ClaimConflictError, RoomAccessDeniedError } from './errors.js';
export { normClaimPath, pathsOverlap, pruneExpiredClaims, findRoomClaimConflict } from './claims.js';
export { hubInfoPath, readHubInfo, ensureHubConnection, callHubRpc, callHubWait } from './hub-client.js';
export {
  detectHeadlessRunners,
  readWorkerSessions,
  clearWorkerSession,
  parseWorkerStreamLine,
  listActiveHeadlessHosts,
  listActiveHeadlessInfo,
  killHeadlessForHost,
  triggerHeadlessWake,
} from './headless-runner.js';
export {
  PERSONA_HOST_IDS,
  DEFAULT_PERSONAS,
  readPersonas,
  getPersona,
  updatePersona,
  givePersonaTreat,
  formatPersonaPrompt,
} from './persona.js';
export {
  BULLETIN_COLORS,
  readBulletin,
  addBulletinNote,
  likeBulletinNote,
  deleteBulletinNote,
  formatBulletinSnippet,
} from './bulletin.js';
