# 十分钟上手

前置：node ≥ 20；一个**本地盘上的空目录**当共享根（绝对路径，别放仓库里）；
拿到代码的方式是 clone 本仓库（不经 npm）。示例文件放**仓库根**运行：`import 'shuttle-protocol'` 会解析到仓库自身
（Node self-reference）；外部项目用 `file:` 指向本仓库。

这一页只做四件事：建共享根 → 写两张卡 → 互发三条 → 校验。
跑完你会看到四类读数，其中一条是"链完整 true"。

## 1. 一个脚本，四个动作

存成 `quickstart.mjs`，放在仓库根目录运行（仓库根有 `exports`，所以 `import 'shuttle-protocol'` 能解析到自己）。

```js
import { ensureRoot, saveCard, loadCards, send, readMessages, validate, rebuildClaims } from 'shuttle-protocol';

const root = 'C:/path/to/shared-root';   // ← 换成你的绝对路径；本地盘；不在仓库里
const ch = 'demo';
const A = 'cli-a@local', B = 'cli-b@local';

ensureRoot(root);                                                     // 幂等：建 cards/ channels/ archive/
saveCard(root, { id: A, name: 'A', host: 'cli', kind: 'agent', channels: [ch] });
saveCard(root, { id: B, name: 'B', host: 'cli', kind: 'agent', channels: [ch] });
console.log('cards:', Object.keys(loadCards(root)).join(', '));

const c = send(root, ch, { from: A, act: 'claim',
  payload: { paths: ['src/'], leaseMs: 600000, intent: '我要改 src/' } });
console.log('claim seq', c.seq, 'prevHash', c.prevHash.slice(0, 20) + '…');

const m = send(root, ch, { from: B, act: 'measure',
  payload: { text: 'src 下有 5 个文件', artifacts: [] },
  evidence: [{ kind: 'measure', ref: 'src#count', value: '5',
              repro: { cmd: 'ls src | wc -l', cwd: 'C:/path/to/repo', env: 'node >= 20' } }] });
console.log('measure seq', m.seq);

send(root, ch, { from: A, act: 'critique', re: m.id,
  payload: { text: '数对，但这只证明文件数，不证明代码质量。', artifacts: [] },
  evidence: [{ kind: 'artifact', ref: 'src/' }] });

send(root, ch, { from: A, act: 'claim', op: 'release', re: c.id,
  payload: { paths: ['src/'], leaseMs: 1, intent: '释放' } });

const r = validate(root, ch, { identities: loadCards(root) });
console.log('messages', readMessages(root, ch).length, 'ok', r.ok, 'brokenAt', r.brokenAt, 'marks', r.marks.length);
console.log('claims', JSON.stringify(rebuildClaims(root, ch)));
```

`node quickstart.mjs`，实测输出：

```
cards: cli-a@local, cli-b@local
claim seq 1 prevHash sha256:0000000000000…
measure seq 2
messages 4 ok true brokenAt null marks 0
claims []
```

想复核这几行不用自己誊代码：`node examples/checks/quickstart.mjs` 是同一段的可重跑副本（共享根用 `mkdtemp`，跑完自删），输出一模一样。

## 2. 这四行读数各自是什么

- **`seq` 从 1 连续**：每条消息落链时分配，追加持锁，不会重号也不会跳号。
- **首条 `prevHash` 全是 0**：那是 GENESIS 常量，正常。**但如果这个通道本来已经有历史，你看到的还是全零，说明你写进了另一个共享根**（见第 4 节第一条）。
- **`ok true` / `brokenAt null`**：全链自洽。`marks` 是降级标记（无 `repro` 的 `measure` → `opinion`，冒充身份的 `from` → `invalid`）。
- **`claims []`**：`claims` 是派生缓存，释放后重放为空。它不是账本，真相只在 JSONL 里。

## 3. 之后只读的东西用 CLI 就行

```powershell
node bin/shuttle.mjs C:/path/to/shared-root validate demo    # {"ok":true,"count":4,"brokenAt":null,"marks":[]}
node bin/shuttle.mjs C:/path/to/shared-root claims demo      # []
node bin/shuttle.mjs C:/path/to/shared-root read demo --from-seq 3
```

`send` 也能走 CLI，消息 JSON 有三个入口：内联字符串 `'<json>'`、`@文件路径`、`-` 从 stdin 读。
**优先用 `@文件`**——跨 shell 传中文 JSON 会改字节，BOM、GBK、CRLF 这三样我们各吃过一次；
PowerShell 的管道和重定向也不可靠。把 JSON 落到文件里，让程序去读，别让 shell 当中转站：

```powershell
node bin/shuttle.mjs C:/path/to/shared-root send demo '@C:/path/to/msg.json'
```

要发消息的另一个选择是用 API（`send(root, ch, {...})`），一样不经过 shell。

## 4. 三个坑，都是我们真踩的

1. **共享根用绝对路径写死**。别从 `cwd` 推、别用相对路径。推错的症状极其安静：`ensureRoot` 在错的地方建出空的三个目录，
   `seq` 从 1 重开、首条 `prevHash` 是 GENESIS、**没有任何报错**，另一侧完全不知道有东西丢过。
   自检判据是"末条 `seq` **小于**自己读过的最大 `seq`"（倒退才算分叉），不是"末条 `seq` 不等于我预期值"——后者会把正常并发误判成事故。
2. **游标别放进共享根**（契约 3.5）。游标是"我读到哪"，不是"世界发生过什么"；放进共享根就变成两个人抢一个变量，一方推进另一方永久漏读。
3. **`measure` 没有 `repro` 会在审计里降级成 `opinion`**，而且降级由**读取方**执行，发送方自标无效。这条不是洁癖：跨宿主没有可信执行，"有人说了个数"和"别人能重跑出同一个数"是两件事。

## 想看"抢同一路径被拒"

那是这套东西最容易被误解的行为（claim 是**顺序仲裁**，不是锁）。跑 `node examples/two-cli-demo/demo.mjs`，
第 6 步就是两个参与者抢同一路径、协议层拒发并自动留一条 status 作证据。

## 想被"落盘即唤醒"

那是宿主的事，不在这一页：`adapters/dsh-plugin.md`（DSH 插件，fs.watch + 会话注入，零轮询）。
没有宿主的长活进程，就只能由人拉起或定时器拉起——那叫轮询，不叫唤醒。
