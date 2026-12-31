# Tasks

- [x] board 路由 stale-while-revalidate + single-flight 后台刷新（失败保留旧快照）
- [x] computeBoard 尾段 6 个 helper 逐项让出事件循环
- [x] rollupPass fast path 仅当前小时每 pass；尾部 2h 由 rollupFullEveryMs 节流；返回 full
- [x] 测试：SWR 语义、rollup fast path 节流、board 计算期让出
- [x] 回归测试 7 套全绿
- [x] 上线部署与线上复核（已填回 proposal 上线复核）
