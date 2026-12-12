// 架构解耦与单向分层守门检查：
// 1. src/*.js 内部模块严禁反向 import './index.js'（杜绝桶文件环形耦合）；
// 2. src/ 与 adapters/ 严禁逆向引用 apps/console（杜绝核心层耦合 UI 应用层）；
// 3. src/*.js 内部依赖图必须为严格有向无环图（DAG，0 循环依赖）。

import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SRC_DIR = path.join(ROOT, 'src');
const ADAPTERS_DIR = path.join(ROOT, 'adapters');

function listJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === 'test') continue;
      listJsFiles(full, out);
    } else if (e.name.endsWith('.js') || e.name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

const violations = [];
const srcFiles = listJsFiles(SRC_DIR);
const adapterFiles = listJsFiles(ADAPTERS_DIR);
const graph = new Map();

for (const file of [...srcFiles, ...adapterFiles]) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const code = fs.readFileSync(file, 'utf8');

  if (code.includes('apps/console')) {
    violations.push(`[逆向越层] ${rel} 引用了上层应用 apps/console`);
  }

  if (file.startsWith(SRC_DIR)) {
    const base = path.basename(file);
    const deps = [];
    for (const m of code.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const spec = m[1];
      const targetAbs = path.resolve(path.dirname(file), spec);
      const targetBase = path.basename(targetAbs);
      if (base !== 'index.js' && targetBase === 'index.js') {
        violations.push(`[桶文件反向耦合] ${rel} 反向 import 了 ./index.js`);
      }
      if (targetAbs.startsWith(SRC_DIR)) {
        deps.push(targetBase);
      }
    }
    graph.set(base, deps);
  }
}

// DFS 环检测
const state = new Map(); // 0=unvisited, 1=visiting, 2=done
function dfs(node, stack = []) {
  state.set(node, 1);
  for (const nxt of graph.get(node) || []) {
    const st = state.get(nxt) || 0;
    if (st === 1) {
      const cycle = [...stack.slice(stack.indexOf(nxt)), nxt].join(' -> ');
      violations.push(`[环形依赖] src/: ${cycle}`);
    } else if (st === 0) {
      dfs(nxt, [...stack, nxt]);
    }
  }
  state.set(node, 2);
}
for (const node of graph.keys()) {
  if (!state.get(node)) dfs(node, [node]);
}

console.log(`Checked ${srcFiles.length} core modules and ${adapterFiles.length} adapter modules`);
if (violations.length) {
  for (const v of violations) console.error('  ✘ ' + v);
  process.exit(1);
}
console.log('✔ Zero circular dependencies and zero reverse-layer couplings');
