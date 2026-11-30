# deployer-resource-bill Specification

## Purpose
部署者的云式资源账单：按内存 GB·小时与存储 GB·月两个 SKU 从聚合面计算、在控制台可见，
并由一个默认关闭的扣款闸决定是否动余额。

## Requirements

### Requirement: The bill is computed from aggregates at published SKU rates

facade SHALL 依据 `residency_hourly` 与 `storage_daily` 聚合、按发布单价计算部署者月度
资源账单：内存 SKU = `mem_gb_hours × mem_rate`，存储 SKU = `gb_days / days_in_month ×
storage_rate`。单价 SHALL 由部署配置提供（`WANXING_PRICE_MEM_GB_HOUR`、
`WANXING_PRICE_STORAGE_GB_MONTH`），SHALL NOT 在前端写死。

#### Scenario: 月度账单汇总

- **WHEN** 部署者某 agent 当月常驻 200MB、数据 2GB
- **THEN** 账单列出内存 GB·小时与存储 GB·月两行，金额由单价乘用量得出

#### Scenario: 缺测段不计费也不显示为零

- **WHEN** 当月某段没有聚合数据
- **THEN** 该段标为未知并从计费中排除，账单不把缺测当 0 用量

### Requirement: The deployer sees the bill before it is collected

部署者控制台 SHALL 展示按 SKU 的当期资源账单与用量明细。扣款 SHALL 由
`WANXING_BILL_COLLECT` 控制，默认关闭（0）：关闭时只计算与展示，不动余额。

#### Scenario: 默认只可见

- **WHEN** `WANXING_BILL_COLLECT` 未设或为 0
- **THEN** 账单可读，部署者余额不发生任何变化

### Requirement: Collection is idempotent and never blocks service

开启扣款后，facade SHALL 按周期从部署者余额扣减，幂等键
`res:<deployerId>:<period>:<sku>`，失败 SHALL 留 pending 并重试；扣款失败 MUST NOT
暂停或降级任何 agent 服务。

#### Scenario: 重试只扣一次

- **WHEN** 同一周期的扣款被重试
- **THEN** 部署者余额只减少一次

#### Scenario: 扣款失败不影响服务

- **WHEN** 扣款调用失败
- **THEN** 账单行保持 pending，agent 继续正常服务

### Requirement: Storage SKU includes hosted workspace disks

存储 SKU SHALL 将 `storage_daily` 中**agent 行与 workspace 行（`target="workspace:<id>"`）一并汇总**计入部署者存储 GB·月用量；计算公式与单价 SHALL 不变（`gb_days / days_in_month × storage_rate`），MUST NOT 为工作区盘引入新的 SKU 或新单价。工作区盘的用量 SHALL 归属其所在机器的部署者（见 residency-metering）。

#### Scenario: 工作区盘并入存储行

- **WHEN** 某部署者当月 agent 数据共 2GB、其托管工作区盘 5GB
- **THEN** 存储 GB·月一行按 7GB 的用量计算，金额由既有存储单价给出（不新增第三行）

#### Scenario: 既有账本数值不变

- **WHEN** 一个没有托管工作区盘的部署者读取本期账单
- **THEN** 其存储 GB·月金额与该能力引入前逐值一致
