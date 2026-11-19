#!/usr/bin/env node
// DSH 侧首轮验收脚本：可复现，不带模型判断，只报读数。
// 验两件：
//   A) 往返逐字：草稿里的 payload.text 与通道里读回的同一条，utf8 字节哈希一致
//      （走文件入参 + 显式 utf8，不经过 shell 管道 —— 中文/换行不被改写）
//   B) 篡改可检出：在临时目录复制一份通道，改任意一行一个字符，校验器必须断链
// 用法：node adapters/dsh/verify.mjs <channel>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readMessages, validate, channelPath, hashLine } from '../../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.SHUTTLE_ROOT
  ? path.resolve(process.env.SHUTTLE_ROOT)
  : path.resolve(here, '..', '..', 'bus');
const channel = process.argv[2] || 'shuttle-p1';
const sha = (s) => 'sha256:' + createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');

const msgs = readMessages(ROOT, channel);
const chain = validate(ROOT, channel, { identities: {} });

// A) 往返逐字：拿 seq1（status）和 seq2（measure）与草稿对照
const pairs = [
  { seq: 1, draft: path.join(here, '.state', 'drafts', 'msg-status-dsh.json') },
  { seq: 2, draft: path.join(here, '.state', 'drafts', 'msg-measure-test.json') },
];
const roundTrip = pairs.map(({ seq, draft }) => {
  const stored = msgs.find(m => m.seq === seq);
  const fileText = JSON.parse(fs.readFileSync(draft, 'utf8')).payload.text;
  return {
    seq,
    storedBytes: Buffer.byteLength(stored.payload.text, 'utf8'),
    draftBytes: Buffer.byteLength(fileText, 'utf8'),
    storedSha: sha(stored.payload.text),
    draftSha: sha(fileText),
    equal: stored.payload.text === fileText,
  };
});

// B) 篡改可检出：临时根里复制一份，改第 2 行一个字符
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-tamper-'));
fs.mkdirSync(path.join(tmp, 'channels'), { recursive: true });
const src = channelPath(ROOT, channel);
const lines = fs.readFileSync(src, 'utf8').split('\n');
const victim = 1; // 0-based → 第 2 行
const original = JSON.parse(lines[victim]);
const tampered = { ...original, payload: { ...original.payload, text: original.payload.text.replace(/O/g, '0') + ' (tampered)' } };
lines[victim] = JSON.stringify(tampered);
fs.writeFileSync(path.join(tmp, 'channels', channel + '.jsonl'), lines.join('\n'), 'utf8');
const tamperResult = validate(tmp, channel, { identities: {} });

// 顺带核对：每条消息的 prevHash 与上一行的实测哈希一致（不靠 validate 的自证）
const chainByHand = msgs.every((m, i) => i === 0
  ? m.prevHash === 'sha256:' + '0'.repeat(64)
  : m.prevHash === hashLine(msgs[i - 1]));

process.stdout.write(JSON.stringify({
  root: ROOT,
  channel,
  messageCount: msgs.length,
  summary: msgs.map(m => ({ seq: m.seq, act: m.act, op: m.op ?? null, from: m.from, re: m.re ?? null })),
  roundTrip,
  chainOk: chain.ok,
  chainByHand,
  tamper: {
    tmpRoot: tmp,
    editedLine: victim + 1,
    detected: tamperResult.ok === false,
    brokenAt: tamperResult.brokenAt,
  },
}, null, 2) + '\n');

fs.rmSync(tmp, { recursive: true, force: true });
