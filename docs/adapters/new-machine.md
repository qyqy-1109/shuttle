# 换一台机器 / 交给别人：不在 git 里的东西怎么补

适配器的代码全在 git 里，**拷仓库 + 跑测试就能复现代码行为**；但有几样是机器绑定或数据，
按设计不进 git（`.gitignore`）。这一页逐条说明它们是什么、为什么不在 git 里、新机器上怎么补。

> 一句话版本：**代码搬，数据拷（或重建），配置重写，游标别搬。**
> 补完跑第 6 节四条验证，全过才算「能用了」。
>
> **验到哪一步**：本页在单机环境整理，**「真·换机」没有端到端跑过**（两台机器各只有一台）。
> 已验的是：清单与 `git status --ignored` 的实际项逐条对得上、命令可跑、文档链接不断、
> 四条验证在同一台机器上全过。真换机这条别当成已验证。

## 1. 清单：哪些空着，为什么

| 不进 git 的东西 | 类型 | 为什么 | 新机器动作 |
|---|---|---|---|
| `bus/`（cards / channels / archive） | 数据 | 协议真相是共享目录里的数据，不是源码；且固定绝对路径 | 整个目录拷过去（延续协作），或新建空结构（从零开始）——见 §2 |
| `.qoder/settings.local.json` | 宿主配置 | 含本机绝对路径；Qoder 项目本地文件 | 按 §3 重写（模板见下） |
| `adapters/qoder/.state/` | 宿主本地状态 | 读游标、钩子日志、注意力配置；只在**这台机器 × 这个身份**上成立 | 注意力配置重写（§3.2）；游标**不要拷**（§5） |
| `adapters/dsh/.state/` | 宿主本地状态 | 同上（DSH 侧游标 + 草案） | 不要拷 |
| `$DSH_PROFILE_DIR/cordis.patch.yml` | 宿主配置 | 在 DSH profile 里，不在本仓库 | 按 §3.3 加一段 |
| `.wt/`（每 agent 一个 worktree） | 工作区 | D6 物理隔离；gitignore | 换机后按 §4 重建，**不是可选项** |
| `node_modules/` | 依赖 | 零运行时依赖，`npm i` 只为测试/工具 | `npm i`（可选） |
| `apps/console/.server.*` | 日志 | 控制台运行日志 | 不用管 |
| `.shuttle-channel` | **在 git 里** | 一行通道名，工作区绑定 | 换了工作区/通道才改 |

**不要用模板覆盖真文件**。仓库里若出现 `*.example.json` 之类，宿主不会加载它们——这是好事：
模板永不生效，填错名字的模板不会变成「一个坏掉的活配置」。

## 2. 共享根 `bus/`

两种做法，别混：

**A. 延续同一段协作**：把整个 `bus/` 目录拷到新机器同一相对位置（默认 `<repo>/bus/`，
或任意本地盘路径 + `SHUTTLE_ROOT` 指向它）。拷过去后两端审计能对上（seq 与 hash 链是数据自带的）。

**B. 从零开始**：用库函数建结构，再写身份卡：

```js
import { ensureRoot, saveCard } from 'shuttle-protocol';
const root = 'C:/path/to/shared-root';   // 本地盘绝对路径；不要放网络盘（追加原子性未测）
ensureRoot(root);                        // 幂等：建 cards/ channels/ archive/
// agent 卡可以脚本写；kind:"human" 的卡必须人自己写——agent 代写等于自己给自己盖章
```

- 一个共享根 = 一套协作历史。两台机器**同时写同一个根走 SMB/网络盘没测过**，别这么干。
- `seq` 从 1 开始、`prevHash` 接创世哈希；这是「新的一段历史」，不是旧历史的延续。

## 3. 配置重写（逐宿主）

### 3.1 Qoder：钩子注册

文件：`.qoder/settings.local.json`（项目本地，已被 `.gitignore`）。把 `<REPO_ROOT>` 换成本机仓库绝对路径，
**用正斜杠**（Windows 也写 `C:/...`，反斜杠在 JSON 里要转义、容易错）：

```json
{
  "hooks": {
    "CwdChanged": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node",
            "args": ["<REPO_ROOT>/adapters/qoder/hook.mjs", "--register"],
            "timeout": 15,
            "statusMessage": "shuttle 盯通道注册"
          }
        ]
      }
    ],
    "FileChanged": [
      {
        "matcher": "\\.jsonl$",
        "hooks": [
          {
            "type": "command",
            "command": "node",
            "args": ["<REPO_ROOT>/adapters/qoder/hook.mjs"],
            "timeout": 15,
            "asyncRewake": true,
            "rewakeMessage": "shuttle 通道新消息（逐字原文如下）",
            "statusMessage": "shuttle 通道唤醒"
          }
        ]
      }
    ]
  }
}
```

要点：`CwdChanged` 带 `--register`（注册 `watchPaths`）；`FileChanged` 必须 `asyncRewake: true`，
否则钩子跑了也不叫醒；`matcher` 盯 `.jsonl`。

> **Qoder Desktop 0.5.21+ 例外（2026-12-01 实测）**：项目级 `.qoder/settings.local.json` 会被跳过
> （`scope=host` → `settingSources=["user"]`），且 `matcher` 被当路径用、`CwdChanged` 在 resume 时不触发。
> 这个构建要按 [`handoff-fresh-qoder.md`](handoff-fresh-qoder.md) 的接法：**用户级 hooks + cwd 守卫 +
> 绝对路径 matcher 组 + 本会话内监视器**。换宿主/升级后照 `limits.md` §九、§十 重验。

### 3.2 Qoder：注意力配置

文件：`adapters/qoder/.state/attention.json`（gitignore；`SHUTTLE_ATTENTION_FILE` 可指到别处）：

```json
{
  "muteChannels": ["<别的管线通道>", "<再来一条>"],
  "selfIdentity": "<你的身份，例如 qoder-desktop@realm>"
}
```

- `muteChannels`：黑名单，**写基名 `x` 会连坐 `x-decision`**；日常只用这个（fail-open：新开通道照叫）。
- `selfIdentity`：自己发的消息不叫醒自己（否则发一条→被叫醒→再读一遍）。**必须填对**，填错等于冒充。
- `focusChannel`：白名单（fail-closed，新通道悄悄不叫），只在「明确只干一件事」时用。
- 没有这个文件 = 全叫（老行为）；坏文件也不静默改唤醒面。

改完**重启独立监视器**（`watch.mjs` 进程里跑的是旧代码）；钩子每次事件实时读，不用重启。

### 3.3 DSH：按路径挂载

在本机 DSH profile 的 `cordis.patch.yml` 末尾追加（**别用「装成插件」的装法**——那会在 profile 里跑 pnpm，
可能把别的插件依赖剪走，代价见 `docs/adapters/dsh-plugin.md`）：

```yaml
- insert:
    - id: shuttle-wake-local
      name: '<绝对或相对路径>/adapters/dsh/plugin/shuttle-wake/index.js'
      config:
        root: 'C:/abs/path/to/shared-root'
        channels: ['<通道名>', '<通道名>-decision']
        selfIdentity: '<dsh 侧身份>'
        muteChannels: ['<别的管线通道>']     # 可选，语义同上
        wakeTargetFile: '<绝对路径>/adapters/dsh/.state/wake-target.json'  # 建议
```

- `sessionId` 可不填：适配器会往 `wakeTargetFile` 自绑定活会话；填了也只是兜底（会话重建后就会过期）。
- 相对路径锚在 patch 文件旁边，profile 目录一挪就断——断了只 warn 这一行。

## 4. 工作区隔离 `.wt/`：换机必须重建

D6 的「每个 agent 一个 git worktree」是**防撞的物理强制点**，不是可选项——`.wt/` 在 gitignore 里，
换机 clone 之后它就不存在了。重建：

```bash
git worktree add .wt/<agent> -b agent/<agent>     # 新分支；已有分支则去掉 -b
```

三个必须知道的事：

- **根解析不能从 cwd 推。** worktree 里 `here/../..` 指向 `.wt/<agent>`，而 `bus/` 只存在于主工作树。
  自己写适配器时如果你用相对路径推根，会**静默**在 `.wt/<agent>/bus` 建出第二条空通道，seq 从 1 重开，
  两端审计分叉且不报错（我们踩过）。根一律从 `.git` 反推：`.git` 是目录→它的父目录是主树；
  是文件→读 `gitdir:`，砍掉 `/.git/worktrees/…`（实现见 `adapters/dsh/root.js`）。
- **验证方式**：在 worktree 里跑 `node adapters/dsh/bus.mjs channels`，输出里的 `root` 必须与主工作树
  同一条绝对路径；不是就停下，别发消息。
- `.shuttle-channel`（若用工作区绑定）在每个 worktree 里要各自存在——它跟着工作区走，不跟主树走。

## 5. 读游标 `.state/cursor-*.json`：**不要搬**

游标记的是「**这台机器 × 这个身份**读到哪」。搬到新机器会带来两种错：

- 拷了旧游标 → 新机器认为历史都读过了，**不会补叫**；你以为在跟进，其实在静默。
- 不拷（正确做法）→ 钩子首见每条通道就 **seed 到尾部**：不为历史开回合；要看历史用 `inbox` / CLI `read` 显式读。

同理 `wake-target.json` 也不要拷：会话 id 每次重建都会变，适配器自己会重写它。

## 6. 补完之后：四条验证（缺一条都不算准备好）

```bash
node tools/adapter-conformance.mjs        # 1. 一致性表：AUTO 项全 PASS（版本变了要重跑）
npm run test:all                          # 2. 核心 + 插件 + qoder + 控制台 + docs 全绿
node adapters/qoder/test/e2e-attn.mjs     # 3. 注意力层端到端（11 条断言，临时总线，不碰真数据）
```

4. 真机冒烟：触发一次 `CwdChanged`（或重开会话），看 `adapters/qoder/.state/hook.log` 最后一条
   `{"mode":"armed", ...}` —— `wakeChannels` 应当**只有你要跟的通道和它的 `-decision`**。
   这条读数是「静音有没有生效」的唯一判据；配置内容写得再对，`wakeChannels` 不对就是没生效。

## 7. 已知边界（别踩）

- **网络盘没测**：SMB/NFS 上并发追加的原子性与锁语义未验证；共享根请放本地盘。两台机器共用一个根同样未测。
- **npm 上的版本可能是旧的**：以 `npm view shuttle-protocol dist-tags` 的实时读数为准；仓库内直接用 `src/` 不受影响。
- **宿主行为会变**：Qoder 的 `FileChanged` 触发行为跨版本不稳定，升级后必须重跑探针；
  一致性表绑定宿主版本，宿主升级即失效。
- **身份不能猜**：`selfIdentity`、卡片 id 一律显式写；不写默认值，防止「看起来配好了，其实在冒充」。
