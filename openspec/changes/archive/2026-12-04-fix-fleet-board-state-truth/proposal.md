# Proposal

## Why

`fleet-observability` spec 要求五态分布（ok/degraded/silent/paused/failing 与 serving/paused/unknown 等）如实反映，paused 是可区分的已知态。fleet board 两处不诚实：

1. **状态分布把 paused 盖成 serving。** `services/fleet-observer/observer.js:676-681` 统计 `dist` 时：`if (turnOpen.has(a)) s = "serving"`——只要有卡住的 turn（started 无 ended），agent 就显示 serving，即使最近 `state_changed` 是 paused。而 facade 的 `statusFor`（`services/wanxing-facade/core.js:52-55`）是 **pause 优先**返回 paused。于是同一 agent：board 说 serving、console/目录说 paused；运维看「有多少暂停中」被卡 turn 掩盖。
2. **mission trail 按生命周期秩排序，丢时间顺序。** `observer.js:668` `trail.push(to)` 去重后，`:674` `sort((x,y)=>rank(x)-rank(y))` 按 `LIFECYCLE` 秩排序。真实路径 `planning → awaiting_approval → planning → auto_approved → scheduled`（人工批准被 planner 覆盖）会被压成 `planning, awaiting_approval, auto_approved, scheduled`——审计无法还原「曾经历过人工批准」。

## What Changes

- **状态分布尊重 paused**：`observer.js` 的 `dist` 统计不再让 open turn 无条件覆盖 paused；paused（以最近 `state_changed.to==='paused'` 且无 `resumed` 为准，已有 `pausedByAgent`）单独计数；若确有 paused 且 open turn，可另出 `pausedWithOpenTurn` 计数，但 `dist.paused` 必须如实。`serving` 仅计「无 paused 标记且有 open turn」或「样本 serving」。
- **trail 保留时间序**：trail 改为 `[{to, at}]` 按 `at` 排序（去重仅合并同 `at` 窗口内的同态），或同时输出 `trailByTime` 与原 `trailRank` 两版；审计可见真实顺序。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。实现既有 `fleet-observability` 的五态分布与状态轨迹要求，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/fleet-observer/observer.js`：`dist` 统计、missions trail 组装。
- 影响人群：运维/驾驶舱看「多少 agent 暂停中」「mission 曾走哪条审批路径」。

**Non-goals**：不改 facade `statusFor`（它已 pause 优先，正确）；不改 turn ledger 本身。
