---
lane: fix
---

# Change: rollup-batched-upsert

## Why

`sha-fb92a1b` 上线后 rollup fast path 只剩当前小时，但新 pod 启动首轮（完整 3 桶窗口）仍出现单段 4.79s 事件循环阻塞（`/healthz event_loop.max_ms=4794.1`，之后不再增长）。根因：`rollupHourImpl` 在一个同步事务里对每个 agent 逐行 `put.run(...)`——忙时桶（23:00 UTC，103 个 agent，946 条事件）就是 `SELECT window` ~0.5–0.8s + 100+ 次串行 prepared upsert 往返，合计 ~4–5s 一段不可让出的同步调用；catch-up 走 336 桶时同样被放大。

## What Changes

- `services/fleet-observer/store.js` `rollupHourImpl`：
  - agent 行与 harness 行的 upsert 改为**分块多行 `INSERT ... VALUES (?,…),(?,…) ON CONFLICT (...) DO UPDATE SET ...`**（每块 100 行，一次往返；SQLite 与 PG 语法一致），事务、幂等覆盖语义不变。
  - 预期：单桶由 ~1–5s（与 agent 数线性）降为 `SELECT window` + 1–2 次批量 upsert 往返。

## 判据口径（2026-12-31 本地实测）

- `node --test --test-concurrency=1 scripts/test-fleet-observer.mjs` → 42/42 pass（含 rollup 幂等/`paused_minutes`/wake p50/p95 断言）
- 回归：board-contract-shape 1 / deploy-probes 12 / stats-plane 23 / fleet-health-board 7 / capacity-readers 6，0 fail
- 部署后：新 pod 启动首轮与后续维护 `rollup_ms` 应显著低于此前（~500–1000ms/桶 → 以 SELECT window 为主），`event_loop.max_ms` 在 3 分钟观察窗内预期 ≤ ~1.2s

## 已知遗留

- board 投影仍是 ~20 条同步 pg-sync 语句串行（~4–5s 仅后台刷新执行，请求路径零等待）；后续可下沉 rollup 表。

## 上线复核（2026-12-31）

- 镜像 `sha-361c411`（tests 52871862422 绿、images 52872460268 绿）经 cheap9 中继 08:50:33 同步 ccr，infra `fcf43073`，ArgoCD 滚到 pod `fleet-observer-59444995fc-6r58p` 1/1 Running 0 重启。
- 实测：首轮 `event_loop.max_ms` 4794ms → 3783ms（降但未达标）；维护 `rollup_ms` 515–981ms。随后在 pod 内逐项计时定位残余 4.6s 元凶 = `workloadPlane.snapshot()`（见下一 change）。
- 注：批量 upsert 的收益在随后的 pod 内计时中体现为 rollup 桶 upsert 往返数由 103 次 → 2 次（rollup 阶段已不再是最大阻塞源）。
