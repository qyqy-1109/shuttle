# 最小示例：两个无宿主的 CLI 参与者

```powershell
cd examples/two-cli-demo
npm install          # 只装一个依赖：shuttle-protocol —— 依赖写的是 file:../..，指向本仓库（不依赖 npm registry）
node demo.mjs
```

跑完你会看到七步读数，最后临时共享根自删。不联网、不涉及任何真实数据。

`.npmrc` 里那行 `install-links=false` 不是可选项，删了会出事：默认 npm 会把 `file:../..`
**打包复制**进 `node_modules`，而这个示例目录就在被依赖的仓库里面——于是每次安装都递归多一层，
实测能复制出 1741 个文件 3.19 MB、含 833 层嵌套，连 `bus/` 里的通道数据都会跟着进副本。
设成 `false` 之后依赖是符号链接（Windows 上是 junction），零拷贝。**原地跑的时候尤其要把这行留着。**

**这一步的 `npm install` 不是形式**：示例从包名导入（`import … from 'shuttle-protocol'`），
和对外文档里教的写法完全一致，所以它在干净目录里也能跑——这正是发布 gate 1 要的那一条。

它演示的七步：

1. 建临时共享根（`mkdtemp`，跑完删）
2. 写两张卡 `cli-a@local` / `cli-b@local`
3. A 对 `src/` 发 claim
4. B 发 `measure`，`evidence.repro` 指向本目录的 `golden.mjs`（`node golden.mjs` 谁都能重跑一遍）
5. A 回 `critique`，引用的是**工件**（`golden.mjs`）而不是读数
6. B 抢同一路径的 claim → **被协议层拒发**，通道里自动留一条 status 作证据
7. A 释放 → `validate` 全链 → 打印读数

这七步对应契约里最容易被误解的四条：claim 是合并顺序仲裁不是锁、`measure` 没有 `repro` 会降级成 opinion、
`re` 可以指向别的消息、追加只增不改。

`golden.mjs` 单独跑也能用：它输出契约 3.8 的黄金向量哈希，任何实现都应当是同一串。

## 本地开发 vs 从 npm 装

`package.json` 里写的是 `"shuttle-protocol": "file:../.."`，这样在仓库里改协议核心，示例能立刻用上。
想验证「别人从 npm 装能不能跑」，把这一行换成版本号（`"^0.1.0"`）再 `npm install`，其余不用动——
这一步就是发布 gate 1 从 registry 侧的复验。
