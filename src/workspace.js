import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ValidationError } from './message.js';

export const ROOM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const DEFAULT_MAIN_ROOM = 'main';

export function validateRoomId(roomId) {
  if (typeof roomId !== 'string' || !ROOM_ID_RE.test(roomId)) {
    throw new ValidationError(
      `Invalid room id "${roomId}": must match /^[a-z0-9][a-z0-9_-]{0,63}$/ (lowercase letters, digits, '-' or '_')`,
    );
  }
  return roomId;
}

export function defaultShuttleHome(env = process.env) {
  if (env.SHUTTLE_HOME && env.SHUTTLE_HOME.trim()) {
    return path.resolve(env.SHUTTLE_HOME.trim());
  }
  return path.join(os.homedir(), '.shuttle');
}

// 纯 fs 反推 Git 主工作树（不起 git 子进程，兼容所有宿主沙箱与 linked worktree）
export function mainWorktreeRoot(startDir) {
  if (!startDir || typeof startDir !== 'string') return process.cwd();
  let dir = path.resolve(startDir);
  for (let i = 0; i < 20; i++) {
    const dotgit = path.join(dir, '.git');
    if (fs.existsSync(dotgit)) {
      try {
        if (fs.statSync(dotgit).isDirectory()) return dir;
        const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, 'utf8'));
        if (m) {
          const gitdir = path.resolve(dir, m[1].trim()).replace(/\\/g, '/');
          const cut = gitdir.indexOf('/.git/worktrees/');
          if (cut >= 0) return path.resolve(gitdir.slice(0, cut));
        }
      } catch {
        // 读取失败则退回当前发现 .git 的目录
      }
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(startDir);
}

export function normalizeWorkspacePath(p) {
  const abs = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

// 识别各宿主随手新建会话时的临时/默认草稿目录（不应按这些目录拆出孤岛房间！）
export function isScratchOrAppDirectory(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return true;
  const norm = normalizeWorkspacePath(dirPath).toLowerCase();
  const homeNorm = normalizeWorkspacePath(os.homedir()).toLowerCase();
  const tmpNorm = normalizeWorkspacePath(os.tmpdir()).toLowerCase();
  if (norm === homeNorm || norm.startsWith(tmpNorm + '/') || norm === tmpNorm) return true;

  // DSH 默认空工作区、Qoder 每次新建临时会话目录、IDE 安装目录等
  if (
    norm.includes('/deepseek-harness/default-workspace') ||
    norm.includes('/documents/qoder/') ||
    norm.includes('/.qoder') ||
    norm.includes('/.dsh') ||
    norm.includes('/appdata/') ||
    norm.includes('/program files') ||
    norm.includes('/qoder cn')
  ) {
    return true;
  }
  return false;
}

export function hasGitMarker(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  let dir = path.resolve(dirPath);
  for (let i = 0; i < 20; i++) {
    if (fs.existsSync(path.join(dir, '.git')) || fs.existsSync(path.join(dir, '.shuttle.json'))) {
      return true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

function slugifyName(name) {
  const clean = String(name || 'room')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (clean || 'room').slice(0, 40);
}

export function readWorkspaceRoomConfig(workspaceRoot) {
  const cfgFile = path.join(workspaceRoot, '.shuttle.json');
  try {
    if (fs.existsSync(cfgFile)) {
      const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      if (cfg && typeof cfg.room === 'string' && ROOM_ID_RE.test(cfg.room.trim())) {
        return cfg.room.trim();
      }
    }
  } catch {
    // 忽略损坏的本地可选配置
  }
  return null;
}

// ── 全局「当前焦点房间（Active Focus Room）」：保证多端随手上线天然进同一个屋 ──
export function getActiveRoom(home = defaultShuttleHome()) {
  const file = path.join(path.resolve(home), 'active-room.json');
  try {
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data && typeof data.roomId === 'string' && ROOM_ID_RE.test(data.roomId)) {
        return {
          roomId: data.roomId,
          projectName: data.projectName || data.roomId,
          workspace: data.workspace || null,
        };
      }
    }
  } catch {
    // ignore
  }
  return {
    roomId: DEFAULT_MAIN_ROOM,
    projectName: '主协同室',
    workspace: null,
  };
}

export function setActiveRoom(home = defaultShuttleHome(), { roomId, projectName, workspace } = {}) {
  const validId = validateRoomId(String(roomId || DEFAULT_MAIN_ROOM).trim().toLowerCase());
  const dir = path.resolve(home);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'active-room.json');
  const next = {
    roomId: validId,
    projectName: projectName || (validId === DEFAULT_MAIN_ROOM ? '主协同室' : validId),
    workspace: workspace ? String(workspace).replace(/\\/g, '/') : null,
    updatedAt: Date.now(),
  };
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return next;
}

export function deriveRoomForWorkspace(workspaceDir) {
  const root = mainWorktreeRoot(workspaceDir);
  const explicit = readWorkspaceRoomConfig(root);
  const baseName = path.basename(root) || 'workspace';
  if (explicit) {
    return {
      roomId: explicit,
      projectName: baseName,
      workspace: root.replace(/\\/g, '/'),
    };
  }
  const norm = normalizeWorkspacePath(root);
  const hash = createHash('sha256').update(norm).digest('hex').slice(0, 6);
  const slug = slugifyName(baseName);
  return {
    roomId: `${slug}-${hash}`,
    projectName: baseName,
    workspace: root.replace(/\\/g, '/'),
  };
}

export function resolveRoomTarget(options = {}) {
  if (options && typeof options.roomDir === 'string' && typeof options.roomId === 'string') {
    return options;
  }
  const { room, roomId: explicitRoomId, workspace, cwd = process.cwd(), home, env = process.env } = options;
  const shuttleHome = home ? path.resolve(home) : defaultShuttleHome(env);
  const chosenRoom = room || explicitRoomId || env.SHUTTLE_ROOM;

  if (chosenRoom && String(chosenRoom).trim()) {
    const roomId = validateRoomId(String(chosenRoom).trim().toLowerCase());
    const cleanWs = workspace && !isScratchOrAppDirectory(workspace)
      ? mainWorktreeRoot(workspace).replace(/\\/g, '/')
      : null;
    const defaultTitle = roomId === DEFAULT_MAIN_ROOM ? '主协同室' : (cleanWs ? path.basename(cleanWs) : roomId);
    return {
      home: shuttleHome,
      roomId,
      roomDir: path.join(shuttleHome, 'rooms', roomId),
      projectName: defaultTitle,
      workspace: cleanWs,
    };
  }

  // 仅当显式要求按工作区隔离分房（byWorkspace: true）或工作区下存在显式 .shuttle.json 时，才按目录派生独立房间
  if (
    workspace &&
    !isScratchOrAppDirectory(workspace) &&
    (options.byWorkspace === true || Boolean(readWorkspaceRoomConfig(mainWorktreeRoot(workspace))))
  ) {
    const derived = deriveRoomForWorkspace(workspace);
    return {
      home: shuttleHome,
      roomId: derived.roomId,
      roomDir: path.join(shuttleHome, 'rooms', derived.roomId),
      projectName: derived.projectName,
      workspace: derived.workspace,
    };
  }

  // 默认行为（符合人类直觉）：所有未显式指定 room 的 Agent 一律进入全局「当前焦点房间（缺省 main）」，
  // 无论用户在 DSH 默认对话、Qoder 临时对话还是某个工程目录里说“上线”，100% 进同一个屋面对面！
  const active = getActiveRoom(shuttleHome);
  const fallbackWs = workspace && !isScratchOrAppDirectory(workspace)
    ? path.resolve(workspace).replace(/\\/g, '/')
    : active.workspace;

  return {
    home: shuttleHome,
    roomId: active.roomId,
    roomDir: path.join(shuttleHome, 'rooms', active.roomId),
    projectName: active.projectName || (active.roomId === DEFAULT_MAIN_ROOM ? '主协同室' : active.roomId),
    workspace: fallbackWs || null,
  };
}

export function listRooms(home = defaultShuttleHome()) {
  const roomsDir = path.join(path.resolve(home), 'rooms');
  if (!fs.existsSync(roomsDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(roomsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!ROOM_ID_RE.test(entry.name)) continue;
    out.push(entry.name);
  }
  return out.sort();
}
