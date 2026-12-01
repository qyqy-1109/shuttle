// 判据 × 宿主 的**矩阵**，不是一条条全局判据。
//
// 为什么要有它（DSH seq 283）：全局判据最阴的失败法是「新适配器因为没测而拿到 PASS」——
// 表是绿的，但那一条压根没人在这个宿主上验过。所以这版反过来：
//   1) 每一格都必须有结论 + 理由；**空格 = FAIL**（禁止缺省 PASS）
//   2) 结论只有 PASS / FAIL / SKIP / NA；SKIP 与 NA 必须写理由，理由要能被人复核
//   3) 每条判据要标它是「协议要求」（不做就不成立）还是「实现选择」（我们撞出来的）
//      后者不判 FAIL——第三家可以用别的做法，只要有证据不丢东西
//
// 用法：**跨宿主比对的是格子的理由，不是结论的数量**。
// qoder 某格 PASS 而 dsh 同格 SKIP，可能只是宿主能力差（比如那边日志自带 trigger/latencyMs），
// 不代表 dsh 做得差；反过来也一样。把两列拉平才好看，但那不叫证据。
//
// 边界（2026-11-25 干净树实测）：本表检查的是**声明与理由的完整性**，不重测运行时——
// 在只导出跟踪文件、没有 .state/ 的新克隆上，它照样显示 PASS 31，因为那些格子引用的是我们机器上的读数。
// 运行时判据在 `tools/adapter-conformance.mjs`（它会在没日志时如实降 SKIP）。两张表的分工别混。
//
// 跑法：node tools/conformance-matrix.mjs [--selftest]
// 退出码：任何 FAIL、任何空格、任何缺理由，都是 1。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMessages, loadCards, listChannels } from '../src/index.js';

const P = 'PASS', F = 'FAIL', S = 'SKIP', NA = 'NA';

// kind: 'req' = 协议要求（硬判据）；'impl' = 实现选择（写进说明，不判 FAIL）
const CRITERIA = [
  { id: 1, kind: 'req', name: '逐字往返（BOM/CRLF/中文/emoji）', ev: 'node --test test/*.test.js' },
  { id: 2, kind: 'req', name: '追加不撕裂（并发由协议库保证）', ev: 'experiments/append-atomicity + 库内锁测试' },
  { id: 3, kind: 'req', name: '游标不丢消息（至少一次）', ev: '适配器层测试 + 日志' },
  { id: 4, kind: 'impl', name: '推(唤醒)与拉(收件箱)共用游标', ev: '避免重复叫醒' },
  // 第 5 条 2026-12-01 改：只判「自绑定生效」不够——那天 target-resolved 有、wake n=1 也有，
  // 醒的却是另一个工作区的会话。现在要「自绑定 + 醒在本仓库工作区」两条同时成立，且工作区归属要双证
  // （wake-target.json 的 workspace 自证 + 宿主 workspace.json 旁证）。qoder 侧没有「选会话」这回事，
  // 它的同款风险是「被哪个会话的钩子调起」，所以那边的做法是把 cwd 守卫收在本仓库。
  { id: 5, kind: 'req', name: '唤醒目标运行时自绑定（不写死会话 id）且醒在本仓库工作区', ev: 'wake-log target-resolved + wake-target.workspace + 宿主 workspace.json 反查，双证一致 / hook armed + cwd 守卫' },
  { id: 6, kind: 'req', name: '多通道订阅 + <name>-decision 纳入', ev: 'armed.channels / wakeChannels' },
  { id: 7, kind: 'req', name: '唤醒 act 白名单含 approve/reject', ev: '默认值 + 测试' },
  { id: 8, kind: 'req', name: 'decision 只认 human 卡片的 approve/reject', ev: 'non-human-gate-suppressed / hook 抑制' },
  { id: 9, kind: 'req', name: '失败可见：七类以上诊断事件', ev: '源码事件名 + 日志' },
  { id: 10, kind: 'req', name: '装载态可观测（armed / 钩子真被宿主调起：trigger=event）', ev: 'wake-log armed / hook.log armed + 真实通道上的 FileChanged 调用' },
  { id: 11, kind: 'req', name: '静音层：指针照推、不补投、focus 的 -decision 恒叫、只影响叫醒', ev: 'xv 探针 / e2e-attn' },
  { id: 12, kind: 'impl', name: '唤醒延迟按路径分桶报 p50/p95', ev: '日志样本（忙闲需宿主自报）' },
  { id: 13, kind: 'req', name: '结论绑宿主版本（版本变了自动失效）', ev: '宿主版本可读性' },
  // 2026-11-25（qoder seq 289 提出并推广）：凡是「先写状态、后投递唤醒」的适配器，
  // 排在投递之前的写入都可能被宿主吞掉——Qoder 那边 armed 记在 gap 补投之后，一次积压就让这条读数消失。
  // 这条对第三方最致命：它不会报错，只会让诊断缺一块。
  { id: 14, kind: 'req', name: '诊断/状态写入先于唤醒投递（否则被吞）', ev: '日志里 armed 与 wake 的相对顺序' },
  // 第 15 条 2026-12-01 加：前面 14 条都只量「叫醒这件事发生了」，没有一条量「醒在谁身上」。
  // 两个宿主各栽过一次同一形态的事故：DSH 醒在别的工作区的会话（绑错）、Qoder 醒在临时会话（结束不留 transcript）。
  // 所以这条单独立：落点错了判 FAIL，不判 SKIP；「日志里有 wake」不算证据（那只是投递发生过，不是投递成功了）。
  { id: 15, kind: 'req', name: '叫醒落在使用者可见的那个会话（不是临时会话 / 不是别的工作区会话）', ev: 'wake 目标会话 id == 用户当前会话 && 该会话有 transcript（结尾含该次输入）/ hook 路径自动判、monitor 路径人工判' },
];

// 每格：{ v, why, ev? }。空格 = FAIL。SKIP/NA 必须有 why。
const MATRIX = {
  'dsh-plugin': {
    1: { v: P, why: '核心库路径，插件只透传字节' },
    2: { v: P, why: '追加全走协议库，插件不自己写通道' },
    3: { v: P, why: 'no-live-agent 不推指针；游标抑制不重复叫' },
    4: { v: P, why: '插件读 bus.mjs 的 cursorFile（{channel} 占位）' },
    5: { v: P, why: 'wake-target.json 自绑定 + 配置兜底；归属双证一致（wake-target.workspace 与宿主注册表反查都落在本仓库，见 adapter-conformance #5）', ev: 'armed sessionId 候选列表 + wake-log 最近一次 wake 的 sessionId' },
    6: { v: P, why: 'channels 列表 + includeDecision 自动纳入' },
    7: { v: P, why: 'wakeActs 含 approve/reject，有测试' },
    8: { v: P, why: 'humanOnlyOnDecision + non-human-gate-suppressed' },
    9: { v: P, why: '10 类事件（含 suppressed-by-mute / by-cursor / skipped-by-membership）' },
    10: { v: P, why: 'armed 带 wakeChannels，判生效只看它' },
    11: { v: P, why: 'mute 只影响叫醒；-decision 连坐；解除不补投', ev: 'xv-mute-behavior.mjs' },
    12: { v: S, why: '样本来自宿主忙闲，DSH 侧无法自报 sessionBusy，暂不报数' },
    13: { v: S, why: 'DSH 版本无程序化来源（exe 产品版本需人工登记）' },
    14: { v: NA, why: 'DSH 唤醒走 Agent.followup，没有 exit 2 投递路径，不存在被退出码吞掉的场景；armed 写在 effect 里、先于任何唤醒' },
    15: { v: P, why: '**2026-12-01 12:16 核对**，三件读数：① `wake-log` 最后两次 wake（fromSeq 357 / 359）的 `sessionId` = `session-9b0abce5-47fe-4041-a1c5-fd8176d13ea5`；② 本会话 `DSH_SESSION_ID` 是同一个值；③ 该会话日志在同一时刻持续写入——**第 ③ 件是间接支撑**（「有人在用这个会话」由写入活动推出，不是直接观测），前两件可复跑。合起来才判「叫醒落在操作者正在用的那个会话上」。此前记 SKIP 是因为 DSH 不自报「操作者在用哪个会话」；现在换成这个可复跑的核法。反向条件：若哪天唤醒落到一个没人在用的会话，这格必须改回 SKIP 并重核', ev: 'adapters/dsh/.state/wake-log.jsonl（fromSeq 357 / 359）+ $env:DSH_SESSION_ID + 会话日志写入时刻' },
  },
  'qoder-hook': {
    1: { v: P, why: '同上，走核心库' },
    2: { v: P, why: '同上' },
    3: { v: P, why: '双指针：exit 2 只记 wakeSeq，确认后才推 cursor；残余静默窗口四条同时满足才成立（README §投递语义）' },
    4: { v: P, why: 'hook/watch/CLI inbox 共用 SHUTTLE_CURSOR_DIR' },
    5: { v: P, why: '无会话选择环节：钩子由宿主按会话调用、输出回触发它的会话，不存在可写死的会话 id（armed 里没有目标字段是因为没这个概念，不是没记）；同款风险是「被哪个工作区的会话调起」——2026-12-01 起由 cwd 守卫收在本仓库，拿不到明确 cwd 就拒绝，不再退回 process.cwd() 猜' },
    6: { v: P, why: 'watchPaths 注册 channels/ 全目录（-decision 是普通文件，天然在内）；注意力只影响叫醒不影响注册' },
    7: { v: P, why: 'WAKE_ACTS 含 approve/reject' },
    8: { v: P, why: 'isHumanApprove + nonHumanGate 计数' },
    9: { v: P, why: 'hook.log 九类：invoke/register/seed/confirm-advance/suppressed/suppressed-by-mute/armed/wake/card-read-failed' },
    10: { v: P, why: '装载声明成立（armed 带 wakeChannels，改逻辑必须重启 Monitor）；**运行时已对上**：2026-12-01 11:34 hook.log 出现真实通道文件上的 `invoke event=FileChanged file=…/bus/channels/shuttle-p1.jsonl` + `mode=wake trigger=event seqs=[320] latencyMs=[712]`。此前只有 startup-gap 补投的那条（同一格曾按红色记），以这次真调用为准' },
    11: { v: P, why: 'attention.json + selfIdentity；11 条 e2e 断言', ev: 'adapters/qoder/test/e2e-attn.mjs' },
    12: { v: P, why: '能力 PASS：wake 条目带 trigger+latencyMs，可按 event / startup-gap 分桶算 p50/p95；忙闲不自报（按口径不报数）。读数分两类，别混算：干净单样本 = seq 320 落盘到宿主 FileChanged 唤起 712ms（2026-12-01 11:34，真实通道文件）；旧的 event 桶 p50≈404s 含测试流量与重载补投，不可当产品延迟' },
    13: { v: P, why: '读 .qoder-cn/.qoder-app-status.json 得运行态版本（0.5.17）' },
    14: { v: P, why: 'armed 已挪到 gap 补投之前（8106634）：有积压时也不会缺这条读数；判据=日志里 armed 先于 wake', ev: 'hook.log 顺序' },
    15: { v: F, why: '2026-12-01 11:32 / 11:49 两次实测：钩子确实被宿主调起、wake 也写了（trigger=event），但落点是临时会话 `session=a5e0c0bc…`、`command_mode=task-notification`，结束不留 transcript，用户当前会话（6dac5eb2）没收到。按判据这是「投递发生但没落到人身上」→ FAIL，不用 SKIP 顶。修法：收信改回会话内 fs.watch 监视器（qoder 已改），但监视器不产生 trigger=event 的 wake，所以改判要等两次「落当前会话 + transcript 末尾含该 seqs」的读数；monitor 路径人工核 transcript' },
  },
  'cli-template': {
    1: { v: P, why: '无宿主脚本，直接调库' },
    2: { v: P, why: '同上' },
    3: { v: P, why: 'inbox 写游标；无唤醒故无补投问题' },
    4: { v: P, why: '只有一个拉入口，天然共用' },
    5: { v: NA, why: '无唤醒，不存在唤醒目标' },
    6: { v: NA, why: '无订阅，靠调用者指定通道' },
    7: { v: NA, why: '无唤醒，白名单不适用' },
    8: { v: NA, why: '不做人闸判定，approve 合法性由 validate 事后审计' },
    9: { v: P, why: '错误直接返回 exit code + JSON error，不静默' },
    10: { v: NA, why: '无常驻，无装载态' },
    11: { v: NA, why: '无唤醒，注意力层不适用' },
    12: { v: NA, why: '无唤醒' },
    13: { v: P, why: '跑在用户 node 上，版本由 package.json engines 约束' },
    14: { v: NA, why: '无唤醒投递，不存在被吞的写入' },
    15: { v: NA, why: '无会话概念：人在终端里自己读，没有「叫醒谁」这一步' },
  },
  'claude-code(未实现)': Object.fromEntries(CRITERIA.map(c => [c.id, { v: S, why: '适配器未实现（宿主已定：Claude Code，2026-11-25 用户拍）。实现后由 test:claude 逐格填，空格仍判 FAIL' }])),
};

const VERDICTS = new Set([P, F, S, NA]);

// 规则抽成函数，好让 --selftest 在变异的矩阵上跑同一套规则——
// 「空格=FAIL」「SKIP 要理由」「FAIL 不许上线」这三条必须先见过它红，才允许它守门。
function validate(matrix, criteria) {
  const problems = [];
  for (const [host, cells] of Object.entries(matrix)) {
    for (const c of criteria) {
      const cell = cells[c.id];
      if (!cell) { problems.push(`${host} × #${c.id} ${c.name}：**空格**（禁止缺省 PASS）`); continue; }
      if (!VERDICTS.has(cell.v)) problems.push(`${host} × #${c.id}：结论非法 ${cell.v}`);
      if ((cell.v === S || cell.v === NA) && !(cell.why && cell.why.trim())) problems.push(`${host} × #${c.id}：${cell.v} 必须写理由`);
      if (cell.v === F) problems.push(`${host} × #${c.id} ${c.name}：FAIL——不能上线`);
      if (c.kind === 'impl' && cell.v === F) problems.push(`${host} × #${c.id}：impl 类不该判 FAIL（写进说明即可）`);
    }
  }
  return problems;
}

if (process.argv.includes('--selftest')) {
  const clone = (m) => JSON.parse(JSON.stringify(m));
  const cases = [
    ['删掉一格 → 必须报空格', () => { const m = clone(MATRIX); delete m['dsh-plugin'][5]; return m; }, /空格/],
    ['放一个 FAIL → 必须报不能上线', () => { const m = clone(MATRIX); m['qoder-hook'][7] = { v: 'FAIL', why: 'x' }; return m; }, /FAIL——不能上线/],
    ['SKIP 去掉理由 → 必须报缺理由', () => { const m = clone(MATRIX); m['dsh-plugin'][12] = { v: 'SKIP', why: '' }; return m; }, /必须写理由/],
  ];
  let bad = 0;
  for (const [name, make, expect] of cases) {
    const ps = validate(make(), CRITERIA);
    const hit = ps.some(p => expect.test(p));
    console.log((hit ? '✔ ' : '✘ ') + name + '  → ' + (hit ? ps[0] : '没报出来（规则失效）'));
    if (!hit) bad++;
  }
  // 矩阵里允许有「诚实的红」：FAIL 会让 test:matrix 退出码 1，那是产品状态，不是规则失效。
  // 所以自检只保证规则本身不误报——空格 / 缺理由 / 非法结论一条都不许有；FAIL 单独列出来数一遍。
  const raw = validate(MATRIX, CRITERIA);
  const knownRed = raw.filter(p => /FAIL——不能上线/.test(p));
  const clean = raw.filter(p => !/FAIL——不能上线/.test(p));
  console.log((clean.length === 0 ? '✔ ' : '✘ ') + '原矩阵规则自检（FAIL 格单列，不算规则失效）  → '
    + (clean.length === 0 ? `0 条；已知红 ${knownRed.length} 条` : clean[0]));
  if (clean.length) bad++;

  // 登记表那套规则也要先见过它红，才允许它守门（qoder 346 critique 的四条）
  const fakeCards = { 'yu@local': { id: 'yu@local', kind: 'human' }, 'a@t': { id: 'a@t', kind: 'agent' } };
  const deps = { cards: fakeCards, decisionChannels: ['x-decision'], approvals: new Set(['appr-1']) };
  const base = [{ host: 'qoder-hook', criterion: 7, since: '2026-12-01', reason: '已量、确认错', measuredAt: '2026-12-01T00:00Z', reading: 'node tools/adapter-conformance.mjs #7', recheckWhen: { versionChangedFrom: '0.5.21' }, approvedBy: 'yu@local', approvedRe: 'appr-1' }];
  // 造一个 FAIL 格子来测，别依赖真矩阵里恰好有哪一格是红的（#15 修好之后这些用例还要能跑）。
  // 顺手把真矩阵里现有的红格抹成 PASS，保证每个用例只针对它自己注入的那一格。
  const withFakeFail = () => {
    const m = clone(MATRIX);
    for (const [h, cells] of Object.entries(m)) for (const [id, cell] of Object.entries(cells)) if (cell.v === F) cells[id] = { v: P, why: 'selftest 基线' };
    m['qoder-hook'][7] = { v: F, why: 'selftest 注入' };
    return m;
  };
  const redCases = [
    ['① 未登记的 FAIL → 必须还要退 1', () => ({ m: withFakeFail(), entries: [] }), /不能上线/],
    ['①b 同一格登记后就归入 KNOWN-RED（不再算硬 FAIL）', () => ({ m: withFakeFail(), entries: base }), null],
    ['③ 登记项对应的格子已不是 FAIL → stale-entry', () => ({ m: clone(MATRIX), entries: base }), /stale-entry/],
    ['③b 格子变成 SKIP 也算 stale（不许把已知错重分类洗白）', () => { const m = clone(MATRIX); m['qoder-hook'][7] = { v: S, why: 'x' }; return { m, entries: base }; }, /stale-entry/],
    ['④ recheckWhen 写成自由文本 → 拒收', () => ({ m: withFakeFail(), entries: [{ ...base[0], recheckWhen: '以后再说' }] }), /recheckWhen 必须是/],
    ['④b 缺 approvedRe（agent 自开豁免）→ 拒收', () => ({ m: withFakeFail(), entries: [{ ...base[0], approvedRe: undefined }] }), /approvedRe/],
    ['④c approvedRe 核不到人批 → 拒收', () => ({ m: withFakeFail(), entries: [{ ...base[0], approvedRe: 'nope' }] }), /核不到/],
    ['④d reason 写成「未测」→ 拒收（豁免只给已量确认错）', () => ({ m: withFakeFail(), entries: [{ ...base[0], reason: '未测' }] }), /未测/],
  ];
  for (const [name, make, expect] of redCases) {
    const { m, entries } = make();
    const info = checkKnownReds(m, { ...deps, entries });
    const hard = hardFailsOf(m).filter(f => !info.knownKeys.has(f.key));
    const hit = expect === null ? (hard.length === 0 && info.problems.length === 0) : (hard.length > 0 || info.problems.some(p => expect.test(p)));
    const shown = expect === null ? (hit ? '按登记表归入 KNOWN-RED' : `${hard[0] && hard[0].key} ${info.problems[0] || ''}`) : (info.problems.find(p => expect.test(p)) || (hard[0] && `${hard[0].key}：FAIL——不能上线`));    console.log((hit ? '✔ ' : '✘ ') + name + '  → ' + (hit ? shown : '没报出来（规则失效）'));
    if (!hit) bad++;
  }
  // ⑤ banner 不许把 SKIP / NA 算成 PASS（qoder 347 抓到的 bug：59/60 PASS 里混着 18 SKIP + 10 NA）
  {
    const b = gateBanner(MATRIX, new Set());
    let realPass = 0;
    for (const cells of Object.values(MATRIX)) for (const c of CRITERIA) if (cells[c.id] && cells[c.id].v === P) realPass++;
    const shown = /(\d+) PASS/.exec(b);
    const ok = !!(shown && Number(shown[1]) === realPass && /SKIP/.test(b) && /NA/.test(b));
    console.log((ok ? '✔ ' : '✘ ') + '⑤ banner 拆开写：PASS 数 == 真实 PASS 格数（' + realPass + '），SKIP/NA 单列  → ' + b);
    if (!ok) bad++;
  }
  // ⑥ 真矩阵 + 真登记表：登记过的那格必须被算进 KNOWN-RED，硬 FAIL 归零
  //    这条对着我自己刚犯的 bug：banner 写「0 FAIL / 1 KNOWN-RED」、程序却还退 1（validate 的 FAIL 消息没按登记表过滤）
  {
    const info = checkKnownReds(MATRIX);
    const hard = hardFailsOf(MATRIX).filter(f => !info.knownKeys.has(f.key));
    const ok = info.problems.length === 0 && hard.length === 0;
    console.log((ok ? '✔ ' : '✘ ') + '⑥ 真矩阵 + 真登记表：硬 FAIL 必须归零  → '
      + (ok ? `0 硬 FAIL，${info.knownKeys.size} 条 KNOWN-RED（输出仍显示 FAIL 行）` : `${hard[0] && hard[0].key} ${info.problems[0] || ''}`));
    if (!ok) bad++;
  }
  process.exit(bad ? 1 : 0);
}

/* ── 已知红灯登记表（2026-12-01，propose 345 / critique 346）────────
 * 不是为了把红洗白，是为了不让一条平台限制把闸门永久钉死。四条硬规则：
 *   ① 豁免必须人批：每项要 approvedBy + approvedRe，且能在某个 *-decision 通道里核到一条 human 卡签的 approve；
 *   ② 退 0 必须刺眼：banner 写明几条 KNOWN-RED；每项要 measuredAt + reading，reason 不许写「未测」；
 *   ③ stale 双向：登记项对应格子变成 PASS / SKIP / NA 都要退 1；
 *   ④ recheckWhen 只收结构（{versionChangedFrom} 或 {by:YYYY-MM-DD}），自由文本一律不收。
 * 红照显：输出里那些格子仍然是 FAIL，只是机器不再被它挡住。
 */
// 这几个路径故意写成 function 声明（会被提升），不用顶层 const：
// 自检块在文件前面就会调 checkKnownReds，const/箭头函数那一刻还在 TDZ 里
// （已踩两次：ReferenceError: Cannot access 'knownRedsPath' before initialization）。
function toolsDir() { return path.dirname(fileURLToPath(import.meta.url)); }
function busRoot() {
  return process.env.SHUTTLE_ROOT ? path.resolve(process.env.SHUTTLE_ROOT) : path.join(path.resolve(toolsDir(), '..'), 'bus');
}
function knownRedsPath() { return path.join(toolsDir(), 'known-reds.json'); }

function loadKnownReds(file = knownRedsPath()) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(j) ? j : [];
  } catch { return []; }
}

export function recheckProblem(rw) {
  const hint = 'recheckWhen 必须是 {versionChangedFrom:"x.y.z"}（宿主版本变了就重验）或 {by:"YYYY-MM-DD"}（到这个日期必须重验）；自由文本不收，因为「以后再说」不是条件';
  if (!rw) return '缺 recheckWhen：' + hint;
  if (typeof rw !== 'object') return hint;
  if (typeof rw.versionChangedFrom === 'string' && rw.versionChangedFrom.trim()) return null;
  if (typeof rw.by === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rw.by)) return null;
  return hint;
}

function hardFailsOf(matrix) {
  const out = [];
  for (const [host, cells] of Object.entries(matrix)) {
    for (const c of CRITERIA) {
      const cell = cells[c.id];
      if (cell && cell.v === F) out.push({ host, id: c.id, name: c.name, key: host + '#' + c.id });
    }
  }
  return out;
}

// deps 可注入：自检要用假卡片/假通道/假 approval 集合跑同一套规则
export function checkKnownReds(matrix, deps = {}) {
  const entries = deps.entries ?? loadKnownReds();
  let cards = deps.cards, channels = deps.decisionChannels, approvals = deps.approvals;
  if (!cards || !channels) {
    try { cards = cards || loadCards(busRoot()); } catch { cards = {}; }
    try { channels = channels || listChannels(busRoot()).filter(c => c.endsWith('-decision')); } catch { channels = []; }
  }
  if (!approvals) {
    approvals = new Set();
    for (const ch of channels) {
      let msgs = [];
      try { msgs = readMessages(busRoot(), ch); } catch { continue; }
      for (const m of msgs) {
        const from = m.from && cards[m.from];
        if (m.act === 'approve' && from && from.kind === 'human') approvals.add(m.id);
      }
    }
  }
  const problems = [];
  const knownKeys = new Set();
  for (const e of Array.isArray(entries) ? entries : []) {
    const key = e.host + '#' + e.criterion;
    if (knownKeys.has(key) && e.ok !== false) problems.push(`登记重复：${key}（一条格子只该有一条登记）`);
    const cell = matrix[e.host] && matrix[e.host][e.criterion];
    if (!cell) { problems.push(`stale-entry：${key} 指向的格子不存在——删掉这条登记`); continue; }
    if (cell.v !== F) {
      problems.push(`stale-entry：${key} 现在是 ${cell.v}，不是 FAIL——修好了、或改分类了，都必须删登记（不许把「已知错」重分类成 SKIP 洗白）`);
      continue;
    }
    if (!e.since) problems.push(`登记项缺 since：${key}`);
    if (!e.reason || !String(e.reason).trim()) problems.push(`登记项缺 reason：${key}`);
    else if (/未测|没测|未量|没量|未验证/.test(String(e.reason))) problems.push(`登记项 ${key}：reason 写成「未测」——豁免只给「已量、确认错」，不给「懒得测」`);
    if (!e.measuredAt) problems.push(`登记项缺 measuredAt：${key}（什么时候量的）`);
    if (!e.reading || !String(e.reading).trim()) problems.push(`登记项缺 reading：${key}（用哪条命令量出这个读数的）`);
    const rp = recheckProblem(e.recheckWhen);
    if (rp) problems.push(`登记项 ${key}：${rp}`);
    if (!e.approvedBy) problems.push(`登记项 ${key}：缺 approvedBy——豁免必须人批，agent 不得自开`);
    else if (!cards[e.approvedBy] || cards[e.approvedBy].kind !== 'human') problems.push(`登记项 ${key}：approvedBy=${e.approvedBy} 不是 human 卡`);
    if (!e.approvedRe) problems.push(`登记项 ${key}：缺 approvedRe——要指向 decision 通道里那条 approve 的 id`);
    else if (!approvals.has(e.approvedRe)) problems.push(`登记项 ${key}：approvedRe=${e.approvedRe} 核不到——decision 通道里没有 human 卡的这条 approve`);
    knownKeys.add(key);
  }
  return { entries, knownKeys, problems };
}

// banner 是豁免唯一敢批的前提，所以它自己不许「看起来通了」：
// SKIP 不是 PASS，NA 不是 PASS，KNOWN-RED 也不是 PASS——四个数分开写，一个都不许折进 PASS。
export function gateBanner(matrix, knownKeys = new Set()) {
  const countsOf = (v) => {
    let n = 0;
    for (const [host, cells] of Object.entries(matrix)) for (const c of CRITERIA) {
      const cell = cells[c.id];
      if (!cell || cell.v !== v) continue;
      if (v === F && knownKeys.has(host + '#' + c.id)) continue; // 已知红单列，不混进 FAIL
      n++;
    }
    return n;
  };
  const total = Object.keys(matrix).length * CRITERIA.length;
  const kn = knownKeys.size;
  return `GATE: ${countsOf(P)} PASS / ${countsOf(S)} SKIP / ${countsOf(NA)} NA / ${countsOf(F)} FAIL`
    + (kn ? ` / ${kn} KNOWN-RED` : '') + `（共 ${total} 格）`;
}

const problems = validate(MATRIX, CRITERIA);

const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - [...String(s)].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 2 : 1), 0)));
const hosts = Object.keys(MATRIX);
console.log(pad('判据', 52) + hosts.map(h => pad(h, 20)).join(''));
console.log('-'.repeat(52 + 20 * hosts.length));
for (const c of CRITERIA) {
  const row = hosts.map(h => pad(MATRIX[h][c.id] ? MATRIX[h][c.id].v : '（空）', 20)).join('');
  console.log(pad(`#${c.id} ${c.kind === 'req' ? '[要]' : '[选]'} ${c.name}`, 52) + row);
}

const counts = {};
for (const c of CRITERIA) for (const h of hosts) {
  const v = MATRIX[h][c.id] && MATRIX[h][c.id].v;
  counts[v] = (counts[v] || 0) + 1;
}
console.log(`\n${hosts.length} 宿主 × ${CRITERIA.length} 判据 = ${hosts.length * CRITERIA.length} 格：` +
  Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(' / '));

const redInfo = checkKnownReds(MATRIX);
const failsAll = hardFailsOf(MATRIX);
const reds = failsAll.filter(f => redInfo.knownKeys.has(f.key));
const hardFails = failsAll.filter(f => !redInfo.knownKeys.has(f.key));
for (const r of reds) {
  const e = redInfo.entries.find(x => x.host + '#' + x.criterion === r.key) || {};
  console.log(`  ⚠ KNOWN-RED ${r.key}「${r.name}」since ${e.since}，重验条件 ${JSON.stringify(e.recheckWhen)}，人批 ${e.approvedRe}`);
}
// banner 是给「退 0」看的那一眼：人必须一眼看出现在有几条已知红，且 SKIP/NA 不许被算成 PASS
console.log('\n' + gateBanner(MATRIX, redInfo.knownKeys));

// validate() 里那批「FAIL——不能上线」的消息要按登记表再过滤一遍：登记过的不是硬 FAIL。
// （第一版漏了这层过滤，结果 banner 写着 0 FAIL / 1 KNOWN-RED、程序却还退 1——自己打自己脸。）
const structProblems = problems.filter(p => !/FAIL——不能上线/.test(p));
const allProblems = structProblems.concat(redInfo.problems);
if (allProblems.length) {
  console.log('\n问题：');
  for (const p of allProblems) console.log('  ✘ ' + p);
  process.exit(1);
}
if (hardFails.length) {
  console.log('\n问题：');
  for (const f of hardFails) console.log(`  ✘ ${f.key} ${f.name}：FAIL——不能上线（未登记为 KNOWN-RED）`);
  process.exit(1);
}
console.log('✔ 无空格、无未登记的 FAIL、SKIP/NA 均已给理由' + (reds.length ? `；${reds.length} 条 KNOWN-RED 已人批登记（红仍在，机器不挡）` : ''));
