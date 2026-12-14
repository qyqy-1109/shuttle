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
  STALE_AGENT_MS,
  HOOK_IDLE_AGENT_MS,
  MESSAGE_KINDS,
  normalizeRole,
  validateAgentId,
  normalizeTargets,
  emptyRoomState,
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
  archiveRoomRound,
  postMessage,
  eventWakesAgent,
  waitForWake,
} from './room.js';

export {
  DEFAULT_VERIFY_TIMEOUT_MS,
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
  matchesAnyScopePath,
  checkScopeViolations,
} from './git-sandbox.js';

export {
  CLI_PEER_HOSTS,
  SUPPORTED_PEER_HOSTS,
  HOST_LABELS,
  detectHeadlessRunners,
  parseWorkerStreamLine,
  extractTextFromStreamJsonLine,
  runDirectPeerCli,
} from './cli-runner.js';

export { invokePeerModel } from './peer-bridge.js';
export {
  MAX_SUBAGENT_DEPTH,
  DEFAULT_SUBAGENT_CONCURRENCY,
  MAX_SUBAGENT_TASKS,
  assertSubagentDepthAllowed,
  scopesOverlap,
  normalizeSubagentTasks,
  computeDagWaves,
  runSubagentPool,
  resolveDefaultSubagentHosts,
} from './subagent.js';

export {
  SHUTTLE_SKILL_MD,
  generateSetupGuide,
  detectLocalHosts,
  connectLocalHost,
  disconnectLocalHost,
} from './host-installer.js';

export {
  readRoomWorkflows,
  clearRoomWorkflows,
  cancelWorkflowRun,
  cancelSubagentTask,
  reconcileStaleWorkflowRuns,
  runPeerConsult,
  runRoundtableDebate,
  runWorktreeArena,
  applyArenaCandidate,
  cleanupArenaRun,
  runFanoutSubagents,
  applyFanoutTask,
  cleanupFanoutRun,
  runLoungeChatReplies,
} from './workflows.js';

export {
  PROFILE_HOST_IDS,
  SPEED_TIERS,
  DEFAULT_PROFILES,
  readProfiles,
  updateProfiles,
  selectRolesByProfile,
  formatProfilesPromptTable,
} from './profiles.js';

export {
  extractJsonObject,
  startSupervisedRun,
  executeSupervisedRunbook,
  applySupervisedRun,
  cleanupSupervisedRun,
} from './conductor.js';

export {
  SUPPORTED_MCP_VERSIONS,
  SHUTTLE_MCP_INSTRUCTIONS,
  MCP_TOOLS,
  compactWorkflowForMcp,
  createMcpSession,
  startMcpStdioServer,
} from './mcp.js';

export { sleepSync, writeJsonAtomic, readJsonSafe, killProcessTree } from './runtime-utils.js';

export { canonical, hashLine, GENESIS_HASH } from './canonical.js';
export { withLock, LockTimeoutError } from './lock.js';
export { ValidationError } from './errors.js';
export { hubInfoPath, readHubInfo, ensureHubConnection, callHubRpc } from './hub-client.js';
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
