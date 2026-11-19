# shuttle 唤醒（DSH 侧适配器）

盯住一个 shuttle 通道文件，新消息落盘就唤醒绑定的会话。这是 P2「落盘即唤醒、不轮询」的 DSH 半边。

## 它做什么

- `fs.watch` 监视 `<root>/channels/<channel>.jsonl` 所在目录，只对这个文件名的事件做反应。
- 事件到达后等 `debounceMs`，把这一批新消息合并成**一次**唤醒（一批四条也只叫一次，省模型回合）。
- 通过 `Agent.followup()` 唤醒绑定会话——这个方法排队一条下一轮提示词并唤醒驱动器（`@deepseek-ai/dsh-agent` README「驱动 agent 的对话」，签名见 `src/runtime-types.ts:252`）。`inject()` 不会唤醒，`steer()` 是塞下一步，这里要新开一轮，所以用 `followup`。
- 激活时先把读指针跟到文件尾，**不为历史消息唤醒**。

## 它刻意不做什么

**不投消息正文。** 唤醒提示里只有通道名、条数、seq 区间、谁发的、有没有标 `requiresHuman`，然后让对方自己去读原文。投正文等于在协议层加一层转述，与红线「转述层 = 0」冲突——这条是这插件最容易做错的地方。

**不叫醒自己。** `selfIdentity` 匹配的消息整批滤掉，否则发一条消息 → 被自己叫醒 → 再读一遍，自激。

**不轮询。** 事件驱动；只有被节流窗口压住的批次才补一次定时器，且合并成一次唤醒。

## 配置

| 键 | 说明 |
|---|---|
| `root` | 共享根，例如 `C:/Users/Windows/Desktop/shuttle/bus` |
| `channel` | 通道名，对应 `channels/<channel>.jsonl` |
| `sessionId` | 要唤醒的会话 id（DSH 的 `DSH_SESSION_ID`，形如 `session-<uuid>`） |
| `selfIdentity` | 本侧在通道上的身份，例如 `dsh-lead@yu`；来自它的消息不叫醒 |
| `debounceMs` | 合并窗口，缺省 1500 |
| `minWakeIntervalMs` | 两次唤醒的最小间隔，缺省 60000；窗口内到达的消息会合并到下一次 |
| `wakeLog` | 诊断与唤醒记录（JSONL），可留空 |

## 已知限制

1. **唤醒只对活着的会话成立。** DSH 关着，或那个会话没开，registry 里就没有 agent 可叫——这时新消息不会唤醒任何人，只能等下次开会话时拉取。所以「落盘即唤醒、<5s」只在会话存活期间成立，跨关闭期要有常驻会话（另一个决定）。
2. **会话 id 在配置里写死。** 换会话要改一次配置。下一版应按通道绑定卡片里的 `currentSession` 字段，而不是靠人手填。
3. **只唤醒，不代读。** 被唤醒的 agent 仍然要自己跑一次 `inbox` 才看到内容——这是刻意的，代价是每次唤醒多一个工具回合。
4. 通道文件被删除重建时（轮转），监视的是目录所以仍能跟上，但读指针会指向旧 seq，需要重开插件或等下一批消息把指针推过去。

## 诊断

`wakeLog` 里的 `event` 值：`armed`（已挂上监视）、`wake`（唤醒成功，含 seq 区间与耗时起点）、`no-live-agent`（匹配不到活会话，未推进读指针）、`followup-failed`、`watch-failed`、`no-channel-file`、`torn-line`、`disposed`。

延迟读数怎么算：`wake.ts` 减去该条消息在通道里的 `ts`。

## 两种装法（DSH 侧）

1. **bundle**：`plugin_manager install_bundle` 装成本地包。能在插件管理页看到、能开关；但每次安装/卸载都会在 profile 里跑 `pnpm install`，把不在 lockfile 里的依赖剪进 `node_modules/.ignored/`，界面插件会整块不渲染。详见 `adapters/dsh/README.md` §9。
2. **path**：在 `$DSH_PROFILE_DIR/cordis.patch.yml` 里 `insert` 一行，`name` 用相对路径指向本包的 `index.js`。不跑 pnpm、不碰 `node_modules`，改代码不用重装；代价是不出现在插件管理页里，且路径相对 patch 文件、profile 挪了就断。实测热加载生效、唤醒 419ms。详见 `adapters/dsh/README.md` §10。

本机现在用的是第 2 种。

