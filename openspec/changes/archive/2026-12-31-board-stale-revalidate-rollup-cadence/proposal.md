---
lane: fix
---

# Change: board-stale-revalidate-rollup-cadence

## Why

`sha-2b68b9c` 上线后实测（新 pod `fleet-observer-55d657cb86-cwj42`）：board 短 TTL + single-flight 生效（5 次并发轮询共用一份 200/268683 快照），但仍有 >3s 阻塞（`/healthz event_loop.max_ms=4857`），`slow request GET /api/fleet/v1/board` 仍 4.8–9.0s。逐项在 pod 内计时得到两个残余源头：

- **板读计算本身 ~4–5s 且请求线程等它**：~20 条同步 pg-sync 语句串起来：`mission_spend 24h` 1101ms、`settlement_pending 24h` 744ms、`runner_stats 30m` 555ms、`runtimeWorkloadList` 441ms、`runnerLastSeen` 328ms、其余 5–139ms 不等；且尾段（`runnerLiveness`/`collectorLiveness`/`leaseSnapshot`/`ingestLag`/`managedInfra.summary`/`workloadPlane.snapshot`）在 return 字面量里连续同步求值，中间没有让出。TTL 2000ms 下，面板持续轮询意味着几乎每次读完马上再算一遍。
- **维护巡检 rollup fast path 每 60s 重算 3 个小时桶**：单桶（`SELECT events window` 839–1139ms + upsert）约 1–1.5s，`rollup_ms 2340–3744`；每桶内部仍是单段同步调用，是 `event_loop.max_ms` 4–5s 的主要贡献之一。

## What Changes

- `services/fleet-observer/observer.js`：
  - `GET /api/fleet/v1/board` 改为 **stale-while-revalidate**：有快照时超过 TTL 立即返回旧快照，同时在后台触发一次刷新（`startBoardCompute()` 保持 single-flight）；仅首次无快照的请求 await 计算。刷新失败且有旧快照时保留旧快照并打 `board refresh failed` 日志，不再 500。
  - `computeBoard()` 尾段 6 个 helper 改为逐项求值并在每项之后 `await yieldToEventLoop()`（`runner_liveness` / `collector_liveness` / `leases` / `ingest_lag` / `managed_infra` / `workloads`）。
  - `rollupPass()` fast path：每个 pass 必算当前（未完成）小时；尾部 2 小时补漏窗口改由选项 `rollupFullEveryMs`（env `WANXING_ROLLUP_FULL_EVERY_MS`，默认 300000=5 分钟）节流，返回体新增 `full` 布尔值。catch-up 完成后置 `lastFullRollupAt=t`。24h 计数器仍从持久化 rollup 读出，旧桶迟到数据最多晚 5 分钟被修正。
- `scripts/test-fleet-observer.mjs`：
  - 「short-TTL cache」用例改为断言 SWR 语义（超 TTL 先拿到旧快照 → 后台刷新后被替换）。
  - 新增「rollup fast path: current hour every pass, trailing 2h repair once per full interval」。
  - 新增「board: compute yields between projection stages (event loop stays answerable)」。

## 判据口径（2026-12-31 本地实测）

- `node --test --test-concurrency=1 scripts/test-fleet-observer.mjs` → 42/42 pass
- 回归：board-contract-shape 1 / deploy-probes 12 / stats-pg-degrade 6 / stats-plane 23 / capacity-readers 6 / capacity-columns 5 / fleet-health-board 7，0 fail
- 部署后：`WANXING_BOARD_CACHE_MS` 提到 15000（SWR 语义下请求零等待），观察 `slow request GET /api/fleet/v1/board` 降到只反映首次计算、`event_loop.max_ms` 收敛到单条语句量级（<~1.2s）、`maintenance rollup_ms` 从 ~3s 降到当前小时一桶、pod 无重启

## 已知遗留

- board 投影仍是 ~20 条同步 pg-sync 语句串行（合计 ~4–5s 仅发生在后台刷新，不再阻塞请求）；后续可把 24h kind 窗口合并/下沉 rollup 表，把刷新耗时也压下来。

## 上线复核（2026-12-31）

- 镜像 `sha-fb92a1b`（images run 52869868906 绿，tests 52869138824 绿）经 cheap9 中继 08:30:33 同步 ccr，infra `fdd831e6`（`WANXING_BOARD_CACHE_MS=15000`、`WANXING_ROLLUP_FULL_EVERY_MS=300000`），ArgoCD 滚到 pod `fleet-observer-5c8d5cbfd5-zkvzc` 1/1 Running 0 重启。
- 实测：5 次并发 board 共用一份快照（一个 gen，~6.7s）；+16s 超 TTL 请求 154ms 立即返回旧快照并触发后台刷新；+8s 后拿到新 gen（16ms）。维护巡检 `rollup_ms` 2340–3744ms → 515–981ms（只算当前小时），`stats_ms` 1424ms → 79–111ms。
- 遗留：启动首轮 `event_loop.max_ms` 仍 4794ms（完整 3 桶窗口），由下一 change `rollup-batched-upsert` 处理。
