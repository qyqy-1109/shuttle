// 文档相对链接检查：确保仓库内 Markdown 相对链接不断链，并忽略临时草稿目录。
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.wt',
  'bus',
  'experiments',
  'tmp',
  '.tmp',
  '_machine-local-reference',
]);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || e.name === '.state') continue;
      walk(path.join(dir, e.name), out);
    } else if (e.name.endsWith('.md')) {
      out.push(path.join(dir, e.name));
    }
  }
  return out;
}

const files = walk(ROOT);
const problems = [];

for (const file of files) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const text = fs.readFileSync(file, 'utf8');
  for (const m of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const target = m[1];
    if (/^(https?:|mailto:|#)/.test(target)) continue;
    const clean = target.split('#')[0];
    if (!clean) continue;
    const resolved = path.resolve(path.dirname(file), clean);
    if (!fs.existsSync(resolved)) {
      problems.push(`${rel} → ${target} (missing: ${path.relative(ROOT, resolved).replace(/\\/g, '/')})`);
    }
  }
}

const requiredFiles = [
  'README.md',
  'LICENSE',
  'src/index.js',
  'src/room.js',
  'src/mcp.js',
  'bin/shuttle.mjs',
  'bin/shuttle-mcp.mjs',
  'apps/console/server.mjs',
  'apps/console/public/index.html',
];
for (const p of requiredFiles) {
  if (!fs.existsSync(path.join(ROOT, p))) problems.push(`Missing core file: ${p}`);
}

console.log(`Checked ${files.length} markdown files and ${requiredFiles.length} core entrypoints`);
if (problems.length) {
  for (const p of problems) console.error('  ✘ ' + p);
  process.exit(1);
}
console.log('✔ All documentation links and entrypoints verified');
