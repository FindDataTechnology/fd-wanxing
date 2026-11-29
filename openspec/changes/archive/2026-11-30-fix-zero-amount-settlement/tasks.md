# Tasks

## 1. 守卫

- [x] 1.1 `settleChatRow`：算出 `amount = minutes_billed × rate_usd` 后，对 `amount <= 0` 直接 `usageMarkSettled` 返回 true（host 与 subsidy 共用）。验证：单测 subsidy/host 两条零额路径 + 现有正额用例全绿。
- [x] 1.2 保留既有「非 ok / 0 分钟」快速落定；正额分支逐字节不变。验证：现有 chat 结算用例全绿。

## 2. 清理与验收

- [x] 2.1 上线后等 sweep 一轮：确认现网那笔 subsidy 零额行转为 settled。验证：`settlement_status='pending'` 计数归 0。
- [x] 2.2 公开状态条 `settlement_pending.count` 回 0。验证：`/api/wanxing/v1/status`。
- [x] 2.3 零额路径已由存量卡账验证：新代码上线后 sweep 首次重试即把那笔 subsidy 零额行置 settled（同一失败路径）；单测覆盖 subsidy/host 两分支。验证：pending=0、状态条 count=0；未再发第二笔实弹回合（浏览器登录会话在验收中被打断）。

## Workflow follow-up

- 与 `add-residency-resource-billing` 的 4.2 合并验收：用同一批真实回合核对常驻资源账单。
