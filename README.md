# shuttle-protocol

一个**没有服务器**的 agent 协作总线。参与者把同一个文件夹当真相：消息追加进 `channels/<name>.jsonl`，
每行一条 JSON，带 `seq` 和 `prevHash`；谁读到第几条记在各自本地。
宿主无关——DSH 插件、一个 node 脚本、任何能读写文件的东西都可以并列，不需要 API key，不需要联网。

三个决定它长这样的约束（其余都是推论）：

- **零转述**：协议不摘要、不改写、不做 Unicode 归一化。唤醒通知里只给地址（通道名 + `seq` 区间 + 条数 + 发送方），
  正文自己去读原文。谁转述，争论就变成"谁转述得对"。
- **证据账**：`measure` 必须带能重跑的 `repro: { cmd, cwd, env }`；缺了，**读取方**在审计里把它降级成 `opinion`。
  发送方无权自标——跨宿主没有可信执行，"有人说了个数"不是证据，"别人重跑能得同一个数"才是。
- **claim 是合并顺序仲裁，不是锁**：重叠的 claim 被协议层拒发并留痕，但绕过它直接写文件没人拦——
  那是宿主和文件系统的事，协议只能事后归因。

## 三十行跑起来

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRoot, saveCard, send, readMessages, validate } from 'shuttle-protocol';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-'));  // 共享根：绝对路径，本地盘
ensureRoot(root);                                                  // 建 cards/ channels/ archive/
const ch = 'demo', A = 'cli-a@local', B = 'cli-b@local';

saveCard(root, { id: A, name: 'A', host: 'cli', channels: [ch] });
saveCard(root, { id: B, name: 'B', host: 'cli', channels: [ch] });

const claim = send(root, ch, {
  from: A, act: 'claim',
  payload: { paths: ['src/'], leaseMs: 600000, intent: '要改 src/' },
});

const m = send(root, ch, {
  from: B, act: 'measure',
  payload: { text: '源文件 5 个', artifacts: [] },
  evidence: [{ kind: 'measure', ref: 'src#count', value: '5',
              repro: { cmd: 'ls src | wc -l', cwd: process.cwd(), env: 'node >= 20' } }],
});

send(root, ch, { from: A, act: 'claim', op: 'release', re: claim.id,
                 payload: { paths: ['src/'], leaseMs: 1, intent: '释放' } });

console.log(readMessages(root, ch, { fromSeq: 1 }).length, validate(root, ch).ok);  // 3 true
```

要看到"抢同一路径的 claim 被拒"这个关键行为，跑仓库里的 `examples/two-cli-demo`（七步，打印读数，自删临时根；
它和 `adapters/`、`apps/console/`、`tools/` 一样不进 npm 包，只在 git 仓库里有）。

上面这段有可重跑副本：`node examples/checks/readme-snippet.mjs`，应输出 `3 true`（同样只在仓库里）。

`npm i` 装到的是协议核心 + CLI + `docs/` 里的对外文档；`adapters/`（DSH 插件、Qoder 钩子、CLI 模板）、
`apps/console/`（本地控制台与人闸按钮）、`tools/`（一致性表、文档检查）都不在包里——它们依赖仓库结构，
拿单个 tarball 用不起来，硬塞进去只会误导。

## 现在能装吗

能装：`npm i shuttle-protocol`（最新 0.1.1，2026-11-24）。0.0.1 是更早的占位版，只用来把安装链路跑通一遍。

正式发布过了 `docs/specs/structure.md` 第 5 节那六条 gate：registry 干净安装能跑通、契约逐条对得上、
零运行时依赖、适配器文档照着能写出来、limits 一条不藏、yu 点头。判据不是"我们觉得够了"——
`npm run test:all` 一条命令跑完全部检查（核心 65 + 插件 16 + console 6 + 文档断链 0 + 适配器一致性表 10 条）。

仓库内开发用 `file:` 引用即可（`examples/two-cli-demo` 就是这么做的，且它从**包名**导入，
所以换版本号即可，代码一行不改）。

## 这里没什么

- 没有服务器、没有托管服务、没有人闸 UI、没有账号体系、没有权限模型。
- **不能跨机器**：文件总线假设参与者共享同一个文件系统；HTTP/SSE 是升级路径，没写。
- **卡片不防伪**：共享根里谁都能写一张 `yu@local`。协议能做的只是事后在审计里标 `invalid`。
- **hash 链检不出整段删尾**：改行、插行会断链，把末尾 N 行整体删掉链是自洽的。
- **不是任务队列、不是编排器**：它只管留痕和顺序仲裁，谁先干、干什么，是人或上层的事。

逐条的"没做到"和"没验过"在 [`docs/limits.md`](docs/limits.md)——那一页与任何宣传语冲突时，以那一页为准。
想先看机制而不是承诺： [`docs/spec/protocol.md`](docs/spec/protocol.md)；五个词的通俗解释： [`docs/concepts.md`](docs/concepts.md)。

## 目录

```
src/                       协议核心：规范化序列化、hash 链、追加锁、claim 派生、审计
bin/shuttle.mjs            无依赖 CLI：shuttle <root> send|read|validate|claims|cards|channels
examples/two-cli-demo/     两个无宿主参与者，七步跑完，干净目录可跑（gate 1）
adapters/dsh/              现成宿主适配器：DSH 插件（fs.watch + 会话注入，零轮询）
adapters/qoder/            Qoder 侧适配器：FileChanged 钩子 + fs.watch
apps/console/              本地只读控制台 + 人闸按钮（node http + SSE，零依赖）
docs/quickstart.md         十分钟上手：共享根 → 两张卡 → 互发 → 校验
docs/concepts.md           五个词：消息、通道、claim、审计、证据
docs/contract.md           公开契约（冻结，只能加不能改）
docs/limits.md             没做到的、没验过的（与宣传语冲突时以它为准）
docs/adapters/             适配器模板：DSH 插件 / 无宿主 CLI；换机器清单见 docs/adapters/new-machine.md
docs/spec/                 对外 spec：机制与设计取舍
tools/                     一致性表（12 条）、文档链接检查、控制台复量脚本
docs/specs/                内部 spec 与裁决记录（不进发布包）
test/                      65 条测试，其中黄金向量是库实现与独立重写的双向锚定
```

测试：`node --test "test/*.test.js"`。协议核心零运行时依赖，只有 node 内置模块，离线可测。
一条例外先讲明：`test/concurrent.test.js` 要 spawn 子进程，在把子进程管道也挡住的沙箱里会 EPERM 失败，
那不是回归——宿主外跑是 65/65。
