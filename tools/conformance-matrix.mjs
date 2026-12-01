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
    15: { v: S, why: '只量过「醒在绑定的那个会话」（wake-log 的 sessionId 与 wake-target 一致）；「绑定的会话 == 操作者正在用的会话」DSH 不自报，无法自动判。需人工核一次后回填：人工确认后把 v 改成 P 并在 why 写核对时刻与 sessionId' },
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
  process.exit(bad ? 1 : 0);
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

if (problems.length) {
  console.log('\n问题：');
  for (const p of problems) console.log('  ✘ ' + p);
  process.exit(1);
}
console.log('✔ 无空格、无 FAIL、SKIP/NA 均已给理由');
