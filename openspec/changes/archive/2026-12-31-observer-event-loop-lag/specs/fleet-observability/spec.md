# fleet-observability Specification

## ADDED Requirements

### Requirement: 事件循环延迟与维护巡检分阶段耗时可见

`fleet-observer` SHALL 用 `monitorEventLoopDelay` 暴露事件循环延迟：`/healthz` 的 `event_loop` 字段 MUST 含 `p50_ms`/`p99_ms`/`max_ms`/`mean_ms`（进程启动以来），`/metrics` MUST 暴露 `wanxing_observer_event_loop_lag_ms{quantile="0.5|0.99|1"}`。维护巡检每轮 MUST 记录 `maintenance`（`total_ms` 与 `flush_ms`/`rollup_ms`/`health_ms`/`stats_ms`/`retention_ms`），`total_ms ≥ WANXING_SLOW_MAINTENANCE_MS`（默认 800）MUST 打 `maintenance pass slow` 日志；`/metrics` MUST 暴露 `wanxing_observer_maintenance_duration_ms`。任何请求耗时 `≥ WANXING_SLOW_REQUEST_MS`（默认 500）MUST 打 `slow request` 日志；pg-sync 单条 SQL 阻塞 `≥ PG_SYNC_SLOW_MS`（默认 300）MUST 打 `[pg-sync] slow query` 日志。

#### Scenario: healthz 与 metrics 含 lag 与维护阶段耗时

- **GIVEN** 新起的 observer（尚未跑过巡检）
- **WHEN** 读取 `/healthz` → 跑一轮 `maintenancePass()` → 再读 `/healthz` 与 `/metrics`
- **THEN** 第一次 `/healthz` 有数值型 `event_loop.max_ms` 且 `maintenance === null`；第二次 `maintenance` 含 `total_ms` 与五个阶段毫秒数且 `total_ms ≥ rollup_ms`；`/metrics` 文本含 `wanxing_observer_event_loop_lag_ms{quantile="0.99"}`、`{quantile="1"}` 与 `wanxing_observer_maintenance_duration_ms`
