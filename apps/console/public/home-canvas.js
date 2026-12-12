/**
 * Shuttle AI 像素小屋引擎 v2（独自在家 × 星露谷物语 HD 1280×720 + 5 大经典 AI 拟人像素立绘）
 * - 高清 1280×720 画布：场景底图 + 5 位透明抠图像素小人 + 昼夜光影 + 动态壁炉/咖啡蒸汽/屏幕亮灯
 * - 铭牌与气泡采用原生高清字体渲染，彻底告别低分糊字
 */

const W = 1280;
const H = 720;

const NOTE_PALETTE = {
  yellow: { bg: '#fbf0a8', fold: '#e0c65a', pin: '#c94336' },
  mint: { bg: '#c5f0d2', fold: '#88cf9e', pin: '#2e7d4f' },
  peach: { bg: '#fbd1be', fold: '#e09d80', pin: '#b84b2c' },
  sky: { bg: '#c6e6fa', fold: '#84bce0', pin: '#2b6cb0' },
  lavender: { bg: '#e3d3fb', fold: '#b89ce3', pin: '#6b46c1' },
};

// 精准对齐新日系暖木咖啡厅工作室（1280×720）家具坐标
const DESK_SPOTS = [
  { x: 238, y: 468, monX: 213, monY: 291, monW: 72, monH: 45, lampX: 196, lampY: 298 },
  { x: 406, y: 468, monX: 380, monY: 291, monW: 72, monH: 45, lampX: 364, lampY: 298 },
  { x: 576, y: 468, monX: 548, monY: 291, monW: 72, monH: 45, lampX: 528, lampY: 298 },
  // 第 4 / 5 位同时干活时自动分流到客厅移动办公位与吧台位，不再叠坐
  { x: 562, y: 618, monX: 0, monY: 0, monW: 0, monH: 0, lampX: 0, lampY: 0 },
  { x: 1018, y: 542, monX: 0, monY: 0, monW: 0, monH: 0, lampX: 0, lampY: 0 },
];

// 茶水间围坐点位（避开高脚凳顶部与右边界，确保名牌与气泡完整可见）
const LOUNGE_SPOTS = [
  { x: 928, y: 618 },
  { x: 1142, y: 618 },
  { x: 960, y: 528 },
  { x: 1068, y: 528 },
  { x: 842, y: 578 },
];

// 分散在小屋各处的自然休息点（y <= 630 保证底部名牌绝不被裁切，避开沙发坐垫与 3 个工位）
const REST_SPOTS = [
  { x: 556, y: 626 },  // 沙发旁绿地毯边
  { x: 742, y: 492 },  // 壁炉前烤火位
  { x: 1072, y: 530 }, // 咖啡吧台前空地
  { x: 936, y: 622 },  // 右下茶桌旁
  { x: 668, y: 598 },  // 客厅中央暖木地板
];

function humanizeLoungeActivity(raw) {
  const s = String(raw || '').trim();
  if (!s) return '在茶水间喝茶闲聊…';
  if (/恢复会话|上下文|context|session/i.test(s)) return '端着杯子凑过来了…';
  if (/入席|报到|join|sync/i.test(s)) return '刚进茶水间坐下…';
  if (/命令|工具|tool|exec|read/i.test(s)) return '正在翻记忆找梗…';
  return s;
}

const HOTSPOTS = {
  bulletin: { x: 432, y: 84, w: 218, h: 140, label: '📌 墙上软木留言板 · 点击读写便利贴' },
  lounge: { x: 924, y: 280, w: 338, h: 412, label: '☕ 茶水间吧台 · 点击进来摸鱼开聊' },
};

const SPRITE_CACHE = new Map(); // hostId -> { ready, canvas, listeners: Set }
let bgImage = null;
let bgReady = false;

function ensureBgImage() {
  if (bgImage) return bgImage;
  bgImage = new Image();
  bgImage.onload = () => { bgReady = true; };
  bgImage.src = '/assets/cottage-bg.jpg?v=4';
  return bgImage;
}

/**
 * 高精细绿幕（#00FF00）BFS 边缘抠图 + 平滑绿边去溢色 + 紧致裁切。
 * 保留柔和抗锯齿边缘，适配 2.5 头身日系赛璐璐 Q 版立绘（蔚蓝档案/明日方舟宿舍风）。
 */
function chromaKeyGreenToCanvas(img) {
  const sw = img.naturalWidth || img.width;
  const sh = img.naturalHeight || img.height;
  const target = 360;
  const off = document.createElement('canvas');
  off.width = target;
  off.height = target;
  const octx = off.getContext('2d', { willReadFrequently: true });
  octx.imageSmoothingEnabled = true;
  octx.imageSmoothingQuality = 'high';
  octx.drawImage(img, 0, 0, sw, sh, 0, 0, target, target);

  const imgData = octx.getImageData(0, 0, target, target);
  const d = imgData.data;
  const bgR = d[0];
  const bgG = d[1];
  const bgB = d[2];

  const isGreenBg = (i) => {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    const dist = Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB);
    if (dist < 130) return true;
    const maxRB = Math.max(r, b);
    if (g > 110 && (g - maxRB) > 48) return true;
    return false;
  };

  const visited = new Uint8Array(target * target);
  const removed = new Uint8Array(target * target);
  const queue = new Int32Array(target * target);
  let qh = 0;
  let qt = 0;

  const push = (x, y) => {
    const idx = y * target + x;
    if (visited[idx]) return;
    visited[idx] = 1;
    if (isGreenBg(idx * 4)) {
      queue[qt++] = idx;
    }
  };

  for (let x = 0; x < target; x++) {
    push(x, 0);
    push(x, target - 1);
  }
  for (let y = 0; y < target; y++) {
    push(0, y);
    push(target - 1, y);
  }

  while (qh < qt) {
    const idx = queue[qh++];
    removed[idx] = 1;
    d[idx * 4 + 3] = 0;
    const x = idx % target;
    const y = (idx - x) / target;
    if (x > 0) push(x - 1, y);
    if (x < target - 1) push(x + 1, y);
    if (y > 0) push(x, y - 1);
    if (y < target - 1) push(x, y + 1);
  }

  // 清除角色内部封闭绿幕空洞（如裙摆、发丝、翼/尾间残留绿斑）
  for (let idx = 0; idx < target * target; idx++) {
    if (removed[idx]) continue;
    const i = idx * 4;
    const r = d[i], g = d[i + 1], b = d[i + 2];
    const maxRB = Math.max(r, b);
    if (g > 130 && (g - maxRB) > 50 && g > r * 1.32 && g > b * 1.32) {
      removed[idx] = 1;
      d[i + 3] = 0;
    }
  }

  // 3 遍 8 邻域边缘柔和去绿溢色（Despill），消除白裙与深发边缘绿光/亮边
  for (let pass = 0; pass < 3; pass++) {
    for (let y = 1; y < target - 1; y++) {
      for (let x = 1; x < target - 1; x++) {
        const idx = y * target + x;
        if (removed[idx]) continue;
        const nearRemoved =
          removed[idx - 1] || removed[idx + 1] ||
          removed[idx - target] || removed[idx + target] ||
          removed[idx - target - 1] || removed[idx - target + 1] ||
          removed[idx + target - 1] || removed[idx + target + 1];
        if (!nearRemoved && pass === 0) continue;
        const i = idx * 4;
        const r = d[i], g = d[i + 1], b = d[i + 2];
        const maxRB = Math.max(r, b);
        const spill = g - maxRB;
        if (spill > 20 && nearRemoved) {
          d[i + 3] = Math.max(0, Math.round(d[i + 3] * Math.max(0, 1 - spill / 56)));
          d[i + 1] = maxRB;
        } else if (spill > 8 && nearRemoved) {
          d[i + 1] = Math.round((g + maxRB * 2) / 3);
        }
      }
    }
  }

  octx.putImageData(imgData, 0, 0);

  // 紧致裁切包围盒
  let minX = target, minY = target, maxX = 0, maxY = 0;
  for (let y = 0; y < target; y++) {
    for (let x = 0; x < target; x++) {
      if (d[(y * target + x) * 4 + 3] > 24) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX <= minX || maxY <= minY) return off;

  const cw = maxX - minX + 1;
  const ch = maxY - minY + 1;
  const trimmed = document.createElement('canvas');
  trimmed.width = cw;
  trimmed.height = ch;
  const tctx = trimmed.getContext('2d');
  tctx.imageSmoothingEnabled = true;
  tctx.imageSmoothingQuality = 'high';
  tctx.drawImage(off, minX, minY, cw, ch, 0, 0, cw, ch);
  return trimmed;
}

function getSpriteEntry(hostId, onReady = null) {
  const h = String(hostId || '').toLowerCase();
  let entry = SPRITE_CACHE.get(h);
  if (!entry) {
    entry = { ready: false, canvas: null, listeners: new Set() };
    SPRITE_CACHE.set(h, entry);
    const img = new Image();
    img.onload = () => {
      entry.canvas = chromaKeyGreenToCanvas(img);
      entry.ready = true;
      for (const fn of entry.listeners) {
        try { fn(entry.canvas); } catch { /* ignore */ }
      }
      entry.listeners.clear();
    };
    img.src = `/assets/sprite-${h}.jpg?v=4`;
  }
  if (onReady) {
    if (entry.ready) onReady(entry.canvas);
    else entry.listeners.add(onReady);
  }
  return entry;
}

function getTimePhase(override = 'auto') {
  if (override && override !== 'auto') return override;
  const hr = new Date().getHours();
  if (hr >= 6 && hr < 11) return 'morning';
  if (hr >= 11 && hr < 17) return 'afternoon';
  if (hr >= 17 && hr < 20) return 'sunset';
  return 'night';
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

export function drawPersonaPortrait(canvas, persona) {
  if (!canvas || !persona) return;
  const ctx = canvas.getContext('2d');
  const cw = canvas.width;
  const ch = canvas.height;
  const paint = (spr) => {
    ctx.clearRect(0, 0, cw, ch);
    // 暖木肖像底
    const grad = ctx.createLinearGradient(0, 0, 0, ch);
    grad.addColorStop(0, '#f7eedc');
    grad.addColorStop(1, '#e8d7bc');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, cw, ch);
    if (!spr) return;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const pad = Math.round(cw * 0.05);
    const availW = cw - pad * 2;
    const availH = ch - pad * 2;
    const scale = Math.min(availW / spr.width, availH / spr.height);
    const dw = Math.round(spr.width * scale);
    const dh = Math.round(spr.height * scale);
    const dx = Math.round((cw - dw) / 2);
    const dy = Math.round((ch - dh) / 2) + 2;
    ctx.drawImage(spr, 0, 0, spr.width, spr.height, dx, dy, dw, dh);
  };
  const entry = getSpriteEntry(persona.hostId, paint);
  if (entry.ready) paint(entry.canvas);
  else paint(null);
}

export function createPixelHomeController(canvas, { onSelectPersona, onSelectZone } = {}) {
  const ctx = canvas.getContext('2d');
  canvas.width = W;
  canvas.height = H;
  ensureBgImage();

  let homeData = null;
  let timeOverride = 'auto';
  let rafId = null;
  let tick = 0;
  let hoveredEntity = null;
  const actors = new Map();
  const HOST_ORDER = ['dsh', 'qoder', 'claude', 'codex', 'antigravity'];

  // 预加载 5 张拟人像素立绘
  for (const id of HOST_ORDER) getSpriteEntry(id);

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
      const defSpot = REST_SPOTS[sofaIdx % REST_SPOTS.length];
      if (!actor) {
        actor = {
          hostId,
          x: defSpot.x,
          y: defSpot.y,
          tx: defSpot.x,
          ty: defSpot.y,
          facing: 1,
          wanderTimer: 80 + Math.floor(Math.random() * 160),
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
        actor.ty = spot.y;
        actor.mode = 'work';
        actor.bubble = live.activity || '正在工位敲代码…';
      } else if (live.state === 'lounge') {
        const spot = LOUNGE_SPOTS[loungeIdx % LOUNGE_SPOTS.length];
        loungeIdx++;
        actor.tx = spot.x;
        actor.ty = spot.y;
        actor.mode = 'lounge';
        if (actor.bubbleUntil < Date.now()) {
          actor.bubble = humanizeLoungeActivity(live.activity);
        }
      } else {
        const spot = REST_SPOTS[sofaIdx % REST_SPOTS.length];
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

  function pickWanderTarget(self) {
    for (let attempt = 0; attempt < 14; attempt++) {
      const cx = 210 + Math.floor(Math.random() * 690);
      const cy = 472 + Math.floor(Math.random() * 150);
      // 避开沙发坐垫区域（x < 525 且 y > 515）
      if (cx < 525 && cy > 515) continue;
      let tooClose = false;
      for (const other of actors.values()) {
        if (other === self) continue;
        if (Math.hypot(cx - other.x, cy - other.y) < 118 || Math.hypot(cx - other.tx, cy - other.ty) < 118) {
          tooClose = true;
          break;
        }
      }
      if (!tooClose) return { x: cx, y: cy };
    }
    return { x: 640, y: 560 };
  }

  function updatePhysics() {
    for (const actor of actors.values()) {
      if (actor.mode === 'idle') {
        actor.wanderTimer--;
        if (actor.wanderTimer <= 0) {
          actor.wanderTimer = 170 + Math.floor(Math.random() * 220);
          const pt = pickWanderTarget(actor);
          actor.tx = pt.x;
          actor.ty = pt.y;
        }
      }
      const dx = actor.tx - actor.x;
      const dy = actor.ty - actor.y;
      const dist = Math.hypot(dx, dy);
      if (dist > 2.2) {
        const spd = actor.mode === 'work' || actor.mode === 'lounge' ? 3.2 : 1.35;
        actor.x += (dx / dist) * Math.min(spd, dist);
        actor.y += (dy / dist) * Math.min(spd, dist);
        if (Math.abs(dx) > 0.5) actor.facing = dx >= 0 ? 1 : -1;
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

  function drawZoneHighlight(b, r = 10) {
    ctx.save();
    ctx.fillStyle = 'rgba(255, 226, 148, 0.11)';
    drawRoundedRect(ctx, b.x, b.y, b.w, b.h, r);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 232, 160, 0.82)';
    ctx.lineWidth = 2.2;
    ctx.shadowColor = 'rgba(255, 198, 92, 0.55)';
    ctx.shadowBlur = 14;
    drawRoundedRect(ctx, b.x, b.y, b.w, b.h, r);
    ctx.stroke();
    ctx.restore();
  }

  function drawLiveClock() {
    const cx = 808;
    const cy = 178;
    const r = 21;
    const now = new Date();
    const hr = (now.getHours() % 12) + now.getMinutes() / 60;
    const min = now.getMinutes() + now.getSeconds() / 60;
    ctx.save();
    // 盖住底图静态 10:08 指针，画柔和表盘
    ctx.fillStyle = '#f6ebd6';
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    // 12/3/6/9 刻度
    ctx.strokeStyle = '#7a5234';
    ctx.lineWidth = 1.4;
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2 - Math.PI / 2;
      const inner = i % 3 === 0 ? r - 5 : r - 3;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * inner, cy + Math.sin(a) * inner);
      ctx.lineTo(cx + Math.cos(a) * (r - 1), cy + Math.sin(a) * (r - 1));
      ctx.stroke();
    }
    // 时针
    const hAng = (hr / 12) * Math.PI * 2 - Math.PI / 2;
    ctx.strokeStyle = '#3b2414';
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(hAng) * 10, cy + Math.sin(hAng) * 10);
    ctx.stroke();
    // 分针
    const mAng = (min / 60) * Math.PI * 2 - Math.PI / 2;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(mAng) * 14.5, cy + Math.sin(mAng) * 14.5);
    ctx.stroke();
    // 表芯
    ctx.fillStyle = '#6e4226';
    ctx.beginPath();
    ctx.arc(cx, cy, 2.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawWindowAtmosphere(phase) {
    if (phase !== 'night' && phase !== 'sunset' && phase !== 'morning') return;
    const panes = [
      { x: 202, y: 94, w: 132, h: 134 },
      { x: 1008, y: 94, w: 128, h: 134 },
    ];
    ctx.save();
    for (const p of panes) {
      if (phase === 'night') {
        const g = ctx.createLinearGradient(p.x, p.y, p.x, p.y + p.h);
        g.addColorStop(0, 'rgba(13, 21, 52, 0.88)');
        g.addColorStop(1, 'rgba(28, 42, 86, 0.78)');
        ctx.fillStyle = g;
        ctx.fillRect(p.x, p.y, p.w, p.h);
        // 窗格木框重新勾勒，避免被夜色糊掉
        ctx.strokeStyle = 'rgba(116, 78, 44, 0.85)';
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.moveTo(p.x + p.w / 2, p.y);
        ctx.lineTo(p.x + p.w / 2, p.y + p.h);
        ctx.moveTo(p.x, p.y + p.h * 0.46);
        ctx.lineTo(p.x + p.w, p.y + p.h * 0.46);
        ctx.stroke();
        // 窗外微闪星点
        const stars = [[0.22, 0.22], [0.76, 0.18], [0.34, 0.68], [0.72, 0.62]];
        stars.forEach(([sx, sy], idx) => {
          const tw = 0.45 + 0.5 * Math.sin(tick * 0.05 + idx * 1.9);
          ctx.fillStyle = `rgba(255, 246, 204, ${tw})`;
          ctx.beginPath();
          ctx.arc(p.x + p.w * sx, p.y + p.h * sy, 1.8, 0, Math.PI * 2);
          ctx.fill();
        });
      } else if (phase === 'sunset') {
        const g = ctx.createLinearGradient(p.x, p.y, p.x, p.y + p.h);
        g.addColorStop(0, 'rgba(235, 118, 52, 0.32)');
        g.addColorStop(1, 'rgba(255, 178, 92, 0.16)');
        ctx.fillStyle = g;
        ctx.fillRect(p.x, p.y, p.w, p.h);
      } else if (phase === 'morning') {
        const g = ctx.createLinearGradient(p.x, p.y, p.x, p.y + p.h);
        g.addColorStop(0, 'rgba(195, 234, 255, 0.24)');
        g.addColorStop(1, 'rgba(255, 250, 226, 0.08)');
        ctx.fillStyle = g;
        ctx.fillRect(p.x, p.y, p.w, p.h);
      }
    }
    ctx.restore();
  }

  function drawLiveCorkboardNotes(notes, hovered) {
    const b = HOTSPOTS.bulletin;
    // 先铺一层干净的暖软木内底，盖掉底图里画死的假便利贴，只呈现真实便利贴
    ctx.save();
    const corkGrad = ctx.createLinearGradient(b.x + 8, b.y + 8, b.x + 8, b.y + b.h - 8);
    corkGrad.addColorStop(0, '#c89762');
    corkGrad.addColorStop(1, '#b8834d');
    ctx.fillStyle = corkGrad;
    drawRoundedRect(ctx, b.x + 8, b.y + 8, b.w - 16, b.h - 16, 4);
    ctx.fill();
    ctx.strokeStyle = 'rgba(72, 42, 18, 0.28)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.restore();

    if (hovered) {
      drawZoneHighlight(b, 8);
    }
    const show = (notes || []).slice(0, 8);
    show.forEach((n, idx) => {
      const col = idx % 4;
      const row = Math.floor(idx / 4);
      const nx = b.x + 18 + col * 51;
      const ny = b.y + 18 + row * 56;
      const pal = NOTE_PALETTE[n.color] || NOTE_PALETTE.yellow;
      const wiggle = idx === 0 && (Date.now() - (n.createdAt || 0) < 30_000) ? Math.sin(tick * 0.25) * 1.5 : 0;

      ctx.save();
      ctx.translate(nx + 20, ny + 20);
      ctx.rotate(((idx % 3) - 1) * 0.04 + wiggle * 0.02);
      ctx.fillStyle = 'rgba(42, 24, 10, 0.22)';
      ctx.fillRect(-19, -17, 42, 42);
      ctx.fillStyle = pal.bg;
      ctx.fillRect(-21, -20, 42, 42);
      ctx.fillStyle = pal.fold;
      ctx.fillRect(11, 12, 10, 10);
      // 红色/彩色图钉
      ctx.fillStyle = pal.pin;
      ctx.beginPath();
      ctx.arc(0, -16, 3.5, 0, Math.PI * 2);
      ctx.fill();
      // 便利贴缩略文字
      ctx.fillStyle = 'rgba(65, 42, 22, 0.65)';
      ctx.font = '600 9px "Microsoft YaHei UI", sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      const line1 = String(n.text || '').slice(0, 4);
      const line2 = String(n.text || '').slice(4, 8);
      ctx.fillText(line1, -17, -9);
      if (line2) ctx.fillText(line2, -17, 3);
      ctx.restore();
    });
  }

  function drawSpeechBubble(x, y, text) {
    if (!text) return;
    const clipped = text.length > 16 ? `${text.slice(0, 15)}…` : text;
    ctx.save();
    ctx.font = '600 13px "Microsoft YaHei UI", "PingFang SC", sans-serif';
    const tw = Math.min(240, Math.max(66, ctx.measureText(clipped).width + 22));
    const bh = 28;
    const bx = Math.max(12, Math.min(W - tw - 12, Math.round(x - tw / 2)));
    const by = Math.max(12, Math.round(y - 154));

    ctx.fillStyle = 'rgba(46, 28, 14, 0.22)';
    drawRoundedRect(ctx, bx + 2, by + 3, tw, bh, 10);
    ctx.fill();

    ctx.fillStyle = '#fffbf2';
    ctx.strokeStyle = '#6e472b';
    ctx.lineWidth = 2;
    drawRoundedRect(ctx, bx, by, tw, bh, 10);
    ctx.fill();
    ctx.stroke();

    // 小三角尾巴
    const tx = Math.max(bx + 14, Math.min(bx + tw - 14, Math.round(x)));
    ctx.beginPath();
    ctx.moveTo(tx - 6, by + bh - 1);
    ctx.lineTo(tx + 6, by + bh - 1);
    ctx.lineTo(tx, by + bh + 7);
    ctx.closePath();
    ctx.fillStyle = '#fffbf2';
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#332012';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(clipped, bx + tw / 2, by + bh / 2 + 0.5);
    ctx.restore();
  }

  function renderFrame() {
    tick++;
    updatePhysics();
    const phase = getTimePhase(timeOverride);

    // 1. 高清星露谷像素小屋底图
    if (bgReady && bgImage) {
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(bgImage, 0, 0, W, H);
    } else {
      ctx.fillStyle = '#d9ab76';
      ctx.fillRect(0, 0, W, H);
    }

    // 1.5 实时挂钟 + 窗外天色（深夜压住日光、换星空窗景）
    drawLiveClock();
    drawWindowAtmosphere(phase);

    // 2. 动态环境细节：工作电脑屏幕亮绿光、壁炉火光呼吸、茶水间咖啡机蒸汽
    const workingCount = [...actors.values()].filter(a => a.mode === 'work').length;
    DESK_SPOTS.forEach((d, idx) => {
      if (idx < workingCount && d.monW > 0) {
        const pulse = 0.55 + 0.25 * Math.sin(tick * 0.12 + idx);
        ctx.fillStyle = `rgba(110, 238, 165, ${pulse})`;
        ctx.fillRect(d.monX, d.monY, d.monW, d.monH);
      }
    });

    // 咖啡机与茶壶上升热气
    ctx.save();
    for (let i = 0; i < 3; i++) {
      const p = ((tick * 0.6 + i * 16) % 48) / 48;
      const alpha = (1 - p) * 0.55;
      ctx.fillStyle = `rgba(255, 250, 240, ${alpha})`;
      ctx.beginPath();
      ctx.arc(1204 + Math.sin(p * 6 + i) * 3, 286 - p * 34, 3.2, 0, Math.PI * 2);
      ctx.arc(1042 + Math.cos(p * 6 + i) * 3, 352 - p * 30, 3.0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // 茶水间悬停柔光高亮
    if (hoveredEntity?.type === 'zone' && hoveredEntity.id === 'lounge') {
      drawZoneHighlight(HOTSPOTS.lounge, 14);
    }

    // 3. 墙上软木留言板实时便利贴
    drawLiveCorkboardNotes(homeData?.bulletin || [], hoveredEntity?.type === 'zone' && hoveredEntity.id === 'bulletin');

    // 4. 按 Y 轴深度绘制 5 位拟人像素小人（透明抠图 + 动画）
    const sortedActors = [...actors.values()].sort((a, b) => a.y - b.y);
    for (const actor of sortedActors) {
      const entry = getSpriteEntry(actor.hostId);
      const isHov = hoveredEntity?.type === 'actor' && hoveredEntity.id === actor.hostId;
      const bob = actor.renderState === 'walk'
        ? Math.abs(Math.sin(tick * 0.22)) * -7
        : (actor.renderState === 'work' ? Math.sin(tick * 0.3) * -2.5 : Math.sin(tick * 0.06 + actor.x) * -2);
      const tilt = actor.renderState === 'walk' ? Math.sin(tick * 0.22) * 0.06 : 0;

      // 双层羽化接地接触影（随弹跳微缩，消除“飘在空中”的贴纸感）
      ctx.save();
      const shadowScale = Math.max(0.78, 1 + bob * 0.025);
      const sx = 32 * shadowScale;
      const sy = 11 * shadowScale;
      ctx.translate(actor.x, actor.y + 3);
      ctx.scale(1, sy / sx);
      const gSh = ctx.createRadialGradient(0, 0, 2, 0, 0, sx);
      gSh.addColorStop(0, 'rgba(34, 18, 6, 0.46)');
      gSh.addColorStop(0.55, 'rgba(34, 18, 6, 0.22)');
      gSh.addColorStop(1, 'rgba(34, 18, 6, 0)');
      ctx.fillStyle = gSh;
      ctx.beginPath();
      ctx.arc(0, 0, sx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // 悬停柔光圈
      if (isHov) {
        ctx.save();
        ctx.strokeStyle = 'rgba(255, 228, 130, 0.9)';
        ctx.lineWidth = 2.6;
        ctx.shadowColor = 'rgba(255, 200, 90, 0.6)';
        ctx.shadowBlur = 10;
        ctx.beginPath();
        ctx.ellipse(actor.x, actor.y + 3, 35, 13, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      // 绘制高清平滑日系 Q 版立绘小人（蔚蓝档案/明日方舟宿舍风）
      if (entry.ready && entry.canvas) {
        const spr = entry.canvas;
        const targetH = 128;
        const scale = targetH / spr.height;
        const dw = Math.round(spr.width * scale);
        const dh = Math.round(spr.height * scale);
        ctx.save();
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.translate(Math.round(actor.x), Math.round(actor.y + 4 + bob));
        if (tilt) ctx.rotate(tilt);
        if (actor.facing < 0) ctx.scale(-1, 1);
        ctx.drawImage(spr, 0, 0, spr.width, spr.height, -dw / 2, -dh, dw, dh);
        ctx.restore();
      }

      // 睡觉 Zzz 动画
      if (actor.renderState === 'sleep') {
        const zf = Math.floor(tick / 24) % 3;
        ctx.save();
        ctx.font = '700 14px "Inter", sans-serif';
        ctx.fillStyle = '#fff5d6';
        ctx.strokeStyle = '#5c3c24';
        ctx.lineWidth = 3;
        const zTxt = zf === 0 ? 'z' : (zf === 1 ? 'zZ' : 'zZz');
        ctx.strokeText(zTxt, actor.x + 32, actor.y - 108 - zf * 4);
        ctx.fillText(zTxt, actor.x + 32, actor.y - 108 - zf * 4);
        ctx.restore();
      }

      // 脚下高清锐利中文铭牌（绝不糊字！）
      const name = actor.persona?.nickname || actor.hostId;
      ctx.save();
      ctx.font = '600 13.5px "Microsoft YaHei UI", "PingFang SC", sans-serif';
      const nw = Math.max(54, ctx.measureText(name).width + 18);
      const nh = 23;
      const nx = Math.round(actor.x - nw / 2);
      const ny = Math.round(actor.y + 10);
      ctx.fillStyle = isHov ? 'rgba(184, 83, 53, 0.94)' : 'rgba(38, 24, 14, 0.84)';
      ctx.strokeStyle = isHov ? '#ffe27a' : 'rgba(255, 232, 195, 0.45)';
      ctx.lineWidth = 1.5;
      drawRoundedRect(ctx, nx, ny, nw, nh, 999);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#fff8ec';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(name, actor.x, ny + nh / 2 + 0.5);
      ctx.restore();
    }

    // 5. 气泡（顶层高清渲染）
    for (const actor of sortedActors) {
      if (actor.bubble) {
        drawSpeechBubble(actor.x, actor.y, actor.bubble);
      }
    }

    // 6. 昼夜光影氛围叠层 + 精准对位的壁炉/台灯/吧台暖光
    const fireFlicker = 0.24 + 0.08 * Math.sin(tick * 0.18);
    if (phase === 'morning') {
      ctx.fillStyle = 'rgba(210, 238, 255, 0.06)';
      ctx.fillRect(0, 0, W, H);
    } else if (phase === 'sunset') {
      ctx.fillStyle = 'rgba(212, 96, 36, 0.13)';
      ctx.fillRect(0, 0, W, H);
      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      const gFire = ctx.createRadialGradient(806, 316, 12, 806, 316, 175);
      gFire.addColorStop(0, `rgba(255, 165, 72, ${fireFlicker * 0.7})`);
      gFire.addColorStop(1, 'rgba(255, 165, 72, 0)');
      ctx.fillStyle = gFire;
      ctx.fillRect(620, 140, 380, 360);
      ctx.restore();
    } else if (phase === 'night') {
      ctx.fillStyle = 'rgba(12, 20, 48, 0.48)';
      ctx.fillRect(0, 0, W, H);
      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      // 深夜壁炉暖橙火光（精准对位壁炉膛 806, 316）
      const gFire = ctx.createRadialGradient(806, 316, 14, 806, 316, 250);
      gFire.addColorStop(0, `rgba(255, 168, 72, ${fireFlicker + 0.28})`);
      gFire.addColorStop(0.5, `rgba(255, 132, 48, ${fireFlicker * 0.6})`);
      gFire.addColorStop(1, 'rgba(255, 120, 40, 0)');
      ctx.fillStyle = gFire;
      ctx.fillRect(550, 60, 520, 510);

      // 3 盏书桌暖台灯（精准对位桌面左侧灯罩）
      for (const d of DESK_SPOTS) {
        if (!d.lampX) continue;
        const gLamp = ctx.createRadialGradient(d.lampX, d.lampY, 6, d.lampX, d.lampY, 125);
        gLamp.addColorStop(0, 'rgba(255, 224, 132, 0.42)');
        gLamp.addColorStop(0.55, 'rgba(255, 196, 98, 0.16)');
        gLamp.addColorStop(1, 'rgba(255, 196, 98, 0)');
        ctx.fillStyle = gLamp;
        ctx.fillRect(d.lampX - 130, d.lampY - 130, 260, 260);
      }

      // 吧台暖黄氛围光
      const gBar = ctx.createRadialGradient(1120, 395, 10, 1120, 395, 190);
      gBar.addColorStop(0, 'rgba(255, 206, 120, 0.26)');
      gBar.addColorStop(1, 'rgba(255, 206, 120, 0)');
      ctx.fillStyle = gBar;
      ctx.fillRect(920, 200, 360, 390);
      ctx.restore();
    } else {
      // 午后壁炉微光
      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      const gFire = ctx.createRadialGradient(806, 316, 10, 806, 316, 145);
      gFire.addColorStop(0, `rgba(255, 170, 75, ${fireFlicker * 0.55})`);
      gFire.addColorStop(1, 'rgba(255, 170, 75, 0)');
      ctx.fillStyle = gFire;
      ctx.fillRect(660, 170, 300, 290);
      ctx.restore();
    }

    // 7. 左下角高清悬停提示条
    if (hoveredEntity) {
      const tip = hoveredEntity.type === 'actor'
        ? `${hoveredEntity.actor.persona.nickname} · ${hoveredEntity.actor.persona.title}（点击打开角色卡）`
        : HOTSPOTS[hoveredEntity.id]?.label || '';
      if (tip) {
        ctx.save();
        ctx.font = '600 14px "Microsoft YaHei UI", "PingFang SC", sans-serif';
        const tw = ctx.measureText(tip).width + 24;
        ctx.fillStyle = 'rgba(34, 22, 13, 0.88)';
        ctx.strokeStyle = 'rgba(255, 226, 140, 0.65)';
        ctx.lineWidth = 1.5;
        drawRoundedRect(ctx, 16, H - 46, tw, 30, 10);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#ffe9a8';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(tip, 28, H - 30.5);
        ctx.restore();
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
    const rev = [...actors.values()].sort((a, b) => b.y - a.y);
    for (const actor of rev) {
      if (lx >= actor.x - 46 && lx <= actor.x + 46 && ly >= actor.y - 128 && ly <= actor.y + 34) {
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
