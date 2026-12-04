# Tasks

## 1. Mission 成本实时一致

- [x] 1.1 `services/fleet-observer/observer.js` 的 missions 段（`spent` 取自事件 payload，约 `:667-671`）：改为与 `store.missionSpent()` 同源的实时值，或在 `settled` 事件携带 `mission_id` 时增量更新 board mission 聚合，使 board 与 console 的 spent 一致。验证：同一 mission 派发后跑若干结算 turn，board 与 console 的 spent 相等。
- [x] 1.2 `services/wanxing-facade/missions.js` 的 mission 事件 `spent` 快照保留仅作即时值，不作为 board 唯一来源；结算归属（mission_id）随 usage 落 `wanxing_usage` 已有，board 侧消费它。验证：派发后无新 mission 事件、但 turn 结算后 board 成本仍上升。

## 2. pending 口径一致

- [x] 2.1 `observer.js:646-648` 的 `settled_pending`：不再因「事件超出时间窗」丢掉仍未结算的 pending；以 facade store 的 pending 实时聚合（`wanxing_usage.settlement_status='pending'`）为准，或让 facade 定期上报 pending 汇总。验证：一条 pending 超过原时间窗仍计入 board pending。
- [x] 2.2 `console.js` resource-bill：合并展示 turn 结算 pending（金额 + 条数），与 board/facade 口径一致，明确标注「未结算」。验证：三面 pending 数字一致。

## 3. 账单总额不吞 null

- [x] 3.1 `console.js:271` 的 `totalUsd`：仅求和非 null 的 `memUsd/cpuUsd/storageUsd`；响应新增 `coverage`（每分项 have/total）。验证：某 agent 缺记忆采样时，其 memUsd 不计入总额，coverage 反映 M/N。
- [x] 3.2 前端账单展示「覆盖率 X%，总额仅含已采样」，不再让缺失采样静默表现为 0。验证：覆盖率 <100% 时页面可见该提示。

## 4. 验收

- [x] 4.1 红绿对照：构造「派发后结算多个 turn」的 mission，断言 board 与 console spent 一致（修复前 board 停在派发值）。
- [x] 4.2 红绿对照：构造 pending 超过时间窗仍未结算，断言 board pending 不消失、且与 facade store 一致。
- [x] 4.3 单测：`totalUsd` 在部分 null 时只求和有值项，coverage 正确。
- [~] 4.4 真机（本轮禁止 build，出片后执行）：驾驶舱、MissionView、资源账单三面读取同一 mission/部署者，成本与 pending 数字一致；附证据。

## Evidence

- Implementation: fe3067e (rebased implementation commit) (`observer.js`, `console.js`, `a2a.js`, `routes.js`, `StatsView.jsx`, contract).
- Red→green: `scripts/test-fleet-observer.mjs` — board spend follows settled ledger turns (red: 1 = event snapshot; green: 6), live pending aggregate (facade_live).
- `scripts/test-wanxing-console.mjs` — totalUsd skips unsampled SKUs, coverage {have,total} per SKU, pending {count,usd}.
- 4.4 real-machine three-surface check is deferred to the release window (no build this round).

## Review rework (independent REJECT, 2026-12-04)

- Implementation: 3face8a — board mission spend reads the facade's live
  settled+pending, all-time, idempotency-deduped `mission_spend` aggregate
  (the cap's caliber); `settlement_pending` carries `at` + `stale` so a dead
  facade cannot read as live. `console/resource-bill` pending uses
  `usagePendingUsd` (minutes+tokens+cpu, `unpriced` separate) scoped to the
  viewer's agents; `/status` shares the helper. Contract accepts `turns7d:null`;
  the detail page renders 未知.
- Red→green (single-file `node --test`): `test-fleet-observer.mjs` (red: 5 /
  no freshness fields; green: 9 + source/stale), `test-wanxing-console.mjs`
  (red: unpriced/tenant leak; green: count 2, usd 2.02, unpriced 1),
  `test-public-contract.mjs` (red: `turns7d:null` expected number → declared),
  `wanxing-web/test/views.test.jsx` (red: activityText missing; green: 未知).
- `openspec validate --changes --strict`: no active changes. `--archived
  --strict` still reports the pre-existing deferred 4.4 (and other archived
  changes' own incomplete tasks), unchanged by this diff.
- Review round 2: d06a688 — a fresh `mission_spend` aggregate is authoritative
  even when the raw 24h window sums higher (retried turn dedupe; red: 7,
  green: 5, source=facade_live, stale=false). Pending scope now derives the
  slug with `slugFor(agentPath)` exactly like `listDeployments` (test fixture
  carries a misleading `slug` to pin it).
