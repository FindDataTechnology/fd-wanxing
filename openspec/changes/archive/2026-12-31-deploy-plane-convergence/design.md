# Design

## Context

- 故事验收（A1）：PostgreSQL 或上游不可用时 `/healthz` 返回 200（liveness），`/readyz` 返回 503 并带原因；依赖恢复后 `/readyz` 回到 200。
- 故事验收（A2）：服务正常运行且有租约与排队时，`/metrics` 输出 Prometheus 文本，至少含活动租约数、队列深度、冷启计数。
- 之前 liveness 与依赖耦合：PG 不可达时进程行为异常，K8s 只能探 `/healthz`，无法在不误杀进程的前提下摘除就绪流量，也没有可抓取的指标。

## Decisions

### D1 liveness 与 readiness 分离，readiness 实时反映依赖

`/healthz` 只回答「进程活着」，恒 200；`/readyz` 对每个依赖做一次真实探测（observer：`store`、`stats_store`、`registry`；facade：`store`、`sub2api`、`registry`、`packs`），任一失败返回 503 并在 `reasons[]` 写明 `<dep>: <原因>`。恢复由探针轮询/维护任务驱动，无需重启进程。K8s 的 `readinessProbe` 指向 `/readyz`（fd-infra-deploy `acf5c4e4`）；无 livenessProbe 改动。

### D2 Prometheus 指标诚实：无数据不伪造

`/metrics` 用共享 `renderPrometheus` 渲染：每个 metric 一组 `# HELP` / `# TYPE`，标签值转义，NaN/Infinity 省略。observer 的 `wanxing_active_leases`、`wanxing_queue_depth`、`wanxing_cold_wakes_total` 取自真实账本/rollup；当事件库或统计库降级时，对应指标不输出而不是写 0（测试断言「no faked cold-wake counter / queue depth while the event store is degraded」）。`wanxing_observer_up` / `wanxing_ready` 与 facade 的 `wanxing_facade_up` / `wanxing_facade_ready` 及逐依赖 check gauge 供告警区分「挂了」与「依赖不可用」。

### D3 探针场景由离线可跑的 node --test 覆盖

`scripts/test-deploy-probes.mjs` 用临时 SQLite 目录与 `127.0.0.1:1` 死端口模拟 PG/上游不可用，不依赖真实 PG 即可复现 A1/A2（CI 可跑）；prod 实测由 K8s Deployment + port-forward 验收（见 tasks.md）。

## Risks / Trade-offs

- 每次 `/readyz` 探测会触碰各依赖一次，依赖慢时 `/readyz` 也慢；已用短超时并允许 K8s probe timeout 兜底。
- `/metrics` 聚合查询有成本，按抓取周期（Prometheus scrape interval）承担，不做缓存。
