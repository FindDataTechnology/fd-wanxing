# Tasks

## 1. 状态分布尊重 paused

- [x] 1.1 `services/fleet-observer/observer.js` 的 `dist` 统计：paused（显式 pause 账本，否则最新 `state_changed.to==='paused'`）优先于 open turn——paused agent 计入 `dist.paused`，不再被 `turnOpen` 改写成 `serving`。验证：红——`scripts/test-fleet-observer.mjs`「a paused agent with an open turn stays paused」`0 !== 1`；绿——同一 test 通过（`paused=1, serving=1`，其中 serving 来自另一个真在役 agent）。
- [x] 1.2 另出 `pausedWithOpenTurn` 计数并登入 `contracts/wanxing-public-api.v1.json`；`paused` 计数包含它。验证：红——`pausedWithOpenTurn` 未定义；绿——同一 test 断言 `pausedWithOpenTurn === 1`；`test-board-contract-shape.mjs` 通过。

## 2. trail 保留时间序

- [x] 2.1 mission trail 新增 `trailByTime: [{to, at}]`，按 `at` 排序，仅合并同 `at` 同态。验证：红——`trailByTime` 未定义（`undefined.map`）；绿——`scripts/test-fleet-observer.mjs`「trailByTime preserves real order」断言顺序 `submitted, planning, awaiting_approval, planning, auto_approved, scheduled`（人工批准与重规划都在）。
- [x] 2.2 兼容：保留原 `trail`（生命周期秩序去重），新增 `trailByTime`。验证：同一 test 断言旧 `trail` 不变，既有读者不破坏。

## 3. 验收

- [x] 3.1 单测红绿对照：上述两条失败用例先红后绿；`node --test scripts/test-fleet-observer.mjs` 31 tests / 30 pass / 1 skipped。
- [~] 3.2 集群真机未做：本轮明确不 build/不出片。进程级真 observer 路由 + 真 SQLite 已覆盖（上述 test 走真 HTTP `/api/fleet/v1/board` 与真存储），paused 口径与 health pass 同源（同一 pause 账本）。上集群后按此脚本复验。

实现提交：`af267b278ad3813e1057199f3d4891f32b238568`（origin/main）。
