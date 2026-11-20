#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  ensureRoot, listChannels, send, readMessages, validate,
  rebuildClaims, saveCard, loadCards, ClaimConflictError,
} from '../src/index.js';

const [root, cmd, ...rest] = process.argv.slice(2);
if (!root || !cmd) {
  console.error('usage: shuttle <root> send|read|validate|claims|card|cards|channels <channel> [json|-] [--from-seq N]');
  process.exit(1);
}

function readJson(arg) {
  return JSON.parse(arg === '-' ? fs.readFileSync(0, 'utf8') : arg);
}

try {
  ensureRoot(root);
  if (cmd === 'send') {
    const msg = send(root, rest[0], readJson(rest[1]));
    // 发送回执（宿主本地，opt-in）：只证「我发过什么」，不证「别人没冒充」——后者需签名。
    if (process.env.SHUTTLE_SENT_LOG) {
      try {
        fs.mkdirSync(path.dirname(process.env.SHUTTLE_SENT_LOG), { recursive: true });
        fs.appendFileSync(process.env.SHUTTLE_SENT_LOG, JSON.stringify({
          id: msg.id, seq: msg.seq, from: msg.from, channel: msg.channel, ts: msg.ts, at: Date.now(),
        }) + '\n', 'utf8');
      } catch { /* 回执写失败不影响发送结果 */ }
    }
    console.log(JSON.stringify(msg));
  } else if (cmd === 'read') {
    const i = rest.indexOf('--from-seq');
    const fromSeq = i >= 0 ? Number(rest[i + 1]) : 1;
    console.log(JSON.stringify(readMessages(root, rest[0], { fromSeq })));
  } else if (cmd === 'validate') {
    const result = validate(root, rest[0], { identities: loadCards(root) });
    console.log(JSON.stringify(result));
    process.exit(result.ok ? 0 : 2);
  } else if (cmd === 'claims') {
    console.log(JSON.stringify(rebuildClaims(root, rest[0])));
  } else if (cmd === 'card') {
    console.log(JSON.stringify(saveCard(root, readJson(rest[0]))));
  } else if (cmd === 'cards') {
    console.log(JSON.stringify({ root, cards: loadCards(root) }));
  } else if (cmd === 'channels') {
    console.log(JSON.stringify(listChannels(root)));
  } else {
    console.error(`unknown command: ${cmd}`);
    process.exit(1);
  }
} catch (e) {
  if (e instanceof ClaimConflictError) {
    console.error(JSON.stringify({ error: 'claim-conflict', conflict: e.conflict }));
    process.exit(3);
  }
  console.error(JSON.stringify({ error: e.name, message: e.message }));
  process.exit(1);
}