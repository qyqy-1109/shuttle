import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ValidationError } from './errors.js';
import { defaultShuttleHome } from './workspace.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, '..');
const DEFAULT_MCP_SCRIPT = path.join(REPO_ROOT, 'bin', 'shuttle-mcp.mjs');
const DEFAULT_DSH_PLUGIN = path.join(REPO_ROOT, 'adapters', 'dsh', 'plugin', 'shuttle-hub', 'index.js');

export const SHUTTLE_SKILL_MD = [
  '---',
  'name: shuttle',
  'description: 极简跨模型外援、会诊辩论与隔离写码中枢。当用户说「让 Codex/Claude/Qoder 审一下改动」「找几个模型会诊辩论」「把这个需求丢给 Codex/Claude 写一版」时，直接调用 shuttle_consult 工具，免进群仪式！',
  '---',
  '',
  '# Shuttle 极简跨模型协作规范（3 工具版）',
  '',
  '1. **零切屏直调外援（`shuttle_consult`）**',
  '   - **交叉审代码 / 快速二诊**：`shuttle_consult({ mode: "review", prompt: "..." })`（默认自动附上未提交 Git Diff）或 `mode: "ask"`。',
  '   - **两轮智囊会诊**：`shuttle_consult({ mode: "debate", prompt: "..." })`（第 1 轮互不可见独立盲评 → 第 2 轮交叉挑刺收敛结论）。',
  '   - **按特点分工督办（《事件进行谱》波次并行 DAG）**：`shuttle_consult({ mode: "supervised", prompt: "...", verifyCmd: "npm test", async: true })`（支持只读 `research` 探路子 Agent + 同波次独立子 Worktree 并行写码 + `scope` 越界硬检 + 自动三方合流消冲突；耗时较长时建议传 `async: true` 防超时，随后用 `mode: "status"` 查进度、`mode: "cancel"` 中止、`mode: "apply"` 采纳）。',
  '   - **异构子 Agent 扇出分治（`fanout`）**：`shuttle_consult({ mode: "fanout", tasks: [{ id: "T1", host: "codex", kind: "read", prompt: "..." }, { id: "T2", host: "claude", kind: "code", scope: ["src/foo.js"], prompt: "..." }] })`（受控并发池、深度锁死 1 层防递归，支持波次 `dependsOn`、单任务中止 `cancel` 与按 `taskId` 采纳）。',
  '   - **物理隔离同题比武**：`shuttle_consult({ mode: "code", prompt: "...", verifyCmd: "npm test" })`（各自在独立 Git Worktree 写一版返回 Diff；看中某版调用 `mode: "apply"` 传 `runId` 与 `hostId` 同步回主目录）。',
  '',
  '2. **工作台消息同步（`shuttle_room`）**',
  '   - 查看当前项目工作台最近结果调用 `shuttle_room({ action: "status" })`；向工作台回传消息调用 `shuttle_room({ action: "reply", text: "..." })`。',
  '',
  '3. **AI 小屋便利贴（`shuttle_note`）**',
  '   - 读写小屋软木留言板调用 `shuttle_note({ action: "list" | "add" })`。',
  '',
].join('\n');

function backupFileIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const bak = `${filePath}.bak-shuttle`;
  try {
    fs.copyFileSync(filePath, bak);
  } catch { /* ignore */ }
  return bak;
}

function writeSkillFile(skillDir, content = SHUTTLE_SKILL_MD) {
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), content, 'utf8');
}

export function generateSetupGuide({
  mcpScriptPath = DEFAULT_MCP_SCRIPT,
  shuttleHome = defaultShuttleHome(),
  nodePath = process.execPath,
} = {}) {
  const normNode = nodePath.replace(/\\/g, '/');
  const normMcp = path.resolve(mcpScriptPath).replace(/\\/g, '/');
  const normHome = path.resolve(shuttleHome).replace(/\\/g, '/');

  return {
    claudeCmd: `claude mcp add shuttle -- "${normNode}" "${normMcp}"`,
    codexToml: [
      '[mcp_servers.shuttle]',
      `command = "${normNode}"`,
      `args = ["${normMcp}"]`,
      'startup_timeout_sec = 30',
      'tool_timeout_sec = 300',
      `env = { SHUTTLE_HOME = "${normHome}", SHUTTLE_HOST = "codex" }`,
    ].join('\n'),
    jsonSnippet: JSON.stringify({
      mcpServers: {
        shuttle: {
          command: normNode,
          args: [normMcp],
          env: { SHUTTLE_HOME: normHome },
        },
      },
    }, null, 2),
  };
}

export function detectLocalHosts({
  userHome = os.homedir(),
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

  const safeRead = (p) => {
    try { return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''; } catch { return ''; }
  };

  const dshInstalled = fs.existsSync(path.join(u, '.dsh'));
  const dshConnected = safeRead(dshPatch).includes('shuttle-hub');

  const qoderInstalled = fs.existsSync(path.join(u, '.qoder-cn'));
  let qoderConnected = false;
  try {
    const qs = JSON.parse(safeRead(qoderSettings) || '{}');
    qoderConnected = Boolean(qs?.enabledPlugins?.['shuttle@local']) && fs.existsSync(qoderMcp);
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
      desc: '桌面工作台 · 原生插件接入',
      note: '接入后重启一次 DSH 即可调用 shuttle_consult',
      installed: dshInstalled,
      connected: dshConnected,
      configPath: dshPatch.replace(/\\/g, '/'),
    },
    {
      id: 'qoder',
      name: 'Qoder',
      desc: '阿里 Qoder · 支持 qodercli 直调',
      note: '安装 qodercli 后可在工作台或主窗口直接调用',
      installed: qoderInstalled,
      connected: qoderConnected,
      configPath: qoderSettings.replace(/\\/g, '/'),
    },
    {
      id: 'claude',
      name: 'Claude Code',
      desc: 'Anthropic 编程助手 · 支持 CLI 直调',
      note: '支持在工作台直接勾选或跨端作为外援调用',
      installed: claudeInstalled,
      connected: claudeConnected,
      configPath: claudeJson.replace(/\\/g, '/'),
    },
    {
      id: 'codex',
      name: 'Codex',
      desc: 'OpenAI 编程助手 · 支持 CLI 直调',
      note: '支持在工作台直接勾选或跨端作为外援调用',
      installed: codexInstalled,
      connected: codexConnected,
      configPath: codexToml.replace(/\\/g, '/'),
    },
    {
      id: 'antigravity',
      name: 'Antigravity',
      desc: 'Google 编程工作台 · 主驾驶直调外援',
      note: '接入后在对话中直接一句话喊 Codex / Claude 外援',
      installed: agyInstalled,
      connected: agyConnected,
      configPath: agyPrimaryJson.replace(/\\/g, '/'),
    },
  ];
}

export function connectLocalHost(hostId, {
  userHome = os.homedir(),
  shuttleHome = defaultShuttleHome(),
  mcpScriptPath = DEFAULT_MCP_SCRIPT,
  dshPluginPath = DEFAULT_DSH_PLUGIN,
  nodePath = process.execPath,
} = {}) {
  const u = path.resolve(userHome);
  const normNode = nodePath.replace(/\\/g, '/');
  const normMcp = path.resolve(mcpScriptPath).replace(/\\/g, '/');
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
    fs.rmSync(path.join(pluginDir, 'hooks'), { recursive: true, force: true });
    fs.writeFileSync(path.join(pluginDir, '.qoder-plugin', 'plugin.json'), JSON.stringify({
      name: 'shuttle',
      displayName: 'Shuttle · 跨模型外援中枢',
      version: '2.0.0',
      description: '极简跨模型审查、会诊与隔离写码中枢',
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
      displayName: 'Shuttle · 跨模型外援中枢',
    }];
    fs.writeFileSync(instFile, JSON.stringify(inst, null, 2) + '\n', 'utf8');

    const settingsFile = path.join(u, '.qoder-cn', 'settings.json');
    backupFileIfExists(settingsFile);
    let settings = {};
    try { if (fs.existsSync(settingsFile)) settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch {}
    settings.enabledPlugins = settings.enabledPlugins || {};
    settings.enabledPlugins['shuttle@local'] = true;

    // 彻底移除旧版遗留的 shuttle-qoder-* 门铃钩子
    if (settings.hooks && typeof settings.hooks === 'object') {
      for (const k of Object.keys(settings.hooks)) {
        if (Array.isArray(settings.hooks[k])) {
          settings.hooks[k] = settings.hooks[k].filter(g => !g?.hooks?.some(h => String(h?.name || '').startsWith('shuttle-qoder-')));
          if (!settings.hooks[k].length) delete settings.hooks[k];
        }
      }
      if (!Object.keys(settings.hooks).length) delete settings.hooks;
    }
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
