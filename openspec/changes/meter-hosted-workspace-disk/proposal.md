# Proposal: meter-hosted-workspace-disk

## Why

`shared-agent-workspace` 让多个 agent 共享一个工作区盘。当该盘承载在**部署者的机器或平台卷**上时，它占用真实存储，应由部署者付费——与 agent 内存/存储同归属。萬星已有完整的云式计费（`residency-metering` 的 `storage_sample` → `storage_daily`；`deployer-resource-bill` 的"存储 GB·月"SKU + 默认关闭的扣款闸），**存储维度天然适用**：共享工作区盘只是"又一个要计存储的数据根"。

本变更把"托管工作区盘"作为一个 storage 数据根纳入既有 `storage_sample` 通道，**不发明新计费维度、不新建服务、不碰永忆**（永忆定位"永久免费、无计量面"，不该背账单）。

## What Changes

- runner 的 `storage_sample` 采集扩展：除每个 agent 的私有数据根外，SHALL 对每个**托管共享工作区盘**按**同一日频**测字节数，以 `{target: "workspace:<id>", bytes}` 上报（既有 agent 样本形状不变）。
- observer 将 `workspace:<id>` 样本落为 `storage_daily(target="workspace:<id>", day, bytes)`，与 agent 存储同表、同 SKU（"存储 GB·月"）。
- 归属：托管盘的存储 SHALL 计入**部署者**账单，与内存同归属；**BYO 用户自持盘不计**（用户自己的资源）。
- 扣款沿用既有默认关闭的闸——本变更不新增扣款逻辑。

## Capabilities

### Modified Capabilities
- `residency-metering`: `storage_sample` 的采集对象从"每个 agent 数据根"扩展为"每个 agent 数据根 **+ 每个托管共享工作区盘**"，样本以 `target` 区分；聚合与账单读取面形状对既有 agent 样本保持不变（workspace 行是增量）。
- `deployer-resource-bill`: "存储 GB·月" SKU 的计费对象包含托管工作区盘（按部署者归属）；不新增 SKU。

### New Capabilities
- 无。

## Impact

- **改**：runner 的存储采集循环（多一个数据根来源）；observer 聚合的 `target` 维度。
- **不改**：永忆（无计量面，不碰）；BYO 用户盘（不计量）；既有 agent 存储行的形状（增量目标）。
- **上游**：`shared-agent-workspace` 的盘地址（`workspace:<id>` 对应 `fd-workspace-service` 的工作区标识）。
- **不影响**：内存计量、回合计费、分成。