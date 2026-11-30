# Spec Delta: deployer-resource-bill

## ADDED Requirements

### Requirement: Storage SKU includes hosted workspace disks

存储 SKU SHALL 将 `storage_daily` 中**agent 行与 workspace 行（`target="workspace:<id>"`）一并汇总**计入部署者存储 GB·月用量；计算公式与单价 SHALL 不变（`gb_days / days_in_month × storage_rate`），MUST NOT 为工作区盘引入新的 SKU 或新单价。工作区盘的用量 SHALL 归属其所在机器的部署者（见 residency-metering）。

#### Scenario: 工作区盘并入存储行

- **WHEN** 某部署者当月 agent 数据共 2GB、其托管工作区盘 5GB
- **THEN** 存储 GB·月一行按 7GB 的用量计算，金额由既有存储单价给出（不新增第三行）

#### Scenario: 既有账本数值不变

- **WHEN** 一个没有托管工作区盘的部署者读取本期账单
- **THEN** 其存储 GB·月金额与该能力引入前逐值一致