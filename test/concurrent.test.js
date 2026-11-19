import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureRoot, readMessages, validate } from '../src/index.js';

const worker = path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers', 'worker.mjs');

test('4 processes × 60 sends through the real lock: chain intact, seq contiguous, payloads verbatim', async () => {
  const root = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-conc-')));
  const workers = 4;
  const perWorker = 60;
  await Promise.all(Array.from({ length: workers }, (_, w) => new Promise((res, rej) => {
    // execArgv: [] — node --test 运行时 fork 会继承 --test 旗标，worker 会变成测试运行器
    const c = fork(worker, [root, 'c', String(w), String(perWorker)], { stdio: 'ignore', execArgv: [] });
    c.on('exit', code => (code === 0 ? res() : rej(new Error(`worker ${w} exit ${code}`))));
  })));
  const msgs = readMessages(root, 'c');
  assert.equal(msgs.length, workers * perWorker);
  assert.deepEqual(msgs.map(m => m.seq), Array.from({ length: workers * perWorker }, (_, i) => i + 1));
  const r = validate(root, 'c');
  assert.equal(r.ok, true);
  assert.equal(r.count, workers * perWorker);
  for (let w = 0; w < workers; w++) {
    const mine = msgs.filter(m => m.from === `w${w}@test`);
    assert.equal(mine.length, perWorker);
    assert.deepEqual(mine.map(m => m.payload.i).sort((a, b) => a - b), Array.from({ length: perWorker }, (_, i) => i));
    for (const m of mine) assert.equal(m.payload.text, `worker ${w} message ${m.payload.i} 中文🚀`);
  }
  assert.equal(fs.existsSync(path.join(root, 'channels', 'c.lock')), false);
});