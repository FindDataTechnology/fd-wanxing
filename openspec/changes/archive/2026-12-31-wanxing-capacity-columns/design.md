# Design

## Context

- 列已存在：`fleet-capacity-readers` 给 `usage_rows` 加了可空的 `lease_id / attempt / credential_lane /
  queue_ms / spawn_ms / first_token_ms / tools_ms / settle_ms`；`observer.js` 的 `capacitySnapshot`
  目前只读小时 rollup + `leaseCoverage`，`queue_depth` 固定 `null` 并在 `unknowns` 点名。
- `scripts/capacity-report.mjs` 目前只读 rollup / stats / 离线快照三类输入，输出一个估算进程数，没有校准。
- 故事 `us-wxd-capacity-columns` 的验收：A1 读面给 `queue_depth`、`cold_wake_ratio` 与各延迟分段，
  未上报的段 `null` 并在 `unknowns` 点名；A2 固定样本回放，估算进程数与实测并发偏差 ≤20%，输出可复核 `unknowns`。

## Decisions

### D1 延迟分段 = 上报值的均值，未上报 = `null`（不写 0）

`stats-store.js` 新增 `capacitySegments(sinceMs)`，用 `COUNT(col)` + `AVG(col)` 对窗口内 `usage_rows`
聚合五段；`COUNT(col) = 0` → 该段 `null`。显式上报的 `0` 是测量值，均值照算（例如全 0 → 0）。
`observer.js` 的 capacity 块新增 `latency_ms: {queue_ms, spawn_ms, first_token_ms, tools_ms, settle_ms}`，
任一为 `null` 就在 `unknowns` 里点名 `latency.<段名>`。

### D2 `queue_depth` = 由 `(ts, duration_ms, queue_ms)` 重建的并发排队峰值

- 一个 `queue_ms > 0` 的回合，其排队区间 = `[ts - duration_ms - queue_ms, ts - duration_ms)`；
  `duration_ms` 缺失时终点取 `ts`（只能保守放到结束时刻）。
- 区间半开：同一时刻先收结束（-1）再开开始（+1），相邻不算重叠。扫描线取峰值即 `queue_depth`。
- 窗口内无人上报 `queue_ms`（`queue_ms IS NULL` 全部）→ `null` 并在 `unknowns` 点名；
  上报了但全部 `0` → `0`（实测无人排队，是读数而不是未知）。
- 不是 runner 内部瞬时队列长度（那在 `/metrics` 的 `wanxing_queue_depth` 里按 cell_stats 快照给）；
  这里的口径写进 docs，避免把「窗口峰值重建」读成瞬时值。

### D3 容量报告新增 `--replay <sample.json>` 与 `calibration`

- 固定样本是一份 `capacity-replay-sample/1` JSON：`anchor_ts`、`turns[]`（`ts / duration_ms /
  harness / outcome / lease_id / latency{queue_ms,spawn_ms,first_token_ms,tools_ms}`）。
- 回放从样本重算一切（不读库）：`turns / qps / avg_turn_ms / cold_wake_ratio（spawn_ms）/ lease_coverage /
  latency_ms / queue_depth / by_harness`。
- **实测并发** `measured_concurrency` = 样本内 `[ts - duration_ms, ts)` 区间重叠峰值（replay 自算，不手填）。
- `measured_processes = ceil(measured_concurrency / sessions_per_process)`；
  `deviation = |processes_needed - measured_processes| / measured_processes`；容差 `0.2`（20%）。
- 报告字段：`calibration {sample, measured_concurrency, measured_processes, estimated_processes,
  deviation, tolerance, within_tolerance}`；`deviation > 0.2` → `warnings.calibration_out_of_tolerance=true`，
  退出码 `1`（与已有超阈值同义）。`unknowns` 列出缺失段（样本里是 `latency.settle_ms`）。
- 时间锚点：`CAPACITY_NOW_MS` 优先；否则 replay 用样本 `anchor_ts`（确定性输出）。

### D4 `--stats-db` 也读出真实字段

旧的 `fromStats` 只给 turns/avg/lease；现在若表里有 `queue_ms` / `spawn_ms` 列，就按 D1/D2 同样口径
算 `latency_ms`、`queue_depth`、`cold_wake_ratio`（缺列 = unknown，不报错）。

### D5 契约与文档

`contracts/wanxing-public-api.v1.json` 的 `fleetBoardResponse.capacity` 增加 `latency_ms`（五段，均可空）
声明并把 `queue_depth` 的描述改为新口径；`docs/fleet-capacity-readers.md` §3/§4 同步。

## Risks / Trade-offs

- [重建的 queue_depth 只覆盖有 duration 的回合] → 没有 `duration_ms` 的回归用 `[ts - queue_ms, ts)` 兜底，宁粗勿假。
- [固定样本是合成数据] → 明示 `capacity-replay-sample/1` 为口径校准样本，不代表生产分布；报告里带 `sample` 与 `unknowns`。
- [分段均值掩盖长尾] → 本 change 只做均值（读面）；p50/p95 仍由按 harness 的 rollup 提供。

## Migration Plan

无表结构变更；读面只增键。回滚：删除 `capacitySegments` 调用与新字段即可回到 `queue_depth: null` 的旧行为。

## Open Questions

- runner 侧若后续上报瞬时队列长度，可另开 change 把它作为 `queue_depth_instant` 加入，不改本 change 的窗口峰值口径。
