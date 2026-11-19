# 合并顺序仲裁探针（P1 第 4 项双人步）

版本 A —— qoder-desktop@yu，分支 qoder，worktree .wt/qoder。
claim seq 18（id 3fe7afc5-e65f-4e00-b4d6-cd20ad221d62）持有本路径合并权，租约 30 分钟。

预期流程：
1. DSH 对 docs/arbitration-probe.md 发重叠 claim → 应被拒发（exit 3 + rejection status）。
2. 拒发读数落链后，Qoder 先把版本 A 合回 main，释放 claim。
3. DSH 再 claim、写版本 B、合并——合并顺序由 claim 仲裁，不是由谁手快决定。

本文件是探针，验完可删。版本 B 请整文件替换，不要保留 A 的内容。