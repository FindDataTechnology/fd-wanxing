# Tasks

## 1. 守卫

- [ ] 1.1 `settleChatRow`：算出 `amount = minutes_billed × rate_usd` 后，对 `amount <= 0` 直接 `usageMarkSettled` 返回 true（host 与 subsidy 共用）。验证：单测三条路径。
- [ ] 1.2 保留既有「非 ok / 0 分钟」快速落定；正额分支逐字节不变。验证：现有 chat 结算用例全绿。

## 2. 清理与验收

- [ ] 2.1 上线后等 sweep 一轮：确认现网那笔 subsidy 零额行转为 settled。验证：`settlement_status='pending'` 计数归 0。
- [ ] 2.2 公开状态条 `settlement_pending.count` 回 0。验证：`/api/wanxing/v1/status`。
- [ ] 2.3 发一笔新的免费对话回合，确认不再产生 pending。验证：账本新行 settled、状态条仍 0。

## Workflow follow-up

- 与 `add-residency-resource-billing` 的 4.2 合并验收：用同一批真实回合核对常驻资源账单。
