# Proposal

## Why

蓝图 M2 场景 A 承诺：任务定义面四元组「目标+模型+时间窗+成本上限」真正约束执行；夜间车道执行+晨报收尾。实际四个维度里只有 `windowEnd` 有一点点约束（截止时间），其余全是标签：

1. **成本上限是死码**：`missionSpent()` 只聚合 `wanxing_usage.mission_id` 的行；每条 mission 只有 `dispatchMission`（submit 时调一次）写入一行 `wanxing_usage`，之后 planner 执行的 turn 走 `chat/stream` 不写 `mission_id`。所以 `missionSpent` 永远等于首行（约 0-1 分钟），`preflight` 里的 `costCapMinutes >=` 永假，402 分支不可达。
2. **时间窗只有「截止时间」，没有「开窗时间」**：`validateInput` 收 `windowStart`，`preflight` 只判 `Date.now() > windowEnd`，`windowStart` 从不被读。未来开窗的 mission 一旦 submit 立刻派发。
3. **夜间车道/低谷路由全无**：planner rhythm 是 `every: "15m"` 全天候；facade 无 off-peak 概念；`agent-runner/scheduler.js` 除 `daily` 外无时段门。归档 design 显式标为「后续 change ③ 未落地」。
4. **mission 状态机可卡死，无兜底**：
   - `scheduled→executing` 只有这一条边（rules），若 planner 先发 `step done` 漏发 running，mission 停在 `scheduled`，后续 `report` 只允许 `executing→reported` 返回 409，永远到不了终态。
   - 无 windowEnd 过期 watchdog：窗尽后 mission 不自动转 `failed`。
5. **晨报/通知无平台保证**：`noteEvent` 只写 fleet observer 事件库，无 delivery channel 推送；planner 部署没传 `NOTIFY_CHANNEL` 时通知静默丢。

## What Changes

- **cost cap（修正后语义）**：facade 只在派发时写入一行 `mission_id` 用量；planner 的实际执行回合在部署内上游计费，不经 facade，故 `missionSpent` 不随执行增长。402 因此只对「派发前已记账花费」生效。facade 侧路过带 `mission:<id>` 的 owner 回合仍会计入，且绑定 owner、按 ledger 幂等键去重。
- **windowStart 做真门**：`preflight` 增加 `Date.now() < mission.windowStart` 拒绝（code `MISSION_WINDOW_NOT_OPEN`），未来开窗的 mission 不再立即派发。
- **夜间车道最小落地**：rhythm/派发加时段门（或显式标注 UI「窗口=截止时间，不限定夜间」）；若暂不做 offpeak 路由，至少去掉「夜间执行」的产品文案。
- **状态机补兜底**：
  - `step` 任一终态/`report` 应能把 `scheduled` 推进到 `executing`（兼容漏发 running）；
  - 新增按 `windowEnd` 收尾的 watchdog（定时扫描 `status IN ('scheduled','executing') AND windowEnd <= now`，转 `failed` 并附已完成/未竟摘要）。
- **晨报落地**：mission 进入终态时经既有 delivery channel 发一条通知（fd-ops/Mattermost），不依赖 planner 主动 `bot_notify`。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。实现既有 `mission-definitions` / `fleet-board` / `agent-fleet-decision-delegate` / `action-gate` 口径要求，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/wanxing-facade/missions.js`（preflight、step/report transition、watchdog、通知）。
- `services/wanxing-facade/store.js` / `core.js` / `chat.js`（执行回合挂 mission_id、聚合口径）。
- `services/wanxing-facade/mission-planner-pack.mjs` / `agent-runner/manager.js`（rhythm 时段门、session 反查）。
- 影响人群：创建/跑 mission 的 owner、planner、运营对账。

**Non-goals**：不实现完整 offpeak/sub2api 低谷路由（那是更大的 change）；不改 action-gate / task-engine 等 paas 侧逻辑。
