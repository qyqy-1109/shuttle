import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ValidationError } from './errors.js';
import { defaultShuttleHome } from './workspace.js';

export const BULLETIN_COLORS = ['yellow', 'mint', 'peach', 'sky', 'lavender'];
const MAX_NOTES = 40;

const DEFAULT_NOTES = [
  {
    id: 'welcome-note-1',
    author: '哈基米',
    authorHost: 'antigravity',
    text: '欢迎来到 Shuttle AI 小屋！点任意小伙伴可以改角色卡或投喂最爱零食，点吧台就能进茶水间开聊～',
    color: 'yellow',
    likes: 1,
    pinned: true,
    createdAt: Date.now(),
  },
];

function bulletinFilePath(home = defaultShuttleHome()) {
  return path.join(path.resolve(home), 'bulletin.json');
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

export function readBulletin(home = defaultShuttleHome()) {
  const f = bulletinFilePath(home);
  try {
    if (fs.existsSync(f)) {
      const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (Array.isArray(parsed)) return parsed;
    }
  } catch { /* ignore */ }
  return DEFAULT_NOTES.map(n => ({ ...n }));
}

export function addBulletinNote(home = defaultShuttleHome(), {
  author = '我',
  authorHost = 'human',
  text,
  color = 'yellow',
} = {}) {
  const cleanText = String(text || '').trim().slice(0, 280);
  if (!cleanText) {
    throw new ValidationError('便利贴内容不能为空');
  }
  const safeColor = BULLETIN_COLORS.includes(color)
    ? color
    : BULLETIN_COLORS[Math.floor(Math.random() * BULLETIN_COLORS.length)];
  const notes = readBulletin(home);
  const note = {
    id: `note-${randomBytes(4).toString('hex')}`,
    author: String(author || '我').trim().slice(0, 24),
    authorHost: String(authorHost || 'human').trim().toLowerCase(),
    text: cleanText,
    color: safeColor,
    likes: 0,
    pinned: false,
    createdAt: Date.now(),
  };
  const next = [note, ...notes].slice(0, MAX_NOTES);
  writeJsonAtomic(bulletinFilePath(home), next);
  return { note, notes: next };
}

export function likeBulletinNote(home = defaultShuttleHome(), noteId) {
  const id = String(noteId || '').trim();
  if (!id) throw new ValidationError('noteId is required');
  const notes = readBulletin(home);
  const hit = notes.find(n => n.id === id);
  if (!hit) throw new ValidationError(`Note "${id}" not found`);
  hit.likes = (Number(hit.likes) || 0) + 1;
  writeJsonAtomic(bulletinFilePath(home), notes);
  return { note: hit, notes };
}

export function deleteBulletinNote(home = defaultShuttleHome(), noteId) {
  const id = String(noteId || '').trim();
  if (!id) throw new ValidationError('noteId is required');
  const notes = readBulletin(home);
  const next = notes.filter(n => n.id !== id);
  if (next.length === notes.length) {
    throw new ValidationError(`Note "${id}" not found`);
  }
  writeJsonAtomic(bulletinFilePath(home), next);
  return { deletedId: id, notes: next };
}

export function formatBulletinSnippet(home = defaultShuttleHome(), limit = 4) {
  const notes = readBulletin(home).slice(0, limit);
  if (!notes.length) return '';
  return '【墙上软木留言板近期便利贴】\n' + notes.map(n => `- ${n.author}：${n.text}`).join('\n');
}
