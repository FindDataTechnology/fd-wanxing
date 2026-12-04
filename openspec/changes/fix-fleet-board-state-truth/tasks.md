# Tasks

## 1. 状态分布尊重 paused

- [ ] 1.1 `services/fleet-observer/observer.js:676-681` 的 `dist` 统计：不再让 `turnOpen.has(a)` 无条件把状态置 `serving`。以 `pausedByAgent`（最近 `state_changed.to==='paused'` 且无 `resumed`，已在 `:119-146` 计算）为准——paused agent 计入 `dist.paused`；`serving` 仅计「无 paused 且有 open turn」或「样本 serving」。验证：构造 paused agent + 卡住 turn，`dist.paused` 计入该 agent，`dist.serving` 不计它。
- [ ] 1.2 若需要保留「有 open turn 的 paused」可见性：另出 `pausedWithOpenTurn` 计数，但不得把它算进 `serving` 来掩盖 paused。验证：board 响应含 `pausedWithOpenTurn`，且 `paused` 计数包含它。

## 2. trail 保留时间序

- [ ] 2.1 `services/fleet-observer/observer.js:667-674` 的 mission trail：改为保存 `[{to, at}]`，按 `at` 排序输出；去重只在同 `at` 窗口内合并同态。验证：构造 `planning@t1 → awaiting_approval@t2 → planning@t3 → auto_approved@t4 → scheduled@t5`，输出顺序按时间，能还原人工批准环节。
- [ ] 2.2 兼容：若消费方仍要秩序，可同时输出 `trailRank`（旧行为）与 `trailByTime`（新）。验证：旧字段不破坏既有读者；新字段含时间。

## 3. 验收

- [ ] 3.1 单测红绿对照：先写「paused+open turn 被判 serving」「trail 排序丢时间序」的失败用例，再修到绿。
- [ ] 3.2 真机：board `dist` 的 paused 计数与 console/facade 的 paused 数一致；某 mission 的 trail 能显示真实时间顺序（含被覆盖的审批环节）。附证据。
