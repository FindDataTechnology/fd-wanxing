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

### Requirement: Hosted workspace disks are metered as storage roots

runner SHALL 除每个 agent 的私有数据根外，对每个**托管共享工作区盘**（承载在部署者机器或平台卷上的工作区，openspec: shared-agent-workspace）按与 agent 存储**相同的日频**测量一次字节数，并以 `storage_sample` 上报 `{target: "workspace:<id>", bytes}`。测量失败 SHALL 跳过该目标当日样本，不得以 0 覆盖（与 agent 存储同规约）。

BYO（用户自持）工作区盘 SHALL NOT 计量——那是用户自己的资源，不在平台计费范围。

#### Scenario: 托管工作区盘的日存储样本

- **WHEN** 一个托管共享工作区盘 `ws-team-a` 当日占用 5GB
- **THEN** runner 上报 `{target: "workspace:ws-team-a", bytes: 5GB}`，`storage_daily` 记该目标当日 5GB

#### Scenario: BYO 盘不计

- **WHEN** 工作区盘承载在用户自己的机器上
- **THEN** runner 不为它上报 `storage_sample`（不计费）

#### Scenario: 测量失败不置零

- **WHEN** 某托管盘的字节测量失败（盘不可达等）
- **THEN** 跳过该目标当日样本，`storage_daily` 不以 0 覆盖

### Requirement: Workspace storage attributes to the deployer

托管工作区盘的存储 SHALL 与内存同归属——计入**部署者**账单；账户归属 SHALL 由盘所在机器的部署者决定，MUST NOT 因工作区被多个成员共享而拆到各成员。

#### Scenario: 共享不拆账

- **WHEN** 一个部署者的托管盘被 3 个成员共享
- **THEN** 该盘的存储整笔计到该**部署者**账单，不按成员均摊或重复计

### Requirement: Aggregates keep existing shape; workspace rows are additive

`storage_daily` 的既有 agent 行形状 SHALL 保持不变；工作区行以 `target="workspace:<id>"` 增量出现。读取面（`deployer-resource-bill` 的存储 GB·月 SKU）SHALL 同时汇总 agent 行与 workspace 行，对已存在的 agent-only 账本 MUST NOT 改变其数值。

#### Scenario: 既有 agent 账本数值不变

- **WHEN** 升级后读取一份只含 agent 存储样本的既有账本
- **THEN** 其存储 GB·月数值与该能力引入前逐值一致（workspace 只是新增行）
