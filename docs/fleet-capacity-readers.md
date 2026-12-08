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
- 块内：`window/window_seconds/generated_at/agents/turns/qps/avg_turn_ms/errors/cold_wakes/warm_wakes/cold_wake_ratio/by_harness/lease_coverage/queue_depth/unknowns`。
- `lease_coverage` 来自 stats 面；窗口内所有回合都无 lease_id → `null`（不是 0）。`queue_depth` 本 change 无真实来源，固定 `null`，并在 `unknowns` 里点名。

## 4. 容量报告 `scripts/capacity-report.mjs`

```
processes ≈ ceil( QPS × 平均回合秒 / 每进程会话数 )
```

- 默认读 `data/fleet-events.db` 的小时 rollup；`--stats-db` 读 stats 面；`--input` 读离线快照。
- 参数来源：`CAPACITY_SESSIONS_PER_PROCESS`（默认 4）、`CAPACITY_WARN_PROCESSES`（默认 8）、`CAPACITY_WARN_COLD_RATIO`（默认 0.5）；也可用同名 CLI 参数覆盖。
- 产出 JSON + Markdown 到 `CAPACITY_OUT_DIR`（默认 `<data-root>/capacity`）。
- 退出码：`0` 正常；`2` 数据不足（turns=0 / avg_turn_ms 未知 / 每进程会话数非法）；`1` 进程数或 cold 比例超阈值。`2` 优先于 `1`。
- 未知输入保持 `null` 并列入 `unknowns`，不写 0。
