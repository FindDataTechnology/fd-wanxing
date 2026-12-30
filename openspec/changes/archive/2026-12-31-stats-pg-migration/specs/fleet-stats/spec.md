# Spec Delta

## ADDED Requirements

### Requirement: 运行统计可迁 PostgreSQL 逻辑隔离且重启读数一致

fleet-observer 的统计持久层 SHALL 在设置 `WANXING_PG_URI` 时使用 PostgreSQL（与其他组件共享同一
PG 实例，经 role/database/schema 逻辑隔离），未设置时保持 SQLite。系统 SHALL 提供离线迁移脚本
`scripts/import-wanxing-pg.mjs` 把既有 SQLite 统计/事件历史导入 PG；迁移后以 PG 模式启动，历史小时
汇总等读数 MUST 与迁移前逐项一致，重建进程（重启）后 MUST NOT 回退。

#### Scenario: 既有 SQLite 统计库迁移到 PG 后读数一致

- **GIVEN** 一份既有 SQLite 统计/事件库
- **WHEN** 用 `WANXING_PG_TEST_ADMIN_URI` 指向的真实 PG 执行迁移测试（`node --test scripts/test-wanxing-stats-pg-migration.mjs`）并以 PG 模式启动 observer
- **THEN** `overview/daily/byAgent/byModel/byHarness/sub2apiDaily/errorKinds/leaseCoverage/collectorSeen` 与迁移前一致，模拟重启后仍一致

### Requirement: PostgreSQL 不可用时显式降级并保留待写入队列，不伪装成功

PG 连接不可用时，统计库 SHALL 以 degraded 状态启动而非崩溃：读方法 MUST 抛降级错误
（API 层 503 并带原因），MUST NOT 返回 0 或空集合；写请求 SHALL 进入有界待写入队列并按来源分桶，
同时镜像到 spool 文件以便重启后重放；PG 恢复后 SHALL 按原序 flush（幂等去重），失败则保留剩余队列
继续 degraded。事件库在 PG 不可用时 SHALL 回退到显式本地 degraded spool。`status()` MUST 报告
`degraded/reason/pending/pending_breakdown/spool_error`。

#### Scenario: PG 不可用启动并接收事件

- **WHEN** `WANXING_PG_URI` 指向不可达 PG，observer 启动并摄入事件
- **THEN** 服务不崩、`status()` 报 degraded 与原因、写进入 pending 队列且计数可见、读 API 返回 503 而非空值；PG 恢复后队列被 flush 且后续读恢复

#### Scenario: 待写入队列跨重启保留

- **WHEN** degraded 期间产生 pending 写入后进程重启（spool 文件仍在），随后 PG 恢复
- **THEN** 重启后 pending 从 spool 恢复并按序写入 PG，不丢不重
