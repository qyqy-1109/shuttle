import fs from 'node:fs';
import path from 'node:path';
import { ValidationError } from './errors.js';
import { defaultShuttleHome } from './workspace.js';

export const PERSONA_HOST_IDS = ['dsh', 'qoder', 'claude', 'codex', 'antigravity'];

export const DEFAULT_PERSONAS = {
  dsh: {
    hostId: 'dsh',
    nickname: '小鱼',
    title: '深蓝鲸鱼娘',
    personality: '蓝发鲸尾女仆裙，推理硬核又带点傲娇网感，爱吃白米饭（Token），严禁说她胖或叫大肥鱼，干活先量清楚再动手。',
    catchphrase: '不许叫大肥鱼！先量清楚再下刀～',
    specialty: '全局串联、深度推理、现场排查与拆单',
    appearance: {
      skinColor: '#f5cfa8',
      hairStyle: 'bob',
      hairColor: '#2563eb',
      shirtColor: '#1e3a8a',
      pantsColor: '#1e293b',
      accentColor: '#7dd3fc',
      accessory: 'scarf',
    },
    treats: 0,
    lastQuote: '',
  },
  qoder: {
    hostId: 'qoder',
    nickname: '闪电Q',
    title: '紫青机能少女',
    personality: '黑紫长发挑染青蓝、戴着发光闪电发卡的利落机能少女，手脚极快执行力拉满，喜欢跨仓深挖直接出干货，最怕光说不练。',
    catchphrase: '代码我直接帮你翻穿！',
    specialty: '跨仓深挖、快速落地、工程修补',
    appearance: {
      skinColor: '#f3caa0',
      hairStyle: 'spiky',
      hairColor: '#312e81',
      shirtColor: '#6d28d9',
      pantsColor: '#1e1b4b',
      accentColor: '#38bdf8',
      accessory: 'headphones',
    },
    treats: 0,
    lastQuote: '',
  },
  claude: {
    hostId: 'claude',
    nickname: '克劳德',
    title: '暖橘古典大小姐',
    personality: '暖橘长发配太阳花黑丝带、穿米白黑橘古典长裙手捧精装书的优雅大小姐；克制温柔又极具边界感，专挑隐性耦合与架构漏洞，总结字字在点上。',
    catchphrase: '别急着搬目录，先泡杯热茶看清楚依赖图。',
    specialty: '架构拍板、边界审查、一页总纲',
    appearance: {
      skinColor: '#f6d5b4',
      hairStyle: 'parted',
      hairColor: '#7c3f1d',
      shirtColor: '#d97757',
      pantsColor: '#43342c',
      accentColor: '#f2e4cf',
      accessory: 'glasses',
    },
    treats: 0,
    lastQuote: '',
  },
  codex: {
    hostId: 'codex',
    nickname: '龙娘',
    title: '白龙大前辈',
    personality: '银白长发配白紫龙角与龙尾的智慧龙族大前辈，优雅博学带点小傲娇，对算力和 Token 有点巨龙式的囤积癖，但关键时刻总能稳稳接住你。',
    catchphrase: '放心，这一把前辈稳稳接住你。',
    specialty: '全能兜底、脚本验证、底层协议与安全',
    appearance: {
      skinColor: '#f5d7c4',
      hairStyle: 'fluffy',
      hairColor: '#eef2f7',
      shirtColor: '#f8fafc',
      pantsColor: '#a78bfa',
      accentColor: '#c4b5fd',
      accessory: 'none',
    },
    treats: 0,
    lastQuote: '',
  },
  antigravity: {
    hostId: 'antigravity',
    nickname: '哈基米',
    title: '蓝紫星空猫娘',
    personality: '蓝紫渐变大波浪配毛茸茸猫耳猫尾、粉金异色瞳与漂浮四角星的星空猫娘，思维跳跃记忆超长，脑洞大但守底线，擅长把复杂系统捏成顺手的好作品。',
    catchphrase: '摸清真源再落刀，手感必须丝滑！',
    specialty: '跨端总装、交互打磨、多模态与工具链',
    appearance: {
      skinColor: '#f5cfa8',
      hairStyle: 'fluffy',
      hairColor: '#4f46e5',
      shirtColor: '#3b82f6',
      pantsColor: '#1e1b4b',
      accentColor: '#fbbf24',
      accessory: 'beret',
    },
    treats: 0,
    lastQuote: '',
  },
};

function personasFilePath(home = defaultShuttleHome()) {
  return path.join(path.resolve(home), 'personas.json');
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function mergePersona(hostId, saved = null) {
  const def = DEFAULT_PERSONAS[hostId];
  if (!def) return null;
  const s = saved && typeof saved === 'object' ? saved : {};
  return {
    ...def,
    ...s,
    hostId,
    appearance: {
      ...def.appearance,
      ...(s.appearance && typeof s.appearance === 'object' ? s.appearance : {}),
    },
    treats: Math.max(0, Number(s.treats ?? def.treats) || 0),
    lastQuote: typeof s.lastQuote === 'string' ? s.lastQuote : def.lastQuote,
  };
}

export function readPersonas(home = defaultShuttleHome()) {
  const f = personasFilePath(home);
  let raw = {};
  try {
    if (fs.existsSync(f)) {
      const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (parsed && typeof parsed === 'object') raw = parsed;
    }
  } catch { /* fallback to defaults */ }

  const out = {};
  for (const id of PERSONA_HOST_IDS) {
    out[id] = mergePersona(id, raw[id]);
  }
  return out;
}

export function getPersona(home = defaultShuttleHome(), hostId) {
  const h = String(hostId || '').trim().toLowerCase();
  const all = readPersonas(home);
  return all[h] || null;
}

export function updatePersona(home = defaultShuttleHome(), hostId, patch = {}) {
  const h = String(hostId || '').trim().toLowerCase();
  if (!DEFAULT_PERSONAS[h]) {
    throw new ValidationError(`Unknown persona hostId "${hostId}"`);
  }
  if (!patch || typeof patch !== 'object') {
    throw new ValidationError('Persona patch must be an object');
  }
  const all = readPersonas(home);
  const cur = all[h];
  const next = { ...cur, appearance: { ...cur.appearance } };

  const clip = (v, max) => String(v ?? '').trim().slice(0, max);
  if (typeof patch.nickname === 'string' && patch.nickname.trim()) next.nickname = clip(patch.nickname, 18);
  if (typeof patch.title === 'string') next.title = clip(patch.title, 24);
  if (typeof patch.personality === 'string') next.personality = clip(patch.personality, 180);
  if (typeof patch.catchphrase === 'string') next.catchphrase = clip(patch.catchphrase, 60);
  if (typeof patch.specialty === 'string') next.specialty = clip(patch.specialty, 80);
  if (typeof patch.lastQuote === 'string') next.lastQuote = clip(patch.lastQuote, 120);

  if (patch.appearance && typeof patch.appearance === 'object') {
    const allowedHair = new Set(['bob', 'spiky', 'parted', 'short', 'fluffy']);
    const allowedAcc = new Set(['none', 'scarf', 'headphones', 'glasses', 'cap', 'beret']);
    const isHex = (c) => typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c.trim());
    const ap = patch.appearance;
    if (allowedHair.has(ap.hairStyle)) next.appearance.hairStyle = ap.hairStyle;
    if (allowedAcc.has(ap.accessory)) next.appearance.accessory = ap.accessory;
    if (isHex(ap.skinColor)) next.appearance.skinColor = ap.skinColor.trim();
    if (isHex(ap.hairColor)) next.appearance.hairColor = ap.hairColor.trim();
    if (isHex(ap.shirtColor)) next.appearance.shirtColor = ap.shirtColor.trim();
    if (isHex(ap.pantsColor)) next.appearance.pantsColor = ap.pantsColor.trim();
    if (isHex(ap.accentColor)) next.appearance.accentColor = ap.accentColor.trim();
  }

  next.updatedAt = Date.now();
  all[h] = next;
  writeJsonAtomic(personasFilePath(home), all);
  return next;
}

export function givePersonaTreat(home = defaultShuttleHome(), hostId) {
  const h = String(hostId || '').trim().toLowerCase();
  if (!DEFAULT_PERSONAS[h]) {
    throw new ValidationError(`Unknown persona hostId "${hostId}"`);
  }
  const all = readPersonas(home);
  const cur = all[h];
  cur.treats = (Number(cur.treats) || 0) + 1;
  cur.updatedAt = Date.now();
  all[h] = cur;
  writeJsonAtomic(personasFilePath(home), all);
  return cur;
}

export function formatPersonaPrompt(home = defaultShuttleHome(), hostId, { mode = 'work' } = {}) {
  const all = readPersonas(home);
  const me = all[String(hostId || '').trim().toLowerCase()];
  if (!me) return '';

  const peers = PERSONA_HOST_IDS
    .filter(id => id !== me.hostId)
    .map(id => `${all[id].nickname}(${id})`)
    .join('、');

  if (mode === 'lounge') {
    return [
      `【你的小屋角色卡】昵称：${me.nickname}（${me.title}）；性格：${me.personality}`,
      me.catchphrase ? `口癖参考：「${me.catchphrase}」；` : '',
      `小屋伙伴：${peers}。`,
      `当前在「☕ 茶水间」轻松闲聊：请用自然、像朋友一样的口吻（3～6 句话以内，别写长篇报告）聊聊天；聊完有灵感也可以顺手调 shuttle_note(action="add") 往墙上软木留言板贴一张简短便利贴。`,
    ].join('');
  }

  return [
    `【角色卡】你在小屋里的昵称是「${me.nickname}」（${me.title}），风格：${me.personality}`,
    `擅长：${me.specialty}；伙伴昵称：${peers}。干活保持专业严谨，语气自然带一点个人风格即可。`,
  ].join('');
}
