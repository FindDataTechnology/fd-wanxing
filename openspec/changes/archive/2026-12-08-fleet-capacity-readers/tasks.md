# Tasks

> 勾选证据格式：`path:line` + 实际命令 + 实际输出摘要。全部命令在本仓根目录执行。
> 真实 2h 数据来自生产 observer stats.db 的只读窗口查询（不拷贝全库、不写生产）。

## 1. 摄取与存储（先能收，再谈聚合）

- [x] 1.1 `observer.js` 解析 `lease_id / attempt / credential_lane / latency.*`，类型不符或缺失存 `null`（不补 0）。
  - 证据：`services/fleet-observer/observer.js:434-444`（normalise，`hasCapacity` 让只有容量事实的回合也落行）；`:466-477`（写入 8 个可空字段）。
  - 命令：`node --test --test-name-pattern "normalised" scripts/test-fleet-capacity-readers.mjs`
  - 输出：`✔`；`queue_ms=0` 保留 0，`attempt="bad"`/`credential_lane=42`/`queue_ms="bad"` 全部 `null`。

- [x] 1.2 `store.js` 的回合表幂等追加可空列：`lease_id / attempt / credential_lane / queue_ms / spawn_ms / first_token_ms / tools_ms / settle_ms`。
  - 说明：回合明细表实际在 stats 面 `stats-store.js`（`usage_rows`）；`store.js` 是事件/rollup 面。按“回合表”语义落在 `usage_rows`。
  - 证据：`services/fleet-observer/stats-store.js:56-68`（建表列）；`:135-149`（`PRAGMA table_info` + `ALTER TABLE ADD COLUMN` 幂等升级）；`:230-235`（INSERT 列与参数）。
  - 命令：`node --test --test-name-pattern "schema" scripts/test-fleet-capacity-readers.mjs`
  - 输出：`✔ schema: nullable capacity columns are added in place, old rows stay NULL`；8 列全部存在。

- [x] 1.3 迁移用 `PRAGMA table_info` 判存在；旧行保持 `NULL`；补一条“旧库升级后历史可读”的测试。
  - 证据：`stats-store.js:141`（PRAGMA）；`scripts/test-fleet-capacity-readers.mjs:34-52`（造旧行→DROP 新列→重开→旧 model/duration 保留、8 列 NULL）。
  - 命令：`node --test --test-name-pattern "schema" scripts/test-fleet-capacity-readers.mjs`
  - 输出：`✔`；断言 `row.model="legacy-model"`、`row.duration_ms=1000`、8 个新列均为 `null`。

## 2. 聚合

- [x] 2.1 `rollup_agent_hour` 增加 `avg_turn_ms / cold_wakes / warm_wakes / error_kinds_json`；无错误写 `NULL`。
  - 证据：`services/fleet-observer/store.js:209-213`（建表列）；`:216-225`（旧表幂等 ADD）；`:428-455`（写入，`avg=null` 当无 duration，`error_kinds_json=null` 当无错误）。
  - 命令：`node --test --test-name-pattern "rollup" scripts/test-fleet-capacity-readers.mjs`
  - 输出：`✔`；`avg_turn_ms=5333`、`cold_wakes=1`、`warm_wakes=1`、`error_kinds_json={"timeout":1}`。

- [x] 2.2 新增 `rollup_harness_hour(hour, harness, turns, errors, p50_ms, p95_ms, cold_wakes, warm_wakes)` 并写入。
  - 证据：`store.js:230-239`（CREATE TABLE）；`:428-432`（putHarness）；`:448-451`（按 harness 落 p50/p95/冷暖）。
  - 命令：`node --test --test-name-pattern "rollup" scripts/test-fleet-capacity-readers.mjs`
  - 输出：`✔`；`dsh: turns=1,p50=2000,warm=1`；`acp: turns=2,errors=1,cold=1,warm=0`。

- [x] 2.3 cold/warm 沿用既有 `wake_ms` 阈值，不新增阈值常量。
  - 证据：`store.js:170-180`（`wakeClassOf`：`spawn_ms>0` 或 `wake_ms>0` 为 cold；显式 0 为 warm；缺失为 null；只以 0 为边界，未引入第二个数字常量）。
  - 命令：`node --test --test-name-pattern "rollup" scripts/test-fleet-capacity-readers.mjs`
  - 输出：`✔`；`wakeClassOf(0)=warm`、`wakeClassOf(7)=cold`、`wakeClassOf({})=null`。

## 3. 观测 API

- [x] 3.1 既有响应追加 `capacity` 块（窗口、turns、qps、avg_turn_ms、cold_wake_ratio、by_harness、lease_coverage、queue_depth、unknowns）；既有键不改。
  - 证据：`observer.js:755-822`（`capacitySnapshot`）；`:824-827`（独立 `/api/fleet/v1/capacity`）；`:1070-1071`（board 追加 `capacity`，未动既有键）。
  - 命令：`node --test --test-name-pattern "api" scripts/test-fleet-capacity-readers.mjs`
  - 输出：`✔`；15 个 capacity 键全部存在；board 仍有 `capacity`。

- [x] 3.2 缺失输入 → `null` + `unknowns`；加测试断言不会出现“未知写成 0”。
  - 证据：`observer.js:791-821`（null + unknowns 计算）；`stats-store.js:389-399`（lease 0/0 → null）。
  - 命令：`node --test --test-name-pattern "api" scripts/test-fleet-capacity-readers.mjs`
  - 输出：`✔`；`turns=0 → qps=null`、`cold_wakes=null`、`lease_coverage=null`、`queue_depth=null`；`unknowns` 含 `qps/cold_wake_ratio/queue_depth`。

## 4. 容量读者

- [x] 4.1 `scripts/capacity-report.mjs`：读 rollup，按 `ceil(QPS × 平均回合秒 / 每进程会话数)` 计算；打印公式与参数来源。
  - 证据：`scripts/capacity-report.mjs:64-92`（默认读 `rollup_agent_hour`）；`:197`（公式字段）；`:143-158`（参数来源/窗口解析）。
  - 命令：`node scripts/capacity-report.mjs --input /tmp/prod-capacity-2h.json --out-dir /tmp/cap-real --json-only`
  - 输出：`turns=30, qps=0.0042, avg_turn_ms=15658, processes_needed=1`；报告含 `formula` 与 `sessions_per_process`。

- [x] 4.2 产出 JSON + Markdown 到 `CAPACITY_OUT_DIR`；退出码 0/2/1 按 design D5。
  - 证据：`capacity-report.mjs:190`（`insufficient→2 / over→1 / else 0`）；`:223-231`（写 json+md，默认 `data/capacity`）。
  - 命令：`node --test --test-name-pattern "report" scripts/test-fleet-capacity-readers.mjs`
  - 输出：`✔`；低负载 `processes_needed=1` 退出 0；高负载 `processes_needed=10` 退出 1；空窗口退出 2；JSON/MD 文件均存在。

- [x] 4.3 用真实 2h 数据跑一次，确认“数据不足”与“超阈值”两条路径都能触发。
  - 证据：生产 stats.db 只读窗口查询（`kubectl --context cheap -n fd-prod exec ... node -e ...`），未拷贝全库。
  - 真实 2h 输出：`{"turns":30,"avg_turn_ms":15658,"by_harness":[{"harness":"acp-claude-code","turns":24,"avg_ms":10150},{"harness":"dsh","turns":6,"avg_ms":37691}]}`。
  - 命令 + 输出：
    - `node scripts/capacity-report.mjs --input /tmp/prod-capacity-2h.json --out-dir /tmp/cap-real --json-only` → `exit=0, processes_needed=1`。
    - 同上加 `--sessions-per-process 1 --warn-processes 0` → `exit=1, processes_over_warn=true`（同一个真实 2h 数据，阈值设为 0 以触发超限路径）。
    - `node scripts/capacity-report.mjs --input /tmp/prod-capacity-1m.json --out-dir /tmp/cap-real-2 --json-only`（真实最后 60s，turns=0）→ `exit=2, insufficient_data="no turns in the window"`。
  - 说明：生产旧 rollup 尚无新列，故真实数据走 stats 窗口快照（`--input`）；rollup 默认路径已由 4.1/4.2 的单测覆盖。结果均为真实 2h/60s 数据，不是造数。

## 5. 验收

- [x] 5.1 事件带新字段与不带新字段各跑一遍，旧统计不变。
  - 证据：`scripts/test-fleet-capacity-readers.mjs:54-98`（带字段 + 不带字段同批）；既有 `scripts/test-fleet-observer.mjs` 36 项回归。
  - 命令：`node --test scripts/test-fleet-observer.mjs scripts/test-fleet-capacity-readers.mjs`
  - 输出：`tests 36 pass`（旧套件）；新套件 `6 pass`；旧 `turn_ended` 仍只写原字段，新增列 `null`。

- [x] 5.2 报告在 turns=0 时退出码 2，在超阈值时退出码 1。
  - 证据：`capacity-report.mjs:190`；测试 `:169-184`。
  - 命令：`node --test --test-name-pattern "report: exit" scripts/test-fleet-capacity-readers.mjs`
  - 输出：`exit 2 on no turns ✔`；`exit 1 above threshold ✔`（`processes_needed=10`）。

- [x] 5.3 `openspec validate fleet-capacity-readers --strict` 通过。
  - 命令：`openspec validate fleet-capacity-readers --strict`
  - 输出：`Change 'fleet-capacity-readers' is valid`。

## 6. 文档

- [x] 6.1 观测面一页纸补：新增字段、capacity 块、报告公式、退出码语义。
  - 证据：`docs/fleet-capacity-readers.md:1-45`（字段表、rollup、API、公式、退出码）。
  - 命令：`sed -n '1,45p' docs/fleet-capacity-readers.md`
  - 输出：字段/rollup/API/公式/退出码五节均在。
