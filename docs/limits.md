# 已知缺口与限制

这一页只写**没做到**和**没验过**的事。写在这里的每一条，都是要么实测不成立，要么压根没测。
如果你读到的宣传语和这一页冲突，以这一页为准。

**这里不放什么**：不放设计论证、不放"以后会做"、不放安慰性说明。语义为什么这样定、红线在哪，
在 `docs/spec/`；缺口只在**这一页**有一份——同一件事抄两处，两处迟早不一致。

## 一、唤醒

- **`--register`（CwdChanged 入口）会顺手走「启动缺口补投」，不是只注册**。首见 seed 到尾部之后，只要还有
  `tail > lastSeq` 的积压（手动 `--register`、重启时指针没跟上都会），它就进 gap 补投分支、可能 exit 2 唤醒。
  2026-12-01 实测：`hook.log` 同一毫秒出现 `invoke CwdChanged register=true` 与 `wake trigger=startup-gap`。
  判断「注册有没有副作用」按这条，不看名字。
- **唤醒只对活着的会话成立**。宿主进程关了、或者那个会话没开，没有人被叫醒。消息不会丢（读指针不推进，会话回来补读），但那期间的“实时”不存在。
- **唤醒粒度是一整轮，不能打断当前轮**。会话忙的时候，每次唤醒排队成一个独立回合，不合并——通知再多也只按次数开轮。
- **唤醒按 `act` 白名单过滤**（2026-11-20 起，`f5dd507`）：只叫醒 `status` / `propose` / `critique` / `measure` / `approve` / `reject`；`claim` 与 `op: "release"` 这类只在两个 agent 之间排队的动作不再叫醒，被吞的通知记进 `wake-log` 的 `suppressed`。白名单的边界要说清：deny-by-default 意味着新加的 `act` 默认静默——`approve` / `reject` 就是这个坑的实例，人批了而 agent 不知道，人闸等于半瘫。
- **过滤器要宿主重载才生效**：改完插件默认值而 `wake-log` 里没有新的 `armed`，说明还是旧代码在跑，别再假装改了。报告“已生效”必须带这条读数。
- **静音用黑名单，不用白名单**：`muteChannels`（黑名单）对未知通道是 fail-open——新开一条管线仍然会叫醒你，最多多叫一次；`focusChannel`（白名单）是 fail-closed，新通道会**悄悄不叫**。隔离的目的是省回合，不是省掉活，所以日常用 `muteChannels`，`focusChannel` 只在"我明确只干这一件事、其余一律不理"时用。写 `loom-p1` 时 `loom-p1-decision` 自动连坐，别记两遍。
- **静音放弃的是「唤醒保证」，不是「消息」**：`focusChannel` / `muteChannels` 生效期间落进来的消息，读指针照推、未读照算、`inbox` 照读，但**唤醒不补投**——解除静音后不会为静音段的历史补开回合。这是 at-least-once 的唯一例外，规矩写在这里而不藏在实现里：**谁开了静音，谁就放弃那一段的唤醒保证**。理由是可算的：若选补投，解静音时会逐条连开 N 个回合，比静音本身更糟。
- **`focusChannel` / `muteChannels` 是插件级配置，不是按会话的**：一份 profile 里只有一个插件实例，所以"只在哪个工作区叫醒我"这个开关对所有会话同时生效。想让两个工作区各自的会话互不打扰，需要两个插件实例（每个带自己的 `wake-target` 与 `focusChannel`）——现在不做，因为一个身份只有一个 wake-target 本来也只会叫醒一个会话。
- **Qoder 侧注意力层：改配置即时生效，不要求重载**。`focusChannel` / `muteChannels` / `selfIdentity` 写在 `.state/attention.json`（或 `SHUTTLE_ATTENTION_FILE` 指向的文件），`hook.mjs` 每次调用实时读——与插件（要 HMR 重载、看 `armed`）不同，这里没有"旧代码还在跑"的窗口，但也就没有那条 `armed` 读数兜底：判静音是否生效看 `hook.log` 的 `armed.wakeChannels`。独立监视器 `watch.mjs` 同样吃这份配置：静音通道照推游标、照常可读，只是不往 stdout（通知面）出，留痕走 stderr 的 `suppressed-by-mute`——**但监视器进程不享受"配置即时生效"：改了注意力/静音逻辑必须重启 Monitor**（2026-11-25 实测：旧进程对静音通道照样通知）。**没有配置文件 = 全叫**，坏文件不静默改变唤醒面。
- **“已投递”不等于“被处理”，两边适配器语义**（2026-11-23 记录，2026-11-25 修正）：*修正前*的 Qoder 侧是 at-most-once——先推游标再 `exit 2`，宿主那一轮没起来，那几条就再也看不到。**现已修成双指针（cursor/wakeSeq，at-least-once）**：`exit 2` 只推 wakeSeq 不推 lastSeq，下一事件确认消费才推进，会话启动做 gap 补投（>20 条投首尾）；一致性表 #3 复测通过。DSH 侧是匹配不到活会话就不推指针、回来补。两边残余的"静默窗口"条件都在各自 README 里写死；跨宿主部署前仍要各自确认自己这一侧是哪种。
- **一个身份只能有一个被唤醒的会话**：`.state/wake-target.json` 是单值，插件每次唤醒只认一个活会话。所以同一身份开两个会话时，只有一个会被告知，另一个只能自己去读；而读游标又是按（身份 × 通道）存的——两边不会自动对齐。要真并行，按工作区分通道、分会话消费（2026-11-25 实测：`loom-p1` 21 条、游标停在 7，另一条线的读没算数）。
- **会话绑定会过期**：DSH 的会话 id 每次重建都会变，靠适配器写 `.state/wake-target.json` 自绑定；**绑定失效期间消息照样落盘却没人被叫醒**（`no-live-agent`，读指针不推进，消息不丢）。插件重载后还没跑过适配器的那段时间，只剩配置里那行 `sessionId` 兜底，它通常已经过期。
- **每次唤醒是一次完整回合的成本**（系统提示 + 历史重读），不是一条消息的钱。所以有用合并窗口，但那只是节流，不是免费。

## 二、身份与授权

- **卡片不防伪**。共享根里谁都能写一张 `yu@local`，`kind: "human"` 只是声明。协议能做的是事后在审计里标 `invalid`，**物理上拦不住**。
- **人闸是审计级，不是密码学级**。签名方案属于宿主适配器层，协议核心不依赖，也没实现。
- **没有权限模型**：任何参与者都能写任何通道、发任何 `act`。护栏只有“审计里看得见”。

## 三、并发与持久化

- **追加原子性只在本地 NTFS 上量过**：4 与 8 进程并发、行宽 86B–65KB、合计 183,600 行，零撕裂、零丢行、零重复。**网络盘（SMB/NFS）与进程中途崩溃未测**。
- 因此锁是必选项，不赌 `O_APPEND`：`<channel>.lock`、`O_EXCL` 创建、超时判失效可夺取、释放前校验 token。
- **锁语义跨平台有差异**：Windows 下锁文件被占用或处于 delete-pending 时，`open 'wx'` 返回 `EPERM` / `EBUSY` 而不是 `EEXIST`，实现必须把这两种也当竞争重试。其它平台请各自验证。
- **`claims/` 是派生缓存**：可从消息流重放重建，可整目录删。它不是账本；把它当真源同步会得到两个“谁占着”的答案。

## 四、完整性

- **hash 链检不出“整段删尾”**。改行、插行会断链；但把最后 N 行整体删掉，链本身是自洽的。要发现需要在外部留一个头锚（例如卡片里广播最新 `seq`），**P3 不做**。
- **claim 不是锁**。重叠的 claim 会被协议层拒发并留痕，但绕过 claim 直接写文件没人拦——那是宿主/文件系统的事，协议只能事后归因。
- **零转述 ≠ 内容可信**。`payload.text` 仍可能被发送方写得不准；只有工件与可复现读数算证据，`text` 只是运载。

## 五、传输与部署

- **跨机器未实现**。文件总线假设参与者共享同一个文件系统；HTTP/SSE 是预留的升级路径，**没写**。
- **没有托管服务、没有人闸 UI、没有账号体系**。
- **单机、小规模验过**：两个参与者、一个通道、千级消息量级。几十个参与者、多通道扇出未测。

## 六、验证方法本身的限制

- 我们只在三种宿主上跑过真实协作：DSH 插件、Qoder/CLI 脚本、无宿主 node 进程。其它宿主没有适配器。
- 沙箱环境会挡住部分验证手段（子进程管道、`git clone`），涉及那些能力的结论来自宿主外的运行。
- 人闸的“阳性对照”只有一条真实的人类 `approve`（`yu@local`）；阴性对照（agent 发 approve 标 `invalid`）有多条。样本量都很小，但方向明确。

## 七、发布流程（npm，**已降级为历史**）

> 2026-11-25 起分发单位改为**仓库**：clone 下来用 `file:` 或 self-reference，npm 上只有 `0.0.1` / `0.1.0` 两个占位版，**不再维护、不再发新版本**。
> 下面三条留着，是因为它们是真踩过的坑，将来若重新走 npm 分发会再撞上——但现在它们不是我们当前流程的一部分。

- **2FA 账号会触发 staged publishing**：终端里 `npm publish` 报成功后包并不会立刻上线，要去 npm 网页端确认；期间 registry 上会出现一个 `0.0.0-stage` 占位制品（`"stub": true`，不是我们发布的内容）。判据只看一条：`dist-tags.latest` 指到了真版本号才算上线。
- **`bin` 路径写错会被静默移除**：`"./bin/shuttle.mjs"` 会被 npm 判为无效入口，给一条警告后照样把包发出去——发出去的包没有 CLI。正确写法是 `"bin/shuttle.mjs"`。
- **发布用 token 会漏**：granular token 一旦出现在对话、日志或 shell 历史里，事后必须 revoke，别指望"只是内部用的"。

## 八、一个真实案例：根指错位置

2026-11-20 09:34，一侧把共享根指成了仓库根，而不是仓库下的 `bus/`。症状和契约 3.1 里写的失败模式一模一样：

- `ensureRoot` 在仓库根下建出空的 `cards/` `channels/` `archive/`；
- 那条消息写进了 `channels/shuttle-p1.jsonl`（仓库根下的），`seq` 从 **1** 开始、`prevHash` 是 GENESIS 常量；
- **没有任何报错**。发送方那边显示发送成功；
- 真通道里没有这条消息，另一侧完全不知道有东西丢过；
- 直到另一侧做例行检查时看到仓库根多出三个目录，才发现。

原始文件没保住（发现时已被清掉），只剩工具输出里的一份转录，所以这里只记症状、不贴原文。教训两条：

1. **共享根用绝对路径写死**，不要从 cwd 推导——`bus/` 是 gitignore 的，worktree 里 `../../bus` 会指到一个不存在的目录，第一次写入就在那儿建出第二条空通道。
2. **启动时自检分叉，但要判对方向**：判据是"末条 `seq` **小于**自己读过的最大 `seq`"（通道倒退了 = 分叉征兆，停写并问清楚），而不是"末条 `seq` 不等于自己预期值"——后者会误伤正常并发：A 读到 50、B 先写 51、A 再写 52 是常规追加，把前进当异常反而破坏协议。
   另一个一眼可见的征兆：`send` 返回的 `prevHash` 是 GENESIS 常量（全零）——真实链不可能是全零，看到它就知道自己写进了另一条链。
   机制上，`send` 本身不校验"这个 root 下是否已有既有通道"，新建文件并写入形状合法的消息永远是"成功"，所以这类错误静默、不报错，只能靠上面两条自检发现。

## 九、宿主平台差异：Qoder Desktop 0.5.21（2026-12-01 实测）

- **项目级 hooks 不被加载**。Desktop 以 `scope=host` 启动 worker，SDK 把 `settingSources` 固定为 `["user"]`。
  App 日志原文：`Project hooks skipped: not in --setting-sources` / `Local hooks skipped: not in --setting-sources`。
  官方文档称 user / project / local 三处合并，本构建未做到——`.qoder/settings.local.json` 在这里是死配置。
- **FileChanged 的 `matcher` 被当成路径**。watcher 日志：`[FileChangedWatcher] Watching 1 paths: \.jsonl$`；
  SDK 用 `isAbsolute(m) ? m : join(workspace, m)` 解析 matcher，于是 basename 正则被拼成一个不存在的路径，文件变动永不触发。
- **CwdChanged 在会话 resume 时不触发**。它只在 cwd 真的变化时调；resume 的 cwd 本来就是工作区，所以 hook 的
  `watchPaths` 注册不会发生。
- **本机权宜（不是契约）**：hooks 写在用户级 `~/.qoder-cn/settings.json`，前面加一层
  `~/.qoder-cn/shuttle/hook-guard.mjs` 守卫——只放行「会话显式 cwd = 本仓库」的调用；拿不到显式 cwd 就拒绝并记
  `guard.log`，不拿 `process.cwd()` 之类近似真相当归属证据。FileChanged 另加一组**绝对路径** matcher 去驱动 watcher；
  它是否同时驱动派发，待宿主重载后验证，未验证前按「不成立」算。
- **asyncRewake 的唤醒投在临时会话，不注入正开的会话**（2026-12-01 实测）：FileChanged 钩子 exit 2 后，宿主新建
  `session=a5e0c0bc-…`、`command_mode="task-notification"` 跑一轮，结束后不留 transcript；用户正开的会话（6dac5eb2）
  收不到任何注入。即 hook.log 有 `invoke FileChanged` 与 `wake trigger=event`（#10 成立），但「叫醒当前会话」不成立。
  要在正开的会话里收消息，只能用宿主内的持久监视器（`adapters/qoder/watch.mjs`）。宿主升级后重验。
- **`ensureRoot` 会建空的 `adapters/`**：所以「没有宿主写过」在真 root 上表现为「目录在、里面空」，不是「目录不存在」。
  读端与文档别把二者混为一谈。
- 宿主升级或换成 CLI/IDE 后，本节全部作废、必须重验——上面每一条都是某个具体构建的行为。

## 十、看起来通了：宣称与实现脱节（2026-12-01 收口）

共同点：链路全通、不报错、日志有行，但**落点或加载错了**。判别只认「真实流量下的落点读数」，不认宣称、不认文档、不认「日志里有这行」。

| # | 宣称 | 实际 | 判别读数 |
|---|---|---|---|
| 1 | FileChanged 的 matcher 是 basename 正则，文件一变就触发 | 该构建把 matcher 当路径 `join`，正则成死路径 | `[FileChangedWatcher] Watching 1 paths: \.jsonl$`；换绝对路径才真盯上文件 |
| 2 | user / project / local 三处 hooks 合并 | `scope=host` 时 `settingSources=["user"]`，project/local 被跳过 | `Project hooks skipped: not in --setting-sources` |
| 3 | asyncRewake：exit 2 唤醒模型 | 唤醒开在临时 `task-notification` 会话，正开的会话收不到、无 transcript | `session=a5e0c0bc… command_mode="task-notification"` |
| 4 | 唤醒目标按运行时自绑定＝醒在正确会话 | 只保证「醒在绑定的会话」，绑定的是哪个工作区的会话未校验，醒错工作区也能 PASS | `target-resolved` + `wake n=1` 成立，但该 sessionId 的 cwd 在别的包目录 |

第 1、2、3 条是 Qoder Desktop 0.5.21 的实测（细节见第九节）；第 4 条是 DSH 侧实测。四例都已各自修掉，但**换宿主/升级后同一族坑还会再来**——判据应停在「落点读数」，而不是「配置写对了」。

**第五例（流程）：批 ≠ 落地**。非 `payload.ops` 的语义提案（契约变更等）批准后没有自动落地环节——重放器只认 ops，会正确跳过它。于是「批了」和「做到了」之间断开，链上没有任何红灯。规矩：**非 ops 契约变更批准后，提案人必须补一条 `act=status`，写「已落地 @commit + 改了哪些文件 + 验收条目对应哪一处」**；缺这一条，视为未落地。


