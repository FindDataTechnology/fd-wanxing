# Spec Delta

## ADDED Requirements

### Requirement: 观测面与门面的 liveness/readiness 分层探针

fleet-observer 与 wanxing-facade SHALL 各暴露 `/healthz` 与 `/readyz`：`/healthz` 仅表达进程存活
MUST 恒返回 200 且 MUST NOT 因 PostgreSQL 或上游不可用而返回非 200；`/readyz` SHALL 实时探测
自身依赖（observer：`store`、`stats_store`、`registry`；facade：`store`、`sub2api`、`registry`、`packs`），
全部可用返回 200，任一不可用返回 503 并在 `reasons[]` 点名失败依赖与原因；依赖恢复后 `/readyz`
SHALL 无需重启即回到 200。

#### Scenario: 依赖不可用时 liveness 仍 200、readiness 503 带原因

- **WHEN** observer 的 store 或 registry 上游、facade 的 store 或上游、或 PostgreSQL 连接不可用（含启动时即不可用）时请求 `/healthz` 与 `/readyz`
- **THEN** `/healthz` 200；`/readyz` 503 且 `reasons` 含 `<依赖名>: <原因>`（如 `store: ... ECONNREFUSED`）

#### Scenario: 依赖恢复后 readiness 回到 200

- **WHEN** 上述依赖恢复可达
- **THEN** `/readyz` 返回 200，进程未重启

### Requirement: Prometheus 文本指标端点且不伪造无数据指标

fleet-observer 与 wanxing-facade SHALL 各暴露 `/metrics`，以合规 Prometheus 文本输出（每个 metric
一组 HELP/TYPE，标签转义，非有限值省略）。observer 指标 MUST 至少包含活动租约数
（`wanxing_active_leases`）、队列深度（`wanxing_queue_depth`）、冷启计数（`wanxing_cold_wakes_total`）
与存活/就绪 gauge；facade MUST 暴露 `wanxing_facade_up`、`wanxing_facade_ready` 与逐依赖 check gauge。
当事件库或统计库降级无真实读数时 MUST NOT 输出伪造的 0（对应序列省略）。

#### Scenario: 有租约与排队时 /metrics 含三类指标

- **WHEN** observer 正常运行且账本/rollup 有活动租约、排队深度与冷启回合
- **THEN** `/metrics` 200，文本含 `wanxing_active_leases`、`wanxing_queue_depth`、`wanxing_cold_wakes_total` 等指标且格式合规

#### Scenario: 降级时不伪造计数

- **WHEN** 事件库不可用导致队列/冷启读数缺失
- **THEN** 响应中不出现伪造的 `wanxing_cold_wakes_total` / `wanxing_queue_depth` 值
