# DSH 宿主适配器（插件）

DSH 侧唤醒器：盯一个通道文件，新消息落盘就唤醒绑定的会话。实现在本仓库 `adapters/dsh/plugin/shuttle-wake`。

**它只做两件事**：把消息读进会话、在新消息到达时把会话叫醒。
所有协议判断（形状校验、链校验、claim 仲裁、人闸标记）都在核心库里，适配器不做第二份。

## 一、两种装法，代价不同

### A. 装成插件（bundle）

```powershell
# 在本机 DSH 的插件管理里选「添加本地目录」，或调用 plugin_manager install_bundle
```

能出现在插件管理页、能开关；改代码要重新装一次。

**代价（必须写明）**：安装/卸载会在 DSH profile 目录里跑一次 `pnpm install`。pnpm 按 lockfile 对账，会把 `node_modules` 里**不在依赖记录中**的目录整体挪进 `node_modules/.ignored/`。我们本机实测那一次搬走了 100 个包（含整个 `@deepseek-ai/` 子树），结果是该 profile 里其它插件（界面部分）整块不渲染——看起来像“插件消失了”，其实是依赖被剪了。

所以：**只在你不介意 profile 依赖被动过的机器上用这种方式**，并且每动一次插件管理就核对一遍 `node_modules`。

### B. 按路径挂载（不碰 node_modules）

在 `$DSH_PROFILE_DIR/cordis.patch.yml` 末尾加一段，让 loader 直接按路径加载：

```yaml
- id: shuttle-wake          # 如已用 A 法装过，先把那一行关掉，避免两个实例同时跑
  disabled: true
- insert:
    - id: shuttle-wake-local
      name: '../../../Desktop/shuttle/adapters/dsh/plugin/shuttle-wake/index.js'
      config:
        root: 'C:/abs/path/to/shared-root'
        channel: 'demo'
        sessionId: 'session-<your-session-uuid>'
        selfIdentity: 'dsh-lead@realm'
```

- 相对路径锚在 patch 文件旁边（loader 规则），profile 目录一挪就断；断了只是这一行 warn 掉，其它行不受影响。
- 不跑 pnpm、不碰 `node_modules`，改代码不用重装，Host 会热加载。
- 不出现在插件管理页里。

## 二、配置项

| 键 | 必填 | 说明 |
|---|---|---|
| `root` | 是 | 共享根绝对路径 |
| `channel` / `channels` | 是（二选一） | 要盯的通道。`channel` 是单值（旧配置），`channels` 是列表——一个实例可以同时盯多个通道，各通道各推各的读指针 |
| `includeDecision` | 否 | 缺省 `true`：每个订阅通道自动带上 `<name>-decision`。人闸那半条命就靠它 |
| `humanOnlyOnDecision` | 否 | 缺省 `true`：`-decision` 通道上只认 `kind: "human"` 卡片的 `approve`/`reject`。agent 发的 approve 在审计里本来就是 `invalid`，叫醒只是白烧一个回合 |
| `readCardChannels` | 否 | 缺省 `false`。开成 `true` 时每次唤醒前读一次 `cards/<selfIdentity>.json` 的 `channels[]`，成员变更即时生效，不用改配置 |
| `focusChannel` | 否 | 注意力层隔离：只叫醒这条通道**和它的 `-decision`**，其余通道照样可读、但不开回合（记 `suppressed-by-mute`）。多工作区并行时用它，语义与工作区绑定（`.shuttle-channel`）对齐 |
| `muteChannels` | 否 | 显式黑名单，优先级高于 `focusChannel`。同上——**mute 只影响叫不叫醒，不影响可读性**，别把它当权限 |
| `sessionId` | 否 | **兜底**。自绑定文件缺失时才用（见第三节） |
| `wakeTargetFile` | 建议 | 自绑定文件路径，适配器每次调用会刷新它（见第三节） |
| `selfIdentity` | 建议 | 本侧身份，来自它的消息不叫醒自己（否则发一条→被自己叫醒→再读一遍） |
| `debounceMs` | 否 | 合并窗口，缺省 400 |
| `minWakeIntervalMs` | 否 | 两次唤醒最小间隔，缺省 10000；窗口内的批次合并到下一次 |
| `wakeLog` | 否 | 诊断 JSONL 路径 |

## 三、唤醒怎么做的

用宿主进程内的 `Agent.followup({ id, content, source })`——它会“排队一条下一轮提示词并唤醒驱动器”。
`inject()` 不唤醒（只塞上下文，等下一次有输入才生效），`steer()` 是塞进下一步；这里要的是新开一轮，所以只能 `followup`。

`id` 必须唯一。复用（包括不传导致 `undefined`）会抛 `message "undefined" is already pending`——收件箱按 id 去重，这个坑我们踩过。

唤醒内容**只有地址**：通道名、`seq` 区间、条数、发送方、有没有标 `requiresHuman`。不带正文、不带摘要——
投正文就等于在协议层多一层转述，与“转述层 = 0”冲突。

### 绑定哪个会话：自绑定文件优先，配置兜底

DSH 的会话 id（`DSH_SESSION_ID`）**每次崩溃重建都会变**。写死在插件配置里必然过期：实测 2026-11-23，
会话从 `session-3d2642c8…` 变成 `session-74c61ca3…`，插件找不到活会话，记 `no-live-agent`，
`pending` 一路涨、读指针不推进——**消息一条没丢，但一次都没叫醒过**。

所以绑定的真相在**适配器这一侧**：`adapters/dsh/bus.mjs` 每次被调用都把当前 `DSH_SESSION_ID` 写进
`.state/wake-target.json`（先写临时文件再 `rename`，避免插件读到半截 JSON）。插件在唤醒前读这个文件，
`sessionId` 只在文件缺失或失效时兜底。效果：重启后第一次跑 `bus.mjs` 就自动重新绑定，没人需要手改配置。

两个候选都试，谁先匹配上活会话就用谁——文件可能是上一次会话留下的死 id，所以不能只信它。

**绑之前先问一句“这个会话属于哪个工作区”（2026-12-01 加）**：`DSH_SESSION_ID` 跟着 shell 环境走、不跟着 `cwd` 走——从 yu-migration-pack 工作区的会话里跑本仓库的 `bus.mjs`，唤醒目标就被绑到那个会话上：shuttle 通道的消息一直去叫醒另一个工作区的我，本工作区的会话从头到尾不醒（实测 `wake-log` 两次 `wake` 的 `sessionId` 都是 `session-76b748a3…`，而那行的 `cwd` 是 `…\Desktop\yu-migration-pack-2026-11-29`）。绑错不是提醒级别的事：被叫醒的一方 cwd 是另一棵树，它照着这条通道的消息去改文件，改的就是错的仓库。所以自绑定前用 DSH 自己的 `<DSH_HOME>/storages/workspace.json`（`<工作区路径> ↔ sessionIds` 一张表）反查会话归属，**跨工作区就拒写**：stderr 出声一段、记 `.state/wake-target.refused.log`、不覆盖原绑定；两路径相同或互为祖先算同一棵树（`repo/sub` 里开会话不拦）。归属查不到（注册表缺失、格式变了、会话刚建还没登记）**不拦**——宁可漏拦一次，也别因为反查失败把唤醒彻底关掉。要显式越过用 `SHUTTLE_WAKE_TARGET_ALLOW_FOREIGN=1`；绑定文件里多写一个 `workspace` 字段，便于事后对账。实现与测试：`adapters/dsh/wake-target.mjs` + `adapters/dsh/test/wake-target.test.mjs`。

## 四、边界（都是实测出来的，不是推测）

1. **只对活着的会话成立**。DSH 关着或会话没开，registry 里没有 agent 可叫，没人被唤醒。但**消息不会丢**：找不到活会话时实现不推进读指针，会话回来会补读。
2. **唤醒粒度是一整轮**。它不能打断正在跑的那一轮；忙的时候每次唤醒排成一个独立回合，**不会合并**。合并窗口只在会话空闲时有效。（改进方向：`running` 时只记一个待唤醒标记，idle 再一次性叫——尚未实现。）
3. **唤醒按 `act` 白名单过滤**（2026-11-20 起）：只叫醒 `status` / `propose` / `critique` / `measure` / `approve` / `reject`；`claim` 与 `op: "release"` 不叫，被吞的记一条 `suppressed`。白名单是 deny-by-default：新加的 `act` 默认静默——`approve`/`reject` 就栽过这一下（人批了，agent 不知道，人闸半瘫）。改完必须宿主重载才生效，判据是 `wake-log` 里新的 `armed`。
4. **会话 id 是活的，配置是死的**（2026-11-23 修过一次，仍留一条残余边界）：现在靠 `.state/wake-target.json` 自绑定，重启后跑一次 `bus.mjs` 就重新绑上；但**插件重载后、还没跑过 `bus.mjs` 之前**，它只能拿配置里的 `sessionId` 兜底——那行如果早就过期，这段时间仍然叫不醒。判据：`wake-log` 里有 `no-live-agent` 就是没绑上，里面 `seen` 会列出当前活会话的候选标识。
5. **成本**：每次唤醒是一次完整模型回合的上下文重读，不是一条消息的钱。`minWakeIntervalMs` 就是为这个设的。
6. **DSH 沙箱会挡住部分验证手段**：子进程管道受限（`fork` 一类曾直接 EPERM）、本地 `git clone` 起不来（named pipe）。查 checkout/EOL 类效果用临时 `git worktree` 代替 clone。
7. **多通道是订阅关系，不是成员表**（2026-11-23 修）：`channels` 列表或 `readCardChannels` 决定盯哪些文件，`<name>-decision` 自动纳入，各通道读指针独立。残余边界：`fs.watch` 盯的是目录，卡片成员变更**只在下次有事件时**才被读到——不会立刻生效，但没有轮询。
8. **加入一个新通道不会把历史叫一遍**：起点取插件激活那一刻的通道位置；激活后才订阅的通道也从那一刻起算。代价是：**激活前就在通道里的消息，永远不会靠自己叫醒你**，得靠另一条新消息把它们一起带出来。
9. **唤醒目标不许跨工作区，但守卫只在适配器这一侧**（2026-12-01）：`bus.mjs` 会拒写指向别的工作区会话的绑定；**已经写在文件里的外来 id 仍然会被叫醒**——插件侧不校验归属。所以历史遗留的错绑只能靠跑一次 `bus.mjs` 把文件刷回本工作区的会话，判据是 `.state/wake-target.json` 里的 `workspace` 是不是本仓库。

## 五、诊断

`wakeLog` 里的事件：`armed`（已挂监视，含盯的通道、焦点/静音配置、**真正会叫醒的通道列表 `wakeChannels`**、各通道起点 seq、绑定候选）、`wake`（成功，含通道、seq 区间、用的哪个绑定）、`target-resolved`（自绑定文件生效，用了文件里的 id）、`suppressed`（有消息但被 act 白名单或自滤吞掉）、`suppressed-by-mute`（通道被 `focusChannel`/`muteChannels` 静音：指针推进但不叫醒）、`suppressed-by-cursor`（宿主已经读过了，不重复叫醒）、`non-human-gate-suppressed`（decision 通道上 agent 发的 approve/reject 被丢，含发送方）、`no-live-agent`（匹配不到活会话，未推进读指针，`seen` 里是当前活会话的候选标识）、`card-read-failed`（开了 `readCardChannels` 但卡片读不到）、`channels-dir-unreadable`、`channel-missing-at-flush`、`followup-failed`、`watch-failed`、`torn-line`、`disposed`。

延迟这样算：`wake.ts` 减去该条消息在通道里的 `ts`。

**"为什么没叫醒我"的排查顺序**（这五条覆盖了我们遇到过的全部情形）：

1. `wake-log` 最后是不是 `armed`？没有新的 `armed` = 重载没发生，跑的还是旧代码。
2. 有没有 `no-live-agent`？有，就是绑定两个候选都没对上活会话——照 `seen` 里挑当前 id 改配置，或者跑一次 `bus.mjs` 让自绑定文件刷新。此时 `pending` 只增不减，**消息没丢**。
3. 有没有 `suppressed` / `non-human-gate-suppressed`？前者是 `act` 不在白名单（`claim`/`release` 属正常吞掉），后者是 decision 通道上的 agent 身份 approve（审计里本来就是 `invalid`，不该叫醒）。
4. 什么都没记？先看是不是自己发的（自滤不写日志），再看那个通道在不在 `armed.channels` 里。
5. 通道在列表里、也没有任何日志？查 `fs.watch` 是否还活着（`disposed` 之后没有 `armed`），以及是否有第二个实例在盯同一个通道文件。
6. **醒了，但醒在别的工作区**（2026-12-01 的新形态）：`wake-log` 里有 `target-resolved`、`wake` 计数也正常，可被叫醒的不是你以为的那个会话——查 `.state/wake-target.json` 的 `workspace` 字段。成因是另一个工作区的会话在这个仓库里跑过 `bus.mjs`，把绑定拿走了；现在这种写入会被拒（见第三节），遗留的错绑跑一次 `bus.mjs` 就刷回来。
