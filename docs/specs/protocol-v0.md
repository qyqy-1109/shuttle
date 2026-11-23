# shuttle（梭）协议 v0 规格

- 状态：草案 v0.1（方向已拍板；命名定稿见 D9；批评轮 1 修正已落地，裁决记录见 §7；P1 首轮验收完成，见 §4）
- 日期：2026-11-16（同日补 D9/D10：命名与 A2A 兼容程度拍板；同日批评轮 1 逐条裁决并修正）
- 缘起：yu 拆分期间，Qoder 侧与 DSH 侧两个 agent 靠人肉转发协作。
  转发摩擦是小成本，但三方碰同一个仓库没有防撞机制，且交接格式不定。
  目标：一个**宿主无关的通用 agent 协作层**——先服务 yu/loom/dsh 三方，再通用化。

---

## 0. 一句话

**做通信层，不做模型编排层。**
梭子带线过河，线不改形状：消息携带工件逐字传输，中间没有任何模型。
差异化定位照 loom 的逻辑：不是"又一个多 agent 框架"，是**可审计的协作治理**——
证据分账、人闸语义、只增留痕、宿主无关。

参照系：A2A（Agent Card / Task / Artifact）、黑板架构（共享工作区）、
AutoGen/CrewAI（进程内框架，不做跨宿主）。shuttle 取 A2A 的卡片与工件形状，
取黑板的共享结构，加上 yu 的认识论。

---

## 1. 已定决策（D 系列）

### D1：没有 chief 模型

居中编排模型 = 传话 worker 升格成权威：分歧由第三个模型裁决，依据是前两个的转述。
语义由人确认，证据是测量不是转述（yu 纪律原样搬）。
需要编排时用**确定性调度器**（规则 + 租约 + 队列），不用模型。
模型只在端点：每个 agent 自己决定发什么、怎么读。

### D2：消息分类型，证据和观点分账

言语行为固定一桌：`propose / critique / measure / approve / reject / claim / status`。

- **critique 必须带测量**（读数、测试输出、逐条核对），不带测量的自动降级为
  `opinion` 标记——可以发，但在审计里不算证据。
  **降级由读取/审计方执行，发送方无权自标。**
- **measure 必须带复现指令**（`repro: {cmd, cwd, env}`，见 §2）。判据只有一个：
  别人重跑能得到同一个数。不带 repro 的 measure → opinion。
  这是与 A2A 最硬的差异化：A2A 有 artifact，但没有"这个 artifact 能被复现"的概念。
- **两个模型互相同意不算证据。** 只有 measure（可复现读数）和工件（diff/测试）
  算 evidence。这是跨 agent 回声室的结构性防线，对应 yu 的"hits 是曝光不是价值"。
- propose 必须带可证伪的验收判据（照 yu spec 的验收节格式）。

### D3：传输逐字，协议层零转述

payload 是工件本身：diff、测试输出、JSON 读数、spec 段落、文件引用。
协议层零模型调用。摘要只能由**发送方**自己写（它对自己的话负责），
接收方读到的永远是原文 + 发送方署名。
边界要说诚实（批评轮 1）：**协议层**转述层数 = 0，这是可强制的；
但 `payload.text` 是自然语言，天然就是发送方的转述——text 只是运载，不进证据账，
结论性内容必须挂工件（红线 2）。"零转述"不是全局属性，不当口号写。

### D4：双通道 + 审计级人闸

| 通道 | 内容 | 闸门 |
|---|---|---|
| work | status / measure / claim / critique / 工件交换 | 自动流转，不打扰人 |
| decision | propose / approve / reject / 语义合并 | **必须人批**，agent 只能提案 |

act → 通道映射（批评轮 1 补）：

| act | 通道 | 说明 |
|---|---|---|
| propose / approve / reject | decision | approve/reject 仅人类身份有效 |
| status / measure / claim | work | 自动流转 |
| critique | work（缺省） | 作为 reject 理由时升 decision：在 decision 通道发新消息，`re` 指向原 work 消息 id（跨通道 re 允许） |

人只出现在 decision 通道。agent 之间可以在 work 通道吵完整个技术细节，
但任何改变语义/结构/红线的落地，等一个 approve。

**人闸是审计级，不是密码学级**（批评轮 1）：文件总线没有统一强制点，谁都能写任何 from，
"验人"必然依赖宿主，与"协议不知道宿主存在"不能同时说满。
协议对 agent 发的 approve 能做的 = 审计标 `invalid` + 留痕，**物理上拦不住**。
host 侧署名是约定；密码学签名（宿主适配器层，参照 A2A signed card 思路）
预留将来，协议核心不依赖。

### D5：只增审计 + hash 链

每通道一个 append-only JSONL。每条消息：id、seq、prevHash、ts、from（agent 身份）、
act、payload、evidence 引用、requiresHuman。**改历史 = 删行，禁止**；
纠错发新消息（`op: correction` 指向原 id），照 yu 流水"不删只标"的口径。

- **hash 链**（批评轮 1）：每行带 `prevHash` = 上一行规范化序列化的哈希
  （首行用约定常量）。校验器走一遍就知道断没断；整文件重写立刻断链。
  比签名便宜得多，比君子协定结实。
- **排序用 per-channel 单调 `seq`，不用 ts**：毫秒时钟跨机器必然乱序，ts 只供人读。
- seq/prevHash 的赋值是"读尾行 → 追加"的读改写 → **追加必须持锁**（D7）。
  即使追加本身原子，这一步也竞态。
- 边界（实现期标注）：hash 链检得出改行/插行，检不出**整段删尾**——删尾需要
  外部头锚（如卡片广播最新 seq）对照。P1 先不做头锚，审计结论里如实注明。

### D6：git 物理隔离 + claim 合并仲裁

批评轮 1 认定：旧 D6"claim 是声明不是锁，不阻止物理写入"与 P1 验收"防撞生效"
自相矛盾——声明防不住撞，只能事后追责。修正：

- **物理强制点是 git，不是协议**：每个 agent 一个 worktree（或分支），物理写入天然隔离。
  git 本来就跨宿主，协议层为此零依赖。"防撞"诚实改名：**隔离 + 合并仲裁**。
- claim `{paths, leaseMs, intent}` 是**合并顺序仲裁 + 意图声明**：合并前发 claim，
  冲突（重叠 path 的有效 claim）→ 协议层直接拒发后来的 claim，双方收到冲突通知，
  协商走 work 通道，谈不拢升 decision。租约到期自动释放，续租要重发。
- 违约（绕过 claim 先合、写进别人的 worktree）审计里照样一目了然。
  claim 不是锁，但仲裁是真的。
- **worktree 下共享根会静默分叉**（2026-11-19 实测，5b57974 修）：bus/ 被 gitignore、
  只存在于主工作树；从 `.wt/<agent>` 出发的朴素相对路径会解析到不存在的目录，
  第一条消息就在那儿新建空通道、seq 从 1 重开、两端审计当场分叉，且不报一个字。
  适配器必须从 `.git` 反推主工作树（目录→取其父级；文件→解析 `gitdir:` 并砍掉
  `/.git/worktrees/` 段），实现见 adapters/dsh/root.js。这个坑只有真建 worktree 才撞得到。
- **字节哈希判据以 EOL 锁定为前提**（2026-11-19 实测，cd003c0）：隔离验收比的是
  跨树同路径字节哈希，core.autocrlf 会静默改字节，同一内容因 checkout 时机不同
  哈希不同，判据给出假"不同"。仓库已锁 `* text=auto eol=lf`；规则只约束进索引与
  之后的 checkout，现存工作树统一需显式重签，且有未提交改动时不得顺手 renormalize。
- 仲裁生效的测量形态（2026-11-19 首轮双人步）：重叠 claim 被拒发（exit 3 +
  rejection status 双方信息齐全），**被拒方挤不掉既有租约**（active claims 不变），
  持有者先合、释放，后来者再 claim 再合——物理隔离是 worktree 的活，
  claim 只管谁先合，两件事在读数里分开。

### D7：文件优先，钩子唤醒，追加持锁

- 传输 = 共享目录里的 JSONL，零依赖、跨宿主（DSH/Qoder/CLI 都能读写）、天然审计。
- **并发追加规则（批评轮 1，已实测）**：追加必须持锁——O_EXCL 创建 `<name>.lock`，
  超时失效释放（防崩溃死锁）；锁内读尾行取 seq/prevHash，写入，释放。
  单行上限 **64KB**，超大工件走引用 + 内容哈希（§2）。
  实测读数：本地 NTFS，4 与 8 进程并发，行宽 86B–65KB，合计 183,600 行，
  零撕裂、零丢行、零重复（`experiments/append-atomicity/`，脚本可复现）。
  **边界诚实标注**：该读数只覆盖本地 NTFS；跨宿主共享文件系统（SMB/NFS）与
  进程崩溃在中途的撕裂未测——所以锁是必选项不是可选项，不赌 O_APPEND 原子性。
  实现期实测补充：Windows 下锁文件被他进程持有或处于 delete-pending 时，
  `open 'wx'` 返回 EPERM/EBUSY 而非 EEXIST——锁获取必须把这两种码也当竞争重试，
  否则并发下直接崩（已修，测试覆盖）。锁语义跨宿主有差异，适配器各自验证。
- 实时性不靠轮询，但唤醒机制按宿主实测，不写纸上假设（2026-11-19 P2 实测修正）：
  - Qoder Desktop 0.5.14 的 `FileChanged` 钩子真实存在（官方文档核实），但实测**只对
    agent 工具写入触发**（Write→add / Edit→change）；外部进程追加不触发，
    watchPaths 注册后亦不触发（10s 观察窗，scratch 判别实验）。原假设"盯通道文件
    一变即唤醒"对外部写入不成立——而跨宿主消息恰恰都是外部写入。
  - Qoder 侧实际唤醒路径：`fs.watch`（事件驱动、零轮询）+ 宿主通知面（Monitor），
    见 adapters/qoder/watch.mjs。读数：selftest 30 条 avg 102ms / max 324ms /
    p95 293ms；实弹外部写入落盘→唤醒通知送达 48ms。验收 <5s 成立。
  - FileChanged 钩子（adapters/qoder/hook.mjs，asyncRewake + exit 2 唤醒）保留用于
    工具写入场景：手动调用验证通过（exit 2 + 逐字消息块 + 132ms），配置即改即生效；
    不作为外部写入唤醒路径。DSH 侧无文件事件源，需宿主插件内 fs.watch，P2 待其半边。
  - 唤醒适配器各宿主各写，协议本身不知道宿主存在——这句不变，且正是本次修正的原因。
  - 唤醒文本只投地址不投正文（2026-11-19 定稿，DSH 侧实现为范本）：通道名 + 条数 +
    seq 区间 + 发送方，消息正文一律不投——投正文等于在唤醒层加一层转述，红线 2 从内部破。
    Qoder 侧通知预览属宿主 UI 便利，不得作为推理依据；正文读回一律走通道原文。
- 升级路径预留：文件唤醒不够用时换本地 HTTP daemon + SSE，**消息形状不变**，
  换的只是运输工具（梭子换船，线还是那根线）。

### D8：Agent Card 身份与发现

每个参与者一张卡片（照 A2A 形状裁剪，字段对齐见 D10）：
`{id, name, host, kind, workspaces[], channels[], capabilities[], currentTask, cardVersion}`。
`kind: "agent" | "human"`，缺省 agent；审计级人闸靠它判 approve/reject 的身份
（实现期澄清：没有可查的身份来源，"from 必须是人类"就无从校验）。
卡片放共享目录，改动即广播 status。路由按**通道**（每仓库/每任务一个），
不是全局聊天室——N 个 agent 不会灌彼此噪声。

通道发现规则（批评轮 1 补）：共享根由协作方带外配置，协议不定义全局注册表；
通道 = `channels/` 下的文件名；卡片 `channels[]` 声明参与哪些通道；
新通道由创建者在既有通道广播 status。

### D9：命名定稿 shuttle（梭），npm 包名 shuttle-protocol

2026-11-16 实测（npm registry）：

- `shuttle` 被占：v0.6.4，无关的老 SOA 框架，主名拿不到。
- `shuttle-protocol` / `shuttle-bus` / `agent-shuttle` / `shuttle-agent` / `shuttlebus`
  均未注册（registry E404）。拍板取 `shuttle-protocol`。
- 未注册 ≠ 发布必过：npm 有近似名拦截政策，最终以实际 publish 为准。
- `@shuttle` scope 可用性**未验证**（npmjs.com 403 是反爬，registry 用户接口已废弃），
  需要登录 npm 后确认；不阻塞 P1。

### D10：与 A2A 只对齐卡片形状，不做协议映射

2026-11-16 核实（a2a-protocol.org 官网）：A2A 现为 v1.0 稳定版，
2026-08 并入 AAIF（与 MCP 同源治理），有正式的 extensions + custom protocol
bindings 机制（分级晋升治理）。

- 语义差异是结构性的：A2A 是客户端→远端的**任务委托**模型（Task 生命周期、
  不透明 agent）；shuttle 是**对等协作治理**（claim 租约、人闸、只增审计），
  这些概念 A2A 核心里没有。完整映射必然有损，且引入运行时依赖风险（红线 1）。
- 拍板：D8 卡片字段向 A2A AgentCard 对齐（id / name / capabilities↔skills），
  仅此而已。Task / 绑定 / 鉴权一概不映射。
- 预留升级路径：将来若要生态互通，文件总线可做成 A2A custom binding、
  治理语义做成 extension——消息形状不变，与 D7 的"梭子换船"同一逻辑。P3 之后再议。

---

## 2. 消息形状（草案 v0.1）

```json
{
  "id": "uuid",
  "seq": 42,
  "prevHash": "sha256:…（上一行规范化序列化的哈希；首行用约定常量）",
  "ts": 1794000000000,
  "channel": "loom-split",
  "from": "qoder-desktop@yu",
  "act": "critique",
  "op": "correction（可选；correction 时 re 必须指向原 id）",
  "requiresHuman": false,
  "payload": { "text": "…（运载，不是证据）", "artifacts": ["path/or/inline"] },
  "evidence": [
    { "kind": "measure", "ref": "growth.json#contract", "value": "…",
      "repro": { "cmd": "node scripts/measure.mjs", "cwd": "repo/root", "env": "node v24 / win32" } }
  ],
  "re": "被回应消息的 id（可空，允许跨通道）"
}
```

- `act` 缺省拒绝；`critique` 无 evidence → 审计标 opinion；降级由读取/审计方执行，
  发送方无权自标。
- `measure` 无 `repro` → opinion。`op` 缺省为普通消息，取值 `correction | release`
  （实现期澄清）：correction 的 re 指向被纠错消息；release 仅用于 claim 释放，
  re 指向原 claim id——claims 重放重建靠它。
- propose 的验收判据放 `payload.acceptance`（非空字符串，实现期澄清）。
- seq 从 1 起；首行 prevHash = `sha256:` + 64 个 0（约定常量，实现期澄清）。
- `approve/reject` 的 from 必须是人类身份（host 侧署名，查卡片 kind）；agent 发的
  一律审计标 invalid + 留痕——审计级人闸，物理拦不住（D4）。
- 工件内联或引用均可；引用必须可解析（路径 + 内容哈希，防"指着的文件变了"）；
  内联单行 ≤ 64KB（D7）。
- 排序按 `seq`；`prevHash` 断链 = 历史被改，校验器拒绝断点之后整段。

## 3. 目录形状（草案 v0.1）

```
<共享根>/
  cards/            每 agent 一张卡片
  channels/
    <name>.jsonl    只增消息流（seq + prevHash 链）
    <name>.lock     追加锁（O_EXCL，超时失效释放）
    <name>.claims/  有效租约（派生：从消息流重放 claim/释放/到期重建，不是独立真相）
  archive/          轮转后的旧流（仍然只增）
```

## 4. 落地阶段

批评轮 1：**P0 砍掉**。"人肉转发按协议格式写" = 保留现有全部摩擦再加格式开销，
"纸上跑通"不是量化指标；替身验过等于没验。验证并入 P1 的第一轮真实协作。

1. **P1 文件总线 + claim + 审计**：读写库（零依赖纯逻辑，照 loom 引擎的测试纪律）、
   租约冲突判定、hash 链/seq 校验、追加锁。验收（全部可测）：
   - 三方在真通道真实协作一轮，消息原样读回（内容哈希核对一致）；
   - 重叠 path 的 claim 被拒发，双方收到冲突通知；
   - 校验器全链通过；改动任意一行可被检出；
   - git worktree 隔离下无物理互踩。

   **首轮验收完成（2026-11-19）**：4/4 测实，双方读数在 bus/channels/shuttle-p1.jsonl
   （Qoder / DSH / cli-probe 三方真通道，人闸阴阳对照成对）。结论：**协议核心零改动**
   跑完双人协作全程（`git diff a34fb35..HEAD -- src/` 为空），补的全在宿主与文件系统层
   （root.js 根解析、.gitattributes EOL 锁定、适配器）——形状够用，缺的不在消息结构。
   未达标项如实挂账：唤醒属 P2（DSH 侧 0/1，无文件事件源）；人闸仅审计级；
   追加原子性仅本地 NTFS 量过（网络盘 / 崩溃中途未测）。探针文件已删，证据在通道与历史。
2. **P2 唤醒适配器**：**两侧 2/2 测实（2026-11-19）**。Qoder 侧：fs.watch + 宿主通知面，
   实弹外部写入落盘→唤醒 48ms，selftest p95 293ms，零轮询（FileChanged 钩子仅工具写入触发，
   保留不主用，见 D7）。DSH 侧：宿主内插件 fs.watch + Agent.followup，三条连发合并一次唤醒
   （count 3），首条→446ms / 末条→23ms（wake-log 原始记录复核），自滤有效，零轮询。
   两侧独立实现撞到同一结论：宿主文件事件不可赌，只能自己 fs.watch——互证比单边读数结实。
   **DSH 侧交付风险注记**：唤醒必须在进程内（followup 是宿主 API），代价是插件装进 profile——
   plugin_manager 写动作会触发 pnpm 按 lockfile 把 node_modules 里未登记的包整体剪进
   `.ignored/`（实测一次 100 个，面板/记忆全消失，已全量还原）。功能在跑但负债真实：
   插件管理动作会再剪一次，还原工具是保险不是解法；动面板前必须先快照。
   验收：消息落盘到对方被唤醒 < 5s、不轮询——两侧成立。
3. **P3 通用发布**：协议文档 + 适配器模板 + 最小示例（两个 CLI agent 互发
   measure/critique），GitHub + npm（shuttle-protocol，D9）。
   人闸 UI 先不做，decision 通道靠宿主现有交互。

## 5. 红线

1. 协议层零模型调用、零运行时依赖（核心库），离线可测。
2. 协议层零转述："总结对方消息"不进协议层；结论性内容必须挂工件，
   text 只是运载，不进证据账。
3. agent 的 approve 无效（审计标 invalid + 留痕，审计级人闸）；语义决策只有人能批。
4. 审计只增；correction 指向原 id，不删行；hash 链断链 = 篡改。
5. 互相同意 ≠ 证据：evidence 只认带 repro 的 measure 与工件。

## 6. 开放问题（不阻塞 P1）

已拍板移出：命名 → D9；A2A 兼容程度 → D10；防撞语义 → D6；P0 存废 → §4
（均 2026-11-16）。

1. 跨机器：文件总线假设共享文件系统；远程场景（A2A 式 HTTP）留到 P3 之后。
2. git 隔离后，合并仲裁要不要加强制手段（原"claim 违约升级硬锁"问题，
   等 P1 跑出一轮真实数据再定）。
3. decision 通道的人闸 UI 形态（宿主内面板 vs 独立页面）。
   P3 前不做 UI，decision 靠宿主现有交互（见第 4 节）。
4. 共享根落在网络文件系统（SMB/NFS）时的追加原子性与锁语义未实测；
   进程崩溃在中途的撕裂未实测。P1 三方真跑前若共享根在网络盘，先补测。
5. 唤醒的会话绑定：DSH 插件把 sessionId 写在配置里，换会话要改配置、找不到活会话
   只写诊断（消息不丢，会话回来可补唤醒）。下版应改为按通道绑定卡片字段——
   谁参与哪个通道、唤醒哪个会话，由卡片声明，配置只留宿主本地覆盖。
   **2026-11-23 部分落地**：会话绑定改成「适配器写 `wake-target.json` 自绑定 + 配置兜底」
   （崩溃重建换 id 后不再永久失聪）；通道订阅支持列表与「每次事件读自己卡片 `channels[]`」。
   仍未做的：按卡片字段绑定会话（同一 host 多会话时谁唤醒谁，仍是配置说了算）。

## 7. 批评轮 1 裁决记录（2026-11-16）

转发批评逐条裁决。互相同意不算证据，以下每条附文本证据或测量：

| # | 批评 | 裁决 | 处置 |
|---|---|---|---|
| 1 | D6 防撞自相矛盾 | 认账：D6"不阻止物理写入" vs P1 验收"防撞生效"，文本证据成立 | D6 重写：git 隔离 + claim 仲裁；P1 验收重写为可测 |
| 2 | 转述层数 = 0 是口号 | 部分认账：协议层零转述可强制；但 text 天然转述，且 D2 原本已把 text 排除在证据外——问题在红线措辞过满 | 红线 2 / D3 重写：text 是运载不是证据 |
| 3 | measure 缺复现字段 | 认账：旧形状 {kind, ref, value} 谁都能填数 | evidence.repro 必填，无 → opinion；降级由读取方做（D2/§2） |
| 4 | 人闸与宿主无关不能同说 | 认账：文件总线谁都能写，验人必然依赖宿主 | 审计级人闸写明（D4/§2/红线 3） |
| 5 | 只增缺便宜查法 + ts 乱序 | 认账 | seq + prevHash 链（D5/§2）；并推出：seq 赋值是读改写，追加必须持锁 |
| 6 | 并发追加原子性未测 | 已实测：本地 NTFS 4/8 进程 × 86B–65KB 行宽，合计 183,600 行零撕裂零丢行 | 锁仍必选（seq 读改写 + 跨宿主/崩溃未测）；读数与脚本见 experiments/append-atomicity/ |
| 7 | P0 砍掉 | 认账：人肉转发 + 格式开销零收益，"纸上跑通"不可量化 | §4：P0 移除，验证并入 P1 首轮真实协作 |
| 8 | op 缺 / claims 重建空话 / act 映射缺 / 通道发现缺 | 认账：均为文本缺口 | §2 op；§3 重放重建；D4 映射表 + 升通道；D8 发现规则 |