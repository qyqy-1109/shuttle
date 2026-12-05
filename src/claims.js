export function normClaimPath(p) {
  const s = String(p ?? '').trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (s === '.' || s === '*') return '';
  return s;
}

export function pathsOverlap(a, b) {
  const x = normClaimPath(a);
  const y = normClaimPath(b);
  // 空串代表仓库根（'.' 或 '*'），与任意路径重叠
  if (x === '' || y === '') return true;
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/');
}

export function pruneExpiredClaims(claims, now = Date.now()) {
  if (!Array.isArray(claims)) return [];
  return claims.filter(c => c && typeof c.expiresAt === 'number' && c.expiresAt > now);
}

export function findRoomClaimConflict(claims, { agentId, paths }, now = Date.now()) {
  const active = pruneExpiredClaims(claims, now);
  for (const c of active) {
    if (c.agentId === agentId) continue;
    if (paths.some(p => (c.paths || []).some(q => pathsOverlap(p, q)))) {
      return c;
    }
  }
  return null;
}
