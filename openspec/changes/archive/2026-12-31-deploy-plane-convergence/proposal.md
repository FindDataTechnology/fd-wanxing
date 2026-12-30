# Proposal

## Why

`product-blueprints/wanxing-runtime-deploy.yaml` v2 的故事 `us-wxd-readiness-metrics`
（「liveness 与 readiness 分层，指标可抓」）`links.changes` 指向 `deploy-plane-convergence`，
但本仓 `openspec/changes/` 只有归档、没有该 change 的规格记录：探针分层与 Prometheus 指标的
验收口径（A1/A2）、实现落点与测试证据没有在 openspec 里闭合。

故事要求的实现已由 Tide fd sprint 交付（`eac0e3f` 2026-12-30 初版、`9f80412` 2026-12-31 补全，
经 merge `546df88` 进 `origin/main`），并已随镜像 `sha-546df88` 部署到 fd-prod、由
fd-infra-deploy `acf5c4e4` 把两份 Deployment 的 readinessProbe 切到 `/readyz`。本 change 补齐
openspec 文档并归档，使蓝图 story → change 链路闭合；不改任何运行时行为。

## What Changes

- `services/fleet-observer/observer.js`：
  - `/healthz`（liveness）恒返回 200，只表达进程存活 + 保留策略 + 降级快照，不因依赖不可用而 503；
  - `/readyz`（readiness）实时探测依赖（`store` / `stats_store` / `registry` 等 checks），全部 ok 返回 200，任一失败返回 503 且 `reasons` 点名失败依赖与原因（如 `store: ... ECONNREFUSED`），依赖恢复后回到 200；
  - `/metrics` 输出 Prometheus 文本（`renderPrometheus(collectObserverMetrics(t, ready.ok))`）：`wanxing_observer_up` / `wanxing_ready` / `wanxing_active_leases` / `wanxing_queue_depth` / `wanxing_cold_wakes_total` / 租约回收与唤醒计数等；事件库降级时不伪造冷启计数与队列深度。
- `services/wanxing-facade/routes.js`：同样拆出 `/healthz`（200，存活 + 依赖摘要）、`/readyz`（200/503 + `reasons`，检查 store/sub2api/registry/packs）、`/metrics`（`wanxing_facade_up`、`wanxing_facade_ready`、逐依赖 check gauge）。
- `services/wanxing-facade/lib/prometheus.js`：`renderPrometheus` 输出合规 Prometheus 文本（每个 metric 一组 HELP/TYPE，标签转义，非有限值省略）。
- `scripts/test-deploy-probes.mjs`（11 用例，`node --test`）：A1 覆盖 observer/facade 在 store 或上游/PG 不可用时 `/healthz` 200、`/readyz` 503 带原因、恢复后 200；A2 覆盖 observer/facade `/metrics` 含活动租约、队列深度、冷启计数与逐依赖 check。

## Capabilities

### Modified Capabilities

- `fleet-observability`：观测/门面进程新增 liveness/readiness 分层探针与 Prometheus 指标端点契约。

## Impact

- 代码：`services/fleet-observer/observer.js`、`services/wanxing-facade/routes.js`、`services/wanxing-facade/lib/prometheus.js`、`scripts/test-deploy-probes.mjs`（另 `services/fleet-observer/stats-store.js` 由 pkt-002 补了探针所需的健康/降级读法）。
- 部署：fd-infra-deploy `all-services/prod/wanxing-{observer,facade}.yaml` readinessProbe 从 `/healthz` 切 `/readyz`（提交 `acf5c4e4`，镜像 `sha-546df88`）。
- 对外契约：`/api/wanxing/v1/*` 形状不变；新增 `/readyz` 与 `/metrics` 端点。
- 非目标：不改业务路由；不引入新中间件；不改 paas/agent-runner 执行面。
