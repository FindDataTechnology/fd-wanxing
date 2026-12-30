# fleet-observability Specification

## ADDED Requirements

### Requirement: Board 读面必须让出事件循环并可短 TTL 合并并发

`GET /api/fleet/v1/board` 的计算 MUST 拆成 `async computeBoard()`：在 `rollupRows` 之后、每个 `kindSince` 之后、`capacitySnapshot` 前后 MUST `await yieldToEventLoop()`。当选项 `boardCacheMs`（env `WANXING_BOARD_CACHE_MS`，默认 0 关闭）>0 时，MUST 以 `now()` 做短 TTL 缓存并用 single-flight 把并发请求合并为一次计算（并发请求拿到同一快照）；超过 TTL 后 MUST 重新计算。

#### Scenario: 并发轮询拿到同一快照、TTL 内命中缓存、超时后重算

- **GIVEN** `boardCacheMs: 60000` 的 observer，已写入一个 agent 的 `state_changed`
- **WHEN** 同时发 3 次 `/api/fleet/v1/board`，随后写入新 agent 再读（时钟 +100ms），最后时钟 +60000ms 再读
- **THEN** 前 3 次返回同一 `capacity.generated_at` 且 `agents_total === 1`；TTL 内读取仍返回旧快照；超过 TTL 后 `generated_at` 变大且 `agents_total === 2`
