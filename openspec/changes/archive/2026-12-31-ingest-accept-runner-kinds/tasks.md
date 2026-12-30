# Tasks: ingest-accept-runner-kinds

## 1. 实现

- [x] 1.1 `services/fleet-observer/store.js`：`EVENT_KINDS` 增加 `tenant_quota_invalid`、`subagent_turn`

## 2. 验证（2026-12-31 实测）

- [x] 2.1 CI run 52849444713 复现红：`contract: every kind the agent-runner emits is accepted by ingest`，报出两个 kind
- [x] 2.2 本地 `scripts/test-fleet-observer.mjs` → 36/36 pass、0 skip
- [x] 2.3 推 main 后 CI 复跑该项转绿（见 run 记录）

## 3. 备注

- 整批拒绝的语义是刻意的（「不可观测 ≠ 健康」），所以修法只能是登记 kind，不能放宽 ingest 去吞未知类型。
