import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  extractTextFromStreamJsonLine,
  runPeerConsult,
  runRoundtableDebate,
  runWorktreeArena,
  applyArenaCandidate,
  readRoomWorkflows,
  readRoomEvents,
} from '../src/index.js';

function initTempGitRepo() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-wf-repo-'));
  execFileSync('git', ['init'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@shuttle.local'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Shuttle Test'], { cwd: ws, stdio: 'ignore' });
  fs.writeFileSync(path.join(ws, 'calc.js'), 'export function add(a, b) { return a + b; }\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });
  return ws;
}

test('extractTextFromStreamJsonLine extracts final results across Claude/Qoder stream-json and Codex --json', () => {
  const claudeFinal = extractTextFromStreamJsonLine(JSON.stringify({
    type: 'result',
    is_error: false,
    result: 'Found 1 race condition in token refresh.',
  }));
  assert.deepEqual(claudeFinal, {
    kind: 'final',
    text: 'Found 1 race condition in token refresh.',
    isError: false,
  });

  const codexChunk = extractTextFromStreamJsonLine(JSON.stringify({
    type: 'item.completed',
    item: { type: 'agent_message', text: 'Codex implementation complete.' },
  }));
  assert.deepEqual(codexChunk, {
    kind: 'chunk',
    text: 'Codex implementation complete.',
  });
});

test('Mode 1 (runPeerConsult): attaches uncommitted Git Diff and gathers concurrent peer reviews without MCP ceremony', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-wf-home1-'));
  const ws = initTempGitRepo();
  try {
    // 制造未提交改动
    fs.writeFileSync(path.join(ws, 'calc.js'), 'export function add(a, b) { return a - b; }\n', 'utf8');

    const capturedPrompts = {};
    const run = await runPeerConsult({
      home,
      room: 'main',
      workspace: ws,
      peers: ['codex', 'claude'],
      mode: 'review',
      prompt: '检查运算符是否正确',
      runnerFn: async ({ hostId, prompt }) => {
        capturedPrompts[hostId] = prompt;
        return {
          ok: true,
          hostId,
          durationMs: 25,
          text: `${hostId.toUpperCase()} 发现 Bug：add 函数误写成了减号 a - b`,
        };
      },
    });

    assert.equal(run.status, 'done');
    assert.match(capturedPrompts.codex, /-export function add\(a, b\) \{ return a \+ b; \}/);
    assert.match(capturedPrompts.codex, /\+export function add\(a, b\) \{ return a - b; \}/);
    assert.match(run.items.codex.text, /CODEX 发现 Bug/);
    assert.match(run.items.claude.text, /CLAUDE 发现 Bug/);

    const events = readRoomEvents({ home, room: 'main' });
    assert.ok(events.some(e => e.type === 'message' && String(e.data?.text || '').includes('CODEX 发现 Bug')));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Mode 2 (runRoundtableDebate): R1 blind independent answers followed by R2 cross-critique seeing each other', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-wf-home2-'));
  const ws = initTempGitRepo();
  try {
    const r1Prompts = {};
    const r2Prompts = {};
    const run = await runRoundtableDebate({
      home,
      room: 'main',
      workspace: ws,
      peers: ['codex', 'claude'],
      topic: '应该用 SQLite 还是 JSONL 做本地事件存储？',
      rounds: 2,
      runnerFn: async ({ hostId, prompt, round }) => {
        if (round === 1) {
          r1Prompts[hostId] = prompt;
          return {
            ok: true,
            hostId,
            durationMs: 20,
            text: hostId === 'codex' ? '主张 SQLite WAL 模式支持索引查询' : '主张纯 JSONL 追加写零依赖易审计',
          };
        }
        r2Prompts[hostId] = prompt;
        return {
          ok: true,
          hostId,
          durationMs: 30,
          text: `${hostId} R2 结论：JSONL 做权威事件源 + 内存/快照做索引最稳`,
        };
      },
    });

    // R1 互不可见（盲评）
    assert.doesNotMatch(r1Prompts.codex, /纯 JSONL 追加写零依赖易审计/);
    assert.doesNotMatch(r1Prompts.claude, /主张 SQLite WAL 模式/);

    // R2 互相看见对方 R1 方案进行挑刺
    assert.match(r2Prompts.codex, /纯 JSONL 追加写零依赖易审计/);
    assert.match(r2Prompts.claude, /主张 SQLite WAL 模式支持索引查询/);

    assert.equal(run.status, 'done');
    assert.match(run.items.codex.round2, /R2 结论/);
    assert.match(run.items.claude.round2, /R2 结论/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Mode 3 (runWorktreeArena & applyArenaCandidate): isolates parallel edits in real Git Worktrees, runs verifyCmd, and adopts winner cleanly', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-wf-home3-'));
  const ws = initTempGitRepo();
  try {
    const run = await runWorktreeArena({
      home,
      room: 'main',
      workspace: ws,
      peers: ['codex', 'claude'],
      prompt: '新增 mul(a, b) 函数并保证验证通过',
      verifyCmd: `${JSON.stringify(process.execPath)} -e "import('./calc.js').then(m => { if (m.mul?.(3, 4) !== 12) process.exit(1); })"`,
      runnerFn: async ({ hostId, cwd }) => {
        if (hostId === 'codex') {
          // Codex 写出正确实现 + 新文件
          fs.writeFileSync(
            path.join(cwd, 'calc.js'),
            'export function add(a, b) { return a + b; }\nexport function mul(a, b) { return a * b; }\n',
            'utf8',
          );
          fs.writeFileSync(path.join(cwd, 'notes.txt'), 'implemented by codex\n', 'utf8');
          return { ok: true, hostId, durationMs: 40, text: '已实现正确的 mul(a, b)' };
        }
        // Claude 故意写错用于验证 verifyCmd 能精准区分胜负
        fs.writeFileSync(
          path.join(cwd, 'calc.js'),
          'export function add(a, b) { return a + b; }\nexport function mul(a, b) { return a + b; }\n',
          'utf8',
        );
        return { ok: true, hostId, durationMs: 35, text: '已修改 calc.js' };
      },
    });

    // 主工作区在采纳前完全不被污染！
    const mainBefore = fs.readFileSync(path.join(ws, 'calc.js'), 'utf8');
    assert.doesNotMatch(mainBefore, /mul/);
    assert.equal(fs.existsSync(path.join(ws, 'notes.txt')), false);

    // 验证器准确区分：codex 通过，claude 失败
    assert.equal(run.items.codex.verify.ok, true);
    assert.equal(run.items.claude.verify.ok, false);
    assert.match(run.items.codex.diff, /\+export function mul\(a, b\) \{ return a \* b; \}/);

    // 一键采纳 codex 方案应用回主工作区，并自动清理两个临时 Git Worktree
    const applied = applyArenaCandidate({
      home,
      room: 'main',
      runId: run.id,
      hostId: 'codex',
    });
    assert.equal(applied.ok, true);
    assert.ok(applied.appliedFiles.includes('calc.js'));
    assert.ok(applied.appliedFiles.includes('notes.txt'));

    const mainAfter = fs.readFileSync(path.join(ws, 'calc.js'), 'utf8');
    assert.match(mainAfter, /return a \* b;/);
    assert.equal(fs.readFileSync(path.join(ws, 'notes.txt'), 'utf8').trim(), 'implemented by codex');

    const saved = readRoomWorkflows(home, 'main')[0];
    assert.equal(saved.appliedHost, 'codex');
    assert.equal(saved.cleanedUp, true);
    assert.equal(fs.existsSync(run.items.codex.worktreeDir), false);
    assert.equal(fs.existsSync(run.items.claude.worktreeDir), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
