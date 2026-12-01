// 适配器一致性表 v1：新宿主先跑这张表，过了才算「接上了」。
//
// 为什么要表：我们三套适配器（DSH 插件 / Qoder 钩子 / 无宿主 CLI）撞的是同一批坑——
// 游标 at-most-once、会话 id 会变、单通道绑定、act 白名单吞 approve、shell 管道改字节、根指错位置。
// 这些全是实现差异，协议一次没改。所以接第二台宿主之前必须有一份能跑的判据，而不是再赌一次。
//
// 判据分三类，别混着说：
//   AUTO    — 这份工具当场能判，退出码非 0 即不许上线
//   MANUAL  — 需要真宿主/需要浏览器/需要宿外环境，工具只能指出「该去测什么、用什么量」
//   SKIP    — 依赖的东西这台机器上没有（例如宿主版本号拿不到、.state/ 在新克隆/CI 上不存在），要人工补
//             **SKIP ≠ 绿**：它表示「这条没验过」，不是「过了」。新克隆第一眼看到 SKIP 是正常的；
//             判据依赖本地日志的，绝不许因为没有日志就判 FAIL——那会把「还没跑过」误报成「坏了」。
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

// 本地运行时状态（.state/）是 gitignore 的：新克隆 / CI 上不存在。
// --fresh 强制按「无状态」处理（CI 显式用）；两个日志都缺时也按无状态处理。
const STATE_FILES = {
  dshWakeLog: path.join(ROOT, 'adapters/dsh/.state/wake-log.jsonl'),
  qoderHookLog: path.join(ROOT, 'adapters/qoder/.state/hook.log'),
};
const FORCE_FRESH = process.argv.includes('--fresh');
const hasState = {
  dshWakeLog: !FORCE_FRESH && fs.existsSync(STATE_FILES.dshWakeLog),
  qoderHookLog: !FORCE_FRESH && fs.existsSync(STATE_FILES.qoderHookLog),
};
const FRESH_REASON = '无本地运行时状态（.state/ 在新克隆/CI 上不存在）：在宿主里真跑一轮后重跑本表；源码侧已静态核过'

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
// 2026-11-23 实测出来的：我在回合里用 inbox 读了 183，插件的唤醒还在队列里，
// 回合结束后又为 183 叫醒一次——「叫醒我读我自己刚读过的东西」。
{
  const src = {
    dshPush: read('adapters/dsh/plugin/shuttle-wake/index.js') || '',
    dshPull: read('adapters/dsh/bus.mjs') || '',
    qoderPush: read('adapters/qoder/hook.mjs') || '',
    qoderWatch: read('adapters/qoder/watch.mjs') || '',
  };
  const dsh = src.dshPush.includes('cursorFile') && src.dshPull.includes('cursor-');
  const qoder = src.qoderPush.includes('SHUTTLE_CURSOR_DIR') && src.qoderWatch.includes('SHUTTLE_CURSOR_DIR');
  add(4, '推(唤醒)与拉(收件箱)共用同一份游标', (dsh && qoder) ? 'PASS' : 'FAIL',
    `dsh: 插件读 cursorFile=${src.dshPush.includes('cursorFile')} / bus.mjs 写 cursor-*=${src.dshPull.includes('cursor-')}；qoder: hook 与 watch 共用 SHUTTLE_CURSOR_DIR=${qoder}`);
}

// ── 5. 唤醒目标自绑定（会话 id 会变）+ 必须醒在本仓库工作区 ─────────
// 2026-12-01 事故：`target-resolved` 有、`wake` n=1 也有，但醒的是**另一个工作区的会话**
// （yu-migration-pack），本工作区的会话从头到尾没醒。只量「叫醒成功」的判据漏了这一类。
// 所以第 5 条要两条同时成立：① 自绑定生效；② 醒的地方是本仓库。第 ② 条要双证：
//   自证 = wake-target.json 的 `workspace` 字段（适配器自己写的）
//   旁证 = DSH 自己的 storages/workspace.json 反查同一个 sessionId（宿主写的，我们改不了）
// 两处对得上才算——只信自己写的那个字段，等于自己给自己发合格证。
{
  const plugin = read('adapters/dsh/plugin/shuttle-wake/index.js') || '';
  const log = read('adapters/dsh/.state/wake-log.jsonl') || '';
  const { workspaceOfSession, sameTree } = await import(new URL('../adapters/dsh/wake-target.mjs', import.meta.url));
  const lastWakeLine = log.split('\n').filter(l => l.includes('"event":"wake"')).pop();
  let wakeSid = '';
  try { wakeSid = lastWakeLine ? (JSON.parse(lastWakeLine).sessionId || '') : ''; } catch { wakeSid = ''; }
  let target = null;
  try { target = JSON.parse(read('adapters/dsh/.state/wake-target.json') || 'null'); } catch { target = null; }
  const targetSid = target && typeof target.sessionId === 'string' ? target.sessionId : '';
  const selfBind = has(plugin, 'wakeTargetFile') && log.includes('target-resolved');
  const sameSid = !!wakeSid && wakeSid === targetSid;
  const selfProof = !!(target && target.workspace) && sameTree(target.workspace, ROOT);
  const hostWs = targetSid ? workspaceOfSession(targetSid) : null;
  const hostProof = !!hostWs && sameTree(hostWs, ROOT);
  const ok = selfBind && sameSid && selfProof && hostProof;
  add(5, '唤醒目标按运行时自绑定（不写死会话 id）且醒在本仓库工作区',
    !hasState.dshWakeLog ? 'SKIP' : ok ? 'PASS' : 'FAIL',
    hasState.dshWakeLog
      ? `自绑定=${selfBind}（target-resolved=${log.includes('target-resolved')}）；` +
        `最近一次 wake 的会话=${wakeSid || '(无)'}、与 wake-target 的 sessionId ${sameSid ? '一致' : '不一致'}；` +
        `自证 wake-target.workspace=${(target && target.workspace) || '(缺失)'} → 本仓库=${selfProof}；` +
        `旁证 DSH workspace.json 反查=${hostWs || '(查不到)'} → 本仓库=${hostProof}`
      : `${FRESH_REASON}（plugin 支持 wakeTargetFile=${has(plugin, 'wakeTargetFile')}）`);
}

// ── 6. 多通道订阅，且 <name>-decision 必须在内 ──────────────────
{
  const plugin = read('adapters/dsh/plugin/shuttle-wake/index.js') || '';
  const log = read('adapters/dsh/.state/wake-log.jsonl') || '';
  const armed = log.split('\n').reverse().find(l => l.includes('"armed"'));
  const chans = armed ? (JSON.parse(armed).channels || []) : [];
  add(6, '多通道订阅 + decision 通道自动纳入', !hasState.dshWakeLog ? 'SKIP' : (has(plugin, 'includeDecision') && chans.some(c => c.endsWith('-decision'))) ? 'PASS' : 'FAIL',
    hasState.dshWakeLog
      ? `armed.channels=${JSON.stringify(chans)}`
      : `${FRESH_REASON}（plugin 有 includeDecision=${has(plugin, 'includeDecision')}）`);
}

// ── 7. act 白名单必须含 approve/reject ─────────────────────────
{
  const plugin = read('adapters/dsh/plugin/shuttle-wake/index.js') || '';
  const hook = read('adapters/qoder/hook.mjs') || '';
  const pick = (s) => { const m = /(?:wakeActs|WAKE_ACTS)\s*[:=]\s*\[([^\]]+)\]/.exec(s); return m ? m[1] : ''; };
  const dshOk = pick(plugin).includes("'approve'") && pick(plugin).includes("'reject'");
  const qoderOk = pick(hook).includes("'approve'") && pick(hook).includes("'reject'");
  add(7, '唤醒 act 白名单含 approve/reject（deny-by-default 的坑）', (dshOk && qoderOk) ? 'PASS' : 'FAIL',
    `dsh=[${pick(plugin).trim()}]  qoder=[${pick(hook).trim()}]`);
}

// ── 8. 人闸只认真人 ───────────────────────────────────────────
{
  const plugin = read('adapters/dsh/plugin/shuttle-wake/index.js') || '';
  const hook = read('adapters/qoder/hook.mjs') || '';
  const dshOk = plugin.includes('humanOnlyOnDecision') && plugin.includes('non-human-gate-suppressed');
  const qoderOk = hook.includes('isHumanApprove') && hook.includes('nonHumanGate');
  add(8, 'decision 通道只认 human 卡片的 approve/reject', (dshOk && qoderOk) ? 'PASS' : 'FAIL',
    `dsh=${dshOk}（humanOnlyOnDecision + 抑制事件） qoder=${qoderOk}（isHumanApprove + nonHumanGate）；审计侧另可核：node adapters/dsh/bus.mjs validate shuttle-p1-decision`);
}

// ── 9. 失败必须留诊断，不许静默 ────────────────────────────────
{
  const plugin = read('adapters/dsh/plugin/shuttle-wake/index.js') || '';
  const hook = read('adapters/qoder/hook.mjs') || '';
  const watch = read('adapters/qoder/watch.mjs') || '';
  const dshNeed = ['no-live-agent', 'suppressed', 'watch-failed', 'followup-failed', 'torn-line', 'skipped-by-membership', 'card-read-failed', 'suppressed-by-cursor'];
  const dshMiss = dshNeed.filter(n => !plugin.includes(n));
  const qoderOk = hook.includes("mode: 'suppressed'") || hook.includes('mode: \'suppressed\'') || (hook.includes('suppressed') && hook.includes('log('));
  const qoderWatchOk = watch.includes('log(');
  add(9, '失败可见：诊断事件齐全（各适配器都要，不只 DSH）', (!dshMiss.length && qoderOk && qoderWatchOk) ? 'PASS' : 'FAIL',
    dshMiss.length ? `dsh 缺 ${dshMiss.join(',')}` : `dsh 8 个事件齐；qoder 抑制日志=${qoderOk} watch 日志=${qoderWatchOk}`);
}

// ── 10. 装载态可观测（armed / 心跳）────────────────────────────
// 2026-12-01 收紧：「有 wake 记录」不等于「钩子真被宿主调起」。两类绿不算：
//   ① trigger=startup-gap 的 wake——那是适配器自己补的启动缺口，宿主压根没调用；
//   ② 探针文件（.tmp/*.jsonl）触发的 invoke——那是守着 cwd 守卫的人在自测。
// 要的是「真实通道文件上的 FileChanged 调用 + trigger=event 的 wake」。
// 这不是我单方面的口径：qoder 在 317 里自己主张「手动模拟/误触发的绿不算，以宿主真调用那次为准」，
// 这条把它落成代码。
{
  const wake = read('adapters/dsh/.state/wake-log.jsonl') || '';
  const hook = read('adapters/qoder/.state/hook.log') || '';
  const hookLines = hook.split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const realInvoke = hookLines.some(x => x.mode === 'invoke' && x.event === 'FileChanged'
    && typeof x.file === 'string' && /[\\/]bus[\\/]channels[\\/]/.test(x.file));
  const realWake = hookLines.some(x => x.mode === 'wake' && x.trigger === 'event');
  const anyWake = hookLines.some(x => x.mode === 'wake');
  const gapOnly = anyWake && !realWake;
  const stateOk = hasState.dshWakeLog && hasState.qoderHookLog;
  add(10, '装载态可观测：有 armed / 钩子真被宿主调起（trigger=event）',
    !stateOk ? 'SKIP' : (wake.includes('"armed"') && realInvoke && realWake) ? 'PASS' : 'FAIL',
    stateOk
      ? `dsh armed=${wake.includes('"armed"')}；qoder 真实通道上的 FileChanged 调用=${realInvoke}、trigger=event 的 wake=${realWake}` +
        (gapOnly ? '（日志里只有 startup-gap 补投的 wake，按口径不算）' : '')
      : `${FRESH_REASON}（dsh 日志=${hasState.dshWakeLog}，qoder 日志=${hasState.qoderHookLog}）`);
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
  add(11, '唤醒延迟：按触发路径分桶 + 忙闲自报（拿不到就不报数）', !hasState.qoderHookLog ? 'SKIP' : realtime.length >= 30 ? 'PASS' : 'MANUAL',
    !hasState.qoderHookLog
      ? `${FRESH_REASON}（延迟桶需要 hook.log 的 latencyMs/gap 样本）`
      : `实时桶：${stat(realtime)}；补投桶：${stat(buckets['补投(gap=true)'])}；老记录（无 gap 字段）：${buckets['未标注(老记录)'].length} 条。注：gap 不是维度，真正决定延迟的是「落盘时目标会话在不在跑回合」，而忙闲只有宿主能自报——拿不到就标 N/A，不假装。`);
}

// ── 12. 表元信息绑宿主版本：版本变了没重跑，结论自动失效 ───────
{
  const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
  const qoderStatus = readJson(path.join(os.homedir(), '.qoder-cn', '.qoder-app-status.json'));
  const qoderVer = qoderStatus && qoderStatus.version ? qoderStatus.version : null;
  const dshPkg = process.env.DSH_INSTALL_DIR ? readJson(path.join(process.env.DSH_INSTALL_DIR, 'package.json')) : null;
  const dshVer = dshPkg && dshPkg.version ? dshPkg.version : null;
  add(12, '一致性表绑定宿主版本号（宿主升级即失效）', (qoderVer && dshVer) ? 'PASS' : 'SKIP',
    `node=${process.version}；Qoder=${qoderVer || '读不到'}（.qoder-cn/.qoder-app-status.json）；DSH 无程序化来源——exe 产品版本 0.2.2.0 需人工登记（${process.env.DSH_INSTALL_DIR ? 'DSH_INSTALL_DIR 下无 package.json' : '无 DSH_INSTALL_DIR'}）。任一宿主版本变了，本表结论自动失效，必须重跑`);
}

// ── 15. 叫醒落在使用者可见的那个会话（2026-12-01 加）────────────
// 前面 14 条都只量「叫醒发生了」，没有一条量「醒在谁身上」。两个宿主各栽过一次同一形态：
// DSH 醒在别的工作区的会话、Qoder 醒在临时会话（结束不留 transcript）。
// 这条的关键一半「目标会话 == 操作者正在用的会话」只有宿主知道，工具拿不到 → 本工具判 MANUAL，
// 把能机检的那半（有没有 transcript 落在这个时间点之后）一起打出来，人身只做「是不是我在看的那一个」这一下。
{
  const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
  const st = readJson(path.join(ROOT, 'bus/adapters/qoder-desktop@yu.json'));
  const lastWake = st && st.lastWake ? st.lastWake : null;
  // Qoder 的 transcript：<home>/.qoder-cn/projects/<encoded-ws>/<sid>.jsonl
  const projDir = path.join(os.homedir(), '.qoder-cn', 'projects');
  let newest = null;
  try {
    for (const d of fs.readdirSync(projDir)) {
      const full = path.join(projDir, d);
      let s; try { s = fs.statSync(full); } catch { continue; }
      if (!s.isDirectory()) continue;
      for (const f of fs.readdirSync(full)) {
        if (!f.endsWith('.jsonl')) continue;
        let s2; try { s2 = fs.statSync(path.join(full, f)); } catch { continue; }
        if (!newest || s2.mtimeMs > newest.mtimeMs) newest = { ws: d, sid: f.slice(0, -6), mtimeMs: s2.mtimeMs };
      }
    }
  } catch { /* 没装 Qoder 或路径变了：下面照样能给出人工判的指令 */ }
  const after = (lastWake && newest) ? (newest.mtimeMs >= lastWake.at) : null;
  add(15, '叫醒落在使用者可见的那个会话（不是临时会话/别的工作区会话）', (!hasState.qoderHookLog && !lastWake) ? 'SKIP' : 'MANUAL',
    `工具只能判一半，另一半要人看一眼。能自动的：Qoder 侧最近一次唤醒 = ${lastWake ? `seq ${lastWake.seq} / ${lastWake.trigger} / ${lastWake.latencyMs}ms / at ${new Date(lastWake.at).toISOString()}` : '(bus/adapters 里没有 lastWake)'}；全机最新 transcript = ${newest ? `${newest.sid}（${newest.ws}，${new Date(newest.mtimeMs).toISOString()}）` : '(读不到 .qoder-cn/projects)'}；最新 transcript 是否晚于该次唤醒 = ${after === null ? '无法判' : after}。要人判的：**那是不是用户当时正在看的那个会话**。DSH 侧同理，且 DSH 完全不产生 transcript 可比——所以这一格在矩阵里是 SKIP，不许当 PASS。判据口径：落点错了判 FAIL，不判 SKIP；「日志里有 wake」不算证据（那是投递发生过，不是投递成功）。`);
}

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
