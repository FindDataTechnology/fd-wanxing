# Proposal

## Why

容量现在只能看“结果”，不能看“代价”：板上有 wake p50/p95、驻留水位、退温驱逐、budget kill，rollup 有 turns/errors/minutes/usd；但**没有**队列等待、冷启动占比、按 harness 的回合时延、每次回合的租约标识，也没有一条能回答“按当前负载，单 runner 需要多少进程/会话”的读者。

这带来两个具体问题：

- “上千万 agent 是否省资源”只能靠口头估算，容量公式无法用实测校准；
- 租约（`execution-lease`，另一条 lane）落地后，事件里没有 `lease_id` 的落点，回合与执行槽无法关联，故障后也无法重建。

本 change 只改**读面**：让观测面先能接收、存储、聚合这些附加字段，并把容量报告做成一个可定时运行的读者。它不改 runner，不与租约接线抢文件。

## What Changes

- **事件摄取接受附加字段**：`lease_id`、`attempt`、`credential_lane`、`latency`（`queue / spawn / first_token / tools / settle`，毫秒）。字段缺失记 `unknown`，MUST NOT 写成 0。
- **回合记录持久化**：新增可空列，旧库原地升级；旧事件照常摄取。
- **rollup 扩容量指标**：平均回合时长、cold/warm 唤醒占比、`error_kind` 分布；新增按 harness 的 hour 聚合（turns、p50/p95、errors）。
- **观测 API / 板新增 capacity 块**：队列深度、冷启占比、按 harness 时延、租约覆盖率；未知显式 `unknown`。
- **定时读者**：`scripts/capacity-report.mjs` 从 rollup 计算 `进程数 ≈ ceil(QPS × 平均回合时长 / 每进程会话数)`，产出 JSON + Markdown 报告与阈值告警；退出码 0=正常、2=数据不足、1=失败。

## Capabilities

### Modified Capabilities

- `fleet-observability`: 事件摄取字段、回合记录、hour×agent / hour×harness rollup、观测 API 的容量块，以及容量报告读者的行为与退出码。

（不新增独立能力；容量读面是既有观测能力的增量。）

## Impact

- **代码**：`services/fleet-observer/` 的摄取解析、`store.js` 的表结构与写入、rollup、观测 API；新增 `scripts/capacity-report.mjs` 与测试。
- **数据**：`rollup_agent_hour` 加可空列；新增 `rollup_harness_hour`；旧库用 `ALTER TABLE` 原地升级，旧事件 payload 不变。
- **兼容**：所有新字段可空；缺字段 = `unknown`；旧事件、旧查询不受影响。
- **非目标**：不做放置调度；不做租约强制；不新增事件来源；不改 `agent-runner`（租约接线在另一 lane）。

## Assumptions / Non-Goals

- 前提：`turn_ended` 事件已经带 `harness / duration_ms / error_kind / usage`；本 change 只加可选字段，不要求 runner 立即提供。
- 验证前提：容量报告必须给出公式、参数来源与“数据不足”状态；不以“报告生成了”代替“数字可信”。
