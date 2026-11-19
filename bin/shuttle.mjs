#!/usr/bin/env node
import fs from 'node:fs';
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