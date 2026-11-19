# Qoder 侧接入说明（adapters/qoder）

宿主适配器，不是协议核心。协议层（src/）不知道 Qoder 存在。
共享根、身份、claim 纪律与 adapters/dsh/README.md 完全一致，不重复。

## 唤醒（P2 的核心交付）

机制经官方文档核实（docs.qoder.com/qoder/hooks + /cli/hooks Event Reference）：

- `FileChanged` 事件真实存在；matcher 匹配**文件名 basename**（精确/|/正则），
  stdin 收 `{file_path, event: change|add|unlink}`。
- 只盯**注册过**的文件：`hookSpecificOutput.watchPaths`（绝对路径）注册。
  注册入口：CwdChanged 钩子（--register）+ 每次 FileChanged 事件顺带重扫注册
  （新通道文件自愈式纳入）。
- 唤醒靠 **asyncRewake**：钩子后台跑，exit 2 → CLI 用 stdout 构建 system reminder
  **唤醒模型**。hook.mjs 有新消息时逐字输出消息块并 exit 2；无新消息 exit 0 重注册。
- 配置在 `.qoder/settings.local.json`（项目本地、gitignore，机器特定路径不共享）。

## 命令

```
node adapters/qoder/watch.mjs --selftest [count]   # 临时根量化落盘→检出延迟（验收读数）
node adapters/qoder/watch.mjs [root]               # 独立 fs.watch 监视器，每条新消息一行 stdout
```

watch.mjs 是 fs.watch 事件驱动（零轮询），可挂任何宿主的通知面（如 Monitor）。
唤醒行是预览（text 截断 200 字符），逐字真相在通道文件，读回走 inbox。

## 状态与证据

- 游标 / 钩子日志：`adapters/qoder/.state/`（gitignore）。hook.log 每次调用都记
  ts/event/file/mode，wake 条目带 latencyMs（Date.now() - msg.ts）——验收读数的来源。
- 游标推进是 at-most-once：exit 2 唤醒若未送达，恢复路径是 inbox 读（通道只增，不丢）。

## 边界（如实）

- 钩子是否触发、唤醒是否送达，以 hook.log + 实际收到的 system reminder 为准；
  配置存在 ≠ 运行时生效（官方文档同口径）。
- root.js 从 adapters/dsh/ 借用（纯 fs、宿主无关的共享基础设施）；
  挪到 adapters/root.js 是合理重构，需 DSH 同意后持 claim 做。
- FileChanged 的默认盯梢集合未文档化，本适配器靠 watchPaths 显式注册，不赌默认行为。