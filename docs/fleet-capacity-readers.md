# 容量读面一页纸（fleet-capacity-readers）

## 1. 回合字段（stats.db `usage_rows`）

新增可空列，旧库启动时用 `PRAGMA table_info` 判定并 `ALTER TABLE ADD COLUMN` 原地升级：

| 列 | 含义 | 缺失/类型不符 |
|---|---|---|
| `lease_id` | 回合 lease | `NULL` |
| `attempt` | 第几次尝试（整数） | `NULL` |
| `credential_lane` | 凭据车道名 | `NULL` |
| `queue_ms` | 排队耗时 | `NULL` |
| `spawn_ms` | 进程启动耗时 | `NULL` |
| `first_token_ms` | 首 token 耗时 | `NULL` |
| `tools_ms` | 工具段耗时 | `NULL` |
| `settle_ms` | 结算段耗时 | `NULL` |

显式 `0` 保留为 0；只有“没上报”才是 `NULL`。旧行不回填，保持 `NULL`。

## 2. 聚合

`rollup_agent_hour` 追加：`avg_turn_ms`、`cold_wakes`、`warm_wakes`、`error_kinds_json`。
`rollup_harness_hour(hour, harness, turns, errors, p50_ms, p95_ms, cold_wakes, warm_wakes)` 为新增表。

cold/warm 沿用既有 `wake_ms` 语义：`spawn_ms` 或 `wake_ms` 为正即 cold，显式为 0 即 warm；没有该字段即 unknown（`NULL`，不写 0）。没有引入第二个阈值常量。

## 3. API

- `GET /api/fleet/v1/board` 追加 `capacity` 块（既有键不变）。
- `GET /api/fleet/v1/capacity` 等价独立读面。
- 块内：`window/window_seconds/generated_at/agents/turns/qps/avg_turn_ms/errors/cold_wakes/warm_wakes/cold_wake_ratio/by_harness/lease_coverage/latency_ms/queue_depth/unknowns`。
- `lease_coverage` 来自 stats 面；窗口内所有回合都无 lease_id → `null`（不是 0）。
- `latency_ms`（wanxing-capacity-columns）取 stats `usage_rows` 五段时延的窗口均值（只平均上报过的值，四舍五入到 ms）：`{queue_ms, spawn_ms, first_token_ms, tools_ms, settle_ms}`。某段无人上报 → 该段 `null` 并在 `unknowns` 点名 `latency.<段名>`；显式上报的 `0` 是测量值，保留 `0`。
- `queue_depth`（wanxing-capacity-columns）由 `usage_rows` 的 `(ts, duration_ms, queue_ms)` 重建：每个 `queue_ms > 0` 的回合占用区间 `[ts - duration_ms - queue_ms, ts - duration_ms)`（无 duration 时终点取 `ts`），取窗口内重叠峰值。窗口内无人上报 `queue_ms` → `null` 并在 `unknowns` 点名；上报了但都 `0` → `0`（实测无人排队）。

## 4. 容量报告 `scripts/capacity-report.mjs`

```
processes ≈ ceil( QPS × 平均回合秒 / 每进程会话数 )
```

- 默认读 `data/fleet-events.db` 的小时 rollup；`--stats-db` 读 stats 面（含 `latency_ms` / `queue_depth` / cold-wake 比）；`--input` 读离线快照；`--replay <sample.json>` 回放固定样本（`scripts/fixtures/capacity-replay-sample.json`）。
- 参数来源：`CAPACITY_SESSIONS_PER_PROCESS`（默认 4）、`CAPACITY_WARN_PROCESSES`（默认 8）、`CAPACITY_WARN_COLD_RATIO`（默认 0.5）；也可用同名 CLI 参数覆盖。
- 产出 JSON + Markdown 到 `CAPACITY_OUT_DIR`（默认 `<data-root>/capacity`），含 `latency_ms`、`queue_depth`、`unknowns`。
- 退出码：`0` 正常；`2` 数据不足（turns=0 / avg_turn_ms 未知 / 每进程会话数非法）；`1` 进程数、cold 比例或回放校准偏差超阈值。`2` 优先于 `1`。
- 未知输入保持 `null` 并列入 `unknowns`，不写 0。

### 回放校准（wanxing-capacity-columns）

`--replay <sample.json>` 从固定样本的回合记录直接重算一切（不读库）：

- **实测并发** `measured_concurrency`：样本内每个回合的 `[ts - duration_ms, ts)` 区间重叠峰值（replay 自算，不手填）。
- `measured_processes = ceil(measured_concurrency / sessions_per_process)`；
  `deviation = |processes_needed - measured_processes| / measured_processes`，容差 `0.2`。
- 报告输出 `calibration {sample, measured_concurrency, measured_processes, estimated_processes, deviation, tolerance, within_tolerance}`；`deviation > 0.2` 记 `warnings.calibration_out_of_tolerance=true`，退出码 `1`。
- 样本 `scripts/fixtures/capacity-replay-sample.json`：119 个在 30m 窗口内的回合（120 个里 1 个在窗口外当边界），`settle_ms` 有意未上报 → `latency.settle_ms: null` 且 `unknowns=["latency.settle_ms"]`；`queue_depth=2`、`cold_wake_ratio≈0.0756`、`measured_concurrency=7` → `estimated=measured=2`、`deviation=0`。
  - 复跑：`node scripts/capacity-report.mjs --replay scripts/fixtures/capacity-replay-sample.json --window 30m --json-only --out-dir /tmp/cap`
