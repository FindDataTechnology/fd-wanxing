# Tasks

## 1. cost cap 真生效（执行回合挂 mission_id）

- [~] 1.1 **修正声明（2026-12-04 复核）**：原以为 planner 执行回合会经 facade 结算，实际派发 `dispatchMission` 直接 POST `${registryUrl}/agent${agentPath}/`（routes.js:590 的 missions `agentUrlFor`，POST 点在 missions.js:215），执行回合在 planner 部署内上游计费，**从不经过 facade、不写 `wanxing_usage`**。因此 `missionSpent` 只含派发那一行；`preflight` 的 402 只在派发前已有记账花费时才可能触发（每次 mission 只从 draft 派发一次，正常链路上恒为 0）。不伪造执行记账。facade 侧 attribution 仅对「owner 本人、经 facade、带 `mission:<id>` 的回合」生效，且已绑定 owner、按 ledger 幂等键去重。
  - 验证：见 `scripts/test-wanxing-missions.mjs` 「the execution turn does NOT reach the facade」与「missionSpent dedupes …」；真实执行回合不经 facade 由 upstream URL 证伪。
- [x] 1.2 兼容旧数据：`store.missionSpent()` 继续以 `mission_id` 聚合，不破坏既有查询。验证：存量 mission 的 spent 不变。

## 2. windowStart 做真门

- [x] 2.1 `missions.js` 的 `preflight`（约 `:117-121`）：增加 `if (Date.now() < mission.windowStart) return {ok:false, status:409, code:"MISSION_WINDOW_NOT_OPEN", message:"the mission's time window has not opened"}`。验证：构造 `windowStart=now+1h` 的 mission submit，preflight 拒绝并给出该 code。

## 3. 夜间车道最小落地（或诚实标注）

- [x] 3.1 方案 A（最小）：`preflight`/rhythm 加时段门——只在配置的 night window 内允许 `dispatchMission`；其它时刻返回 `MISSION_OUTSIDE_NIGHT_WINDOW`。验证：配置夜间窗口，白天 submit 被拒、夜间放行。
- [~] 3.2 方案 B（诚实标注，未采用：已选方案 A）：若暂不做 offpeak，去掉所有「夜间执行/night lane」产品文案，UI 明确只做「截止时间」不做「开窗时间」；planner rhythm 保持 24/7 但文档同步。二选一，**建议方案 A 最小落地**。验证：真机有夜间窗口配置且白天/夜间行为分叉。

## 4. 状态机补兜底

- [x] 4.1 `missions.js` 的 `step` 处理（`kind === "step"`）：允许从 `scheduled`/`awaiting_approval`/`planning` 推进到 `executing`（兼容漏发 running），而非仅 `scheduled→executing`。验证：planner 先发 `step done`，mission 仍能走到 `executing` 并可 `report`。
- [x] 4.2 新增 `windowEnd` watchdog：定时任务（每 5min）扫描 `status IN ('scheduled','executing','planning','awaiting_approval','auto_approved') AND windowEnd <= now`，转 `failed` 并附已完成/未竟摘要（`noteEvent` 发 `failed`、广播 `mission_expired`）。验证：构造 `windowEnd=now-10min` 的活跃 mission，watchdog 跑后变 `failed`。

## 5. 晨报落地

- [x] 5.1 `noteEvent` / `applyTransition` 到终态（`reported/failed/aborted`）时，经既有 delivery channel（fd-ops/Mattermost）发一条通知，载体 `mission.id/summary/spent`。验证：mission 报告/失败/中止后，运营渠道收到对应通知；不依赖 planner 绑 `NOTIFY_CHANNEL`。

## 6. 验收

- [x] 6.1 红绿对照：先写「cost cap 触发 402 / windowStart 拒绝 / watchdog 转 failed / 晨报发出」的失败用例，再修到绿。
- [~] 6.2 真机（本轮禁止 build，出片后执行）：创建带 costCap/windowStart/windowEnd/night window 的 mission，跑完整链（submit→dispatch→执行 turn→cost cap 402 或正常报告），观察驾驶舱/控制台/运营渠道三面数字一致、通知到达。附证据。

## Evidence

- Implementation: fe3067e (rebased implementation commit) (this repo, `services/wanxing-facade/{missions,a2a,routes,store}.js`).
- Red→green: `scripts/test-wanxing-missions.mjs` — 2.1 windowStart (red before gate, green after), 3.1 night lane (red/green), 4.1 terminal-step fallback (red/green); 1.1 attribution, 4.2 watchdog and 5.1 notify added green.
- 3.1 chose option A (MISSION_NIGHT_WINDOW); 3.2 (option B copy removal) is not applicable.
- 6.2 real-machine acceptance is deferred to the release window: this round was run without build/deploy per instruction.

## 独立复核返修（2026-12-04，后续提交）

复核 REJECT 的四项，均已先红后绿（`node --test scripts/test-wanxing-missions.mjs`，31/31）：

1. **执行回合绕过 facade（如实修正）**：证伪——派发直接 POST registry 的 agent lane，不写 `wanxing_usage`；执行在 planner 上游计费。不伪造记账；402 语义收窄为「仅对派发前已记账花费生效」，见任务 1.1 修正。测试以 upstream URL + 行数证明，不再手工插入假的执行行。
2. **归因可伪造（已修）**：`attributedMissionId(message, caller, isOwner)` 只在 `caller.userId === mission.ownerId` 时归因；无 validator 一律不归因。routes 接线 `missionOwnedBy`。`missionSpent` 按 `(mission_id, idem_key)` 去重（keyless 行仍各计）。
3. **watchdog 重复事件（已修）**：`applyTransition` 的 `noteEvent` 现携带 `cause`，`sweepExpired` 删除多余的第二次 `mission.failed`。
4. **夜间门非法值（已修）**：`MISSION_NIGHT_WINDOW` 已设但不可解析时返回 503 `MISSION_NIGHT_WINDOW_INVALID` 并记日志；未设仍不门控（语义保留）。
5. **watchdog 漏扫 `submitted`（已修，2026-12-04）**：崩在 `draft→submitted` 与 `dispatchMission` 之间会永久滞留——`missionExpirable` 现覆盖 `status='submitted' AND updated_at <= now - MISSION_SUBMITTED_STALE_MS`（默认 5min，可配），`sweepExpired` 标 `failed`、cause `dispatch_stranded`，单次 transition 单事件。测试 4.3 先红（sweep=0）后绿（32/32）。
6. **文档订正（2026-12-04）**：`a2a.js` attribution 注释改为「执行绕过 facade、`missionSpent` 实际只含派发行」；任务 1.1 的 `routes.js:581` 行号漂移订正为 `routes.js:590`（POST 点在 missions.js:215）。夜窗尾部派发跨窗只在 `dispatchMission` 留 shortcut 注释，未加复检。
