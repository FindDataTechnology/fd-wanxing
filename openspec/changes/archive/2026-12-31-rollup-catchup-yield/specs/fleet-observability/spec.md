# fleet-observability Specification

## ADDED Requirements

### Requirement: Rollup 补算与 stats 日汇总必须让出事件循环

`fleet-observer` 的 `rollupPass` MUST 为异步：fast path 与 catch-up 每处理完一个小时桶后 MUST `yieldToEventLoop()` 再处理下一桶；`maintenancePass` MUST `await rollupPass()`；`/api/fleet/v1/board` 首次读取 MUST await 首次补算后再读 rollup rows；stats hygiene 的两次 `rollupDay` 与 `pruneDetail` 之间 MUST 让出事件循环。

#### Scenario: catch-up 期间排入的 setImmediate 回调先于整轮补算完成执行

- **GIVEN** progress 落后 72h、待补算 ≥2 个小时桶的 observer
- **WHEN** 调用 `const p = obs.rollupPass(); setImmediate(() => order.push("tick")); await p; order.push("pass-done")`
- **THEN** `res.catchUp >= 2` 且 `order[0] === "tick"`、`order[1] === "pass-done"`（回调用排入时机早于整轮补算结束）
