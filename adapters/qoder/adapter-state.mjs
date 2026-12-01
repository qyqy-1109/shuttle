// 宿主适配器的派生状态文件：bus/adapters/<id>.json（2026-12-01 契约，decision seq 11 批准 / seq 13）。
//
// 定位与 claims/ 同级：派生、可整目录删、丢了能重建、**不进哈希链、不进 cards/**。
// 每个宿主只写自己的 <id>.json——不碰别人的文件，「A 冒充 B」在文件层面就不成立；
// ⑧「host 与身份卡一致」在这里是第一道防线（写前校验），console 侧校验是第二道。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { canonical } from '../../src/canonical.js';

export function fingerprint(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 12);
}

/**
 * @param {string} root       共享根（绝对路径 / <repo>/bus）
 * @param {string} selfId     本宿主身份（文件名的 id）
 * @param {{host:string, workspace:string, boundChannel:string|null, sessionId?:string, lastWake?:{seq:number,trigger:string,latencyMs:number,at:number}}} state
 */
export function writeAdapterState(root, selfId, state) {
  if (typeof selfId !== 'string' || !selfId || /[\\/]/.test(selfId)) {
    throw new Error('selfId required, no path separators');
  }
  if (!state || typeof state !== 'object') throw new Error('state required');
  if (typeof state.host !== 'string' || !state.host) throw new Error('state.host required');

  // ⑧ 写前校验：有身份卡且 host 不一致 → 拒绝写（不改别人的声明，也不造不一致的派生）。
  const cardFile = path.join(root, 'cards', selfId + '.json');
  try {
    const card = JSON.parse(fs.readFileSync(cardFile, 'utf8'));
    if (typeof card.host === 'string' && card.host !== state.host) {
      throw new Error(`host mismatch: card.host=${card.host} but state.host=${state.host}`);
    }
  } catch (e) {
    if (e && e.code !== 'ENOENT') throw e; // 无卡不拦（新宿主还没建卡时也要能写）；其它读错误上抛
  }

  const dir = path.join(root, 'adapters');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, selfId + '.json');

  // 保留上一次 lastWake（本次没有新唤醒时不清空）
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 无/半截都当无 */ }

  const next = {
    host: state.host,
    workspace: String(state.workspace || ''),
    boundChannel: state.boundChannel ?? null,
    lastWake: state.lastWake ?? (prev && prev.lastWake) ?? null,
    sessionFingerprint: fingerprint(state.sessionId) ?? (prev && prev.sessionFingerprint) ?? null,
    fingerprintAlgo: 'sha256:12',
    updatedAt: Date.now(),
  };

  // 原子写：同目录 tmp → rename（读端只会读到旧值或新值，不会读到半截）。
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, canonical(next) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 清理失败不掩盖真错误 */ }
    throw e;
  }
  return next;
}
