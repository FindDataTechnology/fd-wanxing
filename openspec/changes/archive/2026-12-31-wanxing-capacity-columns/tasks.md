# Tasks

> 勾选证据格式：`path:line` + 实际命令 + 实际输出摘要。全部命令在本仓根目录执行。

## 1. 容量读面：延迟分段与真实 queue_depth

- [x] 1.1 `stats-store.js` 新增 `capacitySegments(sinceMs)`：对窗口内 `usage_rows` 五段时延取上报值均值（四舍五入到 ms，未上报 `null`），并用 `(ts, duration_ms, queue_ms)` 扫描线重建峰值队列深度；SQLite 与 PG 包装都透传。
  - 证据：`services/fleet-observer/stats-store.js:415`（`capacitySegments`）；`:553`（SQLite 返回对象）；`:884`（PG 包装 `read("capacitySegments")`）。
  - 命令：`node --test scripts/test-capacity-columns.mjs`
  - 输出：`✔ A1: capacity read face gives queue_depth, cold_wake_ratio and all five latency segments`；`latency_ms={queue_ms:1075,spawn_ms:308,first_token_ms:90,tools_ms:9,settle_ms:5}`、`queue_depth=2`。

- [x] 1.2 `observer.js` 的 `capacitySnapshot` 输出 `latency_ms` 五段与 `queue_depth`；未上报段 → `null` 并在 `unknowns` 点名 `latency.<段名>`；无 queue_ms 上报 → `queue_depth:null` + 点名 `queue_depth`。
  - 证据：`services/fleet-observer/observer.js:1001-1006`（调用与组装）；`:1022-1023`（unknowns）；`:1039-1040`（返回键）。
  - 命令：`node --test --test-name-pattern "A1" scripts/test-capacity-columns.mjs`
  - 输出：3 个 A1 用例全 `✔`（含「unreported segments are null and named in unknowns」「no queue/latency data at all → nulls named」）。

- [x] 1.3 公共契约与文档：`fleetBoardResponse.capacity` 声明 `latency_ms`（五段可空）与 `queue_depth` 新口径；`docs/fleet-capacity-readers.md` §3/§4 同步。
  - 证据：`contracts/wanxing-public-api.v1.json`（`capacity.required` 增 `latency_ms`；`latency_ms` 属性块；`queue_depth.description`）；`docs/fleet-capacity-readers.md` §3。
  - 命令：`node --test scripts/test-public-contract.mjs scripts/test-board-contract-shape.mjs`
  - 输出：16 tests / 16 pass（`board conforms` 与 `coverage` 均绿）。

## 2. 容量报告：固定样本回放校准

- [x] 2.1 `capacity-report.mjs` 新增 `--replay <sample.json>`：`fromReplay` 从固定样本重算 turns/avg/cold/lease/latency_ms/queue_depth/by_harness 与实测并发（`[ts - duration_ms, ts)` 区间重叠峰值）。
  - 证据：`scripts/capacity-report.mjs:77`（`peakOverlap`）；`:104`（`fromReplay`）；`:175-176`（`queue_depth` / `measured_concurrency`）。
  - 命令：`node scripts/capacity-report.mjs --replay scripts/fixtures/capacity-replay-sample.json --window 30m --json-only --out-dir /tmp/cap-replay-out`
  - 输出：`turns=119, qps=0.0661, avg_turn_ms=90084, processes_needed=2, measured_concurrency=7, queue_depth=2, cold_wake_ratio=0.0756`。

- [x] 2.2 校准块与退出码：`calibration.measured_processes/estimated_processes/deviation/tolerance/within_tolerance`；偏差 >20% → `warnings.calibration_out_of_tolerance=true` 且退出码 1；`unknowns` 列出 `latency.settle_ms`。
  - 证据：`scripts/capacity-report.mjs:357-378`（calibration 计算）；`:389`（退出码）；`:385`（延迟段 unknown）；`:455-457`（Markdown 行）。
  - 命令：`node --test --test-name-pattern "A2" scripts/test-capacity-columns.mjs`
  - 输出：`✔ A2: fixed sample replay …`（`deviation=0 ≤ 0.2`、`unknowns=["latency.settle_ms"]`）；`✔ A2: replay whose estimate drifts >20% …`（`measured_concurrency=12 → 3 processes` vs `estimated=1`、`status=1`）。

- [x] 2.3 固定样本 fixture：`scripts/fixtures/capacity-replay-sample.json`（120 回合、每 15s 起、80s/100s 交替；30m 窗口内 119 回合，1 个窗口外作边界；`settle_ms` 有意缺省；3 连排队每 20 回合一组）。
  - 证据：`scripts/fixtures/capacity-replay-sample.json`（`schema: capacity-replay-sample/1`、`anchor_ts: 1797726685000`、`window_ms: 1800000`、`turns[119]`）。
  - 命令：同上 `--replay`。
  - 输出：`unknowns: ["latency.settle_ms"]`、`calibration: {measured_concurrency:7, measured_processes:2, estimated_processes:2, deviation:0, tolerance:0.2, within_tolerance:true}`、`exit_code: 0`。

- [x] 2.4 `--stats-db` 路径也读出新列：表里有 `queue_ms`/`spawn_ms` 列时计算 `latency_ms` / `queue_depth` / `cold_wake_ratio`；缺列保持 unknown 不报错。
  - 证据：`scripts/capacity-report.mjs:228-274`（`fromStats` 扩展段落）。
  - 命令：`node --test scripts/test-fleet-capacity-readers.mjs`
  - 输出：6 tests / 6 pass（旧 `--db` 退出码与 stats 面用例不回归）。

## 3. 验收与回归

- [x] 3.1 A1（读面）：一批带延迟分段的回合事件 → `queue_depth`、`cold_wake_ratio` 与五段 `latency_ms` 有值；未上报段 `null` 且点名。
  - 证据：`scripts/test-capacity-columns.mjs:66`、`:108`、`:132`。
  - 命令：`node --test scripts/test-capacity-columns.mjs`
  - 输出：5 tests / 5 pass。

- [x] 3.2 A2（报告）：固定样本回放 → 估算进程数与实测并发偏差 ≤20%，输出可复核 `unknowns`；越界 → exit 1。
  - 证据：`scripts/test-capacity-columns.mjs:155`、`:187`。
  - 命令：同上。
  - 输出：`✔` ×2；`corpus` 无外部依赖。

- [x] 3.3 全量回归：`NODE_ENV=test node --test --test-concurrency=1 scripts/test-*.mjs` 全绿；`openspec validate --strict` 通过并已归档。
  - 命令：`NODE_ENV=test node --test --test-concurrency=1 scripts/test-*.mjs`
  - 输出：`tests 701 / pass 687 / fail 0 / skipped 14`（跳过项为需外部 PG 的用例，环境未提供）。
  - 补充：`services/wanxing-facade/ops-overview.js:229-232` 的 unknowns 截断上限 12→16（闭集 13 个名字），避免新增的 `latency.<段名>` 被截掉。
