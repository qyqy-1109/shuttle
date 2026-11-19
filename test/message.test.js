import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateMessageShape, ValidationError } from '../src/message.js';

const base = { from: 'a@test', payload: { text: 'x', artifacts: [] } };

test('act missing or unknown rejected', () => {
  assert.throws(() => validateMessageShape({ ...base }), ValidationError);
  assert.throws(() => validateMessageShape({ ...base, act: 'chat' }), ValidationError);
});

test('from and payload required', () => {
  assert.throws(() => validateMessageShape({ act: 'status', payload: {} }), ValidationError);
  assert.throws(() => validateMessageShape({ act: 'status', from: 'a' }), ValidationError);
});

test('correction requires re', () => {
  assert.throws(() => validateMessageShape({ ...base, act: 'status', op: 'correction' }), ValidationError);
  assert.doesNotThrow(() => validateMessageShape({ ...base, act: 'status', op: 'correction', re: 'orig-id' }));
});

test('release only for claim with re', () => {
  assert.throws(() => validateMessageShape({ ...base, act: 'status', op: 'release', re: 'x' }), ValidationError);
  assert.throws(() => validateMessageShape({ ...base, act: 'claim', op: 'release' }), ValidationError);
  assert.doesNotThrow(() => validateMessageShape({ ...base, act: 'claim', op: 'release', re: 'claim-id' }));
});

test('claim requires paths and positive leaseMs', () => {
  assert.throws(() => validateMessageShape({ ...base, act: 'claim', payload: { paths: [], leaseMs: 1000 } }), ValidationError);
  assert.throws(() => validateMessageShape({ ...base, act: 'claim', payload: { paths: ['a'], leaseMs: 0 } }), ValidationError);
  assert.doesNotThrow(() => validateMessageShape({ ...base, act: 'claim', payload: { paths: ['src/a.js'], leaseMs: 1000, intent: 'edit' } }));
});

test('propose requires falsifiable acceptance', () => {
  assert.throws(() => validateMessageShape({ ...base, act: 'propose' }), ValidationError);
  assert.throws(() => validateMessageShape({ ...base, act: 'propose', payload: { acceptance: '  ' } }), ValidationError);
  assert.doesNotThrow(() => validateMessageShape({ ...base, act: 'propose', payload: { acceptance: 'test X passes with output Y' } }));
});

test('unknown op rejected', () => {
  assert.throws(() => validateMessageShape({ ...base, act: 'status', op: 'summarize' }), ValidationError);
});