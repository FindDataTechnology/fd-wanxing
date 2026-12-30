# Tasks: rollup-catchup-yield

## 1. 实现

- [x] 1.1 `rollupPass` 改 async，fast path 与 catch-up 每桶后 `yieldToEventLoop()`
- [x] 1.2 `maintenancePass` `await rollupPass()`；`/api/fleet/v1/board` 首次读取 await 首次补算
- [x] 1.3 stats hygiene 三次调用间让出
- [x] 1.4 全部调用点改 `await`；health-board 的 tick 改 async
- [x] 1.5 新增让出用例

## 2. 验证（2026-12-31 实测）

- [x] 2.1 test-fleet-observer 39/39 pass
- [x] 2.2 deploy-probes 12 / stats-pg-degrade 6 / stats-plane 23 / capacity-readers 6 / capacity-columns 5 / fleet-health-board 7 / board-contract-shape 1 pass
