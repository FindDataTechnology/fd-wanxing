# Tasks

## 1. rollup 按结算状态分流

- [ ] 1.1 `services/fleet-observer/store.js` 的 `settled` case：读 `p.settlement_status`。
  - `settled` / `waived`（waived 的 usd/minutes 本就是 0）→ `a.usd += usd; a.minutes += minutes`。
  - `pending`（及任何非 settled）→ **不进** `usd/minutes`，进 `a.pendingUsd += usd; a.pendingMinutes += minutes`。
- [ ] 1.2 `rollupRows`/rollup 输出结构加 `pendingUsd`/`pendingMinutes`（若下游需要），或与 observer 的 `settled_pending` 合并口径。

## 2. 板面/账单口径

- [ ] 2.1 `observer.js` 板面 `usd`（:644/:858）取已结算 rollup（已排除 pending）；新增/复用 `settled_pending`（:708）单列「未结算」金额，两处不重叠。
- [ ] 2.2 资源账单/驾驶舱成本条：总额=已结算；「未结算 X」单列，标「可能补扣或失败」。
- [ ] 2.3 与 `unify-wanxing-cost-truth` 的三面 pending 口径对齐（board/store/console 同一含义）。

## 3. 验收与负例

- [ ] 3.1 单测：一个 `settled` 事件 `settlement_status:"pending", usd:0.9` → rollup 后 `usd` 不含 0.9、`pendingUsd` 含 0.9；`settled` 事件 `usd:0.9` → 进 `usd`。
- [ ] 3.2 单测：同 agent 混合 settled+pending → 板面 `usd`=仅 settled 之和、`settled_pending.usd`=pending 之和，二者不重叠。
- [ ] 3.3 回归：全 settled 场景板面总额与改前一致；mission spent 与 board 一致；`waived` 事件计 0 已结算。
- [ ] 3.4 负例：pending 长期滞留（不结算）→ 板面花费**永不**把它的钱算进已花费；只在「未结算」显。
- [ ] 3.5 真机/集成（若可达）：构造一次结算失败 → 板面花费不含该笔、未结算列显示该笔；补结算后转已结算。