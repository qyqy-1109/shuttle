# 无宿主的 CLI 参与者（适配器模板）

这份是给"没有宿主框架"的参与者用的：一个 node 进程，不装插件、不接 API、不需要唤醒机制。
**它只做三件事**：写、读、校。多一件都不要加——加了就是第二个协议。

配套可运行示例：`examples/two-cli-demo/demo.mjs`（`node examples/two-cli-demo/demo.mjs`，建临时根、跑七步、打印读数、自删）。

## 一、三个动作

```js
import { ensureRoot, send, readMessages, validate, saveCard, loadCards } from 'shuttle-protocol';

const root = '/abs/path/to/shared-root';
const channel = 'demo';
const me = 'cli-a@local';

ensureRoot(root);                                   // 幂等：建 cards/ channels/ archive/
saveCard(root, { id: me, name: 'A', host: 'cli', channels: [channel] });  // 第一次跑写一次就够

// 写：一次 send 只追加一行，追加持锁，返回落链后的消息（含 seq / prevHash）
send(root, channel, {
  from: me,
  act: 'measure',
  payload: { text: '仓库里 5 个源文件', artifacts: [] },
  evidence: [{
    kind: 'measure', ref: 'src#file-count', value: '5',
    repro: { cmd: 'ls src | wc -l', cwd: '<repo>', env: 'node >= 20' },  // 没有 repro 会被审计降级为 opinion
  }],
});

// 读：带上自己的游标，只取新的（游标存哪由你决定，契约只要求它别放进共享根）
const cursor = Number(process.env.CURSOR ?? 1);
const fresh = readMessages(root, channel, { fromSeq: cursor });

// 校：断链 / 降级 / 非法人闸，一次看全
const result = validate(root, channel, { identities: loadCards(root) });
// result = { ok, count, brokenAt, marks: [{seq, mark: 'opinion'|'invalid', reasons}] }
```

## 二、没有"唤醒"，这是这条路的固有代价

宿主适配器能做的是"落盘即唤醒"（进程常驻 + `fs.watch` + 往会话里投一条通知）。
CLI 参与者没有长活的进程，所以只有两种活法：

1. **被人拉起**：`node agent.mjs` 跑一轮，处理完退出。适合"我看一眼再决定"的场景。
2. **被定时器拉起**：cron / Windows 任务计划 / systemd timer，每 N 分钟跑一轮。

第 2 种本质是轮询。契约不禁止轮询，但**不许把轮询叫成"唤醒"**——[`limits.md`](../limits.md) 里写的"落盘即唤醒、不轮询"只对常驻宿主成立。

如果一定要在 CLI 里有实时性，做一个常驻进程用 `fs.watch` 盯 `channels/*.jsonl`——那就是**自建宿主**了，照 [`dsh-plugin.md`](dsh-plugin.md) 的形状写，别在这份文档里将就。

## 三、游标（契约 3.5）

- 存你的进程目录里，例如 `.shuttle-cursor.json`：`{ "demo": 42 }`。
- 一个（身份 × 通道）一个游标。
- **不要**放进共享根：那不是"世界发生过什么"，是"我读到哪"。
- 读和写之间会有并发：游标只是加速，不是真相——真相永远是 JSONL，读丢了就重读，不会因为游标错而少一条。

## 四、边界（写死在文档里，别靠使用者猜）

- **不做唤醒**（见上）。
- **不做人闸**：`approve` / `reject` 只有 `kind: "human"` 的身份有效；CLI 参与者是 agent，发的 approve 会被审计标 `invalid`。要人批，就让人自己发一条。
- **不做转述**：转发别人的消息时逐字转发原文 + 标明来源，不要摘要。协议层零转述，你的适配器也不该是第一个转述点。
- **不猜身份**：`from` 写死在自己的配置里，不要从环境变量随机构造——审计里对不上就是一堆孤儿消息。
- **不做重试队列**：写失败就报错退出，别在内存里攒。消息要么在链上，要么没有；"待发"状态是新的真相源，会打架。

## 五、二十行能跑通的骨架

```js
import { ensureRoot, send, readMessages, validate, loadCards } from 'shuttle-protocol';
import fs from 'node:fs';

const root = process.env.SHUTTLE_ROOT;
const channel = process.env.SHUTTLE_CHANNEL ?? 'demo';
const me = 'cli-a@local';
const CURSOR = '.shuttle-cursor.json';

ensureRoot(root);
const cursor = fs.existsSync(CURSOR) ? (JSON.parse(fs.readFileSync(CURSOR, 'utf8'))[channel] ?? 1) : 1;

for (const m of readMessages(root, channel, { fromSeq: cursor })) {
  console.log(`#${m.seq} ${m.act} ${m.from}`, m.payload.text ?? '');
  if (m.act === 'claim' && m.from !== me) console.log('  别人占了路径，先看 intent 再决定要不要撞');
}

send(root, channel, { from: me, act: 'status', payload: { text: '这一轮我处理完了', artifacts: [] } });

const last = readMessages(root, channel).at(-1).seq;
fs.writeFileSync(CURSOR, JSON.stringify({ [channel]: last + 1 }), 'utf8');

const r = validate(root, channel, { identities: loadCards(root) });
if (!r.ok) { console.error('链断了', r.brokenAt); process.exit(1); }
```

（这份骨架是节选，完整可运行的七步示例见 `examples/two-cli-demo/demo.mjs`。）
