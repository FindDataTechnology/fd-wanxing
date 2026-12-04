# Proposal

## Why

驾驶舱的成交/花费聚合把「**未真正扣到钱**的 pending 结算」当成已发生的花费计入 `usd` 与 `minutes_billed`，与同库另一处**正确**把 pending 单列的 `settled_pending` 自相矛盾。

源码取证（`fd-wanxing`）：

- **事件发射**（`services/wanxing-facade/a2a.js:1075-1082`）：`settled` 事件**无论结算成功与否都带 `usd = minutes*rate`**——`.then(ok=> note(..., settlement_status: ok?"settled":"pending", usd: ...))`，`.catch(...)` 也带 `usd` + `settlement_status:"pending"`。即「这次结算失败/延后、钱没扣」时，事件仍报一个确定的 `usd` 金额，只靠 `settlement_status:"pending"` 区分。
- **rollup 聚合**（`services/fleet-observer/store.js:278-281`）：`case "settled": a.minutes += minutes_billed; a.usd += usd;`——**不看 `settlement_status`**。于是 pending（未扣款）行与 settled（已扣款）行被**同样累加**进每 agent 的 `usd`/`minutes`。
- **板面读取**（`observer.js:644` → `:858`）：`agg.usd += r.usd`（来自 rollup）→ 板面「花费」含 pending 的钱。
- **对照**：同文件 `observer.js:708-714` 的 `settled_pending` 聚合**正确**地只对 `settlement_status==="pending"` 累加——说明系统**知道** pending 是「另算的钱」，但主 `usd` 聚合又把它并进去了。两处口径打架。

后果：驾驶舱 / 板面 / mission 成本显示一个**包含未扣款金额**的「花费」，部署者据此判断成本，实际那部分钱没收上来（`settlement_status:pending`＝结算失败或延后排 sweeper，见 `unify-wanxing-cost-truth` 已确认 pending 可能长期滞留）。这与本会话在盯梢闭环发现的「零送达记 ok / 陈旧当新鲜」同族——**钱这一面的「失败当成功」**，且涉及真金白银。

## What Changes

让「花费 / minutes」只计**真正结算**的，pending 单独如实呈现（与既有 `settled_pending` 口径一致）：

1. **rollup 分桶**：`store.js` 的 `settled` case 按 `settlement_status` 分流：
   - `settled`（或 waived，酌情）→ 计入 `usd`/`minutes`（已扣）。
   - `pending` → **不计入** `usd`/`minutes`，另累 `pendingUsd`/`pendingMinutes`（或维持 observer 的 `settled_pending` 口径、rollup 侧也留 pending 桶）。
2. **板面/资源账单口径统一**：花费总额 = 已结算；「未结算 X 美元（pending）」单列展示（复用 `settled_pending`），并标注「可能后续补扣或失败」。
3. **一致性校验**：`unify-wanxing-cost-truth` 已统一 pending 在 board/store/console 三面；本 change 补上**rollup 这条被漏掉的聚合路径**，使 `agg.usd` 与 `settled_pending` 不再重叠/打架。
4. **minutes_billed 同处理**：pending 的 minutes 也不应计入已结算分钟数（保留 pendingMinutes）。

## Impact

- 能力：`fleet-observability` / `console-economics-clarity` / `deployer-earnings` 的成本口径（承 `unify-wanxing-cost-truth`）。
- 文件：`services/fleet-observer/store.js`（rollup `settled` case 按 status 分流 + pending 桶）、`services/fleet-observer/observer.js`（板面总额取已结算，pending 单列）、可能的读面字段。
- 真源：不改结算本身（`trySettle`）；只改**聚合口径**——已结算 vs 未结算分开。事件仍带 `usd`（供 pending 桶用），语义不变。
- 风险：中——改成本数字会波及板面、mission 成本、账单。要回归：已结算金额与总数不变；pending 不再进总额而单列；`waived` 处理明确（waived=0 应计 0 已结算）；mission spent 与 board 一致。
- 负例自证：一个 turn 结算失败（pending，usd=0.9）→ 板面「花费」**不含**这 0.9、单列「未结算 0.9」；补结算成功后重放/更新 → 移入已结算。全 settled 场景总额不变。
