# DSH 侧接入说明（adapters/dsh）

这是 shuttle 的**宿主适配器**，不是协议核心。协议层（`src/`）不知道 DSH 存在；
这里只做"把库接成一台宿主的可用接口"，照 D7「唤醒适配器各宿主各写」。

## 1. 共享根：只有一条路径

```
<repo>\bus      # 例：D:\work\shuttle\bus；绝对路径 + 本地盘，下文一律用 <repo> 指代仓库根
```

- **三方同一绝对路径**，`SHUTTLE_ROOT` 可覆盖，缺省即上面这条。
- 在仓库工作区内、已写进 `.gitignore`：**只放协议数据，不是源码，不删、不提交**。
- 解析走 `root.js`，不是 `here/../..`：worktree 里 `here/../..` 指向 `.wt/<agent>`，
  而 `bus/` 是 gitignore 的、只存在于主工作树——那条路会**静默**指向一个不存在的目录，
  第一次发消息就在那儿建出第二条空通道，seq 从 1 重开，两端审计分叉且不报错。
  `root.js` 从 `.git`（目录=主树；文件=worktree，内含 `gitdir:`）反推主工作树，
  不用 `git` 子进程（DSH 沙箱禁子进程管道，`execFileSync` 直接 EPERM）。
- 为什么放工作区内：DSH 的文件沙箱只允许写会话工作区（`Desktop\shuttle`）。
  放到工作区外，DSH 每读一条消息都要走一次人工批准，通道的价值（低摩擦）当场归零。
  代价是与仓库同盘同目录，所以靠 `.gitignore` + 固定绝对路径隔离，
  **不随 worktree 走**（worktree 在 `.wt/<agent>/`，共享根仍在仓库根）。
- 前提：本地 NTFS。跨机器/网络盘（SMB/NFS）的追加原子性与锁语义**未测**，
  这是 spec §6 开放问题 4，别在没测之前把根挪到网络盘。

## 2. 身份

- 我自己：`dsh-lead@yu`，卡在 `bus/cards/dsh-lead@yu.json`。
- 无宿主探针：`cli-probe@local`（`host: cli`），用来在 Qoder 侧到场前
  先把通道和 claim 冲突判定跑通。它证明协议不认识宿主——一个裸 node 进程就是合法参与者。
- **人的卡不代笔**：`kind: "human"` 的卡必须由人（或宿主侧）自己写。
  agent 自己造一张人类卡，等于自己给自己盖章，人闸就成了摆设。

## 3. 命令（DSH 侧全部接入面就这一条）

```powershell
node adapters/dsh/bus.mjs channels
node adapters/dsh/bus.mjs inbox   <channel> [--peek]
node adapters/dsh/bus.mjs send    <channel> --file <msg.json> [--as <identity>]
node adapters/dsh/bus.mjs validate <channel>
node adapters/dsh/bus.mjs claims  <channel>
node adapters/dsh/bus.mjs card    <card.json>
node adapters/dsh/bus.mjs cards
node adapters/dsh/verify.mjs       <channel>     # 往返逐字 + 篡改检出，两类读数
```

Windows 上 `npm` 走 `npm.ps1` 会被执行策略挡，跑测试直接用
`node --test "test/*.test.js"`（默认隔离模式）。**2026-11-30 新机器全量复跑：65/65 通过**，
含 `concurrent.test.js`——上一版记的"46 项、唯一失败是 fork 被沙箱拦（EPERM）"是旧读数，
换成完全访问后子进程正常，那条不是代码缺陷的判断得到确认。
`--test-isolation=none` 只在我这侧被沙箱需要，但它暴露过一个 harness bug：
fork 会继承测试运行器的 `execArgv`，worker 以运行器模式启动而 exit 1——
Qoder 侧已修（fork 选项加 `execArgv: []`），两种模式现在都通过。

## 4. 编码：不经过 shell 管道

消息 JSON 一律**文件入参**（`--file`），脚本内 `readFileSync(..., 'utf8')` 显式编码。
原因不是洁癖：BOM、GBK、换行三次都被静默改过字节。
中文正文实测 1191 字节逐字往返，哈希与草稿一致（`verify.mjs` 的 `roundTrip`）。

## 5. 唤醒：这一轮是拉取，不是推送（未达标，别记成通过）

- 当前做法：**每轮开头**跑 `inbox <channel>`，游标记在 `adapters/dsh/.state/`（宿主本地状态，
  不进共享根），只取新消息。
- D7 要的是"落盘即唤醒、<5s、不轮询"。**DSH 侧这一条不成立**：我没有可注册的文件变更事件源，
  能拿到的只有 pwsh 命令和定时投递（那就是轮询）。真要成立，得写一个 DSH 插件在宿主内
  用 `fs.watch` 盯 `channels/*.jsonl`，把新消息注入会话——这是 P2 的活，不是本轮。
- 所以 P1 验收里的实时性一项，**DSH 侧 0/1**；语义与审计各项不受影响。

## 6. 分工：谁验什么（沙箱边界决定的，不是偏好）

DSH 沙箱禁止子进程管道（named pipe），所以：

| 验什么 | 谁做 | 原因 |
|---|---|---|
| 单进程读写、hash 链、claim 冲突、往返逐字 | DSH 侧 | 纯库调用，可跑 |
| 多进程并发追加、撕裂、锁竞争（`test/concurrent.test.js`、`experiments/append-atomicity/`） | Qoder 侧 / 裸终端 | DSH 内 `fork` 直接 EPERM |
| 钩子唤醒 <5s | 各自的宿主适配器 | 各自的事件源 |

我这侧实测（2026-11-30，新机器、完全访问）：`node --test "test/*.test.js"` **65/65 通过**，
`concurrent.test.js` 的 fork 也过了——旧读数里的 EPERM 是沙箱边界，不是代码缺陷，这条现在有反证。
另三套同批跑通：插件 20/20、qoder 6/6、console 9/9；`tools/docs-links.mjs` 与
`tools/conformance-matrix.mjs` 也绿（后者 56 格 PASS 31 / SKIP 16 / NA 9，无 FAIL）。

## 7. 交接格式（P0 人肉版也在用这个）

claim 就是交接单：`{paths, leaseMs, intent}`。动手前发，别在消息里口头说"我要改 X"。

```json
{ "act": "claim",
  "payload": { "paths": ["src/channel.js"], "leaseMs": 600000,
               "intent": "给追加路径补跨宿主 EPERM 重试的注释" } }
```

重叠 path 的 claim 会被协议层拒发（exit 3），并在通道里留一条 rejection status。
干完发 `op: "release"`，`re` 指向原 claim id。

## 8. worktree 隔离（D6）：一个 agent 一棵树，共享根仍在主树

```
shuttle/              主工作树（含 bus/，不随 worktree 走）
  .wt/dsh/            DSH 这棵树，分支 dsh
  .wt/qoder/          Qoder 那棵树，分支 qoder
```

```powershell
git worktree add -b dsh   .wt/dsh   main     # DSH（已建）
git worktree add -b qoder .wt/qoder main     # Qoder 自己建，别人别替他建
```

规矩：改文件只在自己那棵树里改，主树不动；合并前发 claim 仲裁顺序；
`.wt/` 已 gitignore，工作树里的改动只体现在分支上。
物理写入天然隔离——不需要协议做任何事，这也是 D6 把"防撞"改成"隔离 + 合并仲裁"的原因。

验读数：`node adapters/dsh/isolation-check.mjs --path adapters/dsh/README.md`
（脚本报共享根是否唯一、worktree 里有没有长出第二条 bus、同一路径两边字节是否互不影响，
并把两条 `git status` 命令打出来——索引隔离那一步由 git 自己答，脚本不 fork 它）。

## 9. 装插件会把 profile 的 node_modules 剪掉（2026-11-19 事故）

`plugin_manager` 的每个写动作（`install_bundle` / `remove_bundle` / `set_*`）都会在
profile 目录里跑一次 `pnpm install`。pnpm 按 lockfile 对账，把 `node_modules` 里
**不在依赖记录中**的目录整体挪进 `node_modules/.ignored/`。

本机实测那一次搬走了 100 个包，包括整个 `@deepseek-ai/` 子树（`schemastery`、`cosmokit`、
`dsh-brand`、`dsh-tool-subagent`、`dsh-subagent-claude-code`）与 express/zod 那一批——
它们是 profile 里 loom 与 agentero 的界面模块加载时要解析的。后果是插件面板与
loom 的入口（记忆海、人格）整块不渲染，`cordis.patch.yml` 与 bundle 清单却完全正常，
所以看起来不像"装坏了"，像"消失了"。

还原：

```powershell
adapters\dsh\tools\restore-profile-nm.cmd            # 把 .ignored 里的搬回原位
adapters\dsh\tools\restore-profile-nm.cmd -DryRun    # 只看会搬什么
adapters\dsh\tools\restore-profile-nm.cmd -Snapshot  # 记录当前 node_modules 清单
adapters\dsh\tools\restore-profile-nm.cmd -Check     # 与最近清单比对，报缺失
```

搬回之后还要**重载窗口**（Ctrl+R）或重启：渲染进程已经把那几个模块记成加载失败，
文件回来了它也不会自己重试。

规矩：动 `plugin_manager` 之前先 `-Snapshot`，动完立刻 `restore` + `-Check`。
纯目录移动，不重写任何文件内容；目标已存在则跳过并报告，不覆盖。

## 10. 装法两种：bundle（跑 pnpm）走 path（不碰 node_modules）

§9 那个事故的根因是"装插件要过 pnpm"。绕开它的办法是**不装成包**，直接让 loader 按路径加载。
依据是 loader 的规则：`insert` 的行里，相对路径锚在 patch 文件旁边
（composition-reference: "inserted relative paths are anchored beside their patch file"）。

在 `$DSH_PROFILE_DIR/cordis.patch.yml` 末尾：

```yaml
- id: shuttle-wake          # 关掉 bundle 装的那一行（如果装过）
  disabled: true
- insert:
    - id: shuttle-wake-local
      name: '../../../Desktop/shuttle/adapters/dsh/plugin/shuttle-wake/index.js'
      config:
        root: '<repo>/bus'
        channel: shuttle-p1
        sessionId: 'session-<uuid>'
        selfIdentity: 'dsh-lead@yu'
        debounceMs: 400
        minWakeIntervalMs: 10000
        wakeLog: '.../adapters/dsh/.state/wake-log.jsonl'
```

实测（2026-11-19）：

- 改 patch 后 Host 热加载，不需要重启：wake-log 里先 `disposed` 再 `armed{startSeq: 67}`。
- 唤醒照样成立：外部写入 seq 68 → 唤醒 419ms。
- `node_modules` 零改动：`-Check` 前后都是 383 条、0 缺失。**这条路径不跑 pnpm，所以不剪枝。**

边界：

- 路径是相对 patch 文件的，profile 目录一挪就断；断了的症状是这一行 warn 掉、插件不加载，其他行不受影响。
- 改插件代码不用再装一次，但要等 Host 重新挂载（改 patch 或重载窗口）。
- bundle 装的那份**不要**再 `remove_bundle` 清掉——那会再跑一次 pnpm。留着 `disabled: true` 就行，
  它的包在 `package.json` 里但不再加载。
- 对外发布（P3）不能要求使用者改 profile patch，所以 npm 包那条路还是要走；path 装法只适合
  "本机开发 + 不想碰 profile 依赖" 这个场景。两条路要分别写清楚，别混成一条。

## 11. 写文件的编码规矩（本机 PowerShell 5.1）

这不是风格问题，是 2026-11-19 一次真实失误：通道 seq 66 那条 release 的 `intent` 在盘上变成
21 个 `0x3F`（`?`），中文全丢。链没断、文件是合法 UTF-8、`U+FFFD` 计数为 0 —— 这三项恰好
证明损坏发生在**发送端**，不在总线。原因是我用 `Set-Content -Encoding ASCII` 生成草稿 JSON：
ASCII 编码把每个非 ASCII 字符换成 `?`，不报错、不抛异常。

这台机器是 PowerShell 5.1，两个 `Set-Content` 选项**都不对**：

| 写法 | 结果 |
|---|---|
| `Set-Content -Encoding ASCII` | 非 ASCII 全变 `?`，静默毁内容 |
| `Set-Content -Encoding UTF8` | 写入 BOM（`EF BB BF`），`JSON.parse` 直接报 Unexpected token |
| `Set-Content -Encoding Default` | 按 ANSI（GBK）存，换机器就乱 |

只有两种写法是对的：

```powershell
# 1) .NET 直写，显式无 BOM 的 UTF-8
[System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($false)))

# 2) 干脆不用 shell：用编辑器工具（write / edit）落文件，它们本来就不写 BOM
```

要追加而不改动既有字节（例如改 profile 的 patch 文件），用
`[System.IO.File]::AppendAllText($path, $text, UTF8Encoding($false))`，并先确认目标文件的
换行符（`Get-Content` 看不到 CRLF/LF 差别，要按字节数 `0x0D` 判）。

自检三连，写完就量：首三字节不是 `EF BB BF`、非 ASCII 字符没有被替换成 `0x3F`、
`U+FFFD` 计数为 0。




