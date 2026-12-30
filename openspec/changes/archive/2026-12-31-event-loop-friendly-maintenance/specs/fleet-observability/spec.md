# fleet-observability Specification

## ADDED Requirements

### Requirement: 维护巡检不得以同步长阻塞饿死存活探针

`fleet-observer` 的周期维护巡检（rollup / health / stats hygiene / retention）MUST NOT 在一次同步调用里完成超过存活探针超时窗口的存储写入：原始事件保留清理 MUST 按有界批次（默认 2000 行/批，`retentionBatchRows` 可调）删除，批与批之间 MUST 让出事件循环（`setImmediate`）；巡检各阶段之间 MUST 让出事件循环；同一时刻 MUST 最多只有一个维护巡检在跑（重入保护），定时器回调 MUST 捕获巡检 promise 的拒绝。

#### Scenario: 大批保留积压被分批清理且批次间事件循环获得执行

- **GIVEN** 事件库内有 3000 行已超出 14 天保留窗的原始事件，`retentionBatchRows` 为默认 2000
- **WHEN** 维护巡检运行一次
- **THEN** `store.retain` 至少被调用 2 次且每次 `limit` 都在 (0, 2000] 内；在第一批期间排入 `setImmediate` 的回调 MUST 在第二批发出前已执行；巡检结束后积压清空、`retentionSnapshot().state === "ok"` 且 `retained_rows === 3000`
