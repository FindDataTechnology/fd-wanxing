# Tasks: observer-event-loop-lag

## 1. 实现

- [x] 1.1 `services/fleet-observer/observer.js`：`monitorEventLoopDelay` 直方图 + `eventLoopSnapshot()`
- [x] 1.2 `/healthz` 增加 `event_loop` 与 `maintenance`；`/metrics` 增加 `wanxing_observer_event_loop_lag_ms` 与 `wanxing_observer_maintenance_duration_ms`
- [x] 1.3 `maintenancePass` 分阶段计时，慢 pass 打日志
- [x] 1.4 慢请求日志中间件（`WANXING_SLOW_REQUEST_MS`，默认 500ms）
- [x] 1.5 `lib/pg-sync.js` 慢查询日志（`PG_SYNC_SLOW_MS`，默认 300ms）
- [x] 1.6 `scripts/test-fleet-observer.mjs`：观测字段用例

## 2. 验证（2026-12-31 实测）

- [x] 2.1 `node --test --test-concurrency=1 scripts/test-fleet-observer.mjs` → 38/38 pass
- [x] 2.2 `WANXING_PG_URI=... node --test --test-concurrency=1 scripts/test-deploy-probes.mjs scripts/test-wanxing-stats-pg-degrade.mjs` → 18/18 pass
