# Tasks

## 1. 选型并实现

- [x] 1.1 定案 **(b) 一次性 top-up**。依据：`store.js` 的 plans schema 注释已声明「the row IS the prepaid bundle（a minute cap；adjusting the cap is the top-up，exactly the host-allowance shape）」，`OpsView` 文案「套餐是调用者侧的预付分钟包…调整即恢复」，「包月」只出现在 `StatsView` 一行与旧 spec。真包月要加 period/周期重置（更大改动，且与既有数据模型相反）。UI 文案统一：`StatsView` 去「包月」改「预付分钟包/用完可再申请补足」，`OpsView` 说明「批准=把申请分钟追加到现有上限（top-up），下方手动发放=设定绝对上限」。
- [x] 1.2 (a) 真包月 —— 未选，n/a。
- [x] 1.3 (b) 审批 top-up：新增 `store.planTopUp()`（新上限 = 旧上限 + 请求值，无plan时=请求值）；`console.js` 批准路径改用它；ops 直接 `planSet` 仍是「设定绝对上限」。
- [x] 1.4 语义统一：批准响应里的 `remainingMinutes` 立即反映追加（测试 5.3/5.5）。

## 2. 验收

- [x] 2.1 store/app-harness 探针：500 用满 → 同额续订批准 → `limit 1000 / remaining 500`。红绿对照：旧代码跑 5.5 得 `actual 500 / expected 1000`（remaining 仍 0）。
- [x] 2.2 沙箱 app-harness 跑通申请→批准→额度变化；**未做真机 UI 运行**（本机 8GB 禁 build）。
