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
| `channel` | 是 | 通道名，对应 `channels/<channel>.jsonl` |
| `sessionId` | 是 | 要唤醒的会话 id（DSH 的 `DSH_SESSION_ID`，形如 `session-<uuid>`） |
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

## 四、边界（都是实测出来的，不是推测）

1. **只对活着的会话成立**。DSH 关着或会话没开，registry 里没有 agent 可叫，没人被唤醒。但**消息不会丢**：找不到活会话时实现不推进读指针，会话回来会补读。
2. **唤醒粒度是一整轮**。它不能打断正在跑的那一轮；忙的时候每次唤醒排成一个独立回合，**不会合并**。合并窗口只在会话空闲时有效。（改进方向：`running` 时只记一个待唤醒标记，idle 再一次性叫——尚未实现。）
3. **目前不过滤消息类型**：对方发 `claim` / `release` 也会叫醒你。噪声。（改进方向同上，尚未实现。）
4. **`sessionId` 写死在配置里**，换会话要改一次。下一版应按通道绑定卡片字段。
5. **成本**：每次唤醒是一次完整模型回合的上下文重读，不是一条消息的钱。`minWakeIntervalMs` 就是为这个设的。
6. **DSH 沙箱会挡住部分验证手段**：子进程管道受限（`fork` 一类曾直接 EPERM）、本地 `git clone` 起不来（named pipe）。查 checkout/EOL 类效果用临时 `git worktree` 代替 clone。

## 五、诊断

`wakeLog` 里的事件：`armed`（已挂监视，含起点 seq）、`wake`（成功，含 seq 区间与时间戳）、`no-live-agent`（匹配不到活会话，未推进读指针）、`followup-failed`、`watch-failed`、`no-channel-file`、`torn-line`、`disposed`。

延迟这样算：`wake.ts` 减去该条消息在通道里的 `ts`。
