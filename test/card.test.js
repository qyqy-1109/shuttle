import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRoot, saveCard, loadCards, ValidationError, send, validate } from '../src/index.js';

function tmpRoot() {
  return ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-test-')));
}

test('card save/load roundtrip, kind defaults to agent', () => {
  const root = tmpRoot();
  const card = saveCard(root, { id: 'qoder-desktop@yu', name: 'yu', host: 'qoder', channels: ['loom-split'], capabilities: ['code'], workspaces: ['C:/yu'] });
  assert.equal(card.kind, 'agent');
  assert.equal(card.cardVersion, 1);
  const all = loadCards(root);
  assert.deepEqual(all['qoder-desktop@yu'], card);
});

test('human card enables valid approve in audit', () => {
  const root = tmpRoot();
  saveCard(root, { id: 'qyqy@human', name: 'qyqy', host: 'desktop', kind: 'human' });
  send(root, 'c', { from: 'qyqy@human', act: 'approve', payload: { text: 'approved' } });
  const r = validate(root, 'c', { identities: loadCards(root) });
  assert.equal(r.ok, true);
  assert.equal(r.marks.length, 0);
});

test('card id with path separator rejected', () => {
  const root = tmpRoot();
  assert.throws(() => saveCard(root, { id: 'a/b', name: 'x', host: 'h' }), ValidationError);
  assert.throws(() => saveCard(root, { id: '..\\evil', name: 'x', host: 'h' }), ValidationError);
});

test('unknown kind rejected', () => {
  const root = tmpRoot();
  assert.throws(() => saveCard(root, { id: 'a@t', name: 'x', host: 'h', kind: 'robot' }), ValidationError);
});

// ── 原子写（2026-11-24，config 重放要写卡片后补的）────────────────────
test('saveCard 原子写：写完不留临时文件，字节稳定、无 BOM、只用 LF', () => {
  const root = tmpRoot();
  saveCard(root, { id: 'atom@t', name: 'a', host: 'cli', channels: ['c'] });
  const files = fs.readdirSync(path.join(root, 'cards')).filter(f => f.startsWith('atom@t'));
  assert.deepEqual(files, ['atom@t.json'], '除正式文件外不该有残留');

  const b1 = fs.readFileSync(path.join(root, 'cards', 'atom@t.json'));
  assert.notEqual(b1[0], 0xef, '不许有 BOM');
  assert.equal(b1.includes(13), false, '只允许 LF');
  assert.ok(b1[b1.length - 1] === 10, '文件以 LF 结尾');

  saveCard(root, { id: 'atom@t', name: 'a', host: 'cli', channels: ['c'] });
  const b2 = fs.readFileSync(path.join(root, 'cards', 'atom@t.json'));
  assert.equal(Buffer.compare(b1, b2), 0, '同样的输入写两次，字节必须相同');
});

test('saveCard 会清掉上一次崩溃留下的临时文件（只清自己的前缀）', () => {
  const root = tmpRoot();
  const dir = path.join(root, 'cards');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'atom@t.json.tmp-999-1'), '{"半截', 'utf8');
  fs.writeFileSync(path.join(dir, 'other@t.json.tmp-999-2'), '别人的半截', 'utf8');
  saveCard(root, { id: 'atom@t', name: 'a', host: 'cli' });
  const left = fs.readdirSync(dir).sort();
  assert.deepEqual(left, ['atom@t.json', 'other@t.json.tmp-999-2'], '只清自己的，不动别人的');
});