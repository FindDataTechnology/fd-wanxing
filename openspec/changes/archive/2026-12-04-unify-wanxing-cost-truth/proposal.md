# Proposal

## Why

蓝图 M2/M4 要求驾驶舱能「不读手册答花了多少钱」，且 mission 观测视图把「目标→计划→成本→产物」对成一屏。今天「钱」在三个面各说各话：

1. **Mission 成本：board 用快照、console 用实时，数字对不上。**
   `services/fleet-observer/observer.js:671` 的 mission `spent` 只在事件 payload 带 `spent` 时更新；而 `spent` 是 `services/wanxing-facade/missions.js:73` 在 mission 事件发射时用 `store.missionSpent()` 取的一次快照。派发之后的 turn 结算只写 `wanxing_usage`、不重发 mission 事件，于是 board 的 mission 成本停在派发时刻，`services/wanxing-facade/store.js:874` 的 `missionSpent()` 实时值却继续涨。驾驶舱成本条与 MissionView 成本条因此不一致（真机已验：board spent 与 console spentMinutes 对不上）。
2. **pending 在三个面语义不同。** board 的 `settled_pending`（`observer.js:646-648`）只统计**最近事件窗内** `settlement_status==="pending"` 的 settled 事件，超过窗口仍未结算的行直接从 board 消失；facade store 的 pending 查询（`store.js:561/629`）是活的；console 的资源账单（`console.js` resource-bill）完全不含 turn 结算 pending。「pending 是不是钱」三处答三种。
3. **资源账单把「未采样」当 0 求和。** `console.js:262` 单行正确地在无数据时给 `memUsd=null`，但 `:271` 的 `totalUsd` 用 `(a.memUsd || 0) + (a.cpuUsd || 0) + ...` 求和——null 被吞成 0，采样缺失的 agent 对总额贡献 0 美元，部署者会误信「成本很低」。

## What Changes

- **Mission 成本以实时聚合为准**：board missions 段不再只信事件 payload 快照；在 mission 相关事件到达或本轮统计时用与 `store.missionSpent()` 同源的实时聚合刷新（或让结算在 `settled` 事件里带 `mission_id` 并增量更新 board 聚合）。
- **pending 诚实且一致**：board `settled_pending` 不得因「事件超出窗」而丢掉仍未结算的 pending；资源账单合并展示 turn 结算 pending 金额并明确标注「未结算」，与 facade store 的 pending 口径一致。
- **账单总额不吞 null**：`totalUsd` 仅求和非 null 分项，并附带采样覆盖率 `coverage: {mem:{have,total}, cpu:..., storage:...}`，前端显示「覆盖率 X%，总额仅含已采样」。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。实现既有 fleet-observability / console-economics-clarity / deployer-earnings 口径要求，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/fleet-observer/observer.js`（missions spent、settled_pending）。
- `services/wanxing-facade/console.js`（resource-bill totalUsd + coverage + pending）。
- `services/wanxing-facade/missions.js` / `store.js`（结算事件携带 mission 归属，用于增量刷新）。
- 影响人群：运营、部署者（收益预期）、晨报对账。

**Non-goals**：不改计费单价/向上取整/豁免规则；不把 pending 当已结；不动 fitness reader（运维闸，另议）。
