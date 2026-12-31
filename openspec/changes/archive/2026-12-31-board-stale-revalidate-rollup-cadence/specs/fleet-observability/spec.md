# fleet-observability Specification

## ADDED Requirements

### Requirement: Board 读面必须 stale-while-revalidate 且计算全程分段让出

当 `boardCacheMs`（env `WANXING_BOARD_CACHE_MS`，默认 0 关闭）>0 且已有快照时，`GET /api/fleet/v1/board` MUST 在超过 TTL 后立即返回上一份快照并在后台触发刷新（single-flight，同一时刻最多一次计算）；只有尚无快照的首次请求 MUST await 计算。后台刷新失败且已有快照时 MUST 继续返回旧快照并记录 `board refresh failed` 日志，不得返回 500。`computeBoard()` 的尾段投影（`runner_liveness`、`collector_liveness`、`leases`、`ingest_lag`、`managed_infra`、`workloads`）MUST 逐项求值并在每项之后 `await yieldToEventLoop()`。

#### Scenario: 超 TTL 立即返回旧快照、后台刷新完成后被替换

- **GIVEN** `boardCacheMs: 60000` 的 observer，已写入一个 agent 的 `state_changed`
- **WHEN** 首次并发 3 次读 board 后写入第二个 agent；时钟 +60000ms 再读一次（超 TTL），随后轮询直到 `capacity.generated_at` 变大
- **THEN** 超 TTL 的第一次读取立即返回旧 `generated_at` 且 `agents_total === 1`；后台刷新落地后读取返回更大的 `generated_at` 且 `agents_total === 2`

#### Scenario: board 投影计算期间事件循环可执行其他回调

- **GIVEN** 已写入一个 agent 的 `state_changed` 的 observer（缓存关闭）
- **WHEN** 发起 `/api/fleet/v1/board` 请求并在同一 tick `setImmediate(() => order.push("tick"))`，请求返回后 `order.push("board-done")`
- **THEN** `agents_total === 1` 且 `order[0] === "tick"`、`order[1] === "board-done"`

### Requirement: Rollup fast path 必须仅每轮重算当前小时，尾部补漏按间隔节流

`rollupPass` 在已追平（`startHour >= prevHour`）时 MUST 每个 pass 重算当前小时桶；尾部 2 小时迟到数据修补窗口 MUST 仅在距上次完整重算 ≥ `rollupFullEveryMs`（env `WANXING_ROLLUP_FULL_EVERY_MS`，默认 300000ms）时执行，并在返回体以 `full` 布尔值标明本轮是否完整窗口；catch-up 完成后 MUST 视为已完整重算（重置计时）。

#### Scenario: 首轮完整窗口、间隔内仅当前小时、间隔后再次完整

- **GIVEN** `rollupFullEveryMs: 300000` 且已追平的 observer
- **WHEN** 依次调用 `rollupPass()`：首轮 → 时钟 +60000ms → 时钟再 +300000ms
- **THEN** 首轮 `full === true, hours === 3`；+60s 轮 `full === false, hours === 1`；+300s 轮 `full === true, hours === 3`
