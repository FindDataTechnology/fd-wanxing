# Tasks: event-loop-friendly-maintenance

## 1. 实现

- [x] 1.1 `services/fleet-observer/store.js`：`retain(nowMs, retentionMs, { limit })` 有界分批删除（rowid 子查询 + LIMIT），`limit` 缺省保持整条删除
- [x] 1.2 `services/fleet-observer/observer.js`：`createObserver` 新增 `retentionBatchRows`（默认 2000）；`yieldToEventLoop`（`setImmediate`）
- [x] 1.3 `services/fleet-observer/observer.js`：`maintenancePass` 改 async，阶段之间让出、retention 分批 + 每批之间让出、重入保护、timer 回调捕获拒绝
- [x] 1.4 `scripts/test-fleet-observer.mjs`：新增分批 + 批次间让出用例；既有 `maintenancePass()` 调用改 `await`

## 2. 验证（2026-12-31 实测）

- [x] 2.1 `node --test --test-concurrency=1 scripts/test-fleet-observer.mjs` → 37/37 pass（0 skipped）
- [x] 2.2 `WANXING_PG_URI=postgresql://chengsishi@127.0.0.1:5432/agent_runner_test node --test --test-concurrency=1 scripts/test-deploy-probes.mjs scripts/test-wanxing-stats-pg-degrade.mjs` → 18/18 pass

## 3. 备注

- prod 实测证据：`store.retain` 单次删除 135,764 行耗时 3.3s，超过 liveness 3s 超时——这是崩溃循环的直接原因（见 proposal）。
