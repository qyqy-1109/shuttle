// 测量：多进程并发 append 同一 JSONL 是否撕裂/丢行。
// 用法：node append-test.mjs [workers] [lines]
// 每行一次 fs.writeSync（持久 fd，'a' 模式），不做重试/补写——被测的就是单次写入。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const dir = path.dirname(self);
const argv = process.argv.slice(2);

if (argv[0] === 'worker') {
  const [, w, linesArg, sizeArg, file] = argv;
  const lines = Number(linesArg);
  const pad = 'x'.repeat(Math.max(0, Number(sizeArg) - 64));
  const fd = fs.openSync(file, 'a');
  for (let i = 0; i < lines; i++) {
    fs.writeSync(fd, JSON.stringify({ w: Number(w), i, pad }) + '\n');
  }
  fs.closeSync(fd);
  process.exit(0);
}

const workers = Number(argv[0] || 4);
const baseLines = Number(argv[1] || 3000);
const sizes = [128, 1024, 4096, 8192, 65536];
const results = [];

for (const size of sizes) {
  const lines = size >= 65536 ? Math.min(baseLines, 300) : baseLines;
  const file = path.join(dir, `run-${size}.jsonl`);
  fs.writeFileSync(file, '');
  const t0 = Date.now();
  await Promise.all(Array.from({ length: workers }, (_, w) => new Promise((res, rej) => {
    const c = fork(self, ['worker', String(w), String(lines), String(size), file], { stdio: 'ignore' });
    c.on('exit', code => (code === 0 ? res() : rej(new Error(`worker ${w} exit ${code}`))));
  })));
  const ms = Date.now() - t0;
  const raw = fs.readFileSync(file, 'utf8');
  const rows = raw.split('\n').filter(r => r !== '');
  let torn = 0;
  const seen = Array.from({ length: workers }, () => new Set());
  let minLen = Infinity, maxLen = 0;
  for (const r of rows) {
    minLen = Math.min(minLen, r.length);
    maxLen = Math.max(maxLen, r.length);
    try {
      const o = JSON.parse(r);
      if (Number.isInteger(o.w) && Number.isInteger(o.i) && o.w >= 0 && o.w < workers) {
        seen[o.w].add(o.i);
      } else torn++;
    } catch { torn++; }
  }
  const missing = seen.map(s => lines - s.size);
  const dupOrForeign = rows.length - seen.reduce((a, s) => a + s.size, 0);
  const r = {
    size, workers, linesPerWorker: lines,
    expectedRows: workers * lines, actualRows: rows.length,
    tornOrInvalid: torn, missingPerWorker: missing, dupOrForeign,
    lineLenRange: [minLen, maxLen], ms,
    bytes: Buffer.byteLength(raw),
    pass: torn === 0 && dupOrForeign === 0 && missing.every(m => m === 0) && rows.length === workers * lines,
  };
  results.push(r);
  console.log(JSON.stringify(r));
  fs.unlinkSync(file);
}

const env = {
  ts: new Date().toISOString(),
  platform: `${os.platform()} ${os.release()}`,
  node: process.version,
  fs: 'NTFS (C:, Get-Volume 实测)',
  method: 'persistent fd opened with flag a, one fs.writeSync per line, no retry',
};
fs.writeFileSync(path.join(dir, `results-${workers}w.json`), JSON.stringify({ env, results }, null, 2) + '\n');
console.log('ENV ' + JSON.stringify(env));
console.log(results.every(r => r.pass) ? 'ALL PASS' : 'FAILURES PRESENT');