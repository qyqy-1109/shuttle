// 文档链接检查：跨文档相对链接断了就 exit 1。
//
// 为什么需要它：2026-11-24 把 docs/p3/ 挪进发布树（docs/ 根、docs/adapters/、docs/spec/），
// 一次挪动就能让十几条相对链接静默失效——Markdown 断链不会报错，只会让人点进去看见 404。
// 这份检查同时扫两件事：
//   1) 所有 .md 里的相对链接目标是否存在（跳过外链与锚点）
//   2) 是否还残留已废弃的路径（docs/p3）
//
// 跑法：node tools/docs-links.mjs

import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SKIP_DIRS = new Set(['node_modules', '.git', '.wt', 'bus', 'experiments', 'tmp']);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(path.join(dir, e.name), out);
    } else if (e.name.endsWith('.md')) {
      out.push(path.join(dir, e.name));
    }
  }
  return out;
}

const files = walk(ROOT);
const problems = [];
const stale = [];

for (const file of files) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const text = fs.readFileSync(file, 'utf8');

  // 1) 相对链接
  for (const m of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const target = m[1];
    if (/^(https?:|mailto:|#)/.test(target)) continue;
    const clean = target.split('#')[0];
    if (!clean) continue;
    const resolved = path.resolve(path.dirname(file), clean);
    if (!fs.existsSync(resolved)) problems.push(`${rel} → ${target}（解析到 ${path.relative(ROOT, resolved).replace(/\\/g, '/')}，不存在）`);
  }

  // 2) 已废弃路径
  for (const m of text.matchAll(/docs\/p3[\w./-]*/g)) stale.push(`${rel}: ${m[0]}`);
}

// 3) 源码里的根相对路径字面量。
// 2026-11-24 补的洞：只扫 markdown 会漏掉 .mjs 里写死的 'docs/...' 路径——
// examples/checks/contract-roundtrip.mjs 当时还指着旧的 docs/p3/*，跑必崩，而链接检查是绿的。
// 范围要窄：只认「出现在读盘/写入调用里」的字面量。测试里 `paths: ['src/a.js']` 那种是协议载荷，
// 不是文件系统路径；历史消息草稿里的路径同样不该判断链。
const CODE_DIRS = ['docs', 'src', 'apps', 'tools', 'adapters', 'examples', 'test', 'bin'];
const codeFiles = [];
(function walkCode(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || e.name === '.state') continue;
      walkCode(path.join(dir, e.name));
    } else if (/\.(mjs|js)$/.test(e.name)) {
      codeFiles.push(path.join(dir, e.name));
    }
  }
})(ROOT);

const CODE_LITERAL = new RegExp(
  '(?:readFileSync|writeFileSync|readFileSync|existsSync|statSync|lstatSync|readdirSync|readFile|readdir|renameSync|copyFileSync)\\s*\\(\\s*' +
  '[\'"`](' + CODE_DIRS.join('|') + ')((?:/[A-Za-z0-9_.@-]+)+\\.[A-Za-z0-9]+)[\'"`]', 'g',
);
for (const file of codeFiles) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const text = fs.readFileSync(file, 'utf8');
  for (const m of text.matchAll(CODE_LITERAL)) {
    const lit = m[1] + m[2];
    if (!fs.existsSync(path.join(ROOT, lit))) problems.push(`${rel} 里读/写的路径不存在：${lit}`);
  }
}

// 4) 发布包该有的文件真的在（files 字段与文档树的一致性）
const expect = [
  'README.md', 'LICENSE',
  'docs/quickstart.md', 'docs/concepts.md', 'docs/contract.md', 'docs/limits.md',
  'docs/adapters/README.md', 'docs/adapters/dsh-plugin.md', 'docs/adapters/cli.md',
  'docs/spec/protocol.md',
];
for (const p of expect) if (!fs.existsSync(path.join(ROOT, p))) problems.push(`发布树缺文件：${p}`);

console.log(`检查 ${files.length} 个 markdown 文件、${codeFiles.length} 个源码文件的路径字面量`);
if (stale.length) {
  console.log(`\n残留废弃路径 ${stale.length} 处：`);
  for (const s of stale) console.log('  ✘ ' + s);
}
if (problems.length) {
  console.log(`\n断链/缺文件 ${problems.length} 处：`);
  for (const p of problems) console.log('  ✘ ' + p);
  process.exit(1);
}
if (stale.length) process.exit(1);
console.log('✔ 链接全部可达，发布树齐全，无废弃路径');
