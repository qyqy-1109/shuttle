import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normClaimPath,
  pathsOverlap,
  pruneExpiredClaims,
  findRoomClaimConflict,
} from '../src/index.js';

test('pathsOverlap: equal, directory prefix, Windows slash normalization, and boundary safety', () => {
  assert.equal(normClaimPath('./src/api/'), 'src/api');
  assert.equal(normClaimPath('.'), '');
  assert.equal(pathsOverlap('src/a.js', 'src/a.js'), true);
  assert.equal(pathsOverlap('src', 'src/a.js'), true);
  assert.equal(pathsOverlap('src\\a.js', 'src/a.js'), true);
  assert.equal(pathsOverlap('./src/', 'src'), true);
  assert.equal(pathsOverlap('*', 'docs/readme.md'), true);
  assert.equal(pathsOverlap('src/a.js', 'src/ab.js'), false);
  assert.equal(pathsOverlap('docs/x.md', 'src/a.js'), false);
});

test('pruneExpiredClaims and findRoomClaimConflict enforce non-overlapping leases across agents', () => {
  const now = 1_000_000;
  const claims = [
    { id: 'c1', agentId: 'dsh-backend', paths: ['src/api'], expiresAt: now + 5000 },
    { id: 'c2', agentId: 'old-worker', paths: ['src/ui'], expiresAt: now - 1 },
  ];

  const active = pruneExpiredClaims(claims, now);
  assert.equal(active.length, 1);
  assert.equal(active[0].id, 'c1');

  // 同一 Agent 自己的重叠路径不冲突
  assert.equal(findRoomClaimConflict(claims, { agentId: 'dsh-backend', paths: ['src/api/login.js'] }, now), null);
  // 过期锁不再阻拦新 Agent
  assert.equal(findRoomClaimConflict(claims, { agentId: 'qoder-fe', paths: ['src/ui/app.js'] }, now), null);
  // 其他活跃 Agent 触碰子路径立即命中冲突
  const conflict = findRoomClaimConflict(claims, { agentId: 'qoder-fe', paths: ['src/api/login.js'] }, now);
  assert.equal(conflict?.id, 'c1');
});
