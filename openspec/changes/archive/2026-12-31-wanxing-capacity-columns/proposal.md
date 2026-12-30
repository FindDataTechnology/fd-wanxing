# Proposal

## Why

`fleet-capacity-readers`（2026-12-08）把租约与延迟分段的列落进了 `usage_rows`，容量读面有了
`cold_wake_ratio`、`lease_coverage` 与 `capacity-report.mjs`；但两处仍是「有列没读数」：

- 容量读面与报告里的 `queue_depth` 永远是 `null`（原 change 明说「无真实来源，不猜」），
  五段时延也没有出现在读面 —— 读面看不到 `latency_ms`，`unknowns` 里也点不到这些段；
- `capacity-report.mjs` 只给出一个估算进程数，没有任何实测校准：没人知道
  `ceil(QPS × avg_turn_s / sessions_per_process)` 与真实并发差多少。

本 change 补全 `wanxing-runtime-deploy` 的 `us-wxd-capacity-columns`：不新增列（列已存在），
让容量读面把既有列变成真实读数，并给容量报告加上固定样本回放校准。

## What Changes

- `services/fleet-observer/stats-store.js`：新增 `capacitySegments(sinceMs)` —— 从 `usage_rows`
  聚合五段时延（只平均上报值，四舍五入到 ms），并用 `(ts, duration_ms, queue_ms)` 重建峰值队列深度。
- `services/fleet-observer/observer.js`：`capacitySnapshot` 输出 `latency_ms`（五段）与 `queue_depth`；
  未上报的段/队列为 `null` 并在 `unknowns` 点名 `latency.<段名>` / `queue_depth`。
- `contracts/wanxing-public-api.v1.json`：`capacity` 块声明 `latency_ms`（五段可空）与 `queue_depth`。
- `scripts/capacity-report.mjs`：`--stats-db` 读出新字段；新增 `--replay <sample.json>` 回放固定样本，
  输出 `calibration`（实测并发 → 进程数 vs 估算进程数，偏差 ≤20%），超差退出码 1。
- `scripts/fixtures/capacity-replay-sample.json`：固定样本（120 回合；30m 窗口内 119 回合；`settle_ms` 有意未上报）。
- `scripts/test-capacity-columns.mjs`：覆盖两条验收场景（A1 读面 / A2 回放校准）。

## Capabilities

### Modified Capabilities

- `fleet-observability`: capacity 块新增 `latency_ms` 与真实 `queue_depth`（null + unknowns 规则），
  容量报告新增回放校准与偏差告警。

## Impact

- 代码：`services/fleet-observer/stats-store.js`、`services/fleet-observer/observer.js`、
  `scripts/capacity-report.mjs`、`scripts/fixtures/capacity-replay-sample.json`、
  `scripts/test-capacity-columns.mjs`、`contracts/wanxing-public-api.v1.json`。
- 数据：不新增列、不迁移；只读既有 `usage_rows` 可空列。
- 兼容：`capacity` 块只增键；旧数据（无 latency 列值）→ 分段 `null` + `unknowns` 点名，不写 0。
- 非目标：不接 runner 事件生产端（由执行面 lane 提供）；不改 rollup 表结构；不做放置调度。

## Assumptions / Non-Goals

- `queue_depth` 的「真实读数」= 窗口内由 `(ts, duration_ms, queue_ms)` 重建的并发排队峰值
  （回合级事件能给出的最强测量）；不是 runner 内部瞬时队列长度。
- 校准样本为固定 fixture（`capacity-replay-sample/1`），不代表生产实时分布；
  它校准的是公式与测量口径的一致性。
