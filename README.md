# Shuttle — 极简跨模型外援、智囊会诊、隔离写码与 AI 小屋

一个**零外部运行时依赖**、**零进群仪式**的本地跨 AI 编程工具工作台。打通本机 **DSH、Qoder、Claude Code、Codex、Antigravity**：不需要提前去各窗口喊“进协同待命”，也不需要分配抽象岗位角色——既能在你平时写码的主软件里一句话直调外援，也能在网页工作台点选模型直接发起**交叉审查、两轮对抗会诊、或独立 Git Worktree 物理隔离写码比武**；闲暇时还能切进 **🏡 Shuttle AI 小屋** 逛茶水间、贴软木便利贴、维护角色档案卡。

---

## 三种核心用法（零仪式）

1. **主驾驶零切屏「喊外援」**
   - 在平时用的主窗口（如 Antigravity 或 DSH）直接说：*“让 Codex 和 Claude 审一下当前未提交的改动”* 或 *“让 Codex 和 Claude 各自写一版并跑 `npm test`”*；
   - 自动调用 `shuttle_consult` 直连本机 CLI，免除一切进群握手税，结果直接回到当前对话。
2. **两轮对抗式「智囊会诊」（`会诊辩论`）**
   - **第 1 轮（独立盲评）**：并发向选中的多个异构模型投喂问题，彼此不可见独立给出诊断；
   - **第 2 轮（交叉挑刺）**：交叉摊开第 1 轮方案，互相挑出漏洞与盲区并收敛出最终拍板建议。
3. **物理隔离「写码 / 同题比武」（`写码`）**
   - 自动为每个选中模型创建独立的 **Git Worktree 沙箱**（自动软联接共享 `node_modules`，主工作区零污染），可选自动实跑 `verifyCmd` 测试；
   - 卡片内直接预览着色 **Git Diff** 与验证结果，看中哪版点 **「✨ 采纳此版本到项目」** 一键落盘并自动清理临时沙箱。

---

## 快速启动

- **Windows 最简方式**：双击 [启动协同总控台.cmd](启动协同总控台.cmd)（停止可双击 [停止协同总控台.cmd](停止协同总控台.cmd)）
- **命令行方式**：
  ```bash
  npm run start:console
  # 浏览器访问 http://127.0.0.1:7317
  ```
- 在左侧 **「本机 AI 软件」** 面板点击 **「接入」** 即可一键写入配置。

---

## 极简 3 个 MCP 工具

| 工具名 | 作用 |
|---|---|
| `shuttle_consult` | **零切屏直调外援 / 智囊会诊 / 写码比武**（支持 `review` 交叉审 Git Diff、`ask` 独立提问、`debate` 两轮盲评+交叉挑刺、`code` 独立 Git Worktree 编码跑测、`apply` 一键采纳版本到项目） |
| `shuttle_room` | 读取当前项目房间最新消息与会诊/比武结果（`status`），或向工作台回传消息（`reply`） |
| `shuttle_note` | 读写 AI 小屋软木留言板便利贴（`list` / `add`） |

---

## 单向分层目录结构

```text
启动协同总控台.cmd           Windows 双击启动器
停止协同总控台.cmd           Windows 一键停止服务
DESIGN.md                    温暖人文纸页设计规范
src/
  errors.js                  基础校验异常定义（L0）
  canonical.js               确定性 JSON 序列化与哈希（L0）
  lock.js                    跨平台原子文件锁（L0）
  workspace.js               工作区路径归一化与焦点主房间定位（L0）
  git-sandbox.js             Git Diff 提取、Worktree 物理隔离沙箱与命令验证器（L0）
  cli-runner.js              本机无头 CLI 探测、流式 JSON 解析与免握手直调执行器（L0）
  room.js                    轻量事件溯源房间消息与上下文存储（L1）
  persona.js                 5 大 AI 角色档案卡与投喂互动存储（L1）
  bulletin.js                小屋软木留言板便利贴存储（L1）
  hub-client.js              本地守护进程可选 RPC 探测客户端（L1）
  host-installer.js          本机 5 大软件接入状态检测与一键配置安装器（L2）
  workflows.js               外援审查、两轮盲评会诊、Worktree 比武与茶水间编排（L2）
  mcp.js                     零依赖 stdio MCP Server（仅暴露 3 个极简工具）（L2）
  index.js                   统一对外导出门面（L3）
bin/
  shuttle-mcp.mjs            MCP Server 入口
  shuttle.mjs                命令行入口（console / stop / setup / status / mcp）
apps/console/                两栏极简网页工作台 + AI 小屋画布引擎（home-canvas.js）
adapters/dsh/                DSH 原生插件与跨工作区会话绑定守卫
tools/                       架构分层无环守门（check-arch.mjs）与文档链接检查
test/                        核心工作流、Git Worktree 沙箱与 MCP 端到端测试套件
```

运行全量验证（架构分层无环守门 + 核心单元 + 工作台端到端 + DSH 插件 + 文档链接 + WCAG AA 对比度）：

```bash
npm run test:all
```
