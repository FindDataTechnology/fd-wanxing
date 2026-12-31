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

## 上线后运维补记（2026-12-31 晚）

这一节记的是本条 change 上线后，在 prod 上真实踩到的两件事，以及处置。

1. **readiness 探针默认 1s 超时太紧。** 清单里 `readinessProbe` 只写了 `initialDelaySeconds: 3`，没写 `timeoutSeconds`，Kubernetes 默认 1s；而 `/readyz` 自己要外呼 store/sub2api/registry/packs。观察到的直接证据是 pod 事件 `Readiness probe failed: Get "http://10.42.9.54:3080/readyz": context deadline exceeded`，同时 pod 内实测 `/readyz` 只 48–316ms——即探针超时杀在了抖动窗口上。处置：`all-services/prod/wanxing-observer.yaml` 与 `wanxing-facade.yaml` 的 readinessProbe 显式写 `timeoutSeconds: 3`、`periodSeconds: 10`、`failureThreshold: 3`（infra 提交 `afbec301`，github/gitee 同步），ArgoCD 滚版后两处 `readinessProbe.timeoutSeconds=3`；新 pod `fleet-observer-658c67f8c8-9h4fs`、`wanxing-facade-5f878c8c7b-b8ggd` 均 1/1 Running，facade `/readyz` 200。liveness 仍维持 3s（`/healthz` 恒 200，不因依赖抖动误杀）。

2. **facade NotReady 150 分钟，根因在下游不在 facade。** `/readyz` 点名 `packs: packs internal API /api/packs/internal/deployments -> 502`，再往里追：`platform:3100` 回 `{"error":"facet service unreachable: ... → fetch failed"}`，而 `facet` 部署正滚到 `facet-67e9039` 且 pod 卡在 `PodInitializing`——事件是 `MountVolume.SetUp failed for volume "ability-catalog"/"domains-catalog": failed to sync configmap cache: timed out waiting for the condition`（kubelet 侧 configmap 缓存同步超时，与镜像无关）。处置：删掉卡住的 pod 触发重新挂载；新 pod 起来后先撞 `EADDRINUSE 0.0.0.0:3200`（hostNetwork 单节点滚版，旧 pod 还没放掉端口）连重启 2 次，旧 pod 退净后 1/1、`facet` 部署 1/1，facade `/readyz` 随即 200。结论：`/readyz` 的 `reasons` 命名下游这一设计是对的，能把「谁挂了」直接指出来；但 **hostNetwork + 单副本的滚版窗口会放大就绪抖动**，后续做多副本/端口让渡时要专门处理。
