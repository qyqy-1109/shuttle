import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonical, hashLine, GENESIS_HASH } from '../src/canonical.js';

test('canonical is key-order independent', () => {
  const a = { b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } };
  const b = { a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 };
  assert.equal(canonical(a), canonical(b));
  assert.equal(hashLine(a), hashLine(b));
});

test('hashLine format and genesis constant', () => {
  assert.match(hashLine({ x: 1 }), /^sha256:[0-9a-f]{64}$/);
  assert.equal(GENESIS_HASH, 'sha256:' + '0'.repeat(64));
});

test('canonical preserves values verbatim (unicode, newlines in strings)', () => {
  const msg = { text: '梭子带线过河\n"quoted" \\ 中文 🚀', n: 0, flag: false, nil: null };
  assert.deepEqual(JSON.parse(canonical(msg)), msg);
});