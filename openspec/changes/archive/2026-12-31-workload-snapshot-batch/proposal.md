---
lane: fix
---

# Change: workload-snapshot-batch

## Why

`sha-361c411` 上线后在新 pod 内对 board 全部阶段逐项计时，锁定剩余单段阻塞来源：**`workloadPlane.snapshot()` 实测 4635ms**（其余：evaluateHealth 362ms、rollupRows24 190ms、mission_spend 24h 537ms、runner_stats 30m 371ms、settlement_pending 370ms、runnerLiveness 225ms、capacity 54ms、collectorLiveness 5ms、ingestLag 6ms；`workloadPlane.snapshot` 内部 4 条基础 store 查询合计仅 ~130ms）。根因是 `viewOf()` 对 91 个 workload **逐个**执行全表聚合与 N 次查询：`runtimeLeaseSweepExpired`、`runtimeInvocationTotals()`（每次全表 GROUP BY）、`runtimeInvocationWindow(24h)`（每次全表拉取 invocation）、`runtimeTenantQuotaGet`、`runtimeLeaseCountActiveByWorkload`、`runtimeLeaseCountRecentByTenant`、`runtimeWorkloadRolloutActive`、`runtimeAdmissionPolicyGet`、`runtimeWorkloadBudgetGet`、两次 maintenance 查询——91 行变成数百次同步 pg-sync 往返，且全部在 `snapshot()` 的一次同步调用内不可让出，是 board 后台刷新与启动首轮 `event_loop.max_ms` 3.8s 的元凶。

## What Changes

- `services/fleet-observer/store.js` 新增批量查询（语义与逐条 getter 一致）：
  - `runtimeAdmissionPolicyList()`、`runtimeWorkloadBudgetList()`、`runtimeWorkloadRolloutActiveMap()`、`runtimeWorkloadMaintenanceActiveAll()`、`runtimeLeaseActiveByWorkloadMap(t)`、`runtimeLeaseRecentByTenantMap(since)`。
- `services/fleet-observer/workload-plane.js`：
  - `snapshot()` 先一次性取上述聚合（invocation totals、24h SLA window、quota map、lease 计数、admission/budget/rollout/maintenance maps），作为 `ctx` 传入 `viewOf(row, { ctx })`；`viewOf` 仍支持无 ctx 的逐条路径（`get()` 等调用点不变）。`admissionView`/`budgetView`/`slaWindowOf`/`maintenanceSummaryFor` 增加可选预取参数，输出结构保持不变。
  - `maintenanceMaps()` 在 JS 中复刻 `runtimeWorkloadMaintenanceActive`（latest starts_at 胜）与 `Upcoming`（earliest 胜）的谓词与排序。

## 判据口径（2026-12-31 本地实测）

- `node --test --test-concurrency=1 scripts/test-fleet-observer.mjs` → 42/42 pass
- runtime plane 全量回归：test-runtime-plane 7 / v5 2 / v6 3 / v7 3 / v8 4 / v9 3 / v10 3 / v11 3 / v12 4 / v13 3 / v14 3 / v15 3 / v16 3 / v17 3 / v18 3 / v19 3 / v20 3 / v21 3 / v22 3 / versions 2，0 fail
- board-contract-shape 1 / deploy-probes 12 / stats-plane 23，0 fail
- 部署后：新 pod 内 `workloadPlane.snapshot()` 应从 ~4.6s 降到 sub-second；board 首次并发计算总时长与 `event_loop.max_ms` 应落到单条语句量级（<~1.2s）

## 已知遗留

- board 投影仍有 ~20 条同步语句（单条最慢 ~0.5–0.8s）；后续可把 24h kind 窗口合并或下沉 rollup 表。

## 上线复核（2026-12-31）

- 镜像 `sha-2724559`（tests 52874343492 绿、images 52875073754 绿）经 cheap9 中继 09:10:34 同步 ccr，infra `a29cceae`(github) / `5c622389`(gitee，同内容)，ArgoCD 滚到 pod `fleet-observer-665f9f6776-tks2b` 1/1 Running 0 重启（Image `sha-2724559`）。
- 实测（pod 内 10.42.9.93）：5 次并发 `GET /api/fleet/v1/board` 119–397ms（此前 6–7s）；+16s 超 TTL 立即返回旧快照（658ms，受同刻其他同步查询影响，仍 sub-second）并后台刷新；+6s 后新 gen 17ms；`/healthz event_loop {p50:20.2, p99:100–168, max_ms:1206.9, mean:24.9}`（此前 4794 → 3783 → **1206.9**），为单条最慢 PG 查询（rollup SELECT 986ms / kindSince 847ms）量级，pod 持续 Running 6m31s 无重启、无 >1.3s 阻塞记录。
- 结论：observer 3s liveness 饿死链路（board 并发轮询 → 同步 pg-sync 长阻塞）已消除；board 稳态请求为缓存直出（~17ms）。
