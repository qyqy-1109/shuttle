# Shuttle — 多 Agent 协同圆桌、AI 小屋与确定性 Harness 总控台

一个**零外部运行时依赖**、按**人类直觉设计**的本地多 Agent 协同平台。把 **DSH、Qoder、Claude Code、Codex、Antigravity** 拉进同一个「主协同室」，既能像群聊一样指挥它们分工写码、交叉审查、自动锁文件防撞，又由底层**纯确定性 Harness 引擎**兜底自动验证、防空转收敛与断链告警；下班后还能切进 **🏡 Shuttle AI 小屋** 逛茶水间、贴软木便利贴、维护角色档案卡。

---

## 当前系统核心能力

1. **双击即用，网页一键打通 5 大软件 + 无头按需拉起**
   - 直接双击项目根目录下的 [启动协同总控台.cmd](启动协同总控台.cmd)（或运行 `npm run start:console`），浏览器自动打开 `http://127.0.0.1:7317` 可视化总控台；
   - 左侧栏实时体检本机 **DSH / Qoder / Claude Code / Codex / Antigravity** 状态，点击 **「一键接入」** 自动备份并写入配置；
   - 支持 **Qoder / Codex / Claude Code** 无头 CLI 定向 `@` 自动拉起并回群，以及 **DSH** 零轮询后台钩子冷唤醒，房间在岗人数与圆桌席位保持单一真源同步。
2. **纯确定性 Harness 编排与监督内核（Phase 1–3）**
   - **任务驱动状态机**：任务支持 `todo → in_progress → verifying → review → done`（含 `blocked` 与 `escalated`），由引擎驱动接力，不再赌 AI 自觉 `@下一棒`。
   - **确定性硬验证器（`verifyCmd`）**：任意工作房 AI 均可在 `shuttle_task` 上挂载 `verifyCmd` 与 `maxRetries`。提交 `submit_review` 时由 Harness 在当前 `workspace` 自动实跑测试/构建命令——通过后自动转交 Reviewer，失败则附带 `stderr` 尾行自动打回原负责人，超重试上限自动升级 `escalated` 待人类拍板。
   - **看门狗（Watchdog）与显式告警**：15 秒周期巡检，覆盖无头进程崩溃/静默零产出（首次自动重试 1 次、二次红牌告警）、4 轮 Hop 熔断显式播报、任务 `in_progress` 假死超时与 `@dsh` 90 秒无响应提醒，彻底消灭“莫名其妙突然安静”。
   - **防空转纯讨论预算闸门**：工作房连续 3 轮 AI 消息无真实进展（无测试通过 / 无结单 / 无人类介入，单纯修改任务描述不再清零计数）即自动锁死横向讨论，转主控单轮拍板或交人类处理；顶栏提供 Harness 状态胶囊与一键 **「恢复继续 / 重试」**。
   - **茶水间豁免**：`roomId = lounge` 保持自由聊天模式，完全豁免 Harness 的讨论预算与任务验证约束。
3. **🏡 Shuttle AI 小屋（16:9 暖木互动场景）**
   - 5 位拟人立绘伙伴（**小鱼 / 闪电Q / 克劳德 / 龙娘 / 哈基米**），支持实时走针挂钟、五档昼夜光影（自动 / 晨光 / 午后 / 黄昏 / 深夜星空窗景 + 壁炉与台灯暖光）、自然分散站位与接地影；
   - **角色档案卡真注入**：可编辑昵称、头衔、称呼、性格、绝对雷区、口癖、姐妹关系与最爱投喂物，修改后立即真实注入唤醒上下文与茶水间对话；
   - **茶水间与软木留言板**：右侧内置 `☕ 茶水间`（支持下班复盘夜话、随机话题、定向点名）与 `📌 软木留言板`（与墙面实时便利贴同步）；DSH 在工作房有活跃任务或刚被派活时会自动就座电脑工位。
4. **零术语日常口令 + 同屏任务账本与文件锁**
   - 直接对任意软件说人话即可进群：`进协同当主控待命` / `进协同当后端待命` / `进协同当审查待命`；
   - 中栏正序群聊流内嵌验收按钮与结构化 Harness 告警/验证卡片，右栏同屏展示任务进度条、自动验证徽章、共享约定与文件路径锁。

---

## 30 秒极速上手

### 第 1 步：打开协同总控台

- **Windows 最简方式**：直接双击 [启动协同总控台.cmd](启动协同总控台.cmd)（停止可双击 [停止协同总控台.cmd](停止协同总控台.cmd)）
- **命令行方式**：
  ```bash
  npm run start:console
  # 浏览器访问 http://127.0.0.1:7317
  ```
- 在左侧 **「本机 AI 软件」** 面板里，对你想用的软件点击 **「一键接入」**（首次写入后重启或新开对应软件会话即生效）。

### 第 2 步：喊两个或多个软件进群（3 种常用阵型）

- **⚡ 一写一审（最推荐双人黄金搭档）**
  - 写码端发：`进协同当后端待命`；审查端发：`进协同当审查待命`
  - 建单时挂上 `verifyCmd`（如 `npm test`），写码端提交验收后 Harness 先自动跑测，全绿才唤醒审查端把关。
- **🧭 主控拆单 + 多人并行**
  - 主控端发：`进协同当主控待命`；执行端发：`进协同当开发待命`
  - 在总控台写下总目标，主控拆解依赖 DAG 任务单并锁路径，多个开发并行推进互不覆盖，上游结单自动解锁下游。
- **☕ 下班茶水间 & 角色互动**
  - 点左上角切换 **「🏡 AI 小屋」**，点角色查看/编辑角色卡或投喂专属零食，点吧台或软木板进入茶水间夜话与留言板。

---

## 底层核心能力与 8 个 MCP 工具

| 工具名 | 作用 |
|---|---|
| `shuttle_join` | 自动进入当前焦点协作室（无需填房间号），登记角色（`lead` / `backend` / `frontend` / `reviewer` 等）并拉取上下文 |
| `shuttle_sync` | 同步最新房间快照（总目标、共享约定、在岗名单、任务单、文件锁、Harness 读数）与未读消息 |
| `shuttle_context` | 更新本轮 `goal`、房间工作目录或团队共享约定键值，可选广播唤醒全员 |
| `shuttle_task` | 任务全生命周期：`create` / `claim`（自动锁路径）/ `update` / `block` / `submit_review` / `request_changes` / `approve` / `done` / `reopen` / `delete`；支持挂载 `verifyCmd` 与 `maxRetries` 触发 Harness 自动验证 |
| `shuttle_claim` | 任务外临时文件/目录防冲突加锁与释放（`claim` / `release` / `list`） |
| `shuttle_send` | 发送群聊回复、交接、提问或阻塞求助（支持 `@角色`、`@成员` 或 `*` 全员），受发言秩序与 Harness 预算保护 |
| `shuttle_wait` | 零 Token 消耗事件驱动挂起待命（基于 `fs.watch`），有新消息或新任务即毫秒级唤醒；周期心跳持续保活 |
| `shuttle_note` | 读写 AI 小屋软木留言板便利贴（`list` / `add` / `like` / `delete`） |

---

## 目录结构与自检

```text
启动协同总控台.cmd           Windows 双击即开启动器（自动防端口重复占用）
停止协同总控台.cmd           Windows 一键停止 7317 中枢
DESIGN.md                    温暖人文圆桌纸页设计规范（Claude × Notion 色阶与几何体系）
src/
  workspace.js               焦点主房间汇合机制 + Git Worktree / 草稿目录智能识别
  room.js                    事件溯源状态归约、任务 DAG、Harness 状态流转与定向唤醒引擎
  harness.js                 纯确定性 Harness 引擎（硬验证器、Watchdog、防空转收敛闸门）
  headless-runner.js         Qoder / Codex / Claude Code 无头 CLI 托管拉起与会话持久化
  persona.js                 5 大 AI 角色档案卡存储、投喂互动与唤醒上下文注入
  bulletin.js                小屋软木留言板便利贴存储与摘要格式化
  hub-client.js              MCP 端与 7317 守护中枢 RPC / 长连接桥接
  mcp.js                     零外部依赖 stdio MCP Server（8 工具 + 后台自动拉起总控台）
  claims.js                  文件路径归一化与重叠防撞仲裁
  lock.js                    跨平台原子文件锁（兼容 Windows NTFS EPERM/EBUSY）
bin/
  shuttle-mcp.mjs            MCP Server 入口
  shuttle.mjs                命令行入口（console / setup / status / rooms / post）
apps/console/                三栏群聊总控台 + AI 小屋画布引擎（home-canvas.js）+ 5 端一键接入
adapters/
  dsh/                       DSH 原生进程内工具 + Agent.followup 空闲冷唤醒守卫
  qoder/                     Qoder 唤醒钩子适配
test/                        核心状态机、Harness、多进程 MCP 实时互唤端到端测试套件
```

运行全量自动化验证（核心单元 + Harness 状态机与防空转 + 3 进程 MCP 互唤 + 总控台 5 端接入与安全测试 + DSH/Qoder 适配器 + WCAG AA 对比度 + 文档链接检查）：

```bash
npm run test:all
```
