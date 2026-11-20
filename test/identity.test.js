// 身份护栏的锚点测试：checkIdentity 打开时，没有卡片的 from 会被标 unknown-identity。
//
// 起因是 2026-11-20 的一次真实事件：通道上出现了一条 from=qoder-desktop@yu 的消息，
// 该侧声明不是它发的。文件总线没有身份防伪（limits §二），所以协议能做到的只有两件：
// ①把"我这一侧发过什么"说清楚；②让"没有任何卡片的人"在审计里显形。
// 冒用一张已存在的卡片抓不到——那需要签名。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRoot, send, validate, saveCard } from '../src/index.js';

const tmpRoot = () => ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-ident-')));

test('identity check off by default: unknown sender is not marked', () => {
  const root = tmpRoot();
  send(root, 'c', { from: 'ghost@t', act: 'status', payload: { text: 'hi' } });
  const r = validate(root, 'c');
  assert.equal(r.ok, true);
  assert.equal(r.marks.length, 0);
});

test('identity check on: sender without a card is marked unknown-identity', () => {
  const root = tmpRoot();
  saveCard(root, { id: 'a@t', name: 'A', host: 'cli' });
  send(root, 'c', { from: 'a@t', act: 'status', payload: { text: 'known' } });
  send(root, 'c', { from: 'ghost@t', act: 'status', payload: { text: 'unknown' } });
  const r = validate(root, 'c', { checkIdentity: true, identities: { 'a@t': { kind: 'agent' } } });
  assert.equal(r.ok, true);
  assert.equal(r.marks.length, 1);
  assert.equal(r.marks[0].seq, 2);
  assert.equal(r.marks[0].mark, 'unknown-identity');
  assert.deepEqual(r.marks[0].reasons, ['no-card']);
});

test('identity check on: a card that exists does NOT protect against impersonation (known limit)', () => {
  const root = tmpRoot();
  send(root, 'c', { from: 'cloned@t', act: 'status', payload: { text: 'I am not who you think' } });
  // 卡片里就有这个名字，于是审计认为它合法——这正是无签名总线的边界
  const r = validate(root, 'c', { checkIdentity: true, identities: { 'cloned@t': { kind: 'agent' } } });
  assert.equal(r.marks.length, 0);
});
