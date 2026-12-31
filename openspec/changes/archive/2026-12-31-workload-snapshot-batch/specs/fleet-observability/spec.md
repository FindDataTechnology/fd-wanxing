# fleet-observability Specification

## ADDED Requirements

### Requirement: Workload 快照必须按快照聚合一次而非逐 workload 重查

`workloadPlane.snapshot()` 对 invocation totals、24h SLA window、租户 quota、active/recent lease 计数、admission policy、spend budget、active rollout、maintenance active/upcoming MUST 每个聚合只查询一次并以共享上下文传给每个 workload 视图；`viewOf` 的单 workload 路径（`get()` 等）MUST 保持原有逐条查询结果语义。`maintenance` 批量选择 MUST 与 `runtimeWorkloadMaintenanceActive`（latest starts_at 胜）与 `runtimeWorkloadMaintenanceUpcoming`（earliest starts_at 胜，均只取未取消且 ends_at > now）一致。

#### Scenario: 多 workload 快照一次生成且视图结构不变

- **GIVEN** 注册了多个 workload、存在租户 quota 覆盖、admission allowlist、预算、active rollout 与 maintenance 窗口的 plane
- **WHEN** 调用 `snapshot()`
- **THEN** 每个 workload 视图含 `sla_window`/`quota`/`admission`/`budget`/`rollout`/`maintenance` 字段且与逐条 `get()` 读出的对应字段一致；`summary.total` 等于 workload 数
