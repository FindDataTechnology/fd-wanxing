# Design: meter-hosted-workspace-disk

## Context

动机见 `proposal.md`。地基（已存在，不重复造）：
- 萬星 `residency-metering`：runner **每日**测每个 agent 数据根字节 → `storage_sample{agent,bytes}` → observer 落 `storage_daily(agent,day,bytes)`，两类聚合长存。
- 萬星 `deployer-resource-bill`：从聚合按 SKU 算部署者月账单，存储 SKU = `gb_days/days_in_month × storage_rate`，单价 env 可配（`WANXING_PRICE_STORAGE_GB_MONTH`），扣款默认关闭。
- `shared-agent-workspace`：工作区盘地址（`workspace:<id>` ↔ `fd-workspace-service` 工作区）。
- **永忆定位：永久免费、无计量面、无付费墙**（README 原话）——故计费绝不进永忆。

## Goals / Non-Goals

**Goals**
- 托管工作区盘占用真实存储 → 由部署者按既有存储 SKU 付费，**零新维度、零新系统**。
- 既有 agent 存储账本数值逐值不变（workspace 只是新增目标）。

**Non-Goals**
- 不为工作区盘设独立计费项（不按认领次数/活跃成员——已决策：并入存储 GB·月）。
- 不计量 BYO 用户自持盘。
- 不改永忆、不改内存/回合/分成计费。

## Decisions

### D1. 工作区盘 = 又一个 storage 数据根，`target="workspace:<id>`

`storage_sample` 增加 `target` 字段；agent 数据根保持 `target=agent`（缺省，向后兼容），工作区盘用 `target="workspace:<id>"`。`storage_daily` 以 target 为维度增量存行。理由：存储维度天然与"谁的字节多"成正比，工作区盘就是一个数据根；不引入第二个计费概念。

### D2. 采集点 = runner 既有存储循环，多一个来源

runner 的日频存储测量循环除遍历 agent 数据根外，遍历每个**托管**工作区盘 root 测字节。判据"是否托管 = 盘地址是否平台/部署者机器"（`address.kind`）：LOCAL 在用户自己机器 → 不计；REMOTE(部署者机器)/PLATFORM(平台卷) → 计。理由：BYO 盘是用户自己的资源。

### D3. 归属 = 部署者，与内存同源

一条 `storage_sample` 的归属由盘所在机器的部署者决定——与内存计量同一归属规则（`ownerEmail`/deployer），不因工作区被多成员共享而拆账或重复。理由：盘是部署者提供的资源，一个盘一笔账。

### D4. 账单读取面并入存储行，不新增 SKU

`deployer-resource-bill` 的存储 SKU 汇总 agent 行 + workspace 行；公式、单价、扣款闸全不变。无 workspace 行时数值与现状逐值一致。

## Risks / Trade-offs

- **重复计账（agent 私有 data 与工作区盘重叠）** → 两者是**不同目录**：agent 私有 home 是单 agent 私有，工作区盘是多 agent 共享；分别测各自 root，不会重复（若未来某 agent cwd 指向共享盘，其私有 data 仍在 home，互不相交）。
- **测量工作区盘需可达** → 盘在部署者机器时，runner 就在该机器，本地 `du` 可得；盘在平台卷时，平台的采集器测。不可达则跳过当日样本（不以 0 覆盖）。
- **归属错配** → D3 用盘所在机器的部署者，与既有归属一致，不新引入归属逻辑。
- **破坏既有账本** → 红证：无 workspace 行时存储 GB·月逐值不变。

## Migration Plan

1. `residency-metering`：`storage_sample` 加 `target`（缺省 agent 兼容）+ runner 日测循环遍历托管工作区盘。
2. observer 聚合：`storage_daily` 以 target 维度存（既有 agent 行不动）。
3. `deployer-resource-bill`：存储 SKU 汇总 agent + workspace 行。
回滚：不产生 workspace 样本即账本与现状一致（feature 关闭无副作用）。

## Open Questions

- 平台卷工作区盘的字节测量由平台的哪个采集器负责（runner 在部署者机器，够不到平台卷）？——若盘在平台卷，需平台侧采集器测；实现前定采集器归属（不影响本契约的"计量 + 归属"行为）。