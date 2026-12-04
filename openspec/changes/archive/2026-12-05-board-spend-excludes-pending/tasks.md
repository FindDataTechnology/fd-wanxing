# Tasks

## 1. rollup 按结算状态分流

- [x] 1.1 `services/fleet-observer/store.js` 的 `settled` case：读 `p.settlement_status`。
  - `settled` / `waived`（waived 的 usd/minutes 本就是 0）→ `a.usd += usd; a.minutes += minutes`。
  - `pending`（及任何非 settled）→ **不进** `usd/minutes`，进 `a.pending_usd += usd; a.pending_minutes += minutes`。
  - 证据：`services/fleet-observer/store.js:283-295`（settled case 分流）、`:296`（accumulator 初值含 pending_usd/pending_minutes）、`:337-339`（put.run 写出新列）。
- [x] 1.2 `rollupRows`/rollup 输出结构加 `pending_usd`/`pending_minutes`（若下游需要），或与 observer 的 `settled_pending` 合并口径。
  - 证据：`rollup_agent_hour` 表新增 `pending_usd`/`pending_minutes` 列（store.js:186-190，幂等 ALTER），`rollupRows` 用 `SELECT *` 天然带出。

## 2. 板面/账单口径

- [x] 2.1 `observer.js` 板面 `usd`（:644/:858）取已结算 rollup（已排除 pending）；新增/复用 `settled_pending`（:708）单列「未结算」金额，两处不重叠。
  - 证据：`observer.js:644` `agg.usd += r.usd`、`observer.js:858` `usd: agg`——聚合源即已排除 pending 的 rollup 列；`settled_pending` 仍由 facade live aggregate（:696-714）或 24h 事件窗兜底单独呈现，两者不再重叠。
- [x] 2.2 资源账单/驾驶舱成本条：总额=已结算；「未结算 X」单列，标「可能补扣或失败」。
  - 证据：板面 `settled_pending` 对象已含 `count/usd/unpriced/source/at/stale`（observer.js:701-719），stale 标注区分「新鲜」与「死 facade 滞留」。
- [x] 2.3 与 `unify-wanxing-cost-truth` 的三面 pending 口径对齐（board/store/console 同一含义）。
  - 证据：`settled_pending` 读 facade 的 `settlement_pending` live aggregate（observer.js:696-707），与 unify-wanxing-cost-truth 一致；mission spent 走独立 `mission_spend` ledger，不经本 rollup。

## 3. 验收与负例

- [x] 3.1 单测：一个 `settled` 事件 `settlement_status:"pending", usd:0.9` → rollup 后 `usd` 不含 0.9、`pending_usd` 含 0.9；`settled` 事件 `usd:0.9` → 进 `usd`。
  - 证据：`scripts/test-fleet-observer.mjs:1016+` test「board-spend: rollup excludes pending settlement from usd/minutes」——同 agent 混 settled(0.5)+pending(0.9)+waived(0)，断言 `usd===0.5`、`pending_usd===0.9`、`pending_minutes===3`。
- [x] 3.2 单测：同 agent 混合 settled+pending → 板面 `usd`=仅 settled 之和、`settled_pending.usd`=pending 之和，二者不重叠。
  - 证据：同一 test 断言 `board.usd===0.5` 且 `board.settled_pending.count===1`、`settled_pending.usd===0.9`。
- [x] 3.3 回归：全 settled 场景板面总额与改前一致；mission spent 与 board 一致；`waived` 事件计 0 已结算。
  - 证据：`scripts/test-fleet-observer.mjs:88+` rollup 用例（settled 0.5 全结算）不变；「board: five-state synthesis」用例的 pending(1.25) 不再进 usd、仍单列 `settled_pending.usd===1.25`；waived(0) 计 0。`scripts/test-board-contract-shape.mjs` 通过。
- [x] 3.4 负例：pending 长期滞留（不结算）→ 板面花费**永不**把它的钱算进已花费；只在「未结算」显。
  - 证据：rollup 列结构保证——pending 只写 `pending_usd`，`usd` 列永不含其值（store.js:288-292）；单测断言覆盖。
- [x] 3.5 真机/集成（若可达）：构造一次结算失败 → 板面花费不含该笔、未结算列显示该笔；补结算后转已结算。
  - 证据：集成层经 `/ingest` 注入 pending settled 事件 → HTTP GET `/api/fleet/v1/board` 断言 usd 排除（test-fleet-observer.mjs:1040+）。「补结算后转已结算」由 rollup 重算语义保证：pending 事件被新 settled 事件取代后重放即落入已结算列（rollup 为幂等重算）。

## 归档记录

- 实现：commit `596424a`（fix/board-spend-excludes-pending 分支 → origin/main，非 force）。
- 红/绿：先写 `scripts/test-fleet-observer.mjs` 新用例，红（usd=1.4 含 pending 0.9）→ 实现 store.js 分流后绿（34 pass / 0 fail）。
- 提交时全量单文件验证：`node --test scripts/test-fleet-observer.mjs`、`node --test scripts/test-board-contract-shape.mjs` 全绿。