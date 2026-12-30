# Tasks

> 勾选证据格式：`path:line` + 实际命令 + 实际输出摘要。全部命令在本仓根目录执行。

## 1. 实现（us-wxd-readiness-metrics）

- [x] 1.1 `services/fleet-observer/observer.js`：`/healthz` 恒 200（liveness + 保留 + 降级快照）；`/readyz` 探测 store/stats_store/registry，失败 503 + `reasons[]` 点名原因，恢复回 200；`/metrics` 走 `renderPrometheus(collectObserverMetrics(t, ready.ok))`，含 `wanxing_observer_up`/`wanxing_ready`/`wanxing_active_leases`/`wanxing_queue_depth`/`wanxing_cold_wakes_total` 等；降级时不伪造冷启计数/队列深度。
  - 证据：`services/fleet-observer/observer.js:2313`（`/healthz`）、`:2315`（`/readyz`）、`:2320-2323`（`/metrics`）、`:2252`（`collectObserverMetrics`）、`:2268`（`wanxing_active_leases`）、`:2289`（`wanxing_queue_depth`）、`:2306`（`wanxing_cold_wakes_total`）。
  - 命令：`node --test scripts/test-deploy-probes.mjs`
  - 输出：`ℹ tests 11 / ℹ pass 11 / ℹ fail 0`（含 `A1 observer: store down keeps /healthz 200, /readyz 503 with reason, then 200 on recovery`、`A1 observer: boots with PostgreSQL-backed stores unreachable (no crash), /healthz 200, /readyz 503`、`A2 observer /metrics: Prometheus text with active leases, queue depth and cold-start wakes`）。
- [x] 1.2 `services/wanxing-facade/routes.js`：`/healthz`（200）、`/readyz`（200/503 + `reasons`，检查 store/sub2api/registry/packs）、`/metrics`（`renderPrometheus` 输出 up/ready 与逐依赖 check）。
  - 证据：`services/wanxing-facade/routes.js:785`（`/healthz`）、`:796`（`/readyz`）、`:804-806`（`/metrics`）。
  - 命令：同上。
  - 输出：`✔ A1 facade: upstream outage keeps /healthz 200, flips /readyz 503 with reason, recovers to 200`、`✔ A1 facade: dead PostgreSQL facade store answers /healthz 200 and /readyz 503 (store reason)`、`✔ A2 facade /metrics: Prometheus text exposes liveness, readiness and per-dependency checks`。
- [x] 1.3 `services/wanxing-facade/lib/prometheus.js` 的 `renderPrometheus`：合规全文（一组 HELP/TYPE、标签转义、非有限值省略）。
  - 证据：`scripts/test-deploy-probes.mjs:561`（`renderPrometheus: one HELP/TYPE per metric, labels escaped, non-finite values omitted`）。
  - 命令：同上 → `✔ renderPrometheus: ...`。
- [x] 1.4 部署面接线：fd-infra-deploy `all-services/prod/wanxing–observer.yaml` / `wanxing-facade.yaml` readinessProbe `/healthz` → `/readyz`，镜像升到 `sha-546df88`。
  - 证据：fd-infra-deploy 提交 `acf5c4e4`（经 mirror-to-gitee run 52807568971 同步，ArgoCD `all-services-prod` sync Succeeded，两 Deployment rollout 成功）。
  - 命令（prod 验收）：port-forward `svc/fleet-observer 13200:3200`、`svc/wanxing-facade 13080:3080` 后 `curl /healthz /readyz /metrics`
  - 输出：observer `/healthz` 200、`/readyz` 200（checks: store ok[postgres]、stats_store ok[postgres]、registry ok）、`/metrics` 200（`wanxing_observer_up 1`、`wanxing_ready 1`、`wanxing_active_leases 0`、`wanxing_queue_depth 3`、`wanxing_cold_wakes_total 0`、`leases_released_total 346`）；facade `/healthz` 200、`/readyz` 200（store/sub2api/registry/packs ok）、`/metrics` 200（`wanxing_facade_up 1`、`wanxing_facade_ready 1`）。

## 2. 归档

- [x] 2.1 `openspec validate deploy-plane-convergence --strict` → valid
- [x] 2.2 `openspec archive deploy-plane-convergence --yes` → 规格并入 `openspec/specs/fleet-observability/spec.md`

## 3. 备注

- 实现来自 Tide sprint-1798607877488 pkt-001（`eac0e3f`）与 sprint-1798644706284 pkt-002（`9f80412`）；本 change 补 openspec 文档并归档，不改运行时行为。
- 遗留：`/metrics` 无缓存、按抓取周期聚合；livenessProbe 未在清单中显式配置（依赖 K8s 默认或后续加）。
