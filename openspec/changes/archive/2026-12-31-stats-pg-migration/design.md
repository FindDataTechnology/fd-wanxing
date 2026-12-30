# Design

## Context

- 故事验收（A1）：一份既有 SQLite 统计库 → 执行迁移并以 PG 模式启动 → 历史小时汇总可读且数值一致，重启后读数不回退。
- 故事验收（A2）：PG 连接不可用 → 服务启动并接收事件 → 明确报告降级状态并保留待写入队列，不写空值冒充成功。
- 运行统计此前是 SQLite 单文件绑在 PVC 上，滚动升级/扩容会绑死单节点；共享 PG（5432 实例）已按 role+database+schema 逻辑隔离承载多组件。

## Decisions

### D1 `WANXING_PG_URI` 决定存储后端，PG 优先、SQLite 兜底

`createStatsStore` 在设置 `WANXING_PG_URI` 时走 `createResilientPgStatsStore(url, openInner, { pendingFile })`；未设置时保持既有 SQLite 行为，兼容旧部署与本地测试。

### D2 PG 不可用 = 显式 degraded + 有界待写入队列，读面 503 不撒谎

- 启动时连接/DDL 失败：不抛错退出，进入 degraded，`status()` 报告 `degraded: true`、`reason`。
- 读：degraded 时读方法抛 `StatsStoreDegradedError`，上层 API 返回 503 + 原因，**绝不**返回 0 或空数组冒充成功。
- 写：进入 pending 队列（按源分桶 `pending_breakdown`），镜像到 `<stats.db>.pending.json` spool，滚动重启后重放；恢复时按序 flush，幂等忽略重复，失败保留剩余队列。
- 事件库 `store.js` 同理：PG 不可用时回退到显式本地 degraded spool，不崩溃、不伪成功。

### D3 迁移用独立脚本 + 对拍测试

`scripts/import-wanxing-pg.mjs` 分批 INSERT 既有 SQLite 的统计/事件行；`scripts/test-wanxing-stats-pg-migration.mjs` 创建一次性数据库（`WANXING_PG_TEST_ADMIN_URI` 提供管理员连接，测试后 drop），比对迁移前后 `overview/daily/byAgent/byModel/byHarness/sub2apiDaily/errorKinds/leaseCoverage/collectorSeen` 全套读数，并在模拟重启（重建 observer，PG 模式）后再比一次；无管理员 URI 时 skip 以保 CI 绿。

## Risks / Trade-offs

- 共享 PG 实例不可用时，统计面读 API 503（诚实降级）而不是回退 SQLite 双写；恢复靠 flush 队列与后续写入，不做双写同步。
- 迁移测试依赖真实 PG（本地/CI 需提供 `WANXING_PG_TEST_ADMIN_URI`），无 PG 环境会 skip 而非替代通过。
