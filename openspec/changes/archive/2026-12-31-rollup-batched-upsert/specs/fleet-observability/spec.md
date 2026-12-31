# fleet-observability Specification

## ADDED Requirements

### Requirement: Rollup 小时桶 upsert 必须批量往返而非逐行往返

`rollupHourImpl` 写 `rollup_agent_hour` 与 `rollup_harness_hour` MUST 使用分块多行 `INSERT ... VALUES (...) ON CONFLICT (...) DO UPDATE SET ...`（每块 ≤100 行、单次往返），不得在同步事务内按 agent/行逐个 `prepare().run()` 往返；同一 `(hour, agent)` / `(hour, harness)` 的幂等覆盖语义 MUST 与逐行写入一致。

#### Scenario: 多 agent 桶一次性写入且重复计算幂等

- **GIVEN** 一个小时桶内 3 个 agent 的事件（turn_started/turn_ended/settled/paused/resumed/budget_killed）
- **WHEN** 连续两次调用 `rollupPass()`
- **THEN** 该小时桶 `rollup_agent_hour` 中 3 个 agent 各一行且两次结果一致（turns/errors/budget_kills/wake_p50_ms/wake_p95_ms/paused_minutes 不翻倍）
