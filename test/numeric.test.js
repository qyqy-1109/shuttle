// P3 契约 3.8「数字口径」的锚点测试：payload / evidence 内只允许安全整数。
// 为什么要有这条：JSON.stringify 是 JS 语义。Python 的 1.0 输出 "1.0"，Go 的浮点格式不同，
// -0 在 JS 里是 "0" 在别的语言里可能是 "-0"。同一个值在两种语言里规范化出不同字节，
// prevHash 就对不上——第三方拿黄金向量自检过了，真实消息里一个浮点照样断链。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateMessageShape, ValidationError } from '../src/message.js';
import { canonical } from '../src/canonical.js';

const base = (payload, evidence) => ({
  act: 'status',
  from: 'cli-a@local',
  payload,
  ...(evidence === undefined ? {} : { evidence }),
});

test('safe integers are accepted', () => {
  assert.doesNotThrow(() => validateMessageShape(base({ n: 0, big: 9007199254740991, neg: -42 })));
});

test('decimals are rejected', () => {
  assert.throws(() => validateMessageShape(base({ ratio: 0.1 })), ValidationError);
  assert.throws(() => validateMessageShape(base({ ratio: 1.5 })), /safe integers/);
});

test('negative zero is rejected', () => {
  assert.throws(() => validateMessageShape(base({ z: -0 })), /safe integers/);
});

test('integers beyond 2^53-1 are rejected', () => {
  assert.throws(() => validateMessageShape(base({ n: 9007199254740992 })), /safe integers/);
});

test('decimals as strings are the sanctioned alternative', () => {
  assert.doesNotThrow(() => validateMessageShape(base({ ratio: '0.1', note: 'decimal carried as text' })));
  // 字符串进规范化串就是普通字符，跨语言没有歧义
  assert.equal(canonical({ ratio: '0.1' }), '{"ratio":"0.1"}');
});

test('nested decimals are rejected with a path', () => {
  assert.throws(() => validateMessageShape(base({ list: [{ ok: 1 }, { bad: 2.5 }] })), /payload\.list\[1\]\.bad/);
});

test('decimals in evidence are rejected', () => {
  assert.throws(
    () => validateMessageShape(base({ text: 'x' }, [{ kind: 'measure', ref: 'r', value: 1.25 }])),
    /evidence\[0\]\.value/,
  );
});

test('NaN and Infinity are rejected', () => {
  assert.throws(() => validateMessageShape(base({ n: NaN })), /safe integers/);
  assert.throws(() => validateMessageShape(base({ n: Infinity })), /safe integers/);
});

test('claim messages still validate, leaseMs stays an integer', () => {
  assert.doesNotThrow(() => validateMessageShape({
    act: 'claim',
    from: 'cli-a@local',
    payload: { paths: ['src/'], leaseMs: 600000, intent: 'x' },
  }));
});
