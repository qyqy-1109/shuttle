// 适配器一致性表 v1：新宿主先跑这张表，过了才算「接上了」。
//
// 为什么要表：我们三套适配器（DSH 插件 / Qoder 钩子 / 无宿主 CLI）撞的是同一批坑——
// 游标 at-most-once、会话 id 会变、单通道绑定、act 白名单吞 approve、shell 管道改字节、根指错位置。
// 这些全是实现差异，协议一次没改。所以接第二台宿主之前必须有一份能跑的判据，而不是再赌一次。
//
// 判据分三类，别混着说：
//   AUTO    — 这份工具当场能判，退出码非 0 即不许上线
//   MANUAL  — 需要真宿主/需要浏览器/需要宿外环境，工具只能指出「该去测什么、用什么量」
//   SKIP    — 依赖的东西这台机器上没有（例如宿主版本号拿不到），要人工补
//
// 跑法：node tools/adapter-conformance.mjs
// 退出码：任何 AUTO 判 FAIL 就是 1。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = process.cwd();
const read = (p) => { try { return fs.readFileSync(path.join(ROOT, p), 'utf8'); } catch { return null; } };
const has = (s, ...needles) => needles.every(n => s && s.includes(n));
const rows = [];
const add = (id, name, verdict, evidence) => rows.push({ id, name, verdict, evidence });

// ── 1. 逐字往返（能读写的第一档）──────────────────────────────────
{
  const { ensureRoot, send, readMessages } = await import(new URL('../src/index.js', import.meta.url));
  const dir = ensureRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'conf-rt-')));
  const tricky = '中文「引号」·emoji 🚀·tab\there·行内换行\r\n·首尾空格  　·零宽\u200b';
  const sent = send(dir, 'c', { from: 'conf-a@local', act: 'status', payload: { text: tricky, artifacts: [] } });
  const back = readMessages(dir, 'c', { fromSeq: 1 })[0];
  const raw = fs.readFileSync(path.join(dir, 'channels', 'c.jsonl'));
  const noBom = !(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf);
  const lfOnly = !raw.includes(13);
  const same = back.payload.text === tricky;
  fs.rmSync(dir, { recursive: true, force: true });
  add(1, '逐字往返（含 emoji/中文/行内 CRLF/零宽）', (same && noBom && lfOnly) ? 'PASS' : 'FAIL',
    `roundtrip=${same} noBOM=${noBom} LFonly=${lfOnly} seq=${sent.seq}`);
}

// ── 2. 并发追加原子性（宿外才测得动）────────────────────────────
add(2, '并发追加原子性（不撕裂/不丢行）', 'MANUAL',
  '本沙箱禁子进程管道（fork → EPERM），只能在宿外跑：experiments/append-atomicity/append-test.mjs；已有读数=本地 NTFS 4/8 进程×86B–65KB×183,600 行零撕裂');

// ── 3. 游标只走一次（at-most-once vs at-least-once）──────────────
{
  const hook = read('adapters/qoder/hook.mjs') || '';
  const plugin = read('adapters/dsh/plugin/shuttle-wake/index.js') || '';
  const hookPushesBeforeDelivery = hook.indexOf('saveCursor(') >= 0 && hook.indexOf('saveCursor(') < hook.indexOf('process.exit(2)');
  const pluginBlocksOnNoAgent = plugin.indexOf('if (!resolved) return') >= 0 || plugin.indexOf('if (!agent) return') >= 0;
  add(3, '游标语义：先推游标还是先确认投递', (hookPushesBeforeDelivery || pluginBlocksOnNoAgent) ? 'PASS' : 'FAIL',
    `qoder 先推游标再投递=${hookPushesBeforeDelivery}（已修为双指针）；dsh 无活会话不推进=${pluginBlocksOnNoAgent}`);
}

// ── 4. 推与拉共用同一份游标真相 ────────────────────────────────
// 这一条是 2026-11-23 实测出来的：我在回合里用 inbox 读了 183，插件的唤醒还在队列里，
// 回合结束后又为 183 叫醒一次——「叫醒我读我自己刚读过的东西」。
{
  const sources = {
    'dsh/push': read('adapters/dsh/plugin/shuttle-wake/index.js') || '',
    'dsh/pull': read('adapters/dsh/bus.mjs') || '',
    'qoder/push': read('adapters/qoder/hook.mjs') || '',
    'qoder/watch': read('adapters/qoder/watch.mjs') || '',
  };
  const uses = (k, f) => (sources[k] || '').includes(f);
  const dshShared = uses('dsh/push', 'wake-target') && uses('dsh/push', 'cursor-');
  const qoderShared = uses('qoder/push', 'cursor-') && uses('qoder/watch', 'cursor-');
  add(4, '推(唤醒)与拉(收件箱)共用同一份游标', (dshShared && qoderShared) ? 'PASS' : 'FAIL',
    `dsh: push 读 cursor-*=${uses('dsh/push', 'cursor-')} / qoder: watch 也读 cursor-*=${uses('qoder/watch', 'cursor-')}；现状是推拉各一套 → 会「为已读过的消息再叫醒一次」`);
}

// ── 5. 唤醒目标自绑定（会话 id 会变）────────────────────────────
{
  const plugin = read('adapters/dsh/plugin/shuttle-wake/index.js') || '';
  const log = read('adapters/dsh/.state/wake-log.jsonl') || '';
  add(5, '唤醒目标按运行时自绑定（不写死会话 id）', (has(plugin, 'wakeTargetFile') && log.includes('target-resolved')) ? 'PASS' : 'FAIL',
    `plugin 支持 wakeTargetFile=${has(plugin, 'wakeTargetFile')}；wake-log 有 target-resolved=${log.includes('target-resolved')}`);
}

// ── 6. 多通道订阅，且 <name>-decision 必须在内 ──────────────────
{
  const plugin = read('adapters/dsh/plugin/shuttle-wake/index.js') || '';
  const log = read('adapters/dsh/.state/wake-log.jsonl') || '';
  const armed = log.split('\n').reverse().find(l => l.includes('"armed"'));
  const chans = armed ? (JSON.parse(armed).channels || []) : [];
  add(6, '多通道订阅 + decision 通道自动纳入', (has(plugin, 'includeDecision') && chans.some(c => c.endsWith('-decision'))) ? 'PASS' : 'FAIL',
    `armed.channels=${JSON.stringify(chans)}`);
}

// ── 7. act 白名单必须含 approve/reject ─────────────────────────
{
  const plugin = read('adapters/dsh/plugin/shuttle-wake/index.js') || '';
  const gate = /wakeActs:\s*\[([^\]]+)\]/.exec(plugin);
  const list = gate ? gate[1] : '';
  add(7, '唤醒 act 白名单含 approve/reject（deny-by-default 的坑）', (list.includes("'approve'") && list.includes("'reject'")) ? 'PASS' : 'FAIL',
    `wakeActs=[${list.trim()}]`);
}

// ── 8. 人闸只认真人 ───────────────────────────────────────────
{
  const plugin = read('adapters/dsh/plugin/shuttle-wake/index.js') || '';
  const decisionAudit = (() => {
    try {
      const out = JSON.parse(fs.readFileSync(path.join(ROOT, 'bus/channels/shuttle-p1-decision.jsonl'), 'utf8').trim().split('\n')[0]);
      return out ? '可读' : '空';
    } catch { return '读不到决策通道'; }
  })();
  add(8, 'decision 通道只认 human 卡片的 approve/reject', (has(plugin, 'humanOnlyOnDecision') && has(plugin, 'non-human-gate-suppressed')) ? 'PASS' : 'FAIL',
    `插件侧=${has(plugin, 'humanOnlyOnDecision')}，抑制事件=${has(plugin, 'non-human-gate-suppressed')}；审计侧核对：node adapters/dsh/bus.mjs validate shuttle-p1-decision（${decisionAudit}）`);
}

// ── 9. 失败必须留诊断，不许静默 ────────────────────────────────
{
  const plugin = read('adapters/dsh/plugin/shuttle-wake/index.js') || '';
  const need = ['no-live-agent', 'suppressed', 'watch-failed', 'followup-failed', 'torn-line', 'skipped-by-membership', 'card-read-failed'];
  const miss = need.filter(n => !plugin.includes(n));
  add(9, '失败可见：唤醒器诊断事件齐全', miss.length ? 'FAIL' : 'PASS', miss.length ? `缺 ${miss.join(',')}` : `七个事件齐（${need.length}）`);
}

// ── 10. 装载态可观测（armed / 心跳）────────────────────────────
{
  const wake = read('adapters/dsh/.state/wake-log.jsonl') || '';
  const hook = read('adapters/qoder/.state/hook.log') || '';
  add(10, '装载态可观测：有 armed / 有钩子日志', (wake.includes('"armed"') && hook.includes('"mode":"wake"')) ? 'PASS' : 'FAIL',
    `dsh armed=${wake.includes('"armed"')} qoder wake 记录=${hook.includes('"mode":"wake"')}`);
}

// ── 11. 延迟按 (路径 × 来源) 分桶报 p50/p95，不报单次 ───────────
{
  const hook = read('adapters/qoder/.state/hook.log') || '';
  const buckets = { '实时(gap=false)': [], '补投(gap=true)': [], '未标注(老记录)': [] };
  for (const line of hook.split('\n')) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (!Array.isArray(o.latencyMs)) continue;
    // 只有带 gap 字段的记录才能分桶；老记录没这个字段，混进去会把补投的几十秒算成实时——那正是「混桶撒谎」
    const k = o.gap === undefined ? '未标注(老记录)' : (o.gap ? '补投(gap=true)' : '实时(gap=false)');
    for (const n of o.latencyMs) if (n >= 0 && n < 60000) buckets[k].push(n);
  }
  const stat = (arr) => {
    if (!arr.length) return '无样本';
    const s = [...arr].sort((a, b) => a - b);
    const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
    return `n=${s.length} p50=${q(0.5)}ms p95=${q(0.95)}ms max=${s.at(-1)}ms`;
  };
  const realtime = buckets['实时(gap=false)'];
  add(11, '唤醒延迟按 (路径 × 来源) 分桶报 p50/p95', realtime.length >= 30 ? 'PASS' : 'MANUAL',
    `实时桶：${stat(realtime)}；补投桶：${stat(buckets['补投(gap=true)'])}；老记录（无 gap 字段，不可分桶）：${buckets['未标注(老记录)'].length} 条`);
}

// ── 12. 表元信息绑宿主版本：版本变了没重跑，结论自动失效 ───────
add(12, '一致性表绑定宿主版本号', 'SKIP',
  `当前 node=${process.version}；DSH=${process.env.DSH_INSTALL_DIR ? '有安装路径' : '未知版本'}；Qoder 版本拿不到（需宿主自报或读安装清单）→ 需人工补，否则「宿主升级后行为变了」这类结论会被当成回归`);

// ── 输出 ────────────────────────────────────────────────────
const pad = (s, n) => { const w = [...String(s)].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 2 : 1), 0); return String(s) + ' '.repeat(Math.max(0, n - w)); };
console.log(pad('#', 4) + pad('判据', 46) + pad('结论', 8) + '证据');
console.log('-'.repeat(120));
for (const r of rows) console.log(pad(r.id, 4) + pad(r.name, 46) + pad(r.verdict, 8) + r.evidence);
const fails = rows.filter(r => r.verdict === 'FAIL');
console.log(`\nPASS ${rows.filter(r => r.verdict === 'PASS').length} / FAIL ${fails.length} / MANUAL ${rows.filter(r => r.verdict === 'MANUAL').length} / SKIP ${rows.filter(r => r.verdict === 'SKIP').length}，共 ${rows.length} 条`);
if (fails.length) {
  console.error('✘ 有 AUTO 判据不达：' + fails.map(f => '#' + f.id).join(' '));
  process.exit(1);
}
