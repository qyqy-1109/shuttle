import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonical, hashLine, GENESIS_HASH } from '../src/canonical.js';

// P3 对外契约 3.8 黄金向量（docs/p3/structure.md）：冻结的逐字节锚点。
// 两套实现对照——库实现 vs 本文件内的独立重写，模拟第三方实现拿向量自检；
// 任何一方与常量不一致，说明规范化口径漂了，契约与实现已经对不上。

const INPUT = {
  id: 'golden-0001',
  seq: 1,
  prevHash: 'sha256:' + '0'.repeat(64),
  ts: 1794000000000,
  channel: 'demo',
  from: 'cli-a@local',
  act: 'status',
  requiresHuman: false,
  payload: { text: 'hello 世界', artifacts: [] },
  evidence: [],
};

const CANONICAL = '{"act":"status","channel":"demo","evidence":[],"from":"cli-a@local","id":"golden-0001","payload":{"artifacts":[],"text":"hello 世界"},"prevHash":"sha256:0000000000000000000000000000000000000000000000000000000000000000","requiresHuman":false,"seq":1,"ts":1794000000000}';

const HASH = 'sha256:859e3c079c0c355e16814ab8dc18f3f6e9f1cee00b5a13d8ab3bb5750efbd78e';

function inlineCanonical(value) {
  if (Array.isArray(value)) return value.map(inlineCanonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = inlineCanonical(value[k]);
    return out;
  }
  return value;
}

test('golden vector: library canonical string is byte-identical', () => {
  assert.equal(canonical(INPUT), CANONICAL);
});

test('golden vector: canonical string is 270 UTF-8 bytes', () => {
  assert.equal(Buffer.byteLength(canonical(INPUT), 'utf8'), 270);
});

test('golden vector: library hashLine matches frozen hash', () => {
  assert.equal(hashLine(INPUT), HASH);
});

test('golden vector: independent reimplementation agrees (third-party self-check simulation)', () => {
  const c = JSON.stringify(inlineCanonical(INPUT));
  const h = 'sha256:' + createHash('sha256').update(Buffer.from(c, 'utf8')).digest('hex');
  assert.equal(c, CANONICAL);
  assert.equal(h, HASH);
});

test('golden vector: genesis constant', () => {
  assert.equal(INPUT.prevHash, GENESIS_HASH);
  assert.equal(GENESIS_HASH, 'sha256:' + '0'.repeat(64));
});