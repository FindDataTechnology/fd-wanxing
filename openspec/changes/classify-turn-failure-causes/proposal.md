# Proposal

## Why

「这个 agent 为什么在失败」是运行管理平台最基本的诊断问题。今天的失败原因链**三段各自断开**，而且断的都不是"缺功能"，是已有零件没人接线：

**一、冷启动失败没有原因分类，专用计数器是死代码。**
`manager.js` 的 `#spawnFailures` 只写不读（`:173` 声明、`:732` 增、`:738` 删，全仓无读者）。`turnErrorKind` 的分类表漏掉了冷启动族：

```js
// manager.js:2491
if (budgetKilled) return "timeout";
if (e?.code === -32002) return "child_exit";
if (e?.code === -32003) return "llm_failed";
if (isBillingRejectionShape(e)) return "billing_unconfirmed";
return undefined;            // ← -32004（cold start failure）落到这里
```

于是 `turn_ended.outcome=error` 但 `error_kind` 缺失；observer 推 health 时只能答 `unknown`。

**二、观察面有接收参数、没有生产方。**
`health.js` 的 `deriveFleetHealth` 签名接受 `causeByAgent`（`:196`、`:201`、`:225`），但 `observer.js:159` 的调用**没有传它**；`causeByAgent` 全仓只有签名与默认值。所以 `fleet-observability` 规格里「A cold-start failure is classified」这条场景在实现上必然失败。

**三、前端词表与后端产出词表是两套，永远对不上。**
前端 `wanxing-web/src/views/console/shared.jsx:23` 只认 `cold_start | upstream | rate_limited | budget`；后端 `turnErrorKind` 产出 `child_exit | llm_failed | timeout | billing_unconfirmed`。交集只有 `budget` 那一条（且它是伪装成 `timeout` 的预算杀）。其余全部渲染成「原因未归类」——而 `cold_start` 这个前端认得的值，后端**从不产出**。

后果：一个冷启动失败的 agent 在驾驶舱上显示"失败 · 原因未归类"，而失败的真实形状（child 起不来 / 账单被拒 / 上游拒 / 预算杀）在数据里本来分得清，只是没接线。

## What Changes

- **冷启动族进入分类表**：`turnErrorKind` 增加冷启动失败分类（`cold_start`），与 `child_exit` 区分——前者是"进程没起来"，后者是"进程跑了然后退出"。
- **分类表成为单一真源**：后端产出的 `error_kind` 闭集与前端标签词表由**同一份数据**派生，MUST NOT 各自维护；新增一个 kind 必须在两处同时生效或立判红。
- **observer 实际传入 `causeByAgent`**：从用量/事件里取每个 agent 最近的 `error_kind`，喂给 health；health 的 `cause` 字段因此真的能说出"冷启动失败"。
- **喂进 health 前先收敛到权威枚举**：runner `turnErrorKind` 现产 `child_exit`/`llm_failed`/`billing_unconfirmed`，都不在权威 `ERROR_KINDS`（`paas/server/fleet-events.js:25`）内。`causeByAgent` 取值前 SHALL 映射到权威枚举（`llm_failed→model_upstream`、`billing_unconfirmed→budget`、`child_exit→other`、无分类→`other`，见根 spec `fleet-turn-outcome:41`）；若本 change 确需 `cold_start`，SHALL 同时把它加进 `ERROR_KINDS`，MUST NOT 只在 health 侧造一个权威枚举不认的新名字——否则「单一真源」这条自相矛盾。
- **死代码处理**：`#spawnFailures` 要么被 health/cause 读，要么删除；不允许"计数了但没人看"。
- **失败原因与"未归类"可区分**：未知原因显式标 `unclassified`（附原始错误码），而不是与"没有原因"混成一个空标签。

## Capabilities

### New Capabilities

- `turn-failure-classification`：回合失败原因从产生（分类表）到存储（error_kind）到读取（health cause）到呈现（前端标签）的端到端契约，含"未归类"的诚实表示与前后端词表同源。

### Modified Capabilities

无本变更窗口内的 delta（`fleet-observability` 的 "cold-start failure is classified" 场景已存在，本变更只是让它真的成立；如需，delta 在 tasks 里按需在该仓 openspec 根补）。

## Impact

- `paas/agent-runner/manager.js`：`turnErrorKind` 加冷启动族；`#spawnFailures` 接读或删。
- `fd-wanxing/services/fleet-observer/observer.js`：health 调用传 `causeByAgent`。
- `fd-wanxing/services/fleet-observer/health.js`：`cause` 的取值闭集与 `unclassified` 语义。
- `fd-wanxing/wanxing-web/src/views/console/shared.jsx`：标签词表改为从后端词表派生（构建期生成或单一 JSON 导入）。
- 两端共享一份 `error-kind` 词表（代码常量或 JSON），由一条只读检查对拍。

**Non-goals**：不改 harness 适配层；不改预算杀语义；不做失败自动修复（只让原因可见）。
