# Design

## 链路改动（最小切口）

```
agent-runner/manager.js
  #fleetEmit("turn_ended", entry, {...  , harness: entry?.metadata?.harness ?? "unknown" })
        │  （harness 已在 entry.metadata 上，manager.js:1663 已读它）
        ▼
fd-wanxing/services/fleet-observer/observer.js
  /ingest  usageRows.push({ ..., harness: String(e.payload?.harness ?? "unknown") })   // 今天恒 null
        ▼
stats-store.js
  rollup_day: + harness 列，PRIMARY KEY (day, agent, pack, model, source, basis, harness)
  GROUP BY 同步加 harness；迁移：旧行 harness 置 ''
  grouped()/daily()/overview() 保持兼容；新增 by-harness 聚合
        ▼
observer.js 路由 + wanxing-web StatsView
  新增 /api/fleet/v1/stats/by-harness
```

## 为什么用 `unknown` 而不是 NULL

NULL 与"该 harness 没跑过"在读面上不可区分；`unknown` 表示"跑了但不知道是哪支"，是一个诚实的桶。旧行（迁移时）用空串 `''` 与 `unknown` 再分一层？不必：迁移时统一填 `'unknown'` 即可，因为旧行确实不知道。

## `hasOkTurnSince` 加 harness 条件

```js
hasOkTurnSince(agentSlug, sinceMs, harness = null) {
  const row = harness
    ? db.prepare(`SELECT 1 FROM wanxing_usage WHERE agent_slug=? AND outcome='ok' AND started_at>=? AND harness=? LIMIT 1`)
        .get(slug, since, harness)
    : db.prepare(`SELECT 1 FROM wanxing_usage WHERE agent_slug=? AND outcome='ok' AND started_at>=? LIMIT 1`).get(slug, since);
  return Boolean(row);
}
```

前提：`wanxing_usage` 要有 `harness` 列（今天**没有**），所以本变更同时给门面账本加列并在 `finishTurn` 写入（runner 回执里带 harness —— runner 的 A2A 结果里已经有 usage 块，一并扩）。

⚠ 子代理取证发现一个真实盲点：门面账本只覆盖**经门面准入**的回合；runner 自触发回合（rhythm/mailbox/mission）不落这张表。若一个非默认 harness 部署只靠自触发工作，`hasOkTurnSince` 永远 false → 永久"尚未验证"。本变更不修这个（是验证口径的另一个议题），但在 tasks 里登记为已知边界，避免下一个人误以为已闭环。

## 失败原因贯通（关联而非本变更）

子代理取证：`-32004`（cold start）不在 `turnErrorKind` 分类表，`causeByAgent` 无调用者，前端词表只有 `cold_start|upstream|rate_limited|budget`，后端产出 `child_exit|llm_failed|timeout|billing_unconfirmed`。这属于"失败原因贯通"，另立 change（见 `classify-turn-failure-causes`），本变更只在 harness 维度内要求"实际 harness 可见"。

## 风险

- `rollup_day` 主键变更需要 sqlite 迁移（CREATE TABLE new + INSERT SELECT + DROP + RENAME）。在 14 天原始窗 + 长存日聚合的库上做，必须先备份 `stats.db`。
- 控制台 StatsView 新增一列/一个 tab 会动前端；只在有 by-harness 数据时可点，否则显示 unknown 桶。
