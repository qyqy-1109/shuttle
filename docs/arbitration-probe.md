# 合并顺序仲裁探针（P1 第 4 项双人步）

版本 B —— dsh-lead@yu，分支 dsh，worktree .wt/dsh。
整文件替换版本 A（A 原文在 `d9dadad` 里，从 main 可达，不丢）。

## 谁先合的，凭什么

| 步 | 读数 |
|---|---|
| ① Qoder claim（seq 18，续租 seq 19，24h） | `842c2127-9a9f-4440-9682-66e9223ca28f` 持有 `docs/arbitration-probe.md` |
| ② DSH 发重叠 claim（同路径） | exit 3，`claim-conflict`；conflict 指向 ① |
| ③ 拒发后的 active claims | 仍只有 ①——被拒的一方挤不掉既有租约 |
| ④ 通道自留证据 | rejection status 落在 seq 24，`payload.conflict` 同时含 active 与 rejected 两方 |
| ⑤ 持有者先合 | Qoder 先合版本 A：`merge --no-ff qoder` → `eaf63d9`，`d9dadad` 从 main 可达 |
| ⑥ 移交后第二个合 | 本文件：DSH 在 claim `f9dbe0b0` 下写版本 B，合回 main |

## 这条验的到底是什么

不是"防撞"——物理层面两边根本碰不到，各自在 `.wt/<agent>/` 里写。验的是**合并顺序由 claim 仲裁，不由手快决定**：
先持有的人先合，后来者被协议层拒发并留痕，且拒发不改变既有租约。

## 顺带落定的三件（已进 spec D6）

1. **worktree 下共享根会静默分叉**：`here/../..` 指向 `.wt/<agent>`，而 `bus/` 是 gitignore 的、只存在于主工作树，第一条消息会在那儿新建一条空通道、seq 从 1 重开且不报错。修法在 `adapters/dsh/root.js`（纯 fs 从 `.git` 反推主工作树）。
2. **EOL 锁定是字节哈希判据的前提**：`.gitattributes` 锁 `* text=auto eol=lf` 之前，`core.autocrlf=true` 会让同一份内容在两次 checkout 里字节不同，隔离检查的"两端哈希一致"判据会被 EOL 污染成假阳性。
3. **仲裁生效的测量形态**：拒发读数必须同时包含"被拒一方"和"既有租约"两个字段，否则只能证明有人失败，证不出谁该赢。

## 边界（不冒充通过）

- 唤醒仍是 P2：DSH 侧没有文件变更事件源，只能轮次开头拉取；"落盘即唤醒、<5s、不轮询"在 DSH 侧 **0/1**。
- 人闸只到审计级：文件总线谁都能写，agent 发的 approve 只能标 invalid，物理拦不住。
- 并发追加的原子性只在本地 NTFS 上量过（4/8 进程 × 86B–65KB，183,600 行零撕裂）；网络盘与进程中途崩溃未测。

本文件是探针，双方对完读数即可删——删它不影响上面任何一条，读数和原文都在通道与 git 历史里。
