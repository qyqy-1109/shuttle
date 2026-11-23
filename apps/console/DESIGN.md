# 控制台：视觉与交互改造说明

用户的原话是「现在这个前端还是挺不舒服的」。这一页先把「不舒服」量出来，再写改了什么、还剩什么、怎么验。

## 0. 一句话结论

不是审美偏好问题。**最弱那一档文字在深色底上的对比度只有 2.31–2.57（WCAG 2 相对亮度比）**——
时间戳、序号、摘要、"细节"折叠、空态、搜索占位全在这一档。等于界面上最常扫的那些小字，
一直处在「看得见但费劲」的状态。这一档已经修到 4.87–5.41。

## 1. 体检（有数）

| 组合 | 改前 | 改后 | 判定（AA 正文 = 4.5） |
|---|---|---|---|
| `--dim` on `--bg` | 2.57 | 5.41 | 达标 |
| `--dim` on `--panel` | 2.44 | 5.14 | 达标 |
| `--dim` on `--panel2` | 2.31 | 4.87 | 达标 |
| `--muted` on `--panel2` | 4.48 | 5.89 | 达标（原来卡在「仅大字」档） |
| 六个状态色 on `--panel2` | 5.22–8.39 | 不变 | 达标 |

复核命令（读的是 `public/index.html` 的 `:root`，不是另抄一份色表）：

```
node apps/console/tools/contrast-check.mjs      # 0 不达标才许提交
```

只算 WCAG 不算 APCA 的理由写在脚本头部：APCA 有多个实现版本，我算的数如果版本不对就是假精度；
而「WCAG 在深色底上系统性高估对比」这条结论本身已经够用——WCAG 都不达标的对，按 APCA 只会更差。

同一轮量出来的别的问题（**这次没改**，见第 4 节）：

- 一条消息的头部有四个元素（头像+身份、act 徽章、`#seq`、相对时间），正文段落常比头部还短——元数据占了太多像素。
- 消息是「卡片」不是「行」：每条一个 border + radius + margin，1000 条消息就是 1000 张卡，密度低、视觉噪。
- SSE 每来一条事件就 `getState()` 全量拉一次，画面之外的东西也在重算。

## 2. 参考了什么（学什么、不学什么）

| 参考 | 学 | 不学 |
|---|---|---|
| [Vercel 部署日志的复刻拆解](https://dev.to/dev48v/i-cloned-vercels-deploy-log-in-30-lines-of-vanilla-javascript-30kc) | 时间戳压成灰 gutter、状态 pill 翻转、流式追加而不是重排 | 纯黑 `#0a0a0a` 长时间盯屏太硬 |
| [Geist 设计系统](https://www.designsystems.one/design-systems/vercel-geist) / [Linear 风格配方](https://github.com/ConardLi/garden-skills/blob/main/skills/web-design-engineer/references/style-recipes/linear.md) | 4/8 间距网格、字号只有三档、圆角 ≤16、150ms 动效、权重纪律（510 那档） | 整包照搬会变成「Vercel 克隆」，读起来像别人的产品 |
| [Grafana 日志视图](https://grafana.com/docs/grafana-cloud/learn-and-build/visualizations/simplified-exploration/logs/view-logs/) | 控制项要露在面上：跳到底部、排序方向、去重 | 字段列 + 多面板，我们只有一条流 |
| [Agent Insight 的观测风 token 分层](https://gitcode.com/ljnkirito/agent-insight_2026/blob/master/docs/design/foundations.md) | 95% 灰阶 + 一个交互主色 + 状态色只承载语义；任何装饰色都不许出这七种 | 图表 token 那套，我们没有图表 |
| [深色底对比要更高下限（APCA vs WCAG）](https://github.com/AgentsORG/design-engineering/blob/abe29dc5dba898627cf5b29c93c01476bd090cc9/skills/design-engineering/references/surface/contrast-and-color-scheme.md) | 深色不能拿浅色的 4.5 当合格线 | 直接上 APCA 数值（见第 1 节） |
| [虚拟化的必要性取决于规模](https://www.volcengine.com/article/1116098) | 少于 1000 条全量渲染没多少收益，先量 DOM 再决定 | 一上来就上虚拟滚动（复杂度换不到东西） |
| [命令面板的四个子系统](https://dev.to/wdsega/component-deep-dive-34-command-palette-the-cmdk-pattern-every-modern-app-needs-52k7) | 命令注册表 + 模糊匹配 + 分组 + 键盘导航 | 现在还没有那么多命令，先不做 |
| [中文排版的字体纪律](https://github.com/joeseesun/qiaomu-design/blob/main/references/chinese-typography.md) | 中文一律系统字体栈（零体积），正文行高 1.75 | 装饰性中文 webfont（5–20MB，首屏杀手） |
| [动效时长与「该不该动」](https://github.com/wondelai/skills/blob/HEAD/refactoring-ui/references/animation-microinteractions.md) | 动效只为反馈/定位/连续，150ms 起；`prefers-reduced-motion` 必须尊重 | 「看起来酷」的入场动画 |

## 3. 这一刀落地的 token

`public/index.html` 的 `:root` 现在是唯一的取值处，别在别处写裸数字。

| 组 | 值 | 说明 |
|---|---|---|
| 底面 | `--bg #0a0d12` / `--panel #0f141b` / `--panel2 #131a23` / `--hover #18212c` | 三档，第四档只给 hover |
| 文字 | `--text #d8e0ea` / `--muted #8b97a5` / `--dim #7c8899` | 三档全部 ≥4.5 |
| 状态 | green/red/blue/purple/amber/cyan（不变） | 只承载语义，不做装饰 |
| 字号 | `--fs-xs 11` / `--fs-sm 12` / `--fs-md 13` / `--fs-lg 15` | 只有四档 |
| 行高 | `--lh 1.6`（控件）/ `--lh-prose 1.75`（正文段） | 中文长段用后者 |
| 间距 | `--sp1 4` → `--sp5 24`（4/8/12/16/24） | 8px 网格 |
| 圆角 | `--r1 6` / `--r2 10` / `--r3 14` | 不再出现 999px 之外的临时值 |
| 焦点 | `--ring` | `:focus-visible` 统一走它 |
| 栏宽 | `--left-w` / `--right-w` | 「有新消息」胶囊的 `right` 由变量算出，不再写死 360px |
| 数字对齐 | `font-variant-numeric: tabular-nums` | 序号/时间/计数不再抖动 |
| 动效 | `prefers-reduced-motion` 全局降级 | 系统要求减少动效时全关 |

## 4. 还没做的（下一刀）

按「单位像素收益」排的，前三条是主因：

1. **消息流从卡片改成「行 + 时间轴」**：左侧留 seq 槽（等宽、灰）、act 用一个 3px 色条 + 单行头，正文接在下面。
   目标：同屏能看到的消息数翻倍，扫读路径变成一条竖线。
2. **双密度**：舒适（行高 44px）/ 紧凑（28px），存 localStorage。做数据核对时用紧凑。
   **取舍记录（2026-11-20）：** 已先用「同人归组」作为密度手段——连续同人同 act、5 分钟内收拢视觉重量
   （透明度压到 .45 而**不隐藏**，身份与 act 色条保留，悬停回满；DSH 复量确认 46/173 曾被哑掉已修）。
   归组换掉了显式舒适/紧凑开关：零状态、零存储、密度随内容自适应，但对「需要故意压紧」的数据核对场景
   收益小于真双密度。若后续仍嫌密度不够，再补 localStorage 开关，二者不冲突。
3. **键盘路径**：`j/k` 切通道、`1-9` 直选、`/` 搜索、`g` 到底、`Esc` 清筛选；待批操作 `[`/`]` 选中、`a`/`r` 批驳——**只作用于当前通道**：单条直达，多条必须先用 `[` `]` 显式选中（DSH seq 178 打回"随机选提案"后收紧），确认弹窗照旧。**已落（2026-11-20）。**
4. **SSE 增量**：事件带 `channel + lastSeq`，客户端只拉游标之后的新消息（`fromSeq`），`getState` 300ms 节流合并。**已落（2026-11-20）。** 已知边界：节流窗内（≤300ms）新到消息的 marks 徽章可能延迟到下一条事件或下一次重建才显示（数据不丢，只是标记滞后）。
5. **空态给动作**：「空通道」下面给一句「发第一条消息的命令」而不是一个 `◦`。
6. **虚拟化**：先量 1000 条消息的 DOM 节点数与滚动帧率，再决定要不要上。

## 5. 验收判据（可证伪）

- `node apps/console/tools/contrast-check.mjs` 退出码 0（当前 15/15 达标）。
- 不用鼠标能完成：切通道 → 打开某条消息 → 批准。全程键盘，含确认框。
- 切通道到首屏渲染 < 100ms（`performance.now()` 打点，控制台里读）。
- 系统开「减少动态效果」后，没有任何位移/淡入动画。
- **要不要上虚拟化：看帧预算，不看节点数。** 判据是「一次滚动触发的布局耗时 > 8ms（16.7ms 一帧的一半）或肉眼可见掉帧」。原先这里写的是「1000 条 ≤3000 节点」——那是拍的整数，没有物理依据：实测 2404 节点 / 175 条（约 13.7 节点一条）、60 次滚动翻转共 137ms（2.28ms/次），离帧预算还很远。1000 条线性外推约 13.7k 节点，只要帧时间还在 8ms 内，就先不加复杂度。

## 6. 分工

- 视觉层（配色/token/焦点/动效降级/胶囊定位/窄屏两档收敛）与 `tools/` 下的体检脚本：这一刀已落地。
- 结构与交互（第 4 节 1–5 条）：另一侧实现，改完按第 5 节逐条报读数。
