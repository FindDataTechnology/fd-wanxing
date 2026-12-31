---
lane: fix
---

# Change: board-read-cache-yield

## Why

`sha-220cb6b` 上线后观测（`slow request` / `pg-sync slow query`）直接指认了 >3s 阻塞的根因：

- `GET /api/fleet/v1/board` 一次投影跑 10+ 条同步 pg-sync 语句（`kindSince` 24h 窗口、capacity 2h 聚合、lease/workload 摘要），单条 200–900ms；面板并发轮询时后到的请求排队，实测 16673 / 6893 / 4544 / 5092ms，主线程连续被占住，`/healthz`（3s timeout）超时被杀。
- 同刻 `maintenance pass slow` 2924ms（rollup 2579ms，已按桶让出）不是直接杀因，板读才是。

## What Changes

- `services/fleet-observer/observer.js`：
  - 新增选项 `boardCacheMs`（env `WANXING_BOARD_CACHE_MS`，默认 0 关闭——测试需逐次读新数据）。>0 时 board 结果按 `now()` 做短 TTL 缓存，并用 single-flight 把并发请求收拢成一次计算。
  - 把 board 计算抽成 `async function computeBoard()`：`rollupRows`、每个 `kindSince`、秒级 `capacitySnapshot` 前后各 `await yieldToEventLoop()`（共 11 处让出），任一单条同步语句最长只占主线程一条语句的时间。
  - 路由 `GET /api/fleet/v1/board` 改为读缓存 / await 在途 / 失败 500 + `board read failed` 日志。
- `scripts/test-fleet-observer.mjs`：`harness` 接受额外 options；新增用例「board: short-TTL cache + single-flight collapses concurrent polls」。

## 判据口径（2026-12-31 实测）

- `node --test --test-concurrency=1 scripts/test-fleet-observer.mjs` → 40/40 pass
- 回归：deploy-probes 12 / stats-pg-degrade 6 / stats-plane 23 / capacity-readers 6 / capacity-columns 5 / fleet-health-board 7 / board-contract-shape 1，0 fail
- 生产部署时在 `wanxing-observer` 配置 `WANXING_BOARD_CACHE_MS=2000`，观察 `slow request GET /api/fleet/v1/board` 与 `/healthz` 的 `event_loop.max_ms` 收敛

## 已知遗留

- 板读单次仍要 ~1–3s（多条 PG 同步语句）；下一步可把 24h kind 窗口合并成按 kind 分组的单条 SQL 或改从 rollup 表读。

## 上线复核（2026-12-31）

- 镜像 `sha-2b68b9c`（tests 52866281838 / images 52866294238）上线为 pod `fleet-observer-55d657cb86-cwj42`（10.42.9.75），env `WANXING_BOARD_CACHE_MS=2000`。
- 实测：5 次并发 `GET /api/fleet/v1/board` 全返回同一快照（200 / 268683 bytes / 同一 gen），**single-flight 生效**，不再出现「并发轮询各自重算」；但总耗时仍 7.7s、`/healthz event_loop.max_ms 4857`、`slow request board 4.8–9.0s`——说明缓存只把重复计算折叠掉，首次/过期计算本身仍是一次长同步投影。
- 后续处置：TTL 从 2000ms 提到 15000ms 并改为 stale-while-revalidate（`board-stale-revalidate-rollup-cadence`，线上现为 `WANXING_BOARD_CACHE_MS=15000`）；尾段 6 个 helper 逐项让出、rollup fast path 节流，以及 `workload-snapshot-batch` 把 4635ms 的 `workloadPlane.snapshot()` 聚合一次取，最终把 `event_loop.max_ms` 压到 1206.9、并发 board 119–397ms。本条 change 的缓存与 single-flight 是这条链路的底座，保留。
