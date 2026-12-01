// bus/adapters/<id>.json 派生状态（契约 decision seq 11 批准）：
// 形状、原子写、lastWake 保留、⑧ host 与身份卡一致（写前校验）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRoot, saveCard } from '../../../src/index.js';
import { writeAdapterState, fingerprint } from '../adapter-state.mjs';

const tmpRoot = () => ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-adapter-')));

test('fingerprint：sha256 前 12 位、稳定、不含原文', () => {
  const f = fingerprint('session-abcdef123456');
  assert.match(f, /^[0-9a-f]{12}$/);
  assert.equal(f, fingerprint('session-abcdef123456'));
  assert.notEqual(f, fingerprint('session-other'));
  assert.equal(fingerprint(''), null);
});

test('形状 + 只写自己的文件 + lastWake 保留', () => {
  const root = tmpRoot();
  const base = { host: 'qoder', workspace: 'C:/w', boundChannel: 'ch', sessionId: 'sess-xyz' };
  const a = writeAdapterState(root, 'qoder-x@t', base);
  assert.equal(a.host, 'qoder');
  assert.equal(a.workspace, 'C:/w');
  assert.equal(a.boundChannel, 'ch');
  assert.equal(a.lastWake, null);
  assert.match(a.sessionFingerprint, /^[0-9a-f]{12}$/);
  assert.equal(a.fingerprintAlgo, 'sha256:12');

  const b = writeAdapterState(root, 'qoder-x@t', { ...base, lastWake: { seq: 7, trigger: 'event', latencyMs: 5, at: 1 } });
  assert.equal(b.lastWake.seq, 7);

  const c = writeAdapterState(root, 'qoder-x@t', base); // 不传 lastWake -> 保留
  assert.equal(c.lastWake.seq, 7);

  assert.deepEqual(fs.readdirSync(path.join(root, 'adapters')), ['qoder-x@t.json']);
});

test('⑧ host 与身份卡不一致 -> 拒绝写；一致则通过', () => {
  const root = tmpRoot();
  saveCard(root, { id: 'qoder-x@t', name: 'x', host: 'qoder', kind: 'agent', channels: ['ch'] });
  assert.throws(
    () => writeAdapterState(root, 'qoder-x@t', { host: 'dsh', workspace: 'C:/w', boundChannel: 'ch' }),
    /host mismatch/,
  );
  const ok = writeAdapterState(root, 'qoder-x@t', { host: 'qoder', workspace: 'C:/w', boundChannel: 'ch' });
  assert.equal(ok.host, 'qoder');
});

test('原子写：不留 .tmp- 文件，内容是合法 JSON', () => {
  const root = tmpRoot();
  writeAdapterState(root, 'a@t', { host: 'qoder', workspace: 'C:/w', boundChannel: 'ch' });
  const files = fs.readdirSync(path.join(root, 'adapters'));
  assert.ok(files.every((f) => !f.includes('.tmp-')));
  const parsed = JSON.parse(fs.readFileSync(path.join(root, 'adapters', 'a@t.json'), 'utf8'));
  assert.equal(parsed.boundChannel, 'ch');
});

test('目录可整删：删掉后重建得到等价内容', () => {
  const root = tmpRoot();
  const st = { host: 'qoder', workspace: 'C:/w', boundChannel: 'ch', sessionId: 's', lastWake: { seq: 3, trigger: 'event', latencyMs: 9, at: 2 } };
  const first = writeAdapterState(root, 'b@t', st);
  fs.rmSync(path.join(root, 'adapters'), { recursive: true, force: true });
  const second = writeAdapterState(root, 'b@t', st);
  const { updatedAt: u1, ...r1 } = first;
  const { updatedAt: u2, ...r2 } = second;
  assert.deepEqual(r1, r2);
});
