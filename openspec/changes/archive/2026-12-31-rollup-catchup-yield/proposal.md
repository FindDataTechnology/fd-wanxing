---
lane: fix
---

# Change: rollup-catchup-yield

## Why

`event-loop-friendly-maintenance` 把 retention 改成了分批 `setImmediate` 让出，但同一巡检里还有两处同步长阻塞：

- `rollupPass` 的 catch-up 循环：progress 落后时逐小时桶调 `store.rollupHourCommit`（每桶多条 PG 语句，同步驱动全部阻塞主线程），一个 14d 窗口 = 336 桶，中途不让出。
- stats hygiene：`statsStore.rollupDay`（两天的 GROUP BY，usage_rows 99 万行）与 `pruneDetail` 三条语句连续同步执行，中间不让出。

## What Changes

- `services/fleet-observer/observer.js`：
  - `rollupPass` 改为 `async`，fast path 每桶、catch-up 每桶之后 `await yieldToEventLoop()`，让 `/healthz` 在补算期间可答。
  - `maintenancePass` 改 `await rollupPass()`；`/api/fleet/v1/board` 首次读取改为 await 首次补算（保证读到的 rows 已 rollup）；路由 handler 改 async。
  - stats hygiene 的两次 `rollupDay` 与 `pruneDetail` 之间各插一次让出。
- 调用点（测试/bench 脚本）统一 `await ...rollupPass(...)`；`test-fleet-health-board.mjs` 的 `tick` 改 async 并 await 调用。
- `scripts/test-fleet-observer.mjs`：新增用例「rollup catch-up yields to the event loop between hour buckets」。

## 判据口径（2026-12-31 实测）

- `node --test --test-concurrency=1 scripts/test-fleet-observer.mjs` → 39/39 pass
- `WANXING_PG_URI=... node --test --test-concurrency=1 scripts/test-deploy-probes.mjs scripts/test-wanxing-stats-pg-degrade.mjs scripts/test-stats-plane.mjs scripts/test-fleet-capacity-readers.mjs scripts/test-capacity-columns.mjs scripts/test-fleet-health-board.mjs scripts/test-board-contract-shape.mjs` → 12+6+23+6+5+7+1 pass，0 fail
