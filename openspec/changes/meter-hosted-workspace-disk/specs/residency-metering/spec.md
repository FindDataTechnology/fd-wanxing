# Spec Delta: residency-metering

## ADDED Requirements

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

## ADDED Requirements

### Requirement: Aggregates keep existing shape; workspace rows are additive

`storage_daily` 的既有 agent 行形状 SHALL 保持不变；工作区行以 `target="workspace:<id>"` 增量出现。读取面（`deployer-resource-bill` 的存储 GB·月 SKU）SHALL 同时汇总 agent 行与 workspace 行，对已存在的 agent-only 账本 MUST NOT 改变其数值。

#### Scenario: 既有 agent 账本数值不变

- **WHEN** 升级后读取一份只含 agent 存储样本的既有账本
- **THEN** 其存储 GB·月数值与该能力引入前逐值一致（workspace 只是新增行）