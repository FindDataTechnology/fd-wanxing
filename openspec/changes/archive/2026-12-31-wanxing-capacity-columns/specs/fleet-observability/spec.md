# Spec Delta

## MODIFIED Requirements

### Requirement: 观测 API 暴露 capacity 块且诚实标注未知

观测 API SHALL 在既有响应中追加 `capacity` 对象，包含窗口、turns、qps、平均回合时长、冷启占比、
按 harness 时延、租约覆盖率、延迟分段均值（`latency_ms`）、队列深度与 `unknowns` 列表；既有键 MUST NOT 改变。
`latency_ms` SHALL 包含 `queue_ms / spawn_ms / first_token_ms / tools_ms / settle_ms` 五段
（窗口内已上报值的均值，毫秒取整；某段无人上报时该段为 `null`）。
`queue_depth` SHALL 由窗口内回合记录的 `(ts, duration_ms, queue_ms)` 重建峰值并发排队数：
`queue_ms > 0` 的回合占用 `[ts - duration_ms - queue_ms, ts - duration_ms)`，取窗口内重叠峰值；
窗口内无人上报 `queue_ms` 时为 `null`，上报了但都未排队时为 `0`。
任一输入（或某个延迟分段）缺失时对应字段 SHALL 为 `null` 并出现在 `unknowns` 中
（延迟分段以 `latency.<段名>` 点名）；MUST NOT 以 `0` 冒充未知。

#### Scenario: 带延迟分段的回合批次

- **WHEN** 窗口内有一批带 `latency` 五段与 `queue_ms` 的 `turn_ended` 回合，且有排队等待重叠
- **THEN** `capacity.queue_depth`、`capacity.cold_wake_ratio` 与 `capacity.latency_ms` 五段都有值，
  `unknowns` 不再点名它们

#### Scenario: 未上报的延迟分段

- **WHEN** 窗口内所有回合都没有上报 `tools_ms`
- **THEN** `capacity.latency_ms.tools_ms` 为 `null`，`unknowns` 含 `latency.tools_ms`，不返回 0

#### Scenario: 没有队列数据

- **WHEN** 窗口内没有任何回合上报 `queue_ms`
- **THEN** `capacity.queue_depth` 为 `null`，`unknowns` 含 `queue_depth`，不返回 0

#### Scenario: 租约尚未接线

- **WHEN** 所有回合都没有 `lease_id`
- **THEN** `capacity.lease_coverage` 为 `null`，不是 `0`

### Requirement: 容量报告可由定时器运行并按退出码判失败

系统 SHALL 提供 `scripts/capacity-report.mjs`，从 rollup 计算
`进程数 ≈ ceil(QPS × 平均回合秒 / 每进程会话数)`，产出 JSON 与 Markdown，打印公式与参数来源。
报告 SHALL 包含 `latency_ms`、`queue_depth` 与 `unknowns`（缺失的延迟分段以 `latency.<段名>` 点名）。
读者 SHALL 支持 `--replay <sample.json>`：从固定样本的回合记录重算实测并发（`[ts - duration_ms, ts)` 区间重叠峰值）
与全部字段，并输出 `calibration`（`measured_concurrency / measured_processes / estimated_processes /
deviation / tolerance / within_tolerance`）；偏差 = |估算进程数 − 实测并发所需进程数| / 实测并发所需进程数，
超过 20% SHALL 触发告警。
退出码 SHALL 为：`0` 正常、`2` 数据不足、`1` 运行失败或超阈值（含校准偏差超 20%）。
读者 SHALL 只读，MUST NOT 写事件或改 rollup。

#### Scenario: 数据不足

- **WHEN** 窗口内 turns 为 0 或平均回合时长缺失
- **THEN** 报告标注数据不足，进程退出码为 2

#### Scenario: 超过阈值

- **WHEN** 估算进程数超过 `CAPACITY_WARN_PROCESSES`
- **THEN** 报告给出告警，进程退出码为 1

#### Scenario: 固定样本回放校准

- **WHEN** 用固定样本（`scripts/fixtures/capacity-replay-sample.json`）回放运行容量报告
- **THEN** 估算进程数与实测并发所需进程数的偏差 ≤ 20%，报告输出 `calibration.within_tolerance=true`
  与可复核的 `unknowns` 清单

#### Scenario: 校准偏差超过 20%

- **WHEN** 回放样本的估算进程数与实测并发所需进程数偏差 > 20%
- **THEN** 报告 `calibration.within_tolerance=false`、`warnings.calibration_out_of_tolerance=true`，退出码为 1
