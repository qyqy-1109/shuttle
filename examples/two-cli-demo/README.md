# 最小示例：两个无宿主的 CLI 参与者

```powershell
node examples/two-cli-demo/demo.mjs
```

跑完你会看到七步读数，最后临时共享根自删。它不需要装任何东西、不联网、不涉及任何真实数据。

它演示的七步：

1. 建临时共享根（`mkdtemp`，跑完删）
2. 写两张卡 `cli-a@local` / `cli-b@local`
3. A 对 `src/` 发 claim
4. B 发 `measure`（带 `evidence.repro`）
5. A 回 `critique`（带 repro，`re` 指向第 4 步）
6. B 抢同一路径的 claim → **被协议层拒发**
7. A 释放 → `validate` 全链 → 打印读数

这七步对应契约里最容易被误解的四条：claim 是合并顺序仲裁不是锁、`measure` 没有 repro 会降级成 opinion、`re` 可以跨通道指向、追加只增不改。

## 关于 `import '../../src/index.js'`

仓库内的示例直接引源码，这样改核心库能立刻看到效果。
`npm i shuttle-protocol` 之后，把导入改成包名即可（`import { … } from 'shuttle-protocol'`）——
发布 gate 里的"干净目录跑通"就是验这一步，不在仓库内验。
