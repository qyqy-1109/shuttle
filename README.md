# Shuttle — 极简跨模型外援、会诊辩论、子 Agent 波次协同与 AI 小屋

一个**零外部运行时依赖**、**零进群仪式**的本地跨 AI 编程工具工作台。打通本机 **DSH、Qoder、Claude Code、Codex、Antigravity**：不需要提前去各窗口喊“进协同待命”，也不需要分配抽象岗位角色——既能在你平时写码的主软件里一句话直调外援，也能在网页工作台点选模型发起**交叉审查、两轮对抗会诊、波次并行《事件进行谱》督办、异构子 Agent 扇出分治、或独立 Git Worktree 隔离写码比武**；闲暇时还能切进 **🏡 Shuttle AI 小屋** 逛茶水间、贴软木便利贴、维护角色档案卡。

---

## 核心工作流（零仪式）

1. **主驾驶零切屏「喊外援」（`review` / `ask`）**
   - 在平时用的主窗口（如 Antigravity 或 DSH）直接说：*“让 Codex 和 Claude 审一下当前未提交的改动”*；
   - 自动调用 `shuttle_consult` 直连本机 CLI / DSH 唤醒桥，免除一切进群握手税，结果直接回到当前对话。
2. **两轮对抗式「智囊会诊」（`debate`）**
   - **第 1 轮（独立盲评）**：并发向选中的多个异构模型投喂问题，彼此不可见独立给出诊断；
   - **第 2 轮（交叉挑刺）**：交叉摊开第 1 轮方案，互相挑出漏洞与盲区并收敛出最终拍板建议。
3. **《事件进行谱》督办分工 · 波次并行 DAG（`supervised`）**
   - 按各模型可调的**特点画像**（快慢 / 思考 / 编码 / 挑刺，可在工作台右上角 `⚙️ 协同调优` 随时微调）先碰头议事，由独立不下场写码的**专门监督模型**排定《事件进行谱》；
   - 支持前置只读 `research` **探路子 Agent**（先摸清仓库结构再把精炼情报注入下游），支持互不冲突的编码步骤在同一 **Wave** 里各开独立短命子 Worktree 并行写码；
   - 每步逐拍核验真实增量 Diff + `scope` 白名单越界硬检；同波次完成后自动 Git 三方合流（遇行级冲突自动回滚保持干净并发起定向消冲突融合），经异构终审后呈交《结案决策单》供你拍板、补充返工或一键采纳。
4. **受控异构子 Agent 扇出（`fanout`）与同题比武（`code`）**
   - **`fanout` 分治扇出**：主驾驶一次派发多个不同题的只读探路或隔离写码子任务（支持同模型多实例、波次 `dependsOn` 依赖、并发上限限流、单子任务独立 `⏹ 中止` 与按 `taskId` 逐项采纳）；
   - **`code` 同题比武**：让多个模型在同一需求下各进独立 Git Worktree 写一版并自动跑 `verifyCmd` 测试，着色 Diff 横向对比后一键采纳胜出版本。

### MCP 调用示例（`fanout` 异构子 Agent 扇出）

```json
{
  "mode": "fanout",
  "async": true,
  "maxConcurrency": 3,
  "tasks": [
    { "id": "scout", "host": "qoder", "kind": "read", "title": "摸底鉴权链路", "prompt": "定位鉴权入口与异常边界" },
    { "id": "impl", "host": "claude", "kind": "code", "dependsOn": ["scout"], "scope": ["src/auth/"], "verifyCmd": "npm test", "prompt": "按探路结论补齐边界校验" }
  ]
}
```

---

## 工程级安全与稳定性护栏

- **彻底告别 Windows 命令行长度限制**：所有无头 CLI 统一走 `stdin` 管道投喂 Prompt，附带大段 Git Diff 不会触发 `ENAMETOOLONG`；全部 `git` 命令启用 `-c core.quotepath=false`，原生支持中文文件名。
- **真只读权限隔离 + 杜绝递归套娃**：审查、会诊、探路、督办、茶水间均启用真实只读沙箱（`codex -s read-only` / `claude --permission-mode plan` / `qoder --permission-mode dont_ask --disallowed-tools ...`）；子进程禁用无关 MCP 与会话历史落盘，且强制 `SHUTTLE_SUBAGENT_DEPTH=1` 锁死最大深度为 1，杜绝套娃递归与历史记录污染。
- **基线 Worktree 隔离 + 采纳冲突保护**：创建隔离沙箱后自动打本地基线快照，只把 AI 相对基线真正变动的文件同步回主目录；若同一文件期间在主工作区也被你改过，自动拦截报冲突防静默覆盖（支持显式确认 `force` 覆盖）。
- **可控生命周期与故障自愈**：所有任务与单个子 Agent 均支持实时耗时、一键 `⏹ 中止`（Windows 走 `taskkill /T /F` 强杀进程树）、一键复制 Markdown 结论与失败重试；服务重启自动回收僵死 `running` 任务与孤儿 Worktree；MCP 返回自动裁剪超长 Diff 防撑爆主对话上下文，并支持 `async: true` + `mode: "status"` 避免长任务工具超时。

---

## 快速启动

- **Windows 最简方式**：双击 [启动协同总控台.cmd](启动协同总控台.cmd)（停止可双击 [停止协同总控台.cmd](停止协同总控台.cmd)）
- **命令行方式**：
  ```bash
  npm run start:console
  # 浏览器访问 http://127.0.0.1:7317
  ```
- 在左侧 **「本机 AI 软件」** 面板点击 **「接入」** 即可一键写入配置（DSH、Qoder、Claude Code、Codex、Antigravity）。

---

## 极简 3 个 MCP 工具

| 工具名 | 作用 |
|---|---|
| `shuttle_consult` | **零切屏直调外援 / 会诊 / 督办 DAG / 子 Agent 扇出 / 写码比武**（支持 `review`、`ask`、`debate`、`supervised`、`resume_supervised`、`fanout`、`code`、`apply`、`status`、`cancel`，长任务支持 `async: true` 防超时，支持按 `taskId` 单独中止或采纳） |
| `shuttle_room` | 读取当前项目房间最新消息与工作流记录（`status`），或向工作台回传消息（`reply`） |
| `shuttle_note` | 读写 AI 小屋软木留言板便利贴（`list` / `add`） |

---

## 单向分层目录结构（4 层零环 DAG）

```text
启动协同总控台.cmd           Windows 双击启动器
停止协同总控台.cmd           Windows 一键停止服务
DESIGN.md                    温暖人文纸页设计规范
src/
  errors.js                  基础校验异常定义（L0）
  canonical.js               确定性 JSON 序列化与哈希（L0）
  runtime-utils.js           原子 JSON 读写（Windows 重试）与跨平台进程树强杀（L0）
  lock.js                    跨平台原子文件锁（L0）
  workspace.js               工作区路径归一化与焦点主房间定位（L0）
  git-sandbox.js             中文路径安全 Git Diff、基线 Worktree、scope 越界硬检与三方合流（L0）
  cli-runner.js              本机无头 CLI 探测、stdin 投喂、只读沙箱、深度守卫与流式解析（L0）
  room.js                    轻量事件溯源房间消息与上下文存储（L1）
  persona.js                 5 大 AI 角色档案卡与投喂互动存储（L1）
  bulletin.js                小屋软木留言板便利贴存储（L1）
  profiles.js                5 大模型协同特点画像与督办选角规则（L1）
  workflow-store.js          加锁工作流账本、父/子任务 Abort 中止注册表与僵死/孤儿回收（L1）
  hub-client.js              本地守护进程可选 RPC 探测客户端（L1）
  peer-bridge.js             无头 CLI + DSH 桌面唤醒统一调用桥（L1.5）
  subagent.js                受控子 Agent 并发池、递归深度守卫与 DAG 波次调度器（L1.5）
  host-installer.js          本机 5 大软件接入状态检测与一键配置安装器（L2）
  workflows.js               外援审查、两轮会诊、子 Agent 扇出、Worktree 比武与茶水间编排（L2）
  conductor.js               《事件进行谱》波次并行 DAG、督办盯盘、三方合流与《结案决策单》（L2）
  mcp.js                     零依赖 stdio MCP Server（仅暴露 3 工具，Diff 裁剪 + async 轮询）（L2）
  index.js                   统一对外导出门面（L3）
bin/
  shuttle-mcp.mjs            MCP Server 入口
  shuttle.mjs                命令行入口（console / stop / setup / status / mcp）
apps/console/                两栏极简网页工作台 + AI 小屋画布引擎（home-canvas.js）
adapters/dsh/                DSH 原生插件与跨工作区会话绑定守卫（wake-target.mjs）
tools/                       架构分层无环守门（check-arch.mjs）与文档链接检查（docs-links.mjs）
test/                        核心工作流、子 Agent DAG、三方合流、稳定性加固与 MCP 测试套件
```

运行全量验证（架构分层无环守门 + 核心单元 + 控制台端到端 + DSH 插件 + 文档链接 + WCAG AA 对比度）：

```bash
npm run test:all
```
