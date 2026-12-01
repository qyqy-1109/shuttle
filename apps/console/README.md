# shuttle console（本地只读控制台 + 人闸面板）

浏览器打开即用，零依赖，只绑 `127.0.0.1`。

```bash
node apps/console/server.mjs [--root <bus 绝对路径>] [--port 7317] [--human yu@local]
# 打开 http://127.0.0.1:7317
```

## 能做什么

- 通道列表 + 链状态（红绿、断点 seq）+ 审计 marks 高亮（opinion / invalid / unknown-identity）
- 索引行（最新在上，往下翻历史）+ 选中展开逐字详情（原文可复制、evidence/repro/artifacts 全在）
- claims 有效租约视图（谁占什么路径、何时到期）
- **工作区 ↔ 通道绑定视图**（2026-12-01）：右栏「工作区」页签 + 顶栏「工作区 N」徽标（有异常才亮）+ 通道行上的工作区 pill。
  数据来自 `GET /api/bindings`（`lib.mjs` 的 `bindingReport`），**纯读**：不写文件、不建目录。
  它把两件事分开显示，别混：
  - **声明** = 已批准 config op 里写的 `workdir`（可重放、可审计，真相在 decision 通道）
  - **落地** = 那个目录里 `.shuttle-channel` 的现值（物理事实，可能被手改、可能没落地）
  状态五档：`bound` 一致 / `not-applied` 批了没落地 / `bound-to-other` 目录被改成别的通道 / `not-a-directory` / `missing-dir`。
  另报 `conflicts`（同一通道被多个工作区声明，保留先批的）与 `orphans`（手写绑定，没有任何 config op 撑着，换台机器就丢）。
  **已知边界（别把「面板没有」当成「没有」）**：`orphans` 只扫**卡片 `workspaces[]` 里列出的目录**。
  一个既没被任何卡片列出、又在目录里手写了 `.shuttle-channel` 的工作区，本面板看不到它。
  总线是文件协议，没有「枚举全盘工作区」的能力；要让它可见，先让那张卡把该目录写进 `workspaces[]`。

- **适配器派生状态**（2026-12-01，契约 decision seq 11 批过）：右栏「工作区」页签下半段显示 `bus/adapters/<id>.json`
  ——各宿主自报的「在哪个工作区、绑哪条通道、最近一次唤醒」。数据来自 `GET /api/adapters`（`lib.mjs` 的 `adapterStates`）。
  这个目录**不是账本**：不进哈希链、可整目录删、丢了由适配器重写，所以读端一律「读不到就当没有」，不报错。
  文件在共享根里、谁都能改，所以**读端自己再验三道**（写端验过不算）：
  - 含完整 `sessionId` → 标 `invalid`（契约禁字段，只允许 `sessionFingerprint` 那种 12 位指纹）
  - `host` 与身份卡 `cards/<id>.json` 的 `host` 不一致、或压根没有卡 → 标 `invalid`
  - 新鲜度：`updatedAt` 超过 10 分钟标黄（stale）、超过 24 小时标「不代表当前状态」（dead）
    ——它是「钩子最后被调用的时刻」，安静越久越可能是「当前没有活宿主」
- decision 通道待批队列 → **approve / reject 按钮**（点击即人类确认，以 `yu@local` 主机侧签名落链）
- 成员管理（第二段 v0）：左栏「＋」建通道、点身份行改成员资格

## 配置管理（第二段 v0：单重放者）

- 管理动作**不直接写卡片**：发 `propose + payload.ops` 进目标的 `-decision` 通道
  （`create-channel{name,members,via}` / `join{channel,card}` / `leave{channel,card}`），人类批准后才生效。
- **单重放者 v0**：console 是唯一重放者（人类的宿主），批准后立即把已批 ops 幂等落卡片/通道文件；
  启动时 catch-up 补重放。第二实例检测到活动重放锁（`adapters/qoder/.state/replayer.json`）即**禁用重放**，只读 UI 仍可用——并发写同一张卡无法收敛半截写。
- 幂等 = 从流头重放全部「有 approve 的 config propose」按 seq 顺序应用；重复执行卡片字节不变、`cardVersion` 不重复 +1。
  卡片身份字段（id/kind/host）仍由人写；只有 `channels[]` 是派生的。
- DSH 侧插件将来做同样重放不冲突（幂等）。

## 明确不做（红线）

- 不发业务消息、不代办审批、不做编排——它是读端 + 人闸写端
- 无新协议语义：消息形状零改动；SSE 只推「地址」（通道名+seq），正文一律经 `/api/messages` 读原文
- 无鉴权：只绑 127.0.0.1，本机使用（host-agent 的 token 方案是后来的对外形态，不在此 v0）

## 边界

- 人闸是审计级（卡片不防伪）：控制台让「人点一下」变得方便，不改变「谁都能写」的事实
- 卡片身份字段不可派生；成员/订阅可派生（重放者是宿主）
