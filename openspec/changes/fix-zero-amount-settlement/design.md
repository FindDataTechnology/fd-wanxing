# Design

## Context

`chat.js::settleChatRow` 当前的顺序：非 ok 或 0 分钟 → 直接落定；host → hostSettle
（内部按 minutes×rate 计价）；subsidy → `amount = minutes × rate` 后调
`adjustBalance(subtract amount)`。rate 降为 0 后，后两者会请求 subtract 0。

## Goals / Non-Goals

**Goals**：零额回合在所有车道都不产生计费面调用；卡账自动清。
**Non-Goals**：正额结算归属、费率模型、sweep 行为。

## Decisions

### D1 守卫放在「算出金额之后、调上游之前」

在 settleChatRow 入口保留既有的 `outcome !== ok || !minutes` 快速落定；再对
`amount = minutes_billed × rate_usd` 做 `<= 0` 判断——host 与 subsidy 共用这一条，
避免两个分支各写一份。零额即 `usageMarkSettled` 并返回 true（与 API 车道的零额豁免
同一语义：没东西可移动，标记本身就是结算）。

### D2 用「金额」而不是「费率为 0」作为判据

将来若出现折扣/负调整（0<单价但四舍五入后为 0），金额判据仍然正确；只判 rate==0
会在这些形态下漏掉。四舍五入到 4 位与账本一致。

### D3 卡账靠 sweep 自愈，不做一次性 DB 修补

sweep 每 60s 重试 pending 行；部署后第一次重试即命中零额守卫、落定。这样修复对所有
同类历史行一次性生效，而不是只清我们看见的那一条。

## Risks / Trade-offs

- [host 结算将来引入最低收费] → 守卫用的是金额，最低收费非零时不会误跳过。
- [pending 行在部署前继续每 60s 重试一次] → 部署即止；失败只记日志，不影响服务。

## Migration Plan

1. 合并后在 CI 跑单测。
2. 滚 facade 镜像；sweep 下一轮清掉存量 pending。
3. 观察公开状态条 `settlement_pending.count` 回 0。
回滚：恢复旧 settle 路径；pending 行会重新累积（无数据丢失）。
