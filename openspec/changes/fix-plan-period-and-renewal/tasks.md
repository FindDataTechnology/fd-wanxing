# Tasks

## 1. 选型并实现

- [ ] 1.1 定案 (a) 真包月 还是 (b) 一次性 top-up（建议 a）。把结论写进 change 备注并统一 UI 文案。
- [ ] 1.2 (a) `wanxing_plans` 加 `period`（window_start/window_days），`planUsed` 只聚合本期 `settler='plan'`；到期重置（周期派生或定时）。验证：跨月后 remaining 回到全额。
- [ ] 1.3 (b) 审批改 top-up：`limit = planUsed(userId) + requested`；`requested ≤ used` 时拒绝或明确返回「批准后仍为 0」；申请表单/copy 去「包月」。
- [ ] 1.4 审批请求与批准面统一语义：批准后 `remaining` 立即反映追加/新期。

## 2. 验收

- [ ] 2.1 用 store/core 探针复现原缺陷（同额续订无效果），修后同额续订使 remaining 增加（或跨月重置）。
- [ ] 2.2 真机/沙箱：申请→批准→next turn 实际可用额度变化与 UI 一致；附探针原始输出。
