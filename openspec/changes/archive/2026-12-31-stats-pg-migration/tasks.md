# Tasks

> 勾选证据格式：`path:line` + 实际命令 + 实际输出摘要。全部命令在本仓根目录执行。

## 1. 实现（us-wxd-stats-to-pg）

- [x] 1.1 `services/fleet-observer/stats-store.js`：`WANXING_PG_URI` 存在时走 `createResilientPgStatsStore`；启动连接/DDL 失败转 degraded 不崩；degraded 时读方法抛 `StatsStoreDegradedError`（上层 503）；写进入 `pending` 队列并按源给 `pending_breakdown`，镜像 `<stats.db>.pending.json` spool；恢复后按序 flush、幂等去重；`status()` 暴露 `degraded/reason/pending/pending_breakdown/spool_error`。
  - 证据：`services/fleet-observer/stats-store.js:587`（`StatsStoreDegradedError`）、`:609`（`createResilientPgStatsStore`）、`:617-626`（pending 与 spool 文件）、`:564-570`（健康时 status 形状）。
  - 命令：`node --test scripts/test-wanxing-stats-pg-degrade.mjs`
  - 输出：`ℹ tests 6 / ℹ pass 6 / ℹ fail 0`（含 `stats store: unreachable PG boots degraded, queues writes, refuses to fake reads`、`stats store: recovery flushes queued writes in order and stays honest on later failures`、`stats store: pending-write queue survives a restart via the spool file and flushes when PG returns`、`observer A2: bad PG boots, ingests with explicit degraded status + pending queue, reads 503 not empty, recovers`、`observer A2: service boots with WANXING_PG_URI unreachable, ingests, and reports degraded everywhere`）。
- [x] 1.2 `services/fleet-observer/store.js`：事件库 PG 不可用显式降级到本地 spool（不崩溃、不伪造）。
  - 证据：`scripts/test-wanxing-stats-pg-degrade.mjs:338`（`event store: unavailable PG falls back to an explicit local degraded spool instead of crashing`）。
  - 命令：同上 → `✔ event store: ...`。
- [x] 1.3 迁移脚本 `scripts/import-wanxing-pg.mjs`（分批 INSERT，SQLite 统计/事件 → PG）与迁移对拍测试 `scripts/test-wanxing-stats-pg-migration.mjs`（一次性库 + 全读数对拍 + 模拟重启不回退）。
  - 证据：`scripts/import-wanxing-pg.mjs`（提交 `f6511b7`/`e2b7d53`）；`scripts/test-wanxing-stats-pg-migration.mjs:44`（A1 用例，`skip: !adminUri`）。
  - 命令：`WANXING_PG_TEST_ADMIN_URI=postgresql://chengsishi@127.0.0.1:5432/postgres node --test scripts/test-wanxing-stats-pg-migration.mjs`（真实 PostgreSQL，测试自建临时库并删除）
  - 输出：`✔ A1: SQLite stats/event history migrates to PG and reads stay identical across restart (29494ms)`；`ℹ tests 1 / ℹ pass 1 / ℹ fail 0 / ℹ skipped 0`。
- [x] 1.4 生产切 PG：fd-prod 两 Deployment（fleet-observer、wanxing-facade）以 secret `wanxing-pg` 注入 `WANXING_PG_URI`；observer `/readyz` 实测 `store` 与 `stats_store` 均报 postgres ok。
  - 证据：prod 验收 curl `/readyz` → `checks=[store postgres ok, stats_store postgres ok, registry ok]`；`/metrics` 有 `wanxing_active_leases`/`wanxing_queue_depth` 真实读数。
  - 命令：port-forward `svc/fleet-observer 13200:3200` 后 `curl /readyz /metrics`。
  - 输出：`/readyz` 200；`/metrics` 200（`wanxing_observer_up 1`、`wanxing_active_leases 0`、`wanxing_queue_depth 3`）。

## 2. 归档

- [x] 2.1 `openspec validate stats-pg-migration --strict` → valid
- [x] 2.2 `openspec archive stats-pg-migration --yes` → 规格并入 `openspec/specs/fleet-stats/spec.md`

## 3. 备注

- 实现来自 `f6511b7`/`e2b7d53`（2026-12-22 PG 三 store）与 Tide sprint-1798607877488 pkt-002（`70c48ba`）；本 change 补 openspec 文档并归档，不改运行时行为。
- 遗留：迁移测试无 `WANXING_PG_TEST_ADMIN_URI` 的 CI 环境仍 skip；不做 SQLite/PG 双写。
