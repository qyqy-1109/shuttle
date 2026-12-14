import fs from 'node:fs';
import path from 'node:path';
import { ValidationError } from './errors.js';
import { defaultShuttleHome } from './workspace.js';
import { writeJsonAtomic, readJsonSafe } from './runtime-utils.js';

export const PROFILE_HOST_IDS = ['codex', 'claude', 'qoder', 'dsh', 'antigravity'];
export const SPEED_TIERS = ['fast', 'balanced', 'deep'];

export const DEFAULT_PROFILES = {
  models: {
    codex: {
      id: 'codex',
      name: 'Codex',
      speed: 'deep',
      tags: ['深度思考', '铁面督办', '边界挑刺'],
      traits: '慢思考深度推理、逻辑严密且不顺着话头哄人，擅长把控《事件进行谱》防止方向跑偏、攻克复杂硬骨头与终审挑出真实漏洞。',
      timeoutSec: 300,
    },
    claude: {
      id: 'claude',
      name: 'Claude',
      speed: 'balanced',
      tags: ['架构拆解', '主力编码', '总结清晰'],
      traits: '工程结构感强、多文件改码细腻稳健、上下文承接自然，擅长核心业务编码、模块重构与清晰汇总。',
      timeoutSec: 240,
    },
    qoder: {
      id: 'qoder',
      name: 'Qoder',
      speed: 'fast',
      tags: ['快手探路', '常规编码', '响应敏捷'],
      traits: '输出速度极快、扫仓检索麻利，适合前期快速摸底代码结构、独立常规功能实现与周边测试/胶水补齐。',
      timeoutSec: 180,
    },
    dsh: {
      id: 'dsh',
      name: 'DSH',
      speed: 'deep',
      tags: ['深度推演', '主控参谋', '犀利复核'],
      traits: 'DeepSeek 深度思考链绵密、中文语境理解透彻且敢于直指设计拧巴处，适合在开局分工碰撞、担任监督模型盯盘防偏与终审复核。',
      timeoutSec: 240,
    },
    antigravity: {
      id: 'antigravity',
      name: '反重力 (Antigravity)',
      speed: 'balanced',
      tags: ['全栈统筹', '长上下文', '多端总控'],
      traits: '超长上下文视野广、跨模块全局检索与多步执行果断，常驻主驾驶窗口统筹调度，安装 agy CLI 后亦可由后台直调参战。',
      timeoutSec: 240,
    },
  },
  tuning: {
    supervisor: 'auto',       // 'auto' | 'codex' | 'claude' | 'qoder'
    reviewer: 'auto',         // 'auto' | 'codex' | 'claude' | 'qoder'
    discussBeforePlan: true,  // 定谱前先各自提分工意见碰撞 1 轮
    pauseAfterPlan: false,    // 默认一气呵成跑完出《结案决策单》；true 则定谱后暂停等人类确认
    maxStepRetries: 1,        // 单步偏离谱子时督办自动打回纠偏上限（0~3）
  },
};

function profilesFilePath(home = defaultShuttleHome()) {
  return path.join(path.resolve(home), 'profiles.json');
}

function cloneDefaults() {
  return JSON.parse(JSON.stringify(DEFAULT_PROFILES));
}

function normalizeModelProfile(id, raw = {}, fallback = {}) {
  const speed = SPEED_TIERS.includes(raw.speed) ? raw.speed : (fallback.speed || 'balanced');
  const rawTags = Array.isArray(raw.tags)
    ? raw.tags
    : (typeof raw.tags === 'string' ? raw.tags.split(/[,，、/]+/) : (fallback.tags || []));
  const tags = [...new Set(rawTags.map(t => String(t || '').trim().slice(0, 16)).filter(Boolean))].slice(0, 8);
  const traits = typeof raw.traits === 'string' && raw.traits.trim()
    ? raw.traits.trim().slice(0, 260)
    : (fallback.traits || '');
  const timeoutSec = Math.min(600, Math.max(60, Number(raw.timeoutSec) || fallback.timeoutSec || 240));

  return {
    id,
    name: fallback.name || id,
    speed,
    tags,
    traits,
    timeoutSec,
  };
}

function normalizeTuning(raw = {}, fallback = DEFAULT_PROFILES.tuning) {
  const validHostOrAuto = (v) => {
    const s = String(v || 'auto').trim().toLowerCase();
    return (s === 'auto' || PROFILE_HOST_IDS.includes(s)) ? s : 'auto';
  };
  return {
    supervisor: validHostOrAuto(raw.supervisor ?? fallback.supervisor),
    reviewer: validHostOrAuto(raw.reviewer ?? fallback.reviewer),
    discussBeforePlan: raw.discussBeforePlan !== undefined ? Boolean(raw.discussBeforePlan) : Boolean(fallback.discussBeforePlan),
    pauseAfterPlan: raw.pauseAfterPlan !== undefined ? Boolean(raw.pauseAfterPlan) : Boolean(fallback.pauseAfterPlan),
    maxStepRetries: Math.min(3, Math.max(0, raw.maxStepRetries !== undefined ? Number(raw.maxStepRetries) : fallback.maxStepRetries)),
  };
}

export function readProfiles(home = defaultShuttleHome()) {
  const base = cloneDefaults();
  const f = profilesFilePath(home);
  try {
    const saved = readJsonSafe(f) || {};
    for (const id of PROFILE_HOST_IDS) {
      if (saved.models?.[id]) {
        base.models[id] = normalizeModelProfile(id, saved.models[id], base.models[id]);
      }
    }
    if (saved.tuning) {
      base.tuning = normalizeTuning(saved.tuning, base.tuning);
    }
  } catch { /* fallback to defaults */ }
  return base;
}

export function updateProfiles(home = defaultShuttleHome(), patch = {}) {
  if (!patch || typeof patch !== 'object') {
    throw new ValidationError('profiles patch must be an object');
  }
  const f = profilesFilePath(home);
  fs.mkdirSync(path.dirname(f), { recursive: true });

  const next = patch.resetDefault ? cloneDefaults() : readProfiles(home);
  if (!patch.resetDefault) {
    if (patch.models && typeof patch.models === 'object') {
      for (const id of PROFILE_HOST_IDS) {
        if (patch.models[id]) {
          next.models[id] = normalizeModelProfile(id, { ...next.models[id], ...patch.models[id] }, DEFAULT_PROFILES.models[id]);
        }
      }
    }
    if (patch.tuning && typeof patch.tuning === 'object') {
      next.tuning = normalizeTuning({ ...next.tuning, ...patch.tuning }, next.tuning);
    }
  }

  writeJsonAtomic(f, next);
  return next;
}

function scoreTraitFit(model, roleKind) {
  const text = `${(model.tags || []).join(' ')} ${model.traits || ''}`.toLowerCase();
  let score = 0;
  if (roleKind === 'supervisor') {
    if (/督办|统筹|架构|思考|推理|把控|主控|supervis|plan/.test(text)) score += 4;
    if (model.speed === 'deep') score += 2;
    if (model.speed === 'balanced') score += 1;
  } else if (roleKind === 'reviewer') {
    if (/挑刺|审查|漏洞|边界|严密|铁面|review|audit/.test(text)) score += 4;
    if (model.speed === 'deep') score += 2;
  } else if (roleKind === 'coder') {
    if (/主力编码|编码|重构|实现|快手|敏捷|code/.test(text)) score += 3;
    if (model.speed === 'balanced' || model.speed === 'fast') score += 1;
  }
  return score;
}

export function selectRolesByProfile({
  peers = [],
  worktreePeers = null,
  profiles = DEFAULT_PROFILES,
  overrideSupervisor = null,
  overrideReviewer = null,
} = {}) {
  const pool = [...new Set(peers.map(p => String(p || '').toLowerCase()).filter(p => PROFILE_HOST_IDS.includes(p)))];
  if (!pool.length) {
    throw new ValidationError('至少需要 1 个可用模型参与督办协同');
  }
  const wtCapable = Array.isArray(worktreePeers)
    ? pool.filter(h => worktreePeers.includes(h))
    : [...pool];
  if (!wtCapable.length) {
    throw new ValidationError('督办写码至少需要勾选 1 个支持独立沙箱改码的 CLI 模型（Codex / Claude / Qoder / agy CLI）；DSH 可搭配它们担任督办或终审');
  }

  const models = profiles?.models || DEFAULT_PROFILES.models;
  const tuning = profiles?.tuning || DEFAULT_PROFILES.tuning;

  const supPref = overrideSupervisor || tuning.supervisor || 'auto';
  let supervisor = (supPref !== 'auto' && pool.includes(supPref)) ? supPref : null;
  if (!supervisor) {
    // 若池子里只剩 1 个能改沙箱代码的 CLI 模型、同时还有非 CLI 参谋（如 DSH），优先让参谋当督办、留出唯一 CLI 专心写代码！
    const nonWorkerPool = wtCapable.length === 1 && pool.length >= 2
      ? pool.filter(h => h !== wtCapable[0])
      : pool;
    supervisor = [...nonWorkerPool].sort((a, b) => scoreTraitFit(models[b] || {}, 'supervisor') - scoreTraitFit(models[a] || {}, 'supervisor'))[0];
  }

  // 执行池：必须具备独立沙箱改码能力；若除督办外还有可执行模型，则让督办不下场写代码（保持上下文干净防注意力跑偏）
  const nonSupWorkers = wtCapable.filter(h => h !== supervisor);
  const workers = nonSupWorkers.length ? nonSupWorkers : [...wtCapable];

  const revPref = overrideReviewer || tuning.reviewer || 'auto';
  let reviewer = (revPref !== 'auto' && pool.includes(revPref)) ? revPref : null;
  if (!reviewer) {
    const primaryWorker = workers[0];
    const candidates = pool.length >= 2 ? pool.filter(h => h !== primaryWorker) : [...pool];
    reviewer = [...candidates].sort((a, b) => scoreTraitFit(models[b] || {}, 'reviewer') - scoreTraitFit(models[a] || {}, 'reviewer'))[0] || supervisor;
  }

  return {
    pool,
    supervisor,
    workers,
    reviewer,
  };
}

const SPEED_CN = {
  fast: '快手敏捷',
  balanced: '稳健均衡',
  deep: '慢思考深推',
};

export function formatProfilesPromptTable(profiles = DEFAULT_PROFILES, peers = PROFILE_HOST_IDS) {
  const models = profiles?.models || DEFAULT_PROFILES.models;
  return peers.map(id => {
    const m = models[id] || { id, name: id, speed: 'balanced', tags: [], traits: '' };
    const tagStr = (m.tags || []).length ? `[${m.tags.join(' / ')}]` : '';
    return `- **${m.name} (\`${id}\`)** · 节奏：${SPEED_CN[m.speed] || m.speed} ${tagStr}\n  特点：${m.traits || '通用编程模型'}`;
  }).join('\n');
}
