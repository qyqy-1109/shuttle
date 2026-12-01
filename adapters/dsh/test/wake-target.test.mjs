// 唤醒绑定守卫的测试（adapters/dsh/wake-target.mjs）。
// 场景取自 2026-12-01 的事故：shuttle 仓库的唤醒目标被绑到了另一个工作区的会话上。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workspaceOfSession, sameTree, decideBinding } from '../wake-target.mjs';

function fakeHome(workspaces) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-ws-'));
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true });
  const table = {};
  for (const [id, ws] of Object.entries(workspaces)) table[id] = ws;
  fs.writeFileSync(
    path.join(home, 'storages', 'workspace.json'),
    JSON.stringify({ unit: { name: 'workspace', version: 2 }, tables: { workspaces: table } }, null, 2),
    'utf8',
  );
  return home;
}

const REPO = path.join(os.tmpdir(), 'shuttle-repo');
const PACK = path.join(os.tmpdir(), 'yu-migration-pack-2026-11-29');

test('workspaceOfSession：按 DSH 注册表反查会话属于哪个工作区', () => {
  const home = fakeHome({
    a: { path: REPO, title: 'shuttle', sessionIds: ['session-in-1'] },
    b: { path: PACK, title: 'pack', sessionIds: ['session-out-1', 'session-out-2'] },
  });
  assert.equal(workspaceOfSession('session-in-1', { home }), REPO);
  assert.equal(workspaceOfSession('session-out-2', { home }), PACK);
  assert.equal(workspaceOfSession('session-unknown', { home }), null);
  assert.equal(workspaceOfSession('', { home }), null);
});

test('workspaceOfSession：注册表缺失或坏掉时返回 null（未知，不是"别的"）', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-ws-empty-'));
  assert.equal(workspaceOfSession('session-x', { home: empty }), null);
  fs.mkdirSync(path.join(empty, 'storages'), { recursive: true });
  fs.writeFileSync(path.join(empty, 'storages', 'workspace.json'), '{ 半截', 'utf8');
  assert.equal(workspaceOfSession('session-x', { home: empty }), null);
});

test('sameTree：同树放行，跨树不放行', () => {
  assert.equal(sameTree(REPO, REPO), true);
  assert.equal(sameTree(path.join(REPO, 'sub'), REPO), true);
  assert.equal(sameTree(REPO, path.join(REPO, 'sub')), true);
  assert.equal(sameTree(PACK, REPO), false);
  // 前缀但不同树（shuttle 与 shuttle-backup）不能被当成同一棵
  assert.equal(sameTree(REPO + '-backup-20261201', REPO), false);
  assert.equal(sameTree(REPO + path.sep, REPO), true);
  assert.equal(sameTree('', REPO), false);
  assert.equal(sameTree(undefined, REPO), false);
});

test('decideBinding：本工作区的会话照绑', () => {
  const home = fakeHome({ a: { path: REPO, sessionIds: ['session-in-1'] } });
  const v = decideBinding({ sessionId: 'session-in-1', repoRoot: REPO, home });
  assert.deepEqual(v, { bind: true, workspace: REPO, reason: 'in-workspace' });
});

test('decideBinding：跨工作区的会话拒绑——这就是 2026-12-01 那次事故的形状', () => {
  const home = fakeHome({
    a: { path: REPO, sessionIds: ['session-in-1'] },
    b: { path: PACK, sessionIds: ['session-76b748a3-e9c7-4e69-a60d-36ef9773e594'] },
  });
  const v = decideBinding({ sessionId: 'session-76b748a3-e9c7-4e69-a60d-36ef9773e594', repoRoot: REPO, home });
  assert.deepEqual(v, { bind: false, workspace: PACK, reason: 'foreign-workspace' });
});

test('decideBinding：显式越过（SHUTTLE_WAKE_TARGET_ALLOW_FOREIGN=1）才放行，并留下 foreign-allowed', () => {
  const home = fakeHome({ b: { path: PACK, sessionIds: ['session-out-1'] } });
  const v = decideBinding({ sessionId: 'session-out-1', repoRoot: REPO, home, allowForeign: true });
  assert.deepEqual(v, { bind: true, workspace: PACK, reason: 'foreign-allowed' });
});

test('decideBinding：归属未知时不拦（宁可漏拦一次，也别把唤醒关死）', () => {
  const home = fakeHome({ a: { path: REPO, sessionIds: ['session-in-1'] } });
  const v = decideBinding({ sessionId: 'session-not-registered-yet', repoRoot: REPO, home });
  assert.deepEqual(v, { bind: true, workspace: null, reason: 'workspace-unknown' });
});

test('decideBinding：没有 DSH_SESSION_ID 就什么都不做', () => {
  const v = decideBinding({ sessionId: undefined, repoRoot: REPO, home: os.tmpdir() });
  assert.deepEqual(v, { bind: false, workspace: null, reason: 'no-session' });
});
