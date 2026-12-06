# Design

## 单一词表

新增两端共享数据 `packages/error-kinds.json`（或 `fd-wanxing/shared/error-kinds.json` + paas 侧一份对拍副本，按 workspace 的 root-copy 纪律）：

```json
{
  "schema": "turn-error-kinds/v1",
  "kinds": {
    "cold_start":          { "zh": "冷启动失败",   "src": "agent-runner cold-start failure (-32004)" },
    "child_exit":          { "zh": "进程异常退出", "src": "-32002" },
    "llm_failed":          { "zh": "模型/上游失败", "src": "-32003" },
    "billing_unconfirmed": { "zh": "账单门拒绝",   "src": "isBillingRejectionShape" },
    "timeout":             { "zh": "预算/超时",     "src": "budgetKilled" },
    "cancelled":           { "zh": "已取消",       "src": "caller abort" },
    "unclassified":        { "zh": "原因未归类",   "src": "unknown error shape" }
  }
}
```

- 后端 `turnErrorKind` 从该表派生返回值集合（表里 `src` 是文档，判定仍在代码里显式分支；表保证"值集合"闭集）。
- 前端 `shared.jsx` 的标签对象直接 import 该 JSON 的 `zh`。
- 对拍：脚本断言 `turnErrorKind` 可能返回的所有字面量 ⊆ 表键，且前端 import 的键集合 == 表键。

## 冷启动分类

`-32004` 在 `manager.js` 里由 `coldStartFailure(adapterName, cause)`（facet-kernel 的 harness.js）抛出。`turnErrorKind` 增加：

```js
if (e?.code === -32004) return "cold_start";
```

放在 `-32002` 之前？不：`-32002` 是 child_exit，`-32004` 是冷启动，二者码不同，顺序无关。但要确认没有分支把冷启动包装成 `-32002`。

## `causeByAgent` 接线

observer 的 health 派生处（`observer.js:159`）：

```js
const causeByAgent = recentErrorKindByAgent(store, windowStartMs); // 新函数：每个 agent 最近一次 error_kind
const items = deriveFleetHealth(agentRows, { ..., causeByAgent });
```

数据来源：`usage_rows` 的 `outcome='error'` 行需要带 `error_kind` 列（今天没有）→ 增加一列并让 `/ingest` 从 `turn_ended.payload.error_kind` 写入。这与 `observe-harness-dimension` 的迁移相邻，两个 change 可以合并一次迁移（见 tasks 的协调说明）。

## `#spawnFailures`

今天只写不读。选择：接成"连续冷启动失败 N 次 → health cause = cold_start（连续）"的一个输入；或删除。推荐接上（它本来就是为了"2.2 连续耗尽冷启动周期"设计的），但要有明确读者。

## 风险

- 迁移 `usage_rows` 加 `error_kind` 与 `observe-harness-dimension` 的 `rollup_day` 迁移会撞同一个库。**协调**：两个 change 的迁移脚本合成一次（先加列、再加维度），或在 tasks 里约定顺序（先 harness 维度，后 error_kind 列）。
- 前端两个视图（StatsView、FleetView）都要用同一词表；漏一处就回到"两套说法"。
