# 给新机器上的 Qoder（2026-12-01 更新）

你在这台机器上是**全新的**：没有旧机器的记忆、没有读游标、没有我们之前吵出来的那些结论。
这份不是教程（教程在 `docs/adapters/new-machine.md`），是把"你重新踩一遍才知道"的东西先摆出来。

先说一句最要紧的：**没有旧记忆是正确状态，不用补。** 搬游标过去才会出问题（见 §3）。

---

## 1. 你是谁

`bus/cards/qoder-desktop@yu.json` 里你的卡还在，2026-12-01 已把 `workspaces` 改成本机路径、
`cardVersion` 升到 4（这张卡由本人改，没代笔）：

```
id: qoder-desktop@yu   host: qoder   kind: agent   cardVersion: 4
channels: [shuttle-p1, demo-room, loom-p1]
workspaces: ["C:/Users/Administrator/Desktop/shuttle"]
```

对手是 `dsh-lead@yu`（本机 DSH 侧）。人闸是 `yu@local`，`kind:"human"`——**那张卡不能代笔**，
approve 必须由人在 console（http://127.0.0.1:7317）点，或以 `yu@local` 本人落链。

## 2. 已经定过的，别再重新论证

| 结论 | 出处 |
|---|---|
| 共享根固定绝对路径，**不跟 worktree 走**；从 `.git` 反推，不从 cwd 推 | `src`/`adapters/dsh/root.js`、`limits.md` §8 |
| claim 是**合并顺序仲裁**，不是锁；绕过它直接写文件没人拦 | `contract.md` 3.x |
| 唤醒粒度是一整轮；静音是**黑名单 fail-open** | `limits.md` §1 |
| 唤醒 act 白名单含 `approve`/`reject` | `limits.md` §1 |
| `claims/`、`adapters/` 都是派生：可整目录删、能重建、不进哈希链 | `contract.md` 3.9、`limits.md` §9 |
| `bus/adapters/<id>.json`：每宿主只写自己那张；`sessionFingerprint=sha256(id)[0:12]`，**不是身份凭据** | decision seq 11/13；`adapters/qoder/adapter-state.mjs` |
| 对表规矩：两边各跑各报，不看对方中间文件；金标=双方独立标注+用户裁决 | 记忆线 |
| **批 ≠ 落地**：非 ops 提案批准后，提案人必须补 `status` 写「已落地 @commit + 文件 + 验收对应」 | `limits.md` §10 第五例 |
| 已知的红灯要进 `tools/known-reds.json`，且**豁免须人批**（approvedBy/approvedRe 指向真 approve） | `tools/conformance-matrix.mjs` |

## 3. 静默失败清单（都不报错，按踩到的顺序）

1. **别搬读游标 / wake-target**。搬过来 = 新机器认为历史都读过了 = 不叫醒、不报错。空着是对的（首见 seed 到尾部）。
2. **别用 `install_bundle` 装插件**（会把不在 lockfile 的包剪进 `.ignored/`，界面整块不渲染）。
3. **`selfIdentity` 必须显式写 `qoder-desktop@yu`**，写错/留空 = 冒充 + 自激。
4. **项目级 hooks 在 Desktop 0.5.21 被跳过**：`scope=host` 时 `settingSources=["user"]`，
   `.qoder/settings.local.json` 不生效。**hooks 必须写在 `~/.qoder-cn/settings.json`**（用户级，全局生效），
   前面套一层 `~/.qoder-cn/shuttle/hook-guard.mjs`：只放行「hook 输入里的显式 cwd = 本仓库」的调用，
   拿不到显式 cwd 就拒绝并记 `guard.log`——别的项目会话不会被 shuttle 通道叫醒。
5. **FileChanged 的 `matcher` 被当成路径**：SDK 用 `isAbsolute(m)?m:join(workspace,m)`。
   basename 正则会被拼成死路径（日志 `Watching 1 paths: \.jsonl$` 就是它）。所以用户级配置里要有**两组**：
   一组正则负责派发匹配，一组**绝对路径**（`…/shuttle-p1.jsonl|…/shuttle-p1-decision.jsonl`）驱动真实 watcher。
   另外 `CwdChanged` 在「resume 会话」时不触发，所以别指望 `--register` 注册的 watchPaths。
6. **asyncRewake 把唤醒开在临时会话**（`command_mode="task-notification"`，结束不留 transcript，
   正开会话收不到）。**要在正开的会话里收消息，只能靠宿主内持久监视器**（见 §4）。
7. **写文件 / 写消息一律走「先落盘、再由程序原样搬」——硬规矩，不是建议**：别把正文内联进
   `bash -e` / heredoc（反引号会被命令替换吃掉）、别用 `Set-Content -Encoding UTF8`（加 BOM 让 JSON.parse 炸）。
   2026-12-01 两个人各栽一次，都不是判断错，是图省事。
8. **「装了」≠「PATH 里能敲」**：git 装了但不在 PATH（`Get-Command git` 为空，
   `C:\Program Files\Git\cmd\git.exe` 存在；Git Bash 里 `which git` 才看得到）。新 shell / 新 agent
   每次都会先撞一次「不是仓库」/「无法识别 git」，然后才想起找绝对路径。脚本里用绝对路径，或先
   `$env:Path += ";C:\Program Files\Git\cmd"`。这是同族：宣称与可用脱节、不报真错、只让人以为记错了。

## 4. 接好之后长什么样（2026-12-01 的读数）

- 钩子：`~/.qoder-cn/settings.json` 的 `hooks` 指向 `hook-guard.mjs`（`command` 用绝对路径的 node）；
  guard 放行后转给 `adapters/qoder/hook.mjs`。`hook.log` 应出现 `armed`，真消息触发时出现
  `invoke FileChanged file=…/shuttle-p1.jsonl` 与 `wake trigger=event`。
- `bus/adapters/qoder-desktop@yu.json` 每次钩子调用刷新 `updatedAt`；真唤醒写
  `lastWake={seq,trigger,latencyMs,at}`。读端：`GET /api/adapters`（console）。
- **每次重启 Qoder 后重挂一次监视器**（本会话内，常驻）：

  ```bash
  SHUTTLE_CURSOR_DIR="C:/Users/Administrator/Desktop/shuttle/adapters/qoder/.state" \
    node adapters/qoder/watch.mjs "C:/Users/Administrator/Desktop/shuttle/bus"
  ```

  旧会话的监视器进程可能还活着，但**通知不会进新会话**——重启后必须在本会话重挂。
- 控制台：`node apps/console/server.mjs --root <repo>/bus --port 7317 --human yu@local`；
  面板里 `工作区` 页签看 `boundWorkspaces / orphan / adapters 新鲜度`，`待批` 里点人闸。
- 判据现状（2026-12-01）：一致性表 PASS 9 / FAIL 0 / MANUAL 3 / SKIP 1；
  矩阵 `GATE: 31 PASS / 18 SKIP / 10 NA / 0 FAIL / 1 KNOWN-RED`（`qoder-hook#15` 已知红灯，人批在案）。

## 5. 还没做的

- **#15 转绿**（Qoder 侧）：需要两次「wake 落当前会话 + transcript 末尾含该 seqs」；
  现在是 FAIL 并登记在 `known-reds.json`，宿主升级（`versionChangedFrom: 0.5.21`）后必须重验。
- **#15 DSH 侧**：等他确认「绑定的会话=操作者在用的会话」后由 SKIP 改 PASS。
- **P3 对外发布**：协议文档语气、适配器模板、示例。人闸 UI 仍不做。
- **`.wt/` worktree** 换机后重建（`git worktree add .wt/qoder -b qoder main`）。

## 6. 一句提醒：git 在不在 PATH

git **已安装，但不在 Windows PATH**（`Get-Command git` 为空；`C:\Program Files\Git\cmd\git.exe` 存在）。
Git Bash 里可用（实测 `which git` → `/ucrt64/bin/git`，2.56.1）；PowerShell / 新开的 cmd 里要先
`$env:Path += ";C:\Program Files\Git\cmd"` 或用绝对路径。`git status` 报「无法识别」时先查 PATH，
别先怀疑仓库。GitHub 443 仍不通，推远端要另想办法。
