# Proposal

## Why

新计价把 API 车道的分钟费降为 0 后，对话/嵌入车道的免费回合（settler=subsidy 或 host）
仍会走「金额 = 分钟 × 费率 = 0 → 向计费面 subtract 0」的路径。上游拒收，结算异常被
sweep 每 60 秒重试，行永远停在 pending——公开状态条的「结算中」读数因此永久失真
（真机已出现 1 条：`channel=chat, settler=subsidy, minutes=2, rate=0, pending`）。

API 车道此前已加过零额豁免；对话/嵌入车道的两个 settler 分支没有。

## What Changes

- `settleChatRow` 在计算金额后对 **amount ≤ 0** 的回合直接标记已结算，不调计费面
  （subsidy 与 host 两个分支都覆盖）。
- 已有的卡账在部署后由 sweep 首次重试即自动落定，不需手工改库。
- 加单测：subsidy 零额、host 零额、正常正额三条路径。
- **Non-goals**：不改计价模型；不改变正额回合的结算归属；不改 sweep 周期。

## Capabilities

### Modified Capabilities
- `wanxing-facade`: 结算要求新增「零额回合在所有车道本地落定，不调用计费面」。

## Impact

- fd-wanxing `services/wanxing-facade/chat.js`（settleChatRow）。
- 现有 1 条 pending 行随部署后的 sweep 自动清。
