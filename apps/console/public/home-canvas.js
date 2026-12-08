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
  { x: 238, y: 468, monX: 213, monY: 291, monW: 72, monH: 45 },
  { x: 406, y: 468, monX: 380, monY: 291, monW: 72, monH: 45 },
  { x: 576, y: 468, monX: 548, monY: 291, monW: 72, monH: 45 },
];

const LOUNGE_SPOTS = [
  { x: 996, y: 632 },
  { x: 1216, y: 632 },
  { x: 1062, y: 506 },
  { x: 1142, y: 506 },
  { x: 1222, y: 506 },
];

const SOFA_SPOTS = [
  { x: 238, y: 622 },
  { x: 326, y: 622 },
  { x: 416, y: 622 },
  { x: 546, y: 604 },
  { x: 672, y: 566 },
];

const HOTSPOTS = {
  bulletin: { x: 428, y: 82, w: 220, h: 142, label: '📌 墙上软木留言板 · 点击读写便利贴' },
  lounge: { x: 904, y: 274, w: 364, h: 424, label: '☕ 茶水间吧台 · 点击进来摸鱼开聊' },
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

  // 2px 边缘柔和去绿溢色（Despill），消除发丝/白裙边缘绿色残光
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 1; y < target - 1; y++) {
      for (let x = 1; x < target - 1; x++) {
        const idx = y * target + x;
        if (removed[idx]) continue;
        const nearRemoved = removed[idx - 1] || removed[idx + 1] || removed[idx - target] || removed[idx + target];
        if (!nearRemoved && pass === 0) continue;
        const i = idx * 4;
        const r = d[i], g = d[i + 1], b = d[i + 2];
        const maxRB = Math.max(r, b);
        const spill = g - maxRB;
        if (spill > 24 && nearRemoved) {
          d[i + 3] = Math.max(0, Math.round(255 * (1 - spill / 64)));
          d[i + 1] = maxRB;
        } else if (spill > 10 && nearRemoved) {
          d[i + 1] = Math.round((g + maxRB) / 2);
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
      const defSpot = SOFA_SPOTS[sofaIdx % SOFA_SPOTS.length];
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
          actor.wanderTimer = 150 + Math.floor(Math.random() * 220);
          // 在客厅木地板与茶水间过道慢悠悠溜达
          actor.tx = 190 + Math.floor(Math.random() * 680);
          actor.ty = 470 + Math.floor(Math.random() * 175);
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

  function drawLiveCorkboardNotes(notes, hovered) {
    const b = HOTSPOTS.bulletin;
    if (hovered) {
      ctx.save();
      ctx.strokeStyle = '#ffe066';
      ctx.lineWidth = 4;
      drawRoundedRect(ctx, b.x - 2, b.y - 2, b.w + 4, b.h + 4, 8);
      ctx.stroke();
      ctx.restore();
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

    // 2. 动态环境细节：工作电脑屏幕亮绿光、壁炉火光呼吸、茶水间咖啡机蒸汽
    const workingCount = [...actors.values()].filter(a => a.mode === 'work').length;
    DESK_SPOTS.forEach((d, idx) => {
      if (idx < workingCount) {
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

    // 茶水间悬停高亮
    if (hoveredEntity?.type === 'zone' && hoveredEntity.id === 'lounge') {
      const b = HOTSPOTS.lounge;
      ctx.save();
      ctx.strokeStyle = '#ffe066';
      ctx.lineWidth = 3.5;
      ctx.setLineDash([8, 6]);
      drawRoundedRect(ctx, b.x, b.y, b.w, b.h, 12);
      ctx.stroke();
      ctx.restore();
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

      // 脚底柔和椭圆影
      ctx.save();
      ctx.fillStyle = 'rgba(34, 20, 10, 0.28)';
      ctx.beginPath();
      ctx.ellipse(actor.x, actor.y + 4, 28, 10, 0, 0, Math.PI * 2);
      ctx.fill();

      // 悬停柔光圈
      if (isHov) {
        ctx.strokeStyle = '#ffdf6b';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.ellipse(actor.x, actor.y + 4, 34, 13, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();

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

    // 6. 昼夜光影氛围叠层 + 壁炉/台灯暖光
    const fireFlicker = 0.22 + 0.08 * Math.sin(tick * 0.2);
    if (phase === 'morning') {
      ctx.fillStyle = 'rgba(210, 238, 255, 0.07)';
      ctx.fillRect(0, 0, W, H);
    } else if (phase === 'sunset') {
      ctx.fillStyle = 'rgba(205, 92, 34, 0.14)';
      ctx.fillRect(0, 0, W, H);
    } else if (phase === 'night') {
      ctx.fillStyle = 'rgba(14, 22, 52, 0.42)';
      ctx.fillRect(0, 0, W, H);
      // 深夜壁炉暖橙光晕 + 3 盏书桌暖台灯
      const gFire = ctx.createRadialGradient(820, 275, 16, 820, 275, 210);
      gFire.addColorStop(0, `rgba(255, 165, 68, ${fireFlicker + 0.16})`);
      gFire.addColorStop(1, 'rgba(255, 165, 68, 0)');
      ctx.fillStyle = gFire;
      ctx.fillRect(600, 60, 440, 430);

      for (const d of DESK_SPOTS) {
        const gLamp = ctx.createRadialGradient(d.x + 56, d.y - 125, 8, d.x + 56, d.y - 125, 110);
        gLamp.addColorStop(0, 'rgba(255, 218, 128, 0.28)');
        gLamp.addColorStop(1, 'rgba(255, 218, 128, 0)');
        ctx.fillStyle = gLamp;
        ctx.fillRect(d.x - 60, d.y - 240, 230, 230);
      }
    } else {
      // 午后壁炉微光
      const gFire = ctx.createRadialGradient(820, 275, 10, 820, 275, 130);
      gFire.addColorStop(0, `rgba(255, 170, 75, ${fireFlicker * 0.55})`);
      gFire.addColorStop(1, 'rgba(255, 170, 75, 0)');
      ctx.fillStyle = gFire;
      ctx.fillRect(680, 140, 280, 270);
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
