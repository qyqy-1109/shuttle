/**
 * Shuttle AI 像素小屋引擎（独自在家 × 星露谷物语 16-bit 暖木像素风）
 * 零外部依赖纯 Canvas 2D 渲染：逻辑分辨率 320×192，integer/pixelated 清晰放大。
 */

const W = 320;
const H = 192;

const NOTE_PALETTE = {
  yellow: { bg: '#f7df79', fold: '#e0c052' },
  mint: { bg: '#a9e5bb', fold: '#7cc793' },
  peach: { bg: '#f7b89c', fold: '#df9476' },
  sky: { bg: '#a7d8f7', fold: '#7bb5de' },
  lavender: { bg: '#d4bdf7', fold: '#b094df' },
};

const DESK_SPOTS = [
  { x: 42, y: 88, chairY: 94 },
  { x: 96, y: 88, chairY: 94 },
  { x: 150, y: 88, chairY: 94 },
];

const LOUNGE_SPOTS = [
  { x: 224, y: 112 },
  { x: 256, y: 112 },
  { x: 282, y: 122 },
  { x: 240, y: 136 },
  { x: 270, y: 138 },
];

const SOFA_SPOTS = [
  { x: 56, y: 154 },
  { x: 84, y: 154 },
  { x: 112, y: 154 },
  { x: 146, y: 158 },
  { x: 176, y: 144 },
];

const HOTSPOTS = {
  bulletin: { x: 114, y: 8, w: 68, h: 35, label: '📌 软木留言板 · 点击读写' },
  lounge: { x: 196, y: 58, w: 108, h: 92, label: '☕ 茶水间 · 点击开聊' },
};

function px(ctx, x, y, w, h, color) {
  ctx.fillStyle = color;
  ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
}

function getTimePhase(override = 'auto') {
  if (override && override !== 'auto') return override;
  const hr = new Date().getHours();
  if (hr >= 6 && hr < 11) return 'morning';
  if (hr >= 11 && hr < 17) return 'afternoon';
  if (hr >= 17 && hr < 20) return 'sunset';
  return 'night';
}

function drawSkyWindow(ctx, x, y, phase, tick) {
  // 外木框
  px(ctx, x - 2, y - 2, 38, 28, '#5c3c24');
  px(ctx, x - 1, y - 1, 36, 26, '#8c5e3a');
  // 窗内天空
  const skyMap = {
    morning: ['#9fd4f5', '#cfeafa', '#f9efd2'],
    afternoon: ['#74bdf0', '#b3e0fa', '#eef6db'],
    sunset: ['#88568f', '#d97b54', '#f7be6d'],
    night: ['#1a213d', '#253159', '#324270'],
  };
  const cols = skyMap[phase] || skyMap.afternoon;
  px(ctx, x, y, 34, 8, cols[0]);
  px(ctx, x, y + 8, 34, 8, cols[1]);
  px(ctx, x, y + 16, 34, 8, cols[2]);

  if (phase === 'night') {
    // 月亮与闪烁像素星
    px(ctx, x + 24, y + 4, 5, 5, '#f9ebaa');
    px(ctx, x + 26, y + 4, 3, 3, cols[0]);
    const twinkle = Math.floor(tick / 28) % 2;
    px(ctx, x + 6, y + 5, 1, 1, twinkle ? '#ffffff' : '#9fb4e8');
    px(ctx, x + 15, y + 9, 1, 1, twinkle ? '#9fb4e8' : '#ffffff');
    px(ctx, x + 10, y + 3, 1, 1, '#fff5cc');
  } else {
    // 慢飘白云
    const cx = x + ((Math.floor(tick / 35) + x) % 24);
    px(ctx, cx, y + 5, 8, 3, 'rgba(255,255,255,0.75)');
    px(ctx, cx + 2, y + 4, 4, 1, 'rgba(255,255,255,0.75)');
    if (phase === 'sunset') {
      px(ctx, x + 14, y + 13, 6, 5, '#ffdf78');
    }
  }
  // 远处绿树剪影
  const treeCol = phase === 'night' ? '#1c332c' : (phase === 'sunset' ? '#4f5e3b' : '#588c4b');
  px(ctx, x, y + 19, 34, 5, treeCol);
  px(ctx, x + 4, y + 17, 7, 3, treeCol);
  px(ctx, x + 21, y + 16, 8, 4, treeCol);

  // 十字窗棂
  px(ctx, x + 16, y, 2, 24, '#7a5030');
  px(ctx, x, y + 11, 34, 2, '#7a5030');
  // 窗台小花盆
  px(ctx, x - 3, y + 24, 40, 3, '#6e472b');
  px(ctx, x + 4, y + 20, 5, 4, '#c46542');
  px(ctx, x + 5, y + 17, 3, 3, '#4f9952');
  px(ctx, x + 6, y + 16, 1, 1, '#f7c548');
}

function drawFireplace(ctx, x, y, phase, tick) {
  // 砖砌壁炉
  px(ctx, x, y, 32, 34, '#8c5340');
  px(ctx, x + 1, y + 1, 30, 32, '#a3654e');
  // 砖缝
  for (let row = 0; row < 4; row++) {
    px(ctx, x + 1, y + 5 + row * 7, 30, 1, '#784434');
  }
  // 木壁炉台
  px(ctx, x - 2, y - 2, 36, 4, '#5c3c24');
  px(ctx, x - 1, y - 1, 34, 2, '#966540');
  // 台上小闹钟 & 绿植
  px(ctx, x + 5, y - 6, 5, 4, '#f5e6c8');
  px(ctx, x + 6, y - 5, 3, 2, '#3c2a1e');
  px(ctx, x + 22, y - 6, 5, 4, '#c7724c');
  px(ctx, x + 21, y - 9, 7, 3, '#4b8f4d');

  // 炉膛
  px(ctx, x + 6, y + 14, 20, 18, '#2b201b');
  px(ctx, x + 8, y + 28, 16, 3, '#4e3528');
  // 像素火焰（黄昏和夜晚烧得更旺）
  const f = Math.floor(tick / 8) % 3;
  const activeFire = phase === 'night' || phase === 'sunset';
  if (activeFire) {
    px(ctx, x + 11, y + 22 - (f === 1 ? 1 : 0), 10, 6 + (f === 1 ? 1 : 0), '#e86a2c');
    px(ctx, x + 13, y + 20 - (f === 2 ? 2 : 0), 6, 8, '#f7a436');
    px(ctx, x + 14, y + 24, 4, 4, '#fff099');
  } else {
    px(ctx, x + 12, y + 25, 8, 3, '#c45b2b');
    px(ctx, x + 14, y + 26, 4, 2, '#f0a648');
  }
}

function drawCorkboard(ctx, notes, hovered, tick) {
  const b = HOTSPOTS.bulletin;
  if (hovered) {
    px(ctx, b.x - 2, b.y - 2, b.w + 4, b.h + 4, '#f7d560');
  }
  px(ctx, b.x, b.y, b.w, b.h, '#6b4628');
  px(ctx, b.x + 2, b.y + 2, b.w - 4, b.h - 4, '#c2925e');
  // 软木颗粒纹理
  for (let i = 0; i < 16; i++) {
    px(ctx, b.x + 4 + ((i * 13) % (b.w - 9)), b.y + 4 + ((i * 7) % (b.h - 9)), 1, 1, '#a97b49');
  }
  // 渲染最多 8 张像素便利贴
  const show = (notes || []).slice(0, 8);
  show.forEach((n, idx) => {
    const col = idx % 4;
    const row = Math.floor(idx / 4);
    const nx = b.x + 5 + col * 15;
    const ny = b.y + 5 + row * 13;
    const pal = NOTE_PALETTE[n.color] || NOTE_PALETTE.yellow;
    const wiggle = idx === 0 && (Date.now() - (n.createdAt || 0) < 30_000) ? (Math.floor(tick / 12) % 2) : 0;
    px(ctx, nx + wiggle, ny, 12, 10, pal.bg);
    px(ctx, nx + 9 + wiggle, ny + 7, 3, 3, pal.fold);
    // 图钉
    px(ctx, nx + 5 + wiggle, ny, 2, 2, '#c74336');
    // 假字行
    px(ctx, nx + 2 + wiggle, ny + 3, 7, 1, 'rgba(60,40,20,0.45)');
    px(ctx, nx + 2 + wiggle, ny + 5, 5, 1, 'rgba(60,40,20,0.35)');
  });
}

function drawDesk(ctx, x, y, active, tick) {
  // 阴影
  px(ctx, x - 20, y + 8, 40, 6, 'rgba(42,26,14,0.16)');
  // 书桌面
  px(ctx, x - 19, y - 6, 38, 15, '#7a4e2d');
  px(ctx, x - 18, y - 5, 36, 12, '#b07a4b');
  px(ctx, x - 18, y - 5, 36, 2, '#c48e5d');
  // 桌腿
  px(ctx, x - 17, y + 9, 3, 6, '#5c381f');
  px(ctx, x + 14, y + 9, 3, 6, '#5c381f');
  // 显示器
  px(ctx, x - 9, y - 14, 18, 11, '#3b3732');
  const screenCol = active
    ? ((Math.floor(tick / 16) % 2) ? '#7de3a6' : '#68d494')
    : '#4e5b66';
  px(ctx, x - 7, y - 12, 14, 7, screenCol);
  if (active) {
    px(ctx, x - 5, y - 10, 8, 1, '#ffffff');
    px(ctx, x - 5, y - 8, 6, 1, '#d2f7df');
  }
  px(ctx, x - 2, y - 3, 4, 2, '#2d2a26');
  // 键盘 & 咖啡杯
  px(ctx, x - 7, y + 1, 14, 3, '#47433d');
  px(ctx, x + 11, y - 1, 4, 4, '#f5efe6');
  px(ctx, x + 12, y - 1, 2, 2, '#6b3e26');
}

function drawTeaLounge(ctx, hovered, tick) {
  const b = HOTSPOTS.lounge;
  if (hovered) {
    ctx.strokeStyle = '#f7d560';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(b.x + 1, b.y + 1, b.w - 2, b.h - 2);
  }
  // 暖色茶水间地毯
  px(ctx, 202, 92, 98, 56, '#c78c62');
  px(ctx, 205, 95, 92, 50, '#deb087');
  px(ctx, 208, 98, 86, 44, '#e8c4a0');

  // 吧台柜
  px(ctx, 206, 62, 90, 18, '#6e4528');
  px(ctx, 208, 64, 86, 12, '#a66e43');
  px(ctx, 208, 64, 86, 3, '#c48d5e');
  // 像素咖啡机 & 茶壶
  px(ctx, 218, 54, 14, 12, '#4a433e');
  px(ctx, 220, 56, 10, 5, '#7c736b');
  px(ctx, 223, 62, 4, 3, '#f5efe6');
  // 冒热气
  const st = Math.floor(tick / 10) % 3;
  px(ctx, 224, 51 - st, 1, 2, 'rgba(255,255,255,0.75)');
  px(ctx, 226, 49 - ((st + 1) % 3), 1, 2, 'rgba(255,255,255,0.6)');
  // 茶壶 & 饼干罐
  px(ctx, 246, 58, 9, 7, '#c75d42');
  px(ctx, 248, 56, 5, 2, '#a3452d');
  px(ctx, 250, 53 - ((st + 2) % 3), 1, 2, 'rgba(255,255,255,0.7)');
  px(ctx, 266, 58, 8, 7, '#e8c574');
  px(ctx, 267, 56, 6, 2, '#8c5a32');

  // 圆木茶桌
  px(ctx, 236, 114, 32, 16, 'rgba(42,26,14,0.16)');
  px(ctx, 238, 108, 28, 16, '#7a4e2d');
  px(ctx, 240, 109, 24, 12, '#b88252');
  px(ctx, 244, 112, 4, 3, '#ffffff');
  px(ctx, 255, 114, 4, 3, '#f2d98d');
}

function drawSofaArea(ctx) {
  // 客厅大编织地毯
  px(ctx, 26, 134, 136, 48, '#759173');
  px(ctx, 29, 137, 130, 42, '#92ad8b');
  px(ctx, 33, 141, 122, 34, '#b8ccb0');
  // 温暖沙发
  px(ctx, 38, 138, 92, 22, '#8a4431');
  px(ctx, 40, 140, 88, 16, '#b85c42');
  // 坐垫分格
  px(ctx, 43, 146, 26, 10, '#cf6f53');
  px(ctx, 71, 146, 26, 10, '#cf6f53');
  px(ctx, 99, 146, 26, 10, '#cf6f53');
  // 抱枕
  px(ctx, 45, 142, 8, 6, '#f4d378');
  px(ctx, 114, 142, 8, 6, '#a5d4e8');
  // 沙发扶手
  px(ctx, 36, 142, 5, 16, '#733726');
  px(ctx, 127, 142, 5, 16, '#733726');

  // 角落像素龟背竹盆栽
  px(ctx, 12, 152, 12, 10, '#b56041');
  px(ctx, 10, 142, 16, 10, '#3e7d47');
  px(ctx, 13, 138, 10, 6, '#56a35e');
  px(ctx, 8, 146, 6, 4, '#56a35e');

  // 墙边书架（左侧）
  px(ctx, 6, 44, 16, 30, '#5e3a20');
  px(ctx, 8, 46, 12, 26, '#875734');
  const bookCols = ['#c95248', '#4b86b4', '#e8b954', '#589c63', '#8c65b8'];
  for (let row = 0; row < 3; row++) {
    px(ctx, 8, 52 + row * 8, 12, 1, '#5e3a20');
    for (let b = 0; b < 4; b++) {
      px(ctx, 9 + b * 3, 47 + row * 8, 2, 5, bookCols[(row * 3 + b) % bookCols.length]);
    }
  }
}

export function drawPixelCharacter(ctx, x, y, persona, opts = {}) {
  const ap = persona?.appearance || {};
  const skin = ap.skinColor || '#f5cfa8';
  const hair = ap.hairColor || '#3b2b23';
  const shirt = ap.shirtColor || '#4c8ed9';
  const pants = ap.pantsColor || '#2f4562';
  const accent = ap.accentColor || '#f4c553';
  const hairStyle = ap.hairStyle || 'bob';
  const acc = ap.accessory || 'none';
  const tick = opts.tick || 0;
  const state = opts.state || 'idle'; // idle | walk | work | lounge | sleep
  const facing = opts.facing || 1;
  const hovered = Boolean(opts.hovered);

  const bob = state === 'walk'
    ? (Math.floor(tick / 7) % 2 ? -1 : 0)
    : (state === 'work' ? (Math.floor(tick / 10) % 2 ? -0.5 : 0) : (Math.floor(tick / 28) % 2 ? -0.5 : 0));
  const bx = Math.round(x - 7);
  const by = Math.round(y - 20 + bob);

  // 脚底阴影
  px(ctx, x - 6, y - 1, 12, 3, 'rgba(30,20,12,0.24)');

  // 悬停高亮光环
  if (hovered) {
    ctx.strokeStyle = '#ffdf70';
    ctx.lineWidth = 1;
    ctx.strokeRect(bx - 1, by - 2, 16, 23);
  }

  // 腿 & 脚（走路交替）
  const step = state === 'walk' ? (Math.floor(tick / 7) % 2) : 0;
  px(ctx, bx + 4, by + 15, 3, 5 - step, pants);
  px(ctx, bx + 8, by + 15, 3, 4 + step, pants);
  px(ctx, bx + 4, by + 19 - step, 3, 1, '#2b2019');
  px(ctx, bx + 8, by + 18 + step, 3, 1, '#2b2019');

  // 身体/上衣
  px(ctx, bx + 3, by + 9, 9, 7, shirt);
  px(ctx, bx + 5, by + 10, 5, 2, accent); // 领口/徽章点缀
  // 手臂（工作打字或端茶）
  if (state === 'work') {
    const typing = Math.floor(tick / 6) % 2;
    px(ctx, bx + 1, by + 10 + typing, 2, 4, shirt);
    px(ctx, bx + 12, by + 11 - typing, 2, 4, shirt);
    px(ctx, bx + 1, by + 13 + typing, 2, 2, skin);
    px(ctx, bx + 12, by + 14 - typing, 2, 2, skin);
  } else if (state === 'lounge') {
    px(ctx, bx + 1, by + 10, 2, 5, shirt);
    px(ctx, bx + 12, by + 10, 2, 4, shirt);
    // 手里端着小茶杯
    px(ctx, bx + 13, by + 11, 3, 3, '#fff7eb');
    px(ctx, bx + 14, by + 11, 1, 1, '#a65e3a');
  } else {
    px(ctx, bx + 1, by + 10, 2, 5, shirt);
    px(ctx, bx + 12, by + 10, 2, 5, shirt);
    px(ctx, bx + 1, by + 14, 2, 1, skin);
    px(ctx, bx + 12, by + 14, 2, 1, skin);
  }

  // 头部
  px(ctx, bx + 3, by + 2, 9, 7, skin);
  // 脸颊腮红
  px(ctx, bx + 4, by + 7, 1, 1, '#e8968a');
  px(ctx, bx + 10, by + 7, 1, 1, '#e8968a');

  // 眼睛（眨眼或睡觉闭眼）
  const blinking = state === 'sleep' || (tick % 110 > 105);
  const eyeX1 = facing >= 0 ? bx + 5 : bx + 4;
  const eyeX2 = facing >= 0 ? bx + 9 : bx + 8;
  if (blinking) {
    px(ctx, eyeX1, by + 6, 2, 1, '#2a201a');
    px(ctx, eyeX2, by + 6, 2, 1, '#2a201a');
  } else {
    px(ctx, eyeX1, by + 5, 1, 2, '#241b16');
    px(ctx, eyeX2, by + 5, 1, 2, '#241b16');
  }

  // 发型
  px(ctx, bx + 2, by + 1, 11, 3, hair);
  if (hairStyle === 'bob') {
    px(ctx, bx + 2, by + 3, 2, 5, hair);
    px(ctx, bx + 11, by + 3, 2, 5, hair);
  } else if (hairStyle === 'spiky') {
    px(ctx, bx + 3, by - 1, 2, 2, hair);
    px(ctx, bx + 7, by - 1, 2, 2, hair);
    px(ctx, bx + 10, by, 2, 2, hair);
  } else if (hairStyle === 'parted') {
    px(ctx, bx + 2, by + 3, 2, 3, hair);
    px(ctx, bx + 11, by + 3, 2, 2, hair);
    px(ctx, bx + 6, by + 1, 1, 2, skin);
  } else if (hairStyle === 'fluffy') {
    px(ctx, bx + 3, by, 9, 2, hair);
    px(ctx, bx + 2, by + 2, 2, 4, hair);
    px(ctx, bx + 11, by + 2, 2, 4, hair);
  }

  // 配饰
  if (acc === 'scarf') {
    px(ctx, bx + 3, by + 9, 9, 2, accent);
    px(ctx, bx + 9, by + 11, 2, 3, accent);
  } else if (acc === 'glasses') {
    px(ctx, eyeX1 - 1, by + 5, 3, 2, 'rgba(255,255,255,0.45)');
    px(ctx, eyeX2 - 1, by + 5, 3, 2, 'rgba(255,255,255,0.45)');
    px(ctx, eyeX1 + 2, by + 5, 2, 1, '#3b2b23');
  } else if (acc === 'headphones') {
    px(ctx, bx + 2, by, 11, 1, '#2b2826');
    px(ctx, bx + 1, by + 3, 2, 4, accent);
    px(ctx, bx + 12, by + 3, 2, 4, accent);
  } else if (acc === 'cap') {
    px(ctx, bx + 2, by, 11, 2, accent);
    px(ctx, bx + (facing >= 0 ? 9 : 1), by + 2, 5, 1, accent);
  } else if (acc === 'beret') {
    px(ctx, bx + 2, by - 1, 10, 3, accent);
    px(ctx, bx + 6, by - 2, 2, 1, '#5c3c24');
  }

  // 睡觉 Zzz
  if (state === 'sleep') {
    const zf = Math.floor(tick / 20) % 3;
    ctx.fillStyle = '#fff5d6';
    ctx.font = 'bold 6px monospace';
    ctx.fillText(zf === 0 ? 'z' : (zf === 1 ? 'zZ' : 'zZz'), bx + 12, by - 1 - zf);
  }
}

export function drawPersonaPortrait(canvas, persona) {
  if (!canvas || !persona) return;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  // 暖木小肖像底
  ctx.fillStyle = '#efe5d1';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  const scale = Math.max(2, Math.floor(Math.min(canvas.width, canvas.height) / 26));
  ctx.scale(scale, scale);
  const cx = Math.floor(canvas.width / scale / 2);
  const cy = Math.floor(canvas.height / scale - 4);
  drawPixelCharacter(ctx, cx, cy, persona, { state: 'idle', tick: 0 });
  ctx.restore();
}

export function createPixelHomeController(canvas, { onSelectPersona, onSelectZone } = {}) {
  const ctx = canvas.getContext('2d');
  canvas.width = W;
  canvas.height = H;

  let homeData = null;
  let timeOverride = 'auto';
  let rafId = null;
  let tick = 0;
  let hoveredEntity = null;
  const actors = new Map();

  const HOST_ORDER = ['dsh', 'qoder', 'claude', 'codex', 'antigravity'];

  function syncActors() {
    if (!homeData) return;
    let deskIdx = 0;
    let loungeIdx = 0;
    let sofaIdx = 0;

    for (const hostId of HOST_ORDER) {
      const persona = homeData.personas?.[hostId];
      const live = homeData.hostLive?.[hostId] || { state: 'resting' };
      if (!persona) continue;

      let actor = actors.get(hostId);
      const defSpot = SOFA_SPOTS[sofaIdx % SOFA_SPOTS.length];
      if (!actor) {
        actor = {
          hostId,
          x: defSpot.x,
          y: defSpot.y,
          tx: defSpot.x,
          ty: defSpot.y,
          facing: 1,
          wanderTimer: 60 + Math.floor(Math.random() * 140),
          bubble: '',
          bubbleUntil: 0,
        };
        actors.set(hostId, actor);
      }

      actor.persona = persona;
      actor.live = live;

      if (live.state === 'working') {
        const spot = DESK_SPOTS[deskIdx % DESK_SPOTS.length];
        deskIdx++;
        actor.tx = spot.x;
        actor.ty = spot.chairY;
        actor.mode = 'work';
        actor.bubble = live.activity || '正在敲代码…';
      } else if (live.state === 'lounge') {
        const spot = LOUNGE_SPOTS[loungeIdx % LOUNGE_SPOTS.length];
        loungeIdx++;
        actor.tx = spot.x;
        actor.ty = spot.y;
        actor.mode = 'lounge';
        actor.bubble = live.activity || '茶水间聊天中…';
      } else {
        const spot = SOFA_SPOTS[sofaIdx % SOFA_SPOTS.length];
        sofaIdx++;
        if (actor.mode === 'work' || actor.mode === 'lounge') {
          actor.tx = spot.x;
          actor.ty = spot.y;
        }
        actor.mode = live.state === 'online' || live.state === 'standby' ? 'idle' : 'sleep';
        if (actor.bubbleUntil < Date.now()) actor.bubble = '';
      }
    }
  }

  function updatePhysics() {
    for (const actor of actors.values()) {
      if (actor.mode === 'idle') {
        actor.wanderTimer--;
        if (actor.wanderTimer <= 0) {
          actor.wanderTimer = 140 + Math.floor(Math.random() * 200);
          // 在客厅与茶水间空地上慢悠悠溜达
          actor.tx = 40 + Math.floor(Math.random() * 230);
          actor.ty = 112 + Math.floor(Math.random() * 62);
        }
      }
      const dx = actor.tx - actor.x;
      const dy = actor.ty - actor.y;
      const dist = Math.hypot(dx, dy);
      if (dist > 1.2) {
        const spd = actor.mode === 'work' || actor.mode === 'lounge' ? 0.95 : 0.42;
        actor.x += (dx / dist) * Math.min(spd, dist);
        actor.y += (dy / dist) * Math.min(spd, dist);
        if (Math.abs(dx) > 0.2) actor.facing = dx >= 0 ? 1 : -1;
        actor.renderState = 'walk';
      } else {
        actor.x = actor.tx;
        actor.y = actor.ty;
        actor.renderState = actor.mode === 'work'
          ? 'work'
          : (actor.mode === 'lounge' ? 'lounge' : (actor.mode === 'sleep' ? 'sleep' : 'idle'));
      }
    }
  }

  function drawSpeechBubble(x, y, text) {
    if (!text) return;
    const clipped = text.length > 14 ? `${text.slice(0, 13)}…` : text;
    ctx.font = 'bold 6.5px "Microsoft YaHei UI", sans-serif';
    const tw = Math.min(92, Math.max(24, ctx.measureText(clipped).width + 8));
    const bx = Math.max(4, Math.min(W - tw - 4, Math.round(x - tw / 2)));
    const by = Math.max(4, Math.round(y - 34));
    px(ctx, bx - 1, by - 1, tw + 2, 13, '#4e3522');
    px(ctx, bx, by, tw, 11, '#fffaf0');
    px(ctx, Math.round(x) - 1, by + 11, 3, 2, '#fffaf0');
    ctx.fillStyle = '#3b2618';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(clipped, bx + tw / 2, by + 5.8);
  }

  function renderFrame() {
    tick++;
    updatePhysics();
    const phase = getTimePhase(timeOverride);
    ctx.imageSmoothingEnabled = false;

    // 1. 墙面（暖米色壁纸 + 木护墙板）
    px(ctx, 0, 0, W, 48, '#f0e2c8');
    px(ctx, 0, 0, W, 6, '#6e472b');
    px(ctx, 0, 38, W, 10, '#c79b6b');
    px(ctx, 0, 38, W, 2, '#8c5e3a');
    px(ctx, 0, 46, W, 2, '#5c3c24');

    // 2. 橡木拼接地板
    px(ctx, 0, 48, W, H - 48, '#d9ab76');
    for (let y = 48; y < H; y += 8) {
      px(ctx, 0, y, W, 1, '#bf8f5a');
      const alt = ((y / 8) % 2) * 16;
      for (let x = alt; x < W; x += 32) {
        px(ctx, x, y, 1, 8, '#c79863');
      }
    }

    // 3. 窗户、软木留言板、壁炉
    drawSkyWindow(ctx, 32, 11, phase, tick);
    drawSkyWindow(ctx, 254, 11, phase, tick);
    drawCorkboard(ctx, homeData?.bulletin || [], hoveredEntity?.type === 'zone' && hoveredEntity.id === 'bulletin', tick);
    drawFireplace(ctx, 198, 14, phase, tick);

    // 4. 午后/清晨斜阳窗光
    if (phase === 'morning' || phase === 'afternoon' || phase === 'sunset') {
      ctx.fillStyle = phase === 'sunset' ? 'rgba(255, 166, 87, 0.14)' : 'rgba(255, 245, 200, 0.14)';
      ctx.beginPath();
      ctx.moveTo(32, 48); ctx.lineTo(66, 48); ctx.lineTo(82, 86); ctx.lineTo(44, 86);
      ctx.closePath(); ctx.fill();
      ctx.beginPath();
      ctx.moveTo(254, 48); ctx.lineTo(288, 48); ctx.lineTo(304, 86); ctx.lineTo(266, 86);
      ctx.closePath(); ctx.fill();
    }

    // 5. 室内家具区
    drawSofaArea(ctx);
    drawTeaLounge(ctx, hoveredEntity?.type === 'zone' && hoveredEntity.id === 'lounge', tick);

    // 3 张书桌（检测哪张有人在干活）
    const workingCount = [...actors.values()].filter(a => a.mode === 'work').length;
    DESK_SPOTS.forEach((d, idx) => drawDesk(ctx, d.x, d.y, idx < workingCount, tick));

    // 6. 按 Y 轴深度排序绘制 5 位像素小人
    const sortedActors = [...actors.values()].sort((a, b) => a.y - b.y);
    for (const actor of sortedActors) {
      const isHov = hoveredEntity?.type === 'actor' && hoveredEntity.id === actor.hostId;
      drawPixelCharacter(ctx, actor.x, actor.y, actor.persona, {
        state: actor.renderState,
        facing: actor.facing,
        tick,
        hovered: isHov,
      });

      // 脚下迷你昵称铭牌
      const name = actor.persona?.nickname || actor.hostId;
      ctx.font = 'bold 6.5px "Microsoft YaHei UI", sans-serif';
      const nw = Math.max(18, ctx.measureText(name).width + 6);
      px(ctx, actor.x - nw / 2, actor.y + 3, nw, 9, 'rgba(42, 28, 18, 0.72)');
      ctx.fillStyle = '#fff5e0';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(name, actor.x, actor.y + 7.6);
    }

    // 7. 气泡（绘制在最顶层防遮挡）
    for (const actor of sortedActors) {
      if (actor.bubble) {
        drawSpeechBubble(actor.x, actor.y, actor.bubble);
      }
    }

    // 8. 昼夜整体氛围叠层 + 深夜暖灯
    if (phase === 'sunset') {
      px(ctx, 0, 0, W, H, 'rgba(180, 82, 32, 0.08)');
    } else if (phase === 'night') {
      px(ctx, 0, 0, W, H, 'rgba(18, 26, 56, 0.34)');
      // 壁炉暖光晕
      const grad = ctx.createRadialGradient(214, 42, 4, 214, 42, 56);
      grad.addColorStop(0, 'rgba(255, 168, 76, 0.35)');
      grad.addColorStop(1, 'rgba(255, 168, 76, 0)');
      ctx.fillStyle = grad;
      ctx.fillRect(150, 0, 128, 110);
    }

    // 9. 悬停角落提示条
    if (hoveredEntity) {
      const tip = hoveredEntity.type === 'actor'
        ? `${hoveredEntity.actor.persona.nickname} · ${hoveredEntity.actor.persona.title}（点击打开角色卡）`
        : HOTSPOTS[hoveredEntity.id]?.label || '';
      if (tip) {
        ctx.font = 'bold 7px "Microsoft YaHei UI", sans-serif';
        const tw = ctx.measureText(tip).width + 12;
        px(ctx, 6, H - 16, tw, 12, 'rgba(42, 28, 18, 0.85)');
        ctx.fillStyle = '#ffe9a8';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(tip, 12, H - 10);
      }
    }

    rafId = requestAnimationFrame(renderFrame);
  }

  function toLogicalCoords(evt) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((evt.clientX - rect.left) / rect.width) * W,
      y: ((evt.clientY - rect.top) / rect.height) * H,
    };
  }

  function hitTest(lx, ly) {
    // 优先检测小人（按 Y 逆序，前景优先）
    const rev = [...actors.values()].sort((a, b) => b.y - a.y);
    for (const actor of rev) {
      if (lx >= actor.x - 10 && lx <= actor.x + 10 && ly >= actor.y - 22 && ly <= actor.y + 10) {
        return { type: 'actor', id: actor.hostId, actor };
      }
    }
    for (const [id, b] of Object.entries(HOTSPOTS)) {
      if (lx >= b.x && lx <= b.x + b.w && ly >= b.y && ly <= b.y + b.h) {
        return { type: 'zone', id };
      }
    }
    return null;
  }

  const onMove = (e) => {
    const pt = toLogicalCoords(e);
    hoveredEntity = hitTest(pt.x, pt.y);
    canvas.style.cursor = hoveredEntity ? 'pointer' : 'default';
  };
  const onLeave = () => {
    hoveredEntity = null;
    canvas.style.cursor = 'default';
  };
  const onClick = (e) => {
    const pt = toLogicalCoords(e);
    const hit = hitTest(pt.x, pt.y);
    if (!hit) return;
    if (hit.type === 'actor') onSelectPersona?.(hit.id);
    else if (hit.type === 'zone') onSelectZone?.(hit.id);
  };

  canvas.addEventListener('mousemove', onMove);
  canvas.addEventListener('mouseleave', onLeave);
  canvas.addEventListener('click', onClick);

  return {
    start() {
      if (!rafId) rafId = requestAnimationFrame(renderFrame);
    },
    stop() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    },
    setData(data) {
      homeData = data;
      syncActors();
    },
    setTimePhase(phase) {
      timeOverride = phase || 'auto';
    },
    showBubble(hostId, text, durationMs = 4500) {
      const a = actors.get(hostId);
      if (a) {
        a.bubble = text;
        a.bubbleUntil = Date.now() + durationMs;
      }
    },
    destroy() {
      this.stop();
      canvas.removeEventListener('mousemove', onMove);
      canvas.removeEventListener('mouseleave', onLeave);
      canvas.removeEventListener('click', onClick);
    },
  };
}
