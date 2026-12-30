# Proposal

## Why

`product-blueprints/wanxing-runtime-deploy.yaml` v2 的故事 `us-wxd-stats-to-pg`
（「运行统计落 PostgreSQL，旧库可迁可读」）`links.changes` 指向 `stats-pg-migration`，
但本仓 `openspec/changes/` 只有归档、没有该 change 的规格记录：统计面迁 PostgreSQL 逻辑隔离、
旧 SQLite 可迁可读（A1）与 PG 不可用时显式降级保留待写入队列（A2）的口径、落点与证据没有在
openspec 里闭合。

故事要求的实现已由 Tide fd sprint 交付（`f6511b7`/`e2b7d53` 2026-12-22 三 store PG 优先 + 导入对拍，
`70c48ba` 2026-12-30 pkt-002 补全 `us-wxd-stats-to-pg`，经 merge `546df88` 进 `origin/main`），
并已在 fd-prod 以 `WANXING_PG_URI`（secret `wanxing-pg`）切到 PG（observer `/readyz` 的 `store` /
`stats_store` 均报 `postgres ok`）。本 change 补齐 openspec 文档并归档，使蓝图 story → change
链路闭合；不改任何运行时行为。

## What Changes

- `services/fleet-observer/stats-store.js`：`createStatsStore` 在存在 `WANXING_PG_URI` 时走 PG 存储（逻辑隔离在独立库/schema 内），否则 SQLite；PG 路径为「弹性 PG 统计库」`createResilientPgStatsStore`：
  - 启动首次连接/DDL 失败不崩，转入 degraded 并报告原因；
  - degraded 时所有读方法抛 `StatsStoreDegradedError`（API 层返回 503 + 降级原因），绝不返回 0/空集合冒充成功；
  - 写路径进入有界待写入队列（`pending` + `pending_breakdown`），并镜像到 `<stats.db>.pending.json` 以便滚动重启后不丢；PG 恢复后按原序 flush，忽略重复（按 id/upsert），后续失败保留剩余队列继续 degraded；`status()` 明确报告 `degraded/reason/pending/pending_breakdown/spool_error`。
- `services/fleet-observer/store.js`：事件库 PG 不可用时显式降级到本地 spool，不崩溃、不伪造成功。
- `scripts/import-wanxing-pg.mjs`：离线迁移脚本，把既有 SQLite 统计/事件库导入 PG（分批 INSERT）；迁移后以 PG 模式启动，历史小时汇总读数一致，重启不回退。
- `scripts/test-wanxing-stats-pg-migration.mjs`（A1，需 `WANXING_PG_TEST_ADMIN_URI` 才跑，CI 无 PG 时跳过）与 `scripts/test-wanxing-stats-pg-degrade.mjs`（A2，6 用例，死端口即可）。

## Capabilities

### Modified Capabilities

- `fleet-stats`：统计持久层新增 PostgreSQL 逻辑隔离、SQLite→PG 迁移与读数一致性、PG 降级显式状态与待写入队列契约。

## Impact

- 代码：`services/fleet-observer/stats-store.js`、`services/fleet-observer/store.js`、`scripts/import-wanxing-pg.mjs`、`scripts/test-wanxing-stats-pg-migration.mjs`、`scripts/test-wanxing-stats-pg-degrade.mjs`。
- 数据：运行统计与事件由 SQLite 单文件迁到共享 PostgreSQL（逻辑隔离 role/database/schema）；迁移脚本离线可执行；`scripts/sql/fleet-stats.sql`、`scripts/sql/fleet-observer.sql` 为表结构。
- 兼容：`WANXING_PG_URI` 未设置时保持 SQLite；PG 不可用时显式 degraded，不静默。
- 非目标：不迁移控制台/账单其它 store（不在本故事范围）；不改统计 API 响应形状。
