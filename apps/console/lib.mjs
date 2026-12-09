import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MAIN_ROOM,
  QODER_DOORBELL_FILENAME,
  ensureDoorbellFile,
  validateRoomId,
  defaultShuttleHome,
  getActiveRoom,
  setActiveRoom,
  listRooms,
  listRoomSummaries,
  readRoomSnapshot,
  readRoomEvents,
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
  manageClaim,
  postMessage,
  resumeHarness,
  generateSetupGuide,
  detectHeadlessRunners,
  readWorkerSessions,
  clearWorkerSession,
  listActiveHeadlessHosts,
  listActiveHeadlessInfo,
  killHeadlessForHost,
  triggerHeadlessWake,
  readPersonas,
  updatePersona,
  givePersonaTreat,
  readBulletin,
  addBulletinNote,
  likeBulletinNote,
  deleteBulletinNote,
  ValidationError,
} from '../../src/index.js';

export const MAX_REQUEST_BYTES = 64 * 1024;

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, '..', '..');
const DEFAULT_MCP_SCRIPT = path.join(REPO_ROOT, 'bin', 'shuttle-mcp.mjs');
const DEFAULT_DSH_PLUGIN = path.join(REPO_ROOT, 'adapters', 'dsh', 'plugin', 'shuttle-hub', 'index.js');
const DEFAULT_QODER_WAKE_HOOK = path.join(REPO_ROOT, 'adapters', 'qoder', 'wake-hook.mjs');

export function verifyConsoleRequest(headers = {}, allowedPort, { allowBinary = false } = {}) {
  const uiHeader = headers['x-shuttle-ui'];
  if (uiHeader !== '1') {
    return 'Missing required X-Shuttle-UI: 1 header (CSRF protection)';
  }
  if (!allowBinary) {
    const ct = String(headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) {
      return 'Content-Type must be application/json';
    }
  }
  const origin = headers.origin;
  if (origin) {
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      return 'Invalid Origin header';
    }
    const validHost = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
    const validPort = !allowedPort || Number(parsed.port) === Number(allowedPort);
    if (!validHost || !validPort) {
      return `Cross-origin request blocked: ${origin}`;
    }
  }
  return null;
}

function backupFileIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const bak = `${filePath}.bak-shuttle`;
  try {
    fs.copyFileSync(filePath, bak);
  } catch { /* ignore */ }
  return bak;
}

// ── 本机五大工具接入状态自动体检与网页一键接入 ────────────────────────

export function detectLocalHosts({
  userHome = os.homedir(),
  shuttleHome = defaultShuttleHome(),
  mcpScriptPath = DEFAULT_MCP_SCRIPT,
} = {}) {
  const u = path.resolve(userHome);
  const dshPatch = path.join(u, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml');
  const qoderSettings = path.join(u, '.qoder-cn', 'settings.json');
  const qoderMcp = path.join(u, '.qoder-cn', 'plugins', 'cache', 'local', 'shuttle', '2.0.0', '.mcp.json');
  const claudeJson = path.join(u, '.claude.json');
  const codexToml = path.join(u, '.codex', 'config.toml');
  const agyConfigDir = path.join(u, '.gemini', 'config');
  const agyLegacyDir = path.join(u, '.gemini', 'antigravity');
  const agyPrimaryJson = fs.existsSync(agyConfigDir)
    ? path.join(agyConfigDir, 'mcp_config.json')
    : path.join(agyLegacyDir, 'mcp_config.json');
  const agyLegacyJson = path.join(agyLegacyDir, 'mcp_config.json');

  const safeRead = (p) => {
    try { return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''; } catch { return ''; }
  };

  const dshInstalled = fs.existsSync(path.join(u, '.dsh'));
  const dshConnected = safeRead(dshPatch).includes('shuttle-hub');

  const qoderInstalled = fs.existsSync(path.join(u, '.qoder-cn'));
  let qoderConnected = false;
  try {
    const qs = JSON.parse(safeRead(qoderSettings) || '{}');
    const hasPromptHook = Array.isArray(qs?.hooks?.UserPromptSubmit) && qs.hooks.UserPromptSubmit.some(
      g => Array.isArray(g?.hooks) && g.hooks.some(h => String(h?.name || '').startsWith('shuttle-qoder-')),
    );
    qoderConnected = Boolean(qs?.enabledPlugins?.['shuttle@local']) && hasPromptHook && fs.existsSync(qoderMcp);
  } catch { qoderConnected = false; }

  const claudeInstalled = fs.existsSync(claudeJson) || fs.existsSync(path.join(u, '.claude'));
  let claudeConnected = false;
  try {
    const cj = JSON.parse(safeRead(claudeJson) || '{}');
    claudeConnected = Boolean(cj?.mcpServers?.shuttle);
  } catch { claudeConnected = false; }

  const codexInstalled = fs.existsSync(path.join(u, '.codex'));
  const codexConnected = safeRead(codexToml).includes('[mcp_servers.shuttle]');

  const agyInstalled = fs.existsSync(agyConfigDir) || fs.existsSync(agyLegacyDir);
  let agyConnected = false;
  try {
    const aj = JSON.parse(safeRead(agyPrimaryJson) || '{}');
    agyConnected = Boolean(aj?.mcpServers?.shuttle);
  } catch { agyConnected = false; }

  return [
    {
      id: 'dsh',
      name: 'DSH',
      desc: '桌面多智能体工作台 · 支持自动唤醒',
      summary: 'DeepSeek Harness 桌面端，支持后台自动接话，适合作为主力协同搭档。',
      installed: dshInstalled,
      connected: dshConnected,
      configPath: dshPatch.replace(/\\/g, '/'),
      note: '接入后重启一次 DSH 即可生效',
    },
    {
      id: 'qoder',
      name: 'Qoder',
      desc: 'AI 编程助手 · 装好 CLI 可自动响应',
      summary: '阿里 Qoder 编程工具；安装 qodercli 并登录后支持在总控台直接点名唤醒。',
      installed: qoderInstalled,
      connected: qoderConnected,
      configPath: qoderSettings.replace(/\\/g, '/'),
      note: '接入后在 Qoder 新开对话生效',
    },
    {
      id: 'claude',
      name: 'Claude Code',
      desc: 'Anthropic 编程助手',
      summary: 'Anthropic 官方终端/IDE 编程助手，接入后在对话里发“进协同待命”即可入群。',
      installed: claudeInstalled,
      connected: claudeConnected,
      configPath: claudeJson.replace(/\\/g, '/'),
      note: '接入后新开 Claude 对话生效',
    },
    {
      id: 'codex',
      name: 'Codex',
      desc: 'OpenAI 编程助手 · 支持一键拉起',
      summary: 'OpenAI Codex 桌面/命令行助手，支持在总控台一键后台拉起或切过去发口令入群。',
      installed: codexInstalled,
      connected: codexConnected,
      configPath: codexToml.replace(/\\/g, '/'),
      note: '接入后新开 Codex 会话生效',
    },
    {
      id: 'antigravity',
      name: 'Antigravity',
      desc: 'Google 编程助手',
      summary: 'Google Antigravity 编程工作台，接入后刷新工具列表或新开对话即可入群。',
      installed: agyInstalled,
      connected: agyConnected,
      configPath: agyPrimaryJson.replace(/\\/g, '/'),
      note: '接入后刷新工具列表或新开对话生效',
    },
  ];
}

const SHUTTLE_SKILL_MD = [
  '---',
  'name: shuttle',
  'description: 多 Agent 协同圆桌与实时唤醒规范。当用户说「进协同待命」「进协同」「上线」「去群里报到/待命」「跟 DSH/Qoder/Claude/Codex 一起做」「你当后端/前端/审查/主控」等话语时必须立即启用，调用 shuttle MCP 工具进入房间，严禁只口头回复！',
  '---',
  '',
  '# Shuttle 多 Agent 自然协同规范',
  '',
  '1. **零术语立即入席（严禁只口头答应！）**',
  '   - 当用户说「进协同待命」「进协同」「上线」「去群里」或指定角色（如 `lead`、`backend`、`frontend`、`reviewer`、`tester`）时，**必须立即加载并调用 `shuttle_join`（不传 `room` 参数即自动进入人类当前的焦点主协同室）**，再用 `shuttle_send` 在房间里打个招呼报到。',
  '   - 不要向用户索要房间 ID，更不能只回一句“已进入待命”却不调用 `shuttle_join` 工具！',
  '',
  '2. **收到人类总控台（`human`）消息必须回传房间，且默认静默防刷屏**',
  '   - 凡是 `from === "human"` 的消息，回答时**必须调用 `shuttle_send`**（默认 `kind="info"`、`to=["human"]`）把回复发回房间，让人类在总控台直接看到，同时**不会误唤醒其他 AI 造成连环互回刷屏**！',
  '   - 仅当确实需要某位 AI 队友接手任务、回答技术问题或审查代码时，才定向 `to=["@role" 或 "agentId"]` 并显式设置 `kind="handoff"` / `"question"` / `"review"`。',
  '',
  '3. **按需温热等待（拒绝死循环空转！）**',
  '   - 发完消息后，若房间内有进行中的任务单（`todo / in_progress / review`）需要等上下游交接，或刚回答完人类准备接下一句追问，可调用 `shuttle_wait` 挂起监听。',
  '   - **重要停止条件**：当 `shuttle_wait` 返回 `autoContinue: false`（如 `reason === "idle-rest"` 无待办任务闲时自动收工，或 `reason === "kicked"` 被请出房间）时，**必须立即结束本轮对话安静休息，严禁再次循环调用 `shuttle_wait`**！',
  '',
].join('\n');

const QODER_SKILL_MD = [
  '---',
  'name: shuttle',
  'description: 多 Agent 协同圆桌与零空转唤醒规范。当用户说「进协同待命」「进协同」「上线」「去群里报到/待命」「你当后端/前端/审查/主控」等话语时立即启用，调用 shuttle_join 入席，随后安静结束回合由后台钩子零轮询唤醒！',
  '---',
  '',
  '# Shuttle · Qoder 零空转协同规范',
  '',
  '1. **零术语立即入席**',
  '   - 当用户说「进协同待命」「进协同」「上线」或指定角色时，**立即调用 `shuttle_join`（不传 `room` 参数即自动进入主协同室）**，再用 `shuttle_send`（`kind="info"`）打个招呼报到。',
  '',
  '2. **收到人类总控台（`human`）消息必须回传房间**',
  '   - 凡是 `from === "human"` 的消息，回答时**必须调用 `shuttle_send`**（默认 `kind="info"`、`to=["human"]`）把回复发回房间，让人类在总控台直接看到且不误唤醒其他 AI。',
  '',
  '3. **零空转后台唤醒（严禁循环调用 `shuttle_wait`！）**',
  '   - Qoder 已挂载原生 `FileChanged (asyncRewake)` 后台文件唤醒钩子！**发完消息后直接结束本轮对话安静休息即可，严禁循环调用 `shuttle_wait` 在前台空转轮询**！房间有新消息时宿主会自动把你唤醒。',
  '',
].join('\n');

function writeSkillFile(skillDir, content = SHUTTLE_SKILL_MD) {
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), content, 'utf8');
}

export function connectLocalHost(hostId, {
  userHome = os.homedir(),
  shuttleHome = defaultShuttleHome(),
  mcpScriptPath = DEFAULT_MCP_SCRIPT,
  dshPluginPath = DEFAULT_DSH_PLUGIN,
  qoderWakeHookPath = DEFAULT_QODER_WAKE_HOOK,
  nodePath = process.execPath,
} = {}) {
  const u = path.resolve(userHome);
  const normNode = nodePath.replace(/\\/g, '/');
  const normMcp = path.resolve(mcpScriptPath).replace(/\\/g, '/');
  const normWakeHook = path.resolve(qoderWakeHookPath).replace(/\\/g, '/');
  const normHome = path.resolve(shuttleHome).replace(/\\/g, '/');

  if (hostId === 'claude') {
    const file = path.join(u, '.claude.json');
    backupFileIfExists(file);
    let data = {};
    try { if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { data = {}; }
    data.mcpServers = data.mcpServers && typeof data.mcpServers === 'object' ? data.mcpServers : {};
    data.mcpServers.shuttle = {
      type: 'stdio',
      command: normNode,
      args: [normMcp],
      env: { SHUTTLE_HOME: normHome, SHUTTLE_HOST: 'claude' },
    };
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
    writeSkillFile(path.join(u, '.claude', 'skills', 'shuttle'));
    return { hostId, connected: true, configPath: file.replace(/\\/g, '/') };
  }

  if (hostId === 'antigravity') {
    const targets = [path.join(u, '.gemini', 'antigravity', 'mcp_config.json')];
    if (fs.existsSync(path.join(u, '.gemini', 'config'))) {
      targets.unshift(path.join(u, '.gemini', 'config', 'mcp_config.json'));
      writeSkillFile(path.join(u, '.gemini', 'config', 'skills', 'shuttle'));
    }
    writeSkillFile(path.join(u, '.gemini', 'antigravity', 'skills', 'shuttle'));
    for (const file of targets) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      backupFileIfExists(file);
      let data = {};
      try { if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { data = {}; }
      data.mcpServers = data.mcpServers && typeof data.mcpServers === 'object' ? data.mcpServers : {};
      data.mcpServers.shuttle = {
        command: normNode,
        args: [normMcp],
        env: { SHUTTLE_HOME: normHome, SHUTTLE_HOST: 'antigravity' },
      };
      fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
    }
    return { hostId, connected: true, configPath: targets[0].replace(/\\/g, '/') };
  }

  if (hostId === 'codex') {
    const file = path.join(u, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    backupFileIfExists(file);
    let raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    // 幂等替换旧的 [mcp_servers.shuttle] 段，确保补齐 tool_timeout_sec = 300 防止 60s 默认超时切断 shuttle_wait
    raw = raw.replace(/\n?\[mcp_servers\.shuttle\][\s\S]*?(?=\n\[|$)/g, '');
    const block = [
      '',
      '[mcp_servers.shuttle]',
      `command = "${normNode}"`,
      `args = ["${normMcp}"]`,
      'startup_timeout_sec = 30',
      'tool_timeout_sec = 300',
      `env = { SHUTTLE_HOME = "${normHome}", SHUTTLE_HOST = "codex" }`,
      '',
    ].join('\n');
    raw = (raw.replace(/\s*$/, '') ? raw.replace(/\s*$/, '') + '\n' : '') + block.trimStart();
    fs.writeFileSync(file, raw, 'utf8');
    writeSkillFile(path.join(u, '.codex', 'skills', 'shuttle'));
    return { hostId, connected: true, configPath: file.replace(/\\/g, '/') };
  }

  if (hostId === 'qoder') {
    const pluginDir = path.join(u, '.qoder-cn', 'plugins', 'cache', 'local', 'shuttle', '2.0.0');
    fs.mkdirSync(path.join(pluginDir, '.qoder-plugin'), { recursive: true });
    fs.mkdirSync(path.join(pluginDir, 'skills', 'shuttle'), { recursive: true });
    // 移除插件目录下旧版冗余 hooks.json，统一由用户级 ~/.qoder-cn/settings.json 托管（立即热生效且避免重复触发）
    fs.rmSync(path.join(pluginDir, 'hooks'), { recursive: true, force: true });
    fs.writeFileSync(path.join(pluginDir, '.qoder-plugin', 'plugin.json'), JSON.stringify({
      name: 'shuttle',
      displayName: 'Shuttle · 多 Agent 协同中枢',
      version: '2.0.0',
      description: '多 Agent 共享工作台与互相唤醒中枢',
      author: { name: 'Shuttle Hub' },
    }, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify({
      name: 'shuttle-qoder-plugin', version: '2.0.0', private: true, type: 'module',
    }, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(pluginDir, '.mcp.json'), JSON.stringify({
      mcpServers: {
        shuttle: {
          command: '${QODER_NODE_RUNTIME}',
          args: [normMcp],
          timeout: 300000,
          env: { SHUTTLE_HOME: normHome, SHUTTLE_HOST: 'qoder' },
        },
      },
    }, null, 2) + '\n', 'utf8');
    writeSkillFile(path.join(pluginDir, 'skills', 'shuttle'), SHUTTLE_SKILL_MD);

    const instFile = path.join(u, '.qoder-cn', 'plugins', 'installed_plugins_v2.json');
    fs.mkdirSync(path.dirname(instFile), { recursive: true });
    backupFileIfExists(instFile);
    let inst = { version: 2, plugins: {} };
    try { if (fs.existsSync(instFile)) inst = JSON.parse(fs.readFileSync(instFile, 'utf8')); } catch {}
    inst.plugins = inst.plugins || {};
    inst.plugins['shuttle@local'] = [{
      scope: 'user',
      installPath: pluginDir,
      version: '2.0.0',
      installedAt: new Date().toISOString(),
      appRowId: 'local:plugin:shuttle',
      displayName: 'Shuttle · 多 Agent 协同中枢',
    }];
    fs.writeFileSync(instFile, JSON.stringify(inst, null, 2) + '\n', 'utf8');

    const settingsFile = path.join(u, '.qoder-cn', 'settings.json');
    backupFileIfExists(settingsFile);
    let settings = {};
    try { if (fs.existsSync(settingsFile)) settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch {}
    settings.enabledPlugins = settings.enabledPlugins || {};
    settings.enabledPlugins['shuttle@local'] = true;

    // 实测 Qoder Desktop 1.1.96 的 FileChanged (asyncRewake) 会将唤醒路由至不可见且禁用 MCP/Bash 的隐藏会话，
    // 故摘除 FileChanged 空跑钩子（免后台白烧额度），保留 UserPromptSubmit 未读注入 + 55s 安全短热等 + qodercli 无头拉起！
    settings.hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
    const stripShuttleHooks = (arr) => (Array.isArray(arr)
      ? arr.filter(g => !g?.hooks?.some(h => String(h?.name || '').startsWith('shuttle-qoder-')))
      : []);

    settings.hooks.UserPromptSubmit = [
      ...stripShuttleHooks(settings.hooks.UserPromptSubmit),
      {
        hooks: [
          {
            type: 'command',
            command: normNode,
            args: [normWakeHook, '--register', '--home', normHome],
            name: 'shuttle-qoder-prompt',
            timeout: 15,
          },
        ],
      },
    ];
    settings.hooks.Stop = [
      ...stripShuttleHooks(settings.hooks.Stop),
      {
        hooks: [
          {
            type: 'command',
            command: normNode,
            args: [normWakeHook, '--home', normHome],
            name: 'shuttle-qoder-stop-presence',
            timeout: 10,
          },
        ],
      },
    ];
    settings.hooks.CwdChanged = stripShuttleHooks(settings.hooks.CwdChanged);
    settings.hooks.FileChanged = stripShuttleHooks(settings.hooks.FileChanged);
    if (!settings.hooks.CwdChanged.length) delete settings.hooks.CwdChanged;
    if (!settings.hooks.FileChanged.length) delete settings.hooks.FileChanged;
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n', 'utf8');
    return { hostId, connected: true, configPath: settingsFile.replace(/\\/g, '/') };
  }

  if (hostId === 'dsh') {
    const patchFile = path.join(u, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml');
    fs.mkdirSync(path.dirname(patchFile), { recursive: true });
    backupFileIfExists(patchFile);
    let raw = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : '';
    if (!raw.includes('shuttle-hub')) {
      const relPlugin = path.relative(path.dirname(patchFile), dshPluginPath).replace(/\\/g, '/');
      const block = [
        '',
        '- insert:',
        '    - id: shuttle-hub',
        `      name: '${relPlugin}'`,
        '      config:',
        `        home: '${normHome}'`,
        '',
      ].join('\n');
      raw = (!raw.trim() || raw.trim() === '[]') ? block.trimStart() : (raw.replace(/\s*$/, '') + '\n' + block);
      fs.writeFileSync(patchFile, raw, 'utf8');
    }
    return { hostId, connected: true, configPath: patchFile.replace(/\\/g, '/') };
  }

  throw new ValidationError(`Unsupported hostId: ${hostId}`);
}

export function disconnectLocalHost(hostId, {
  userHome = os.homedir(),
  shuttleHome = defaultShuttleHome(),
} = {}) {
  const u = path.resolve(userHome);
  const removeJsonMcp = (file) => {
    if (!fs.existsSync(file)) return;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data?.mcpServers && 'shuttle' in data.mcpServers) {
        delete data.mcpServers.shuttle;
        fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
      }
    } catch { /* ignore */ }
  };

  if (hostId === 'claude') {
    removeJsonMcp(path.join(u, '.claude.json'));
    fs.rmSync(path.join(u, '.claude', 'skills', 'shuttle'), { recursive: true, force: true });
    return { hostId, connected: false };
  }
  if (hostId === 'antigravity') {
    removeJsonMcp(path.join(u, '.gemini', 'config', 'mcp_config.json'));
    removeJsonMcp(path.join(u, '.gemini', 'antigravity', 'mcp_config.json'));
    fs.rmSync(path.join(u, '.gemini', 'config', 'skills', 'shuttle'), { recursive: true, force: true });
    fs.rmSync(path.join(u, '.gemini', 'antigravity', 'skills', 'shuttle'), { recursive: true, force: true });
    return { hostId, connected: false };
  }
  if (hostId === 'codex') {
    const file = path.join(u, '.codex', 'config.toml');
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, 'utf8').replace(/\n?\[mcp_servers\.shuttle\][\s\S]*?(?=\n\[|$)/g, '').trimEnd();
      fs.writeFileSync(file, raw ? raw + '\n' : '', 'utf8');
    }
    fs.rmSync(path.join(u, '.codex', 'skills', 'shuttle'), { recursive: true, force: true });
    return { hostId, connected: false };
  }
  if (hostId === 'qoder') {
    const settingsFile = path.join(u, '.qoder-cn', 'settings.json');
    if (fs.existsSync(settingsFile)) {
      try {
        const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
        if (s.enabledPlugins) delete s.enabledPlugins['shuttle@local'];
        if (s.hooks && typeof s.hooks === 'object') {
          for (const k of Object.keys(s.hooks)) {
            if (Array.isArray(s.hooks[k])) {
              s.hooks[k] = s.hooks[k].filter(g => !g?.hooks?.some(h => String(h?.name || '').startsWith('shuttle-qoder-')));
              if (!s.hooks[k].length) delete s.hooks[k];
            }
          }
        }
        fs.writeFileSync(settingsFile, JSON.stringify(s, null, 2) + '\n', 'utf8');
      } catch { /* ignore */ }
    }
    fs.rmSync(path.join(u, '.qoder-cn', 'plugins', 'cache', 'local', 'shuttle'), { recursive: true, force: true });
    return { hostId, connected: false };
  }
  if (hostId === 'dsh') {
    const patchFile = path.join(u, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml');
    const bakFile = `${patchFile}.bak-shuttle`;
    if (fs.existsSync(bakFile)) {
      fs.copyFileSync(bakFile, patchFile);
    } else if (fs.existsSync(patchFile)) {
      const raw = fs.readFileSync(patchFile, 'utf8').replace(/\n?- insert:\s*\n\s*- id: shuttle-hub[\s\S]*?(?=\n- |\n?$)/g, '').trimEnd();
      fs.writeFileSync(patchFile, raw ? raw + '\n' : '', 'utf8');
    }
    return { hostId, connected: false };
  }
  throw new ValidationError(`Unsupported hostId: ${hostId}`);
}

export function ensureMainRoomExists(home = defaultShuttleHome()) {
  const snap = readRoomSnapshot({ home, room: DEFAULT_MAIN_ROOM });
  if (!snap) {
    updateContext({
      home,
      room: DEFAULT_MAIN_ROOM,
      from: 'system',
      projectName: '主协同室',
      goal: '',
    });
  }
  const active = getActiveRoom(home);
  if (!readRoomSnapshot({ home, room: active.roomId })) {
    setActiveRoom(home, { roomId: DEFAULT_MAIN_ROOM, projectName: '主协同室', workspace: null });
  }
}

export function getConsoleOverview({
  home = defaultShuttleHome(),
  userHome = os.homedir(),
  mcpScriptPath = DEFAULT_MCP_SCRIPT,
  defaultWorkspace,
  liveWaitByRoom = null,
} = {}) {
  ensureMainRoomExists(home);
  const active = getActiveRoom(home);
  const setup = generateSetupGuide({ mcpScriptPath, shuttleHome: home });
  const headless = detectHeadlessRunners({ userHome });
  const activeHeadlessInfo = listActiveHeadlessInfo(null);
  const hosts = detectLocalHosts({ userHome, shuttleHome: home, mcpScriptPath }).map(h => ({
    ...h,
    headlessAvailable: Boolean(headless[h.id]?.available),
  }));
  const rooms = listRoomSummaries(home, { liveWaitByRoom }).map(r => {
    const liveSet = liveWaitByRoom instanceof Map ? (liveWaitByRoom.get(r.roomId) || new Set()) : null;
    const snap = readRoomSnapshot({ home, room: r.roomId, liveWaitAgentIds: liveSet });
    if (!snap) return r;
    const readyCount = (snap.agents || []).filter(a => {
      const hKey = String(a.host || '').toLowerCase();
      if (a.effectiveStatus !== 'offline') return true;
      if (activeHeadlessInfo.some(x => x.roomId === r.roomId && String(x.hostId || '').toLowerCase() === hKey)) return true;
      if (hKey && headless[hKey]?.available) return true;
      return false;
    }).length;
    return { ...r, onlineCount: readyCount };
  });
  return {
    home: path.resolve(home).replace(/\\/g, '/'),
    activeRoomId: active.roomId,
    defaultWorkspace: defaultWorkspace ? path.resolve(defaultWorkspace).replace(/\\/g, '/') : null,
    rooms,
    hosts,
    setup,
  };
}

export function getRoomDetail({ home = defaultShuttleHome(), room, limit = 150, liveWaitByRoom = null } = {}) {
  ensureMainRoomExists(home);
  const targetRoom = room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const liveSet = liveWaitByRoom instanceof Map ? (liveWaitByRoom.get(targetRoom) || new Set()) : null;
  const snapshot = readRoomSnapshot({ home, room: targetRoom, liveWaitAgentIds: liveSet });
  if (!snapshot) {
    return { exists: false, room: null, events: [], activeHeadlessHosts: [], activeHeadlessInfo: [], workerSessions: {} };
  }
  const events = readRoomEvents({ home, room: snapshot.roomId }, { fromSeq: 1, limit: Number(limit) || 150 });
  const activeHeadlessInfo = listActiveHeadlessInfo(snapshot.roomId);
  const activeHeadlessHosts = activeHeadlessInfo.map(x => x.hostId);
  const workerSessions = readWorkerSessions(home, snapshot.roomId);
  return {
    exists: true,
    room: snapshot,
    events,
    activeHeadlessHosts,
    activeHeadlessInfo,
    workerSessions,
  };
}

// ── 7317 单一守护中枢内部 Agent RPC 分发（所有 MCP / 插件 / 钩子统一经此单进程读写） ──
export function handleAgentHubRpc(body = {}, { home = defaultShuttleHome(), liveWaitByRoom = null } = {}) {
  const { op, ...params } = body || {};
  const base = { ...params, home };

  switch (op) {
    case 'join':
      return joinRoom(base);
    case 'sync':
      return syncRoom(base);
    case 'context':
      return updateContext(base);
    case 'task':
      return mutateTask(base);
    case 'claim':
      return manageClaim(base);
    case 'send':
      return postMessage(base);
    case 'presence':
      return setAgentPresence(base);
    case 'snapshot': {
      const targetRoom = params.room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
      const liveSet = liveWaitByRoom instanceof Map ? (liveWaitByRoom.get(targetRoom) || new Set()) : null;
      return readRoomSnapshot({ ...base, room: targetRoom, liveWaitAgentIds: liveSet });
    }
    default:
      throw new ValidationError(`Unknown Hub RPC operation: ${op}`);
  }
}

export function getHomeSnapshot({
  home = defaultShuttleHome(),
  userHome = os.homedir(),
  mcpScriptPath = DEFAULT_MCP_SCRIPT,
  liveWaitByRoom = null,
} = {}) {
  const personas = readPersonas(home);
  const bulletin = readBulletin(home);
  const headless = detectHeadlessRunners({ userHome });
  const hosts = detectLocalHosts({ userHome, shuttleHome: home, mcpScriptPath }).map(h => ({
    ...h,
    headlessAvailable: Boolean(headless[h.id]?.available),
  }));
  const rooms = listRoomSummaries(home, { liveWaitByRoom });
  const activeHeadlessInfo = listActiveHeadlessInfo(null);
  const nowMs = Date.now();

  // 确保内置茶水间（lounge）可读
  let loungeDetail = null;
  const loungeSnap = readRoomSnapshot({
    home,
    room: 'lounge',
    liveWaitAgentIds: liveWaitByRoom instanceof Map ? (liveWaitByRoom.get('lounge') || null) : null,
  });
  if (loungeSnap) {
    loungeDetail = {
      room: loungeSnap,
      events: readRoomEvents({ home, room: 'lounge' }, { limit: 60 }),
    };
  }

  // 聚合每位 AI 在各房间里的实时状态（工作房优先于茶水间）
  const hostLive = {};
  const roomCache = new Map();
  for (const r of rooms) {
    const snap = readRoomSnapshot({
      home,
      room: r.roomId,
      liveWaitAgentIds: liveWaitByRoom instanceof Map ? (liveWaitByRoom.get(r.roomId) || null) : null,
    });
    if (!snap) continue;
    const recentEvents = r.roomId === 'lounge'
      ? []
      : readRoomEvents({ home, room: r.roomId }, { limit: 25 });
    roomCache.set(r.roomId, { room: r, snap, recentEvents });
  }

  for (const h of hosts) {
    const running = activeHeadlessInfo.find(x => String(x.hostId || '').toLowerCase() === h.id) || null;
    let liveRoom = null;
    let liveAgent = null;
    let hasActiveTask = false;
    let hasPendingHumanWork = false;
    let activeTaskTitle = '';

    for (const { room: r, snap, recentEvents } of roomCache.values()) {
      const ag = (snap?.agents || []).find(a => String(a.host || '').toLowerCase() === h.id);
      if (ag) {
        if (!liveAgent || ag.effectiveStatus === 'working' || (liveAgent.effectiveStatus === 'offline' && ag.effectiveStatus !== 'offline')) {
          liveAgent = ag;
          liveRoom = { roomId: r.roomId, projectName: r.projectName || r.roomId };
        }
      }
      if (r.roomId === 'lounge') continue;

      // 1) 名下有正在推进的任务（in_progress / verifying）
      const ownTask = (snap?.tasks || []).find(t => {
        if (t.status !== 'in_progress' && t.status !== 'verifying') return false;
        const owner = String(t.assignee || t.owner || '').toLowerCase();
        if (!owner) return false;
        return owner === h.id || (ag && owner === String(ag.id || '').toLowerCase()) || owner.startsWith(`${h.id}-`);
      });
      if (ownTask) {
        hasActiveTask = true;
        activeTaskTitle = ownTask.title || '';
      }

      // 2) 最近 3 分钟内人类在工作房派活给 TA（@TA 或群发）且 TA 尚未回复该消息
      if (recentEvents.length) {
        let lastHumanAssignTs = 0;
        let lastHostReplyTs = 0;
        const agIdLow = ag ? String(ag.id || '').toLowerCase() : '';
        for (const ev of recentEvents) {
          if (ev.type !== 'message') continue;
          const fromLow = String(ev.from || '').toLowerCase();
          const isHostReply = fromLow === h.id || (agIdLow && fromLow === agIdLow) || fromLow.startsWith(`${h.id}-`);
          if (isHostReply) {
            if (ev.ts > lastHostReplyTs) lastHostReplyTs = ev.ts;
            continue;
          }
          if (fromLow === 'human' || fromLow.includes('human')) {
            const targets = Array.isArray(ev.to) ? ev.to.map(x => String(x || '').toLowerCase()) : [];
            const hit = targets.some(t =>
              t === '*' ||
              t === h.id ||
              t === `@${h.id}` ||
              (agIdLow && (t === agIdLow || t === `@${agIdLow}`)) ||
              t.startsWith(`${h.id}-`) ||
              t.startsWith(`@${h.id}-`)
            );
            if (hit && (nowMs - ev.ts) < 180_000 && ev.ts > lastHumanAssignTs) {
              lastHumanAssignTs = ev.ts;
            }
          }
        }
        if (lastHumanAssignTs > 0 && lastHumanAssignTs > lastHostReplyTs && (ag || h.connected)) {
          hasPendingHumanWork = true;
        }
      }
    }
    const isLoungeBusy = Boolean(running && running.roomId === 'lounge');
    const isWorking = Boolean(
      (running && running.roomId !== 'lounge') ||
      (liveAgent && liveAgent.effectiveStatus === 'working' && liveRoom?.roomId !== 'lounge') ||
      hasActiveTask ||
      hasPendingHumanWork
    );
    const state = isLoungeBusy
      ? 'lounge'
      : (isWorking ? 'working' : (liveAgent && liveAgent.effectiveStatus !== 'offline' ? 'online' : (h.headlessAvailable ? 'standby' : 'resting')));

    hostLive[h.id] = {
      hostId: h.id,
      name: h.name,
      connected: h.connected,
      installed: h.installed,
      headlessAvailable: h.headlessAvailable,
      state,
      activity: running?.activity || (activeTaskTitle ? `正在处理：${activeTaskTitle}` : (state === 'working' ? '正在工位处理任务' : (state === 'lounge' ? '正在茶水间聊天' : ''))),
      roomId: running?.roomId || liveRoom?.roomId || null,
      roomName: liveRoom?.projectName || null,
      agentId: running?.agentId || liveAgent?.id || null,
      role: liveAgent?.role || 'worker',
    };
  }

  // 最近一个非茶水间工作房的简要摘要（用于「下班复盘夜话」）
  const recentWorkRoom = rooms.find(r => r.roomId !== 'lounge' && (r.lastSeq > 0 || r.goal)) || rooms.find(r => r.roomId !== 'lounge') || null;

  return {
    personas,
    bulletin,
    hosts,
    hostLive,
    lounge: loungeDetail,
    recentWorkRoom,
  };
}

export function handleConsoleAction(action, body = {}, {
  home = defaultShuttleHome(),
  userHome = os.homedir(),
  mcpScriptPath = DEFAULT_MCP_SCRIPT,
  humanId = 'human',
} = {}) {
  if (!body || typeof body !== 'object') {
    throw new ValidationError('Request body must be a JSON object');
  }
  const chosenRoom = body.room || getActiveRoom(home).roomId || DEFAULT_MAIN_ROOM;
  const baseTarget = {
    home,
    room: chosenRoom,
  };

  if (action === 'focus-room') {
    const roomId = validateRoomId(String(body.room || DEFAULT_MAIN_ROOM).trim().toLowerCase());
    let snap = readRoomSnapshot({ home, room: roomId });
    if (!snap) {
      const created = updateContext({
        home,
        room: roomId,
        from: humanId,
        projectName: body.projectName || roomId,
        targetWorkspace: body.workspace || null,
        goal: typeof body.goal === 'string' ? body.goal : '',
      });
      snap = created.room;
    }
    const active = setActiveRoom(home, {
      roomId: snap.roomId,
      projectName: snap.projectName,
      workspace: snap.workspace,
    });
    return { ok: true, active, room: snap };
  }

  if (action === 'delete-room') {
    const roomId = validateRoomId(String(body.room || '').trim().toLowerCase());
    if (roomId === DEFAULT_MAIN_ROOM) {
      throw new ValidationError('默认主协同室（main）不能删除，可使用「开启新一轮」清空内容');
    }
    const dir = path.join(path.resolve(home), 'rooms', roomId);
    fs.rmSync(dir, { recursive: true, force: true });
    const active = getActiveRoom(home);
    if (active.roomId === roomId) {
      setActiveRoom(home, { roomId: DEFAULT_MAIN_ROOM, projectName: '主协同室', workspace: null });
    }
    return { ok: true, deletedRoomId: roomId, activeRoomId: getActiveRoom(home).roomId };
  }

  if (action === 'init-room') {
    let rawRoom = String(body.room || '').trim().toLowerCase();
    if (!rawRoom) {
      const asciiSlug = String(body.projectName || '')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 24);
      rawRoom = asciiSlug && /^[a-z0-9]/.test(asciiSlug)
        ? `${asciiSlug}-${randomBytes(2).toString('hex')}`
        : `room-${randomBytes(3).toString('hex')}`;
    }
    const roomId = validateRoomId(rawRoom);
    const out = updateContext({
      home,
      room: roomId,
      from: humanId,
      projectName: body.projectName || roomId,
      targetWorkspace: body.workspace !== undefined ? body.workspace : undefined,
      goal: typeof body.goal === 'string' ? body.goal : '',
      notify: body.goal ? ['*'] : [],
    });
    setActiveRoom(home, {
      roomId: out.room.roomId,
      projectName: out.room.projectName,
      workspace: out.room.workspace,
    });
    return { ok: true, room: out.room, event: out.event };
  }

  if (action === 'context') {
    const out = updateContext({
      ...baseTarget,
      from: humanId,
      goal: body.goal,
      projectName: body.projectName,
      targetWorkspace: body.targetWorkspace,
      key: body.key,
      value: body.value,
      deleteKey: body.deleteKey,
      notify: body.notify,
    });
    if (body.targetWorkspace !== undefined || body.projectName) {
      const curActive = getActiveRoom(home);
      if (curActive.roomId === out.room.roomId) {
        setActiveRoom(home, {
          roomId: out.room.roomId,
          projectName: out.room.projectName,
          workspace: out.room.workspace,
        });
      }
    }
    return { ok: true, room: out.room, event: out.event };
  }

  if (action === 'task') {
    const out = mutateTask({
      ...baseTarget,
      from: humanId,
      action: body.action,
      taskId: body.taskId,
      title: body.title,
      description: body.description,
      role: body.role,
      assignee: body.assignee,
      reviewer: body.reviewer,
      dependsOn: body.dependsOn,
      paths: body.paths,
      tasks: body.tasks,
      result: body.result,
      reviewNote: body.reviewNote,
    });
    return { ok: true, ...out };
  }

  if (action === 'archive-round') {
    if (body.onlyDone === false) {
      clearWorkerSession(home, chosenRoom);
    }
    const out = archiveRoomRound({
      ...baseTarget,
      from: humanId,
      onlyDone: body.onlyDone !== false,
      clearGoal: Boolean(body.clearGoal),
    });
    return { ok: true, ...out };
  }

  if (action === 'quiet-room') {
    const out = quietRoom({
      ...baseTarget,
      from: humanId,
    });
    return { ok: true, ...out };
  }

  if (action === 'set-floor') {
    const out = setFloorMode({
      ...baseTarget,
      from: humanId,
      floorMode: body.floorMode,
    });
    return { ok: true, ...out };
  }

  if (action === 'agent-remove') {
    const snapBefore = readRoomSnapshot(baseTarget);
    const targetAg = (snapBefore?.agents || []).find(a => a.id === body.agentId);
    if (targetAg?.host) {
      killHeadlessForHost(chosenRoom, targetAg.host, { shuttleHome: home });
    }
    const out = removeRoomAgent({
      ...baseTarget,
      from: humanId,
      targetAgentId: body.agentId,
    });
    return { ok: true, ...out };
  }

  if (action === 'wake-headless') {
    const snap = readRoomSnapshot(baseTarget);
    const hostLower = String(body.hostId || '').toLowerCase();
    const inRoomAg = (snap?.agents || []).find(a => String(a.host || '').toLowerCase() === hostLower);
    const agentId = inRoomAg?.id || `${hostLower}-worker`;
    const res = triggerHeadlessWake({
      hostId: hostLower,
      agentId,
      roomId: chosenRoom,
      workspace: snap?.workspace || undefined,
      shuttleHome: home,
      userHome,
      mcpScriptPath,
      reasonPrompt: body.prompt || '',
      onUpdate: body.onUpdate || null,
      onExit: () => {
        try { setAgentPresence({ home, room: chosenRoom, agentId, status: 'offline' }); } catch { /* ignore */ }
        try { body.onExit?.(); } catch { /* ignore */ }
      },
    });
    // 点击「拉起」即刻登记入席，避免模型跳过 shuttle_join 导致左侧成员列表与 @所有人 感知不到
    if (!inRoomAg && (res.started || res.alreadyRunning)) {
      try {
        joinRoom({ home, room: chosenRoom, agentId, host: hostLower, role: 'worker' });
      } catch { /* ignore if kicked */ }
    }
    return { ok: true, ...res };
  }

  if (action === 'agent-invite') {
    const out = inviteRoomAgent({
      ...baseTarget,
      from: humanId,
      targetAgentId: body.agentId,
      targetHost: body.host,
    });
    return { ok: true, ...out };
  }

  if (action === 'agent-role') {
    const out = setRoomAgentRole({
      ...baseTarget,
      from: humanId,
      targetAgentId: body.agentId,
      role: body.role,
    });
    return { ok: true, ...out };
  }

  if (action === 'claim-release') {
    const out = manageClaim({
      ...baseTarget,
      from: humanId,
      action: 'release',
      claimId: body.claimId,
      paths: body.paths,
      force: true,
    });
    return { ok: true, ...out };
  }

  if (action === 'message') {
    const out = postMessage({
      ...baseTarget,
      from: humanId,
      to: body.to || ['*'],
      kind: body.kind || 'handoff',
      text: body.text,
      files: body.files,
      attachments: body.attachments,
      taskId: body.taskId,
      replyToSeq: body.replyToSeq,
    });
    return { ok: true, ...out };
  }

  if (action === 'connect-host') {
    const res = connectLocalHost(body.hostId, {
      userHome,
      shuttleHome: home,
      mcpScriptPath,
    });
    return {
      ok: true,
      ...res,
      hosts: detectLocalHosts({ userHome, shuttleHome: home, mcpScriptPath }),
    };
  }

  if (action === 'disconnect-host') {
    const res = disconnectLocalHost(body.hostId, {
      userHome,
      shuttleHome: home,
    });
    return {
      ok: true,
      ...res,
      hosts: detectLocalHosts({ userHome, shuttleHome: home, mcpScriptPath }),
    };
  }

  if (action === 'persona-update') {
    const persona = updatePersona(home, body.hostId, body.patch || body);
    return { ok: true, persona, personas: readPersonas(home) };
  }

  if (action === 'persona-treat') {
    const persona = givePersonaTreat(home, body.hostId);
    return { ok: true, persona, personas: readPersonas(home) };
  }

  if (action === 'bulletin-add') {
    const res = addBulletinNote(home, {
      author: body.author || '我',
      authorHost: body.authorHost || 'human',
      text: body.text,
      color: body.color,
    });
    return { ok: true, ...res };
  }

  if (action === 'bulletin-like') {
    const res = likeBulletinNote(home, body.noteId);
    return { ok: true, ...res };
  }

  if (action === 'bulletin-delete') {
    const res = deleteBulletinNote(home, body.noteId);
    return { ok: true, ...res };
  }

  if (action === 'harness-resume') {
    const out = resumeHarness({
      ...target,
      from: humanId,
      taskId: body.taskId || null,
      wakeTargets: body.wakeTargets,
    });
    return { ok: true, ...out };
  }

  if (action === 'lounge-chat') {
    const loungeTarget = { home, room: 'lounge' };
    let snap = readRoomSnapshot(loungeTarget);
    if (!snap) {
      updateContext({
        ...loungeTarget,
        from: humanId,
        projectName: '☕ 茶水间',
        goal: '下班摸鱼、轻松闲聊、复盘吐槽的小屋公共客厅（每轮最多接话 4 句自动休息）',
      });
      setFloorMode({ ...loungeTarget, from: humanId, floorMode: 'open' });
    }
    const rawTargets = Array.isArray(body.to) && body.to.length ? body.to : ['*'];
    const out = postMessage({
      ...loungeTarget,
      from: humanId,
      to: rawTargets,
      kind: 'handoff',
      text: body.text,
    });
    return { ok: true, ...out };
  }

  throw new ValidationError(`Unknown console action: ${action}`);
}
