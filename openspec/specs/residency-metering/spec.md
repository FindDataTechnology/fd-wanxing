# residency-metering Specification

## Purpose
常驻内存与存储的资源计量：runner 上报、observer 聚合、按 agent×小时/日提供可对账的
读取面，使部署者资源账单有唯一真源，且数据量不随回合数增长。

## Requirements

### Requirement: Resident memory is metered per agent-minute

runner SHALL 每分钟对每个在驻留的 child 采样 RSS，并以 `resident_sample` 事件上报
`{agent, mem_mb_ms, window_ms}`，其中 `mem_mb_ms = RSS_MB × window_ms`。一个 child
承载多个成员 agent 时，footprint SHALL 按成员等分，事件 SHALL 携带 `shared:true` 与
`members:N`。取不到 RSS 的采样 SHALL 跳过，不得以 0 记账。

#### Scenario: 单 agent 驻留一小时

- **WHEN** 一个 agent 的 child 驻留 60 分钟、RSS 稳定在 200MB
- **THEN** observer 收到 60 条 `resident_sample`，小时聚合的 `mem_mb_ms` 约为 200×60×60_000

#### Scenario: 共享承载按成员均分

- **WHEN** 一个 child 承载 3 个成员，读得 300MB
- **THEN** 每个成员的事件记 100MB 对应的 `mem_mb_ms`，并标 `shared:true, members:3`

#### Scenario: 取不到 RSS 不记零

- **WHEN** 某次采样读不到 RSS
- **THEN** 该分钟不产生事件，聚合中表现为缺测而不是 0

### Requirement: Storage is metered per agent-day

runner SHALL 每日对每个 agent 的数据根测量一次字节数并以 `storage_sample` 上报
`{agent, bytes}`。测量失败 SHALL 跳过该 agent 当日样本，不得以 0 覆盖。

#### Scenario: 日存储样本

- **WHEN** 某 agent 数据根为 2GB
- **THEN** 当日 `storage_daily` 记 2GB 对应的字节数

### Requirement: Aggregates are the billing source, raw is short-lived

observer SHALL 将 `resident_sample` 汇总为 `residency_hourly(agent, hour, mem_mb_ms)`、
将 `storage_sample` 落为 `storage_daily(agent, day, bytes)`，两类聚合 SHALL 长存；
原始事件 SHALL 按既有 14 天保留窗口清理。计费读取 SHALL 只走聚合面。
聚合 SHALL 暴露按 agent 与时间窗的读取 API，缺测段 SHALL 以「未知」表达而非 0。

#### Scenario: 原始事件清理后聚合仍在

- **WHEN** 原始 `resident_sample` 超过 14 天被清理
- **THEN** 对应小时的 `residency_hourly` 仍可读且数值不变

#### Scenario: 缺测不等于零

- **WHEN** 某小时没有任何 `resident_sample`
- **THEN** 读取面把该小时标为未知，而不是返回 0MB

### Requirement: Collection implementation may change without changing the aggregate contract

聚合 schema 与账单语义 SHALL NOT 依赖采集实现。从逐子进程采样迁移到 host/cgroup 级
归因时，写入的 `residency_hourly`/`storage_daily` 形状 SHALL 保持不变。

#### Scenario: 采集下沉

- **WHEN** 采集从 runner 逐进程改为宿主级 cgroup 归因
- **THEN** 账单读取面与聚合表形状不变，只换写入方
