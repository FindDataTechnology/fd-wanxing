# Design

## Context

- 事件落点：`services/fleet-observer/store.js` 的 `events(kind, agent, ts, payload JSON)`；`turn_ended` 的 payload 已有 `model / harness / turn_kind / outcome / duration_ms / error_kind / usage`，`turn_started / turn_ended` 已有 `wake_ms`。
- 聚合落点：`rollup_agent_hour` 已有 `turns / errors / minutes_billed / usd / wake_p50_ms / wake_p95_ms / budget_kills / paused_minutes / pending_usd / pending_minutes`。
- 缺口：没有队列/冷启/首 token/工具/收尾的分解，没有按 harness 的时延，没有租约标识，没有容量报告。
- 本 change 只碰 `services/fleet-observer/` 与 `scripts/`；不碰 `agent-runner`。

## Decisions

### D1 附加字段一律可空，缺失记 `unknown`

新字段：`lease_id`（string）、`attempt`（int）、`credential_lane`（string）、`latency`（object：`queue_ms / spawn_ms / first_token_ms / tools_ms / settle_ms`）。
摄取时只接受形状正确的值；缺失或类型不符 → 存 `null`，读面渲染 `unknown`。**MUST NOT 用 0 填充**——0 是“瞬时”，未知是“没测到”，两者不能混。

### D2 回合记录加可空列，旧库原地升级

`turns` 表（现有 `session / harness / turn_kind / outcome / duration_ms / error_kind / …`）追加：
`lease_id TEXT`、`attempt INTEGER`、`credential_lane TEXT`、`queue_ms / spawn_ms / first_token_ms / tools_ms / settle_ms INTEGER`，全部可空。
迁移用 `PRAGMA table_info` 判存在后 `ALTER TABLE ADD COLUMN`，幂等；旧行保持 `NULL`。不改既有列、不改事件 payload 的形状。

### D3 rollup 扩两处

- `rollup_agent_hour` 追加：`avg_turn_ms INTEGER`、`cold_wakes INTEGER`、`warm_wakes INTEGER`、`error_kinds_json TEXT`。
  - cold/warm 判定沿用既有 `wake_ms` 阈值（与 `agent-residency` 一致），不另造阈值。
  - `error_kinds_json` 是 `{error_kind: count}`，空对象不写 `"{}"` 而写 `NULL`（没有错误不等于“测到零错误”）。
- 新增 `rollup_harness_hour(hour, harness, turns, errors, p50_ms, p95_ms, cold_wakes, warm_wakes)`：per-harness 时延回答“ACP 比 dsh 慢多少”，这是容量公式的分母来源之一。

### D4 观测 API 的 capacity 块

现有 board/API 响应追加 `capacity` 对象，不改既有键：

```
capacity: {
  window: "2h",
  turns: n,
  qps: number|null,
  avg_turn_ms: number|null,
  cold_wake_ratio: number|null,   // cold/(cold+warm)
  by_harness: [{harness, turns, p50_ms, p95_ms, errors}],
  lease_coverage: number|null,    // 带 lease_id 的回合 / 总回合
  queue_depth: number|null,
  unknowns: ["queue_depth", ...]
}
```

任何分子/分母缺失 → 该字段 `null` 并进 `unknowns`；不返回 `0` 冒充。

### D5 定时读者：`scripts/capacity-report.mjs`

- 读 rollup（默认最近 2h），按 `进程数 ≈ ceil(QPS × 平均回合秒 / 每进程会话数)` 计算；参数来自 env：
  `CAPACITY_SESSIONS_PER_PROCESS`（默认 1，可调）、`CAPACITY_WARN_PROCESSES`、`CAPACITY_WARN_COLD_RATIO`。
- 产出 JSON + Markdown 到 `CAPACITY_OUT_DIR`（默认 `data/capacity/`），含公式、输入、未知项。
- 退出码：`0` 正常、`2` 数据不足（turns=0 或关键输入缺失）、`1` 运行失败/超阈值。定时器（cron/launchd）据退出码判失败，不靠人看文件。
- 只读，不写事件、不改 rollup。

### D6 未知优先

报告与 API 的第一原则是诚实：宁可说“数据不足”，不给出一个看起来精确的 0。`turns=0`、`avg_turn_ms` 缺失、`sessions_per_process<=0` 都判数据不足。

## Risks / Trade-offs

- [字段长期没人填] → 读面显式 `unknown`，并在 `unknowns` 列表里可见；不为好看补 0。
- [rollup 膨胀] → 只加列/一表，按 hour 聚合，不存原始每回合；保留窗沿用 `fleet-observability`。
- [SQLite 迁移中断] → `PRAGMA table_info` + 单列 `ALTER`，可重复执行；失败不回滚既有数据。
- [容量公式被当成承诺] → 报告里固定打印公式与参数来源，标注“估算，不是 SLA”。

## Migration Plan

1. 摄取与表结构（可空列 + 幂等迁移），旧事件回归。
2. rollup 新列/新表 + API capacity 块。
3. 容量读者与退出码。
4. 用真实 2h 数据跑一次，确认未知项与公式输出。
回滚：读面字段只增不减，回滚代码后旧列仍在但不被读；无数据破坏。

## Open Questions

- `queue_depth` 的真实来源（runner 队列快照 vs 事件推导）在租约 lane 定稿前先用 `null`；本 change 不猜。
- per-harness 的 cold/warm 阈值是否应与 agent 级不同——先沿用同一阈值，等有数据再单独开 change。
