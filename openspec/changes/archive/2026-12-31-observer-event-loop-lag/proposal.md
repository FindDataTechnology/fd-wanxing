---
lane: fix
---

# Change: observer-event-loop-lag

## Why

prod `fleet-observer`（`sha-24a621a`）上线后没有再像旧镜像那样每 60–75s 被杀，但 2026-12-31 23:30Z 前后仍出现 20s+ 的事件循环完全卡死（`/healthz` 连续超时，23:31:05Z 重启一次 exit 137），此前 23:15Z、23:24Z 也各有单次探针超时。现有观测只有「liveness 超时」这一条外部症状：不知道是哪个请求/哪个维护阶段/哪条 SQL 阻塞了主线程（observer 用 pg-sync 同步驱动，每次 PG 往返都阻塞主线程）。

## What Changes

- `services/fleet-observer/observer.js`：
  - 引入 `perf_hooks.monitorEventLoopDelay`，`/healthz` 增加 `event_loop: {p50_ms,p99_ms,max_ms,mean_ms}`（进程启动以来），`/metrics` 增加 `wanxing_observer_event_loop_lag_ms{quantile="0.5|0.99|1"}`。
  - `maintenancePass` 记录各阶段耗时：`maintenance: {at,total_ms,flush_ms,rollup_ms,health_ms,stats_ms,retention_ms}` 进 `/healthz`；`total_ms ≥ WANXING_SLOW_MAINTENANCE_MS`（默认 800ms）打 `maintenance pass slow: ...` 日志；`/metrics` 增加 `wanxing_observer_maintenance_duration_ms`。
  - 慢请求日志中间件：任何请求 `≥ WANXING_SLOW_REQUEST_MS`（默认 500ms）打 `slow request <METHOD> <path> <ms>ms`——阻塞后到达的请求会在这里显形。
  - 新选项 `slowRequestMs` / `slowMaintenanceMs`，返回面新增 `maintenanceSnapshot()` / `eventLoopSnapshot()`。
- `lib/pg-sync.js`：`syncCall` 在 `Atomics.wait` 返回后计时，单条 SQL 主线程阻塞 `≥ PG_SYNC_SLOW_MS`（默认 300ms）打 `[pg-sync] slow query <ms>: <sql 前 200 字>`。
- `scripts/test-fleet-observer.mjs`：新增用例断言 `/healthz` 的 `event_loop`、`maintenance` 各阶段耗时字段与 `/metrics` 的 lag/maintenance 序列。

## 判据口径（2026-12-31 实测）

- `node --test --test-concurrency=1 scripts/test-fleet-observer.mjs` → 38/38 pass（0 skipped）
- `WANXING_PG_URI=... node --test --test-concurrency=1 scripts/test-deploy-probes.mjs scripts/test-wanxing-stats-pg-degrade.mjs` → 18/18 pass

## 已知遗留

- 本次只加观测不改行为；拿到 `slow request` / `maintenance pass slow` / `pg-sync slow query` 日志后再开下一条 change 修根因。

## 上线复核（2026-12-31）

- 镜像 `sha-1c48062`（tests 52862869644 / images 52863280205）构建后经同一套链路（cheap9 中继同步 ccr → cheap-5 预拉 → infra bump → ArgoCD 滚版）进 prod；本次只加观测、不改行为，上线后 prod 才第一次能看见事件循环迟滞。
- 上线即刻自证价值：`GET /api/fleet/v1/board` 出现 `slow request` 16673 / 6893 / 4544ms，`/healthz event_loop.max_ms` 直出 4.8s 量级，`maintenance` 轮出现 `maintenance pass slow`，`[pg-sync] slow query` 指到具体 SQL——后续 `rollup-catchup-yield` / `board-read-cache-yield` / `board-stale-revalidate-rollup-cadence` / `rollup-batched-upsert` / `workload-snapshot-batch` 五条 change 的根因全部来自这条观测面。
- 结论：可观测性门已生效，`event_loop{p50,p99,max,mean}` + `wanxing_observer_event_loop_lag_ms` + `slow request` + `pg-sync slow query` 成为后续所有阻塞修复的验收依据。
