# Proposal

## Why

套餐对外称「包月额度」「批准后自动生效」，实现是**终身累计上限**，且同额续订批准是静默空操作：

- StatsView 文案「套餐是平台发放的包月额度」「运维批准后套餐自动生效」（`wanxing-web/src/views/console/StatsView.jsx`，spec `console-economics-clarity` 也写 monthly allowance）。
- `wanxing_plans` 无 period/重置列（`store.js:267`）；`planUsed` 是该 caller 有史以来所有 `settler='plan'` 分钟总和（`store.js:792`）；`planSet` 按 `user_id` upsert、`plan_ref` 稳定复用（`:782`）；审批把请求值直接当总上限写回（`console.js`）。
- 真跑探针：cap=500 用满后 remaining=0；**批准同额续订后仍 cap=500 remaining=0**；cap=1000 才 remaining=500。申请人无法在 UI 表达「追加」，跨月也无任何重置。

后果：付费/配额产品最核心的续订路径不可用，UI 与实现互相矛盾。

## What Changes

二选一并统一文案（建议 a）：
- **(a) 真包月**：`wanxing_plans` 加 `period`（月窗起点/长度），`planUsed` 只聚合本期；到期自动重置（周期派生或定时）。
- **(b) 保持一次性额度**：审批改为 top-up（`limit = used + requested`），申请表单/copy 去掉「包月」，`requested ≤ used` 时拒绝或明确告知「批准后仍为 0」。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。实现既有 `serving-plans`/`console-economics-clarity` 的包月/生效语义，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/wanxing-facade/store.js`、`console.js`、`wanxing-web/src/views/console/StatsView.jsx`（文案）、申请/审批面。
- 影响人群：所有套餐申请/续订的调用方与运维。

**Non-goals**：不改 plan 之外的计费/份额；不改超额硬停（已生效）。
