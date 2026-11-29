# Design

## Context

调用者侧资源计费已上线（token + CPU 秒）。剩余的是部署者长期承担的资源：
常驻内存与存储。运行时现状：`agent-runner` 持有 `this.children`（childKey→AgentChild），
已有 `#footprintMb()` 逐子进程 RSS 采样用于温区预算；pod 适配器下一个 child 可承载
多个成员 agent。observer 有逐回合 `usage_rows` 与日 rollup，事件 kind 是白名单且
「先登记后发送」。

## Goals / Non-Goals

**Goals**
- 让部署者看到并按「内存 GB·小时 + 存储 GB·月」付费，口径可对账。
- 计费真源是 **agent×小时聚合**，数据量不随回合数增长。
- 默认可见不可扣，先把账算对再动余额。

**Non-Goals**
- 不做 GPU、网络、冷启一次性计费。
- 不解决千万级采集的最终实现——本 change 给出 schema 与演进点，采集实现随规模替换。

## Decisions

### D1 两个 SKU、两个单位

- 内存：`mem_mb_ms` → GB·小时（`/1024/3600`），价 `WANXING_PRICE_MEM_GB_HOUR`（默认 0.003）。
- 存储：每日 `bytes` → GB·月（按当月天数折算日均），价 `WANXING_PRICE_STORAGE_GB_MONTH`（默认 0.05）。
单位与云的 `GB-h` / `GB-month` 对齐，客户容易理解。

### D2 采集：runner 分钟采样、小时聚合、日存储

runner 每分钟遍历 `this.children`，读 RSS → `mem_mb_ms = rss_MB × window_ms`，
以 `resident_sample` 事件发送（offset 前先登记 kind）。observer 落入 raw 表（14 天），
并在读取时/定时汇总成 `residency_hourly(agent, hour, mem_mb_ms)` 长存。存储由 runner
每日对每个 agent 的数据根 `du` 一次，发 `storage_sample`，observer 落 `storage_daily`。
**计费只读聚合表**，raw 可丢。

### D3 共享 pod 的归因：按成员均分，并标 `shared`

一个 child 承载 N 个成员时，footprint 无法精确拆到成员。v1 按 N 等分，事件带
`shared:true` 与 `members:N`；账单页标注「共享承载，按成员均分（近似）」。宁可透明
地近似，也不假装精确。

### D4 规模演进点：采集下沉，schema 不动

逐子进程采样的成本随 agent 数线性增长，只适用于当前规模（数百）。到万/千万级时，
采集改为 host/cgroup 级：以租户/agent 的 CPU/内存记账（cgroup v2 memory.current /
cpu.stat）按宿主聚合后归因，仍写同一张 `residency_hourly`。spec 只约束聚合 schema 与
账单语义，不约束采集实现——这是本 change 能活到千万级的关键。

### D5 扣款默认关，账先对

`WANXING_BILL_COLLECT=0`（默认）：只计算并展示。开启后按小时（内存）/按日（存储）
从部署者 sub2api 余额扣，幂等键 `res:<deployerId>:<day>`，失败留 pending 走重试，
不触发调用者那套失败阶梯。先看一个月的账，再开扣。实现落点：facade 每小时跑一次采集器（启用时），先写 `wanxing_resource_charges` 的 pending 行再调 sub2api 扣减（幂等键 `res:<deployerId>:<day>`），pending 行下轮重试；任何扣款失败都不暂停/降级服务。

## Risks / Trade-offs

- [共享 pod 均分不准] → 事件标 `shared`，账单页明示近似；未来 pod 级 cgroup 可精化。
- [逐子进程采样随规模变贵] → D4 的演进点写进 spec；本 change 的聚合 schema 不变。
- [存储 `du` 在大目录上慢] → 每日一次、串行后台任务，带超时；不影响回合。
- [开启扣款后余额不足] → 只记 pending、不阻断服务；部署者收到明确账单状态。

## Migration Plan

1. observer 先登记 kind + 表（无发送方时为零）。
2. runner 上线采集（事件开始流入）。
3. facade 上线账单读取（可见）。
4. 观察一个月，再显式开 `WANXING_BILL_COLLECT=1`。
回滚：关采集 = 不发事件；关扣款 = env 置 0；聚合表可保留。

## Open Questions

- 存储是否按 agent 数据根全量，还是排除可重建缓存（如索引）——先全量，账单页列明细。
