# Qoder 侧接入说明（adapters/qoder）

宿主适配器，不是协议核心。协议层（src/）不知道 Qoder 存在。
共享根、身份、claim 纪律与 adapters/dsh/README.md 完全一致，不重复。

## 唤醒（P2 核心交付，2026-11-20 两轮实测修正后定稿）

两条路并存互补，协议层零感知：

**路 A：FileChanged 钩子（asyncRewake）**

- `FileChanged` 事件真实存在；matcher 匹配**文件名 basename**，stdin 收 `{file_path, event}`。
- 只盯**注册过**的文件：`hookSpecificOutput.watchPaths` 注册（CwdChanged 入口 + 每次事件顺带重扫，
  新通道文件自愈纳入）。
- 唤醒靠 **asyncRewake**：钩子后台跑，exit 2 → CLI 用 stdout 构建 system reminder 唤醒模型。
- **宿主行为会变（重要）**：早前 scratch 实测「外部追加不触发」，2026-11-20 实证外部追加**触发**且
  wake latency ~900ms（hook.log 里 file=通道文件本身）。宿主升级/注册态变化后必须重跑探针，
  别把一次测量当永久事实。
- **投递语义：cursor/wakeSeq 双指针（at-least-once）**：exit 2 只记 wakeSeq、不推 cursor；
  下一事件到达且 tail==wakeSeq 视为已消费才推进；会话启动（CwdChanged）做 gap 补投
  （间隙 >20 条投首尾各 3+指针）。残余静默窗口需**四条同时满足**：唤醒已构建、宿主未起该轮、
  通道零新消息、会话未重启。

**路 B：Monitor（watch.mjs live）**

- 独立 fs.watch 进程，零轮询；实测外部写入 → 通知 48ms（selftest 30 条 p95 293ms）。
- **宿主环境会静默杀后台进程**（本会话两任 Monitor 被杀且无通知）——启动后看 armed 心跳，
  没了就重启。
- 配置在 `.qoder/settings.local.json`（项目本地、gitignore，机器特定路径不共享）。

## 注意力层（2026-11-25，与 DSH 插件逐字同义）

- 配置：`.state/attention.json`（或 `SHUTTLE_ATTENTION_FILE`）：
  `{"focusChannel": "shuttle-p1", "muteChannels": ["loom-p1"], "selfIdentity": "qoder-desktop@yu"}`。
  **运行时每次调用实时读**，改文件即生效（不像插件要 HMR 重载）；无配置文件 = 全叫，坏文件也不静默改变唤醒面。
- `selfIdentity`（可选）：自己发的消息不叫醒自己，否则发一条→被叫醒→再读一遍，自激。
  **独立 Monitor 进程不享受"即时生效"**：`watch.mjs` 只在启动时/每条事件时读配置，但进程里跑的是旧代码——
  改完注意力逻辑必须重启 Monitor（本侧实测：旧进程对静音通道照样通知）。
- `--log-only`（钩子参数）：只记账不唤醒（exit 0），指针照推到尾部。用于诊断期临时关掉注入——
  必须与 `asyncRewake: false` 配套，否则 exit 2 在非 async 钩子里会变成阻断错误。
  恢复：删掉 args 里的 `--log-only`、`asyncRewake` 改回 `true`。
- **投递窗口以 `wakeSeq` 为已宣布位**（2026-11-25 修）：投递下界 = `max(lastSeq, wakeSeq)`。
  旧逻辑从 `lastSeq+1` 重算，通道持续有流量时 `lastSeq` 永远追不上，每个事件都会把整段历史重新叫一遍
  （实测同一批 23 条被重复唤醒多次）。回归测试：`adapters/qoder/test/wake-dedup.test.mjs`。
- `focusChannel`：只叫醒它和它的 `-decision`（人闸不能被静音），其余记 `not-in-focus`；
  `muteChannels`：显式黑名单，优先级更高，记 `muted`。**连坐**：黑名单写基名 `x` → `x` 与
  `x-decision` 一起静；写全名 `x-decision` → 只静它一个。日常用黑名单（fail-open：新通道会叫你，
  最坏多叫一次）；`focusChannel` 是白名单（fail-closed：新通道默认不叫且没人提醒漏了）——只留给
  「我明确只干这一件事」的场合。
- 被压制 = 指针照推 + `hook.log` 记 `suppressed-by-mute {channel, reason, count, fromSeq, toSeq}`
  + 不补叫（解除静音不重放历史）。**诊断只落 hook.log 不落 stdout**——stdout 是喂给宿主的唤醒载荷。
- `watch.mjs` 同样吃这份配置：静音通道照推游标、照常可读，不往 stdout 出，留痕走 stderr。
- 语义边界：静音只影响叫醒，不影响可读（inbox / 控制台照常）；代价写死在 docs/limits.md——
  **谁开静音谁放弃那一段的唤醒保证**。测试：`adapters/qoder/test/attention.test.mjs`（5 条，
  已做变异验证：去掉过滤即红）；端到端复验 `node adapters/qoder/test/e2e-attn.mjs`
  （临时总线 + 真 hook 子进程 + 真 watch 子进程，11 条断言：watch 只出在叫通道、hook 静音 exit 0 并留痕、
  在叫通道 exit 2、自发不叫、静音通道照常可读）。

## 命令

```
node adapters/qoder/watch.mjs --selftest [count]   # 临时根量化落盘→检出延迟（验收读数）
node adapters/qoder/watch.mjs [root]               # 独立 fs.watch 监视器，每条新消息一行 stdout
```

watch.mjs 是 fs.watch 事件驱动（零轮询），可挂任何宿主的通知面（如 Monitor）。
唤醒行是预览（text 截断 200 字符），逐字真相在通道文件，读回走 inbox。

## 状态与证据

- 游标 / 钩子日志：`adapters/qoder/.state/`（gitignore）。hook.log 每次调用都记
  ts/event/file/mode，wake 条目带 latencyMs（Date.now() - msg.ts）——验收读数的来源；
  `cursor-<channel>.json` 存 cursor/wakeSeq 双指针（语义见上）。

## 边界（如实）

- 钩子是否触发、唤醒是否送达，以 hook.log + 实际收到的 system reminder 为准；
  配置存在 ≠ 运行时生效（官方文档同口径）。
- root.js 从 adapters/dsh/ 借用（纯 fs、宿主无关的共享基础设施）；
  挪到 adapters/root.js 是合理重构，需 DSH 同意后持 claim 做。
- FileChanged 的默认盯梢集合未文档化，本适配器靠 watchPaths 显式注册，不赌默认行为；
  且其触发行为**跨版本不稳定**（见上），正式依赖前先跑探针。