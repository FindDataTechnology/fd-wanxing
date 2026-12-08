# Spec Delta

## Purpose

让观测面能接收、保存、聚合执行面的容量字段（租约标识、时延分解、按 harness 时延），并把容量估算做成一个可定时运行、退出码可判失败的读者。所有新字段可空，未知显式呈现，不用 0 冒充。

## ADDED Requirements

### Requirement: 事件摄取接受附加字段且未知不补零

观测面 SHALL 接受 `turn_started` / `turn_ended` 事件中的可选字段
`lease_id`、`attempt`、`credential_lane`、`latency`（`queue_ms / spawn_ms / first_token_ms / tools_ms / settle_ms`）。
缺失或类型不符的字段 SHALL 存为 `null`，读面渲染为 `unknown`；MUST NOT 以 `0` 代替。

#### Scenario: 旧事件不受影响

- **WHEN** 一个不带任何新字段的旧 `turn_ended` 事件到达
- **THEN** 它照常被接收和聚合，新字段为 `null`，既有统计不变

#### Scenario: 坏类型不污染统计

- **WHEN** `latency.queue_ms` 是字符串 `"abc"`
- **THEN** 该字段存 `null`，读面显示 `unknown`，聚合不把它当 0

### Requirement: 回合记录保存租约标识与时延分解

回合记录 SHALL 保存 `lease_id`、`attempt`、`credential_lane` 与五段时延（队列、冷启、首 token、工具、收尾），全部可空。
旧库 SHALL 原地升级（幂等加列），既有行保持 `NULL`，MUST NOT 重写或删除既有数据。

#### Scenario: 旧库升级后旧行仍在

- **WHEN** 一个已有历史回合的库升级到新结构
- **THEN** 历史行仍可读，新列为 `NULL`，新事件可写入新列

### Requirement: 聚合提供容量指标

`hour × agent` 聚合 SHALL 增加平均回合时长、cold/warm 唤醒计数与 `error_kind` 分布；
SHALL 提供 `hour × harness` 聚合（turns、errors、p50/p95、cold/warm）。
cold/warm 判定 SHALL 沿用既有 `wake_ms` 阈值，不另造一套。
没有错误时错误分布 SHALL 为 `null`，MUST NOT 写成空对象或 0。

#### Scenario: 按 harness 回答时延

- **WHEN** 最近 2h 同时有 `acp-claude-code` 与 `dsh` 的回合
- **THEN** 观测面能分别给出两者的 turns、p50/p95 与错误数

### Requirement: 观测 API 暴露 capacity 块且诚实标注未知

观测 API SHALL 在既有响应中追加 `capacity` 对象，包含窗口、turns、qps、平均回合时长、冷启占比、
按 harness 时延、租约覆盖率、队列深度与 `unknowns` 列表；既有键 MUST NOT 改变。
任一输入缺失时对应字段 SHALL 为 `null` 并出现在 `unknowns` 中。

#### Scenario: 没有队列数据

- **WHEN** 当前没有任何队列深度来源
- **THEN** `capacity.queue_depth` 为 `null`，`unknowns` 含 `queue_depth`，不返回 0

#### Scenario: 租约尚未接线

- **WHEN** 所有回合都没有 `lease_id`
- **THEN** `capacity.lease_coverage` 为 `null`，不是 `0`

### Requirement: 容量报告可由定时器运行并按退出码判失败

系统 SHALL 提供 `scripts/capacity-report.mjs`，从 rollup 计算
`进程数 ≈ ceil(QPS × 平均回合秒 / 每进程会话数)`，产出 JSON 与 Markdown，打印公式与参数来源。
退出码 SHALL 为：`0` 正常、`2` 数据不足、`1` 运行失败或超阈值。
读者 SHALL 只读，MUST NOT 写事件或改 rollup。

#### Scenario: 数据不足

- **WHEN** 窗口内 turns 为 0 或平均回合时长缺失
- **THEN** 报告标注数据不足，进程退出码为 2

#### Scenario: 超过阈值

- **WHEN** 估算进程数超过 `CAPACITY_WARN_PROCESSES`
- **THEN** 报告给出告警，进程退出码为 1

### Requirement: 新字段对旧读面完全向后兼容

所有新字段 SHALL 可空；旧事件、旧查询与既有 rollup 列 MUST NOT 因本能力改变语义。
回滚代码后，新增列 SHALL 可闲置而不影响既有读面。

#### Scenario: 回滚不破坏数据

- **WHEN** 读面代码回滚到引入本能力前
- **THEN** 既有查询仍返回原结果，新增列不被读取，数据不丢失
