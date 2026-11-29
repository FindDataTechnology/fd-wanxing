# Proposal

## Why

调用者侧已经按资源计费（token + CPU 秒），但云账单的另一半还缺：**agent 闲着挂着时
占用的内存与存储**。这类资源是部署者长期承担的固定成本，也是「上万到上千万 agent
长期运行」的主要成本项。不测它，云式计费只算了一半；测错了（逐进程采样当计费真源），
规模一大就会拖垮运行时。

## What Changes

- **常驻内存计量**：runner 按分钟汇总每个 agent（或 pod）的常驻 RSS，投递
  `resident_sample` 事件；observer 落 raw（14 天）+ `residency_hourly`（长存），
  提供按 agent×小时的聚合读取面。
- **存储计量**：runner 每日测每个 agent 数据目录大小，投递 `storage_sample`；
  observer 落日聚合。
- **部署者资源账单**：facade 读取聚合面，按 SKU（内存 GB·小时、存储 GB·月）计算
  月度估算，部署者控制台可见；扣款由 `WANXING_BILL_COLLECT` 控制，默认 **关**
  （先可见、后扣款）。
- **规模纪律**：计费真源是「agent×小时聚合」，不是逐事件/逐进程采样；采集实现随规模
  从 runner 逐子进程采样演进到 cgroup/host 级归因，**聚合 schema 不变**。
- **Non-goals**：不做 GPU/网络/冷启一次性计费；不做跨租户分摊算法（共享 pod 先按
  成员均分，记为已知近似）；不自动扣款（默认关，显式开启才动余额）。

## Capabilities

### New Capabilities
- `residency-metering`: 常驻内存与存储的采集、事件契约、小时/日聚合与读取面。
- `deployer-resource-bill`: 部署者按 SKU 的资源账单计算、可见性与（可选）扣款闸。

### Modified Capabilities

## Impact

- paas `agent-runner`：新增分钟采样器与日存储采样器，新增两个事件 kind（先于发送方登记）。
- fd-wanxing `fleet-observer`：ingest 白名单、raw 表、`residency_hourly`/`storage_daily` 聚合、读取 API。
- fd-wanxing `wanxing-facade`：账单计算端点 + 部署者控制台数据；扣款闸默认关。
- 数据：新增聚合表，规模按 agent×小时，不随回合数增长。
