# fleet-observability Specification

## Purpose

The Wanxing plane's observability data plane: lifecycle event ingestion
(runner direct-post, facade cross-process, bookkeeping synthesis), the
append-only event store with bounded raw retention, the hour×agent rollup as
the only aggregate query face, and the observation API (board + per-agent
timeline).

## Requirements

### Requirement: 生命周期事件摄取

系统 SHALL 提供 `POST /ingest` 批量摄取端点，以萬星服务凭据门禁（匿名拒绝）。重复
投递同一 (source, id) 的事件 SHALL 幂等（仅落一行）；来源时钟与摄取时钟 SHALL 分列
存储。接受的 kind 白名单 SHALL 覆盖部署/回合/结算/状态族与 **mission 生命周期族**
（`mission.submitted|planning|plan_ready|approved|scheduled|executing|reported|failed|aborted|exhausted`——add-mission-board：任务定义面的转移事件此前被整批拒收）；白名单外的 kind 仍整批拒绝。

#### Scenario: 重复投递幂等

- **WHEN** 同一批事件因重放被投递两次
- **THEN** 事件库中每个 (source, id) 恰有一行，无重复计数进入 rollup

#### Scenario: 匿名摄取被拒

- **WHEN** 无服务凭据的请求调用 /ingest
- **THEN** 响应 401 且不落任何行

#### Scenario: mission 转移事件被收下

- **WHEN** 一批携带 `mission.reported` 的事件经服务凭据投递
- **THEN** 事件落库一行，board 的 missions 段可见该 mission

### Requirement: 事件存储与保留

原始生命周期事件 SHALL append-only 存于萬星数据根的独立 SQLite 库，保留 14 天后清理；
hour×agent rollup SHALL 长存且幂等可重算。板面查询 SHALL 只走 rollup 与最近 24 小时
原始流，不走全量原始表扫描。

#### Scenario: 保留窗清理

- **WHEN** 原始事件行龄超过 14 天
- **THEN** 清理任务将其删除，rollup 行不受影响

#### Scenario: rollup 重算幂等

- **WHEN** 同一 (hour, agent) 的 rollup 被重复计算
- **THEN** 结果被覆盖而非叠加

### Requirement: 生命周期事件模型

事件 SHALL 为粗粒度生命周期迁移（deployed/undeployed/paused/resumed/woken/reaped/
budget_killed/turn_started/turn_ended/settled/admitted/refused/state_changed/
runner_stats），回合类事件 SHALL 以 trace_id 引用 turn-tracing 而不复制回合内容；
runner 来源事件 SHALL 携带 runner 身份，聚合查询 SHALL 不假设单一 runner。

#### Scenario: 回合事件引用不复制

- **WHEN** 一次回合产生 turn_started/turn_ended 事件
- **THEN** 两事件各携带该回合 trace_id，事件库中不存在回合内部（dsh 流）内容

#### Scenario: 双 runner 并存

- **WHEN** 两个 runner 各自上报其 agent 事件
- **THEN** board 聚合按 runner 分列可见，总量正确

#### Scenario: 五态迁移与水位由 runner 采样承载

- **WHEN** 一个 runner 上的 agent 状态迁移且 runner 周期采样
- **THEN** state_changed 事件记录迁移前后状态，同批 runner_stats 携带驻留水位（children/queued/budget/budget 上限），board 的五态分布与水位由此合成

### Requirement: 观测 API

系统 SHALL 提供 `GET /api/fleet/v1/board`（机群总览：五态分布与总数、驻留水位、唤醒
延迟 p50/p95、退温/驱逐、budget kill、摄取滞后、结算 pending）与
`GET /api/fleet/v1/agents/:slug/timeline`（单 agent 生命周期时间线），以服务凭据或
admin 门禁。

#### Scenario: board 指标齐备

- **WHEN** 门禁内请求 /api/fleet/v1/board
- **THEN** 响应含首版指标全集，且摄取滞后独立于来源时间戳口径

#### Scenario: 单 agent 时间线

- **WHEN** 请求某 slug 的 timeline
- **THEN** 返回按 ts 排序的生命周期事件，含台账合成类（deployed/paused 等）

### Requirement: board 携带 mission 总览段

`/api/fleet/v1/board` SHALL 增 `missions` 段：从最近 24h 的 mission.* 原始流合成，每条携带 mission id、owner、当前状态（最新转移）、状态轨迹（去重的 to 序列）、花费分钟（exhausted/终态事件的 payload 若带）；该段 SHALL 不走 hour×agent rollup（mission 事件量小，bounded 原始窗即可）。无 mission 事件时 `missions` SHALL 为空数组而非字段缺席。

#### Scenario: 一屏见任务

- **WHEN** 24h 内有 mission 走到 reported
- **THEN** board.missions 含该 mission，状态 reported、轨迹与 owner 可见

#### Scenario: 空窗不隐段

- **WHEN** 24h 内无任何 mission 事件
- **THEN** board.missions 为空数组，段仍在

### Requirement: board 携带 cell 短期执行段

The ingest SHALL accept the `cell_stats` event kind (enumerated whitelist — no wildcard), and
the board SHALL carry a `cells` object holding the freshest `cell_stats` payload per cell
identity within a 30-minute window (same shape as the runners segment), plus a `shortterm`
rollup: the number of reporting cells, summed in-flight executions (running / queued), and
summed worker-pool occupancy (busy / idle / cap). Cell identities SHALL NOT enter the
`agents_total` count or the `states` distribution — those remain resident serving-agent scopes.

#### Scenario: cell_stats 摄取并合成为 cells 段

- **WHEN** two `cell_stats` events with distinct cell identities ingest within the window
- **THEN** the board's `cells` object carries one entry per identity with the freshest payload,
  and `shortterm` sums their executions and worker occupancy

#### Scenario: 旧事件不出现，空窗口保形

- **WHEN** the window holds no `cell_stats` events
- **THEN** `cells` is an empty object and `shortterm` reports zero counts (the segment stays
  present, never absent)

#### Scenario: cell 身份不污染常驻口径

- **WHEN** `cell_stats` events ingest alongside runner agent events
- **THEN** `agents_total` and `states` count only the resident agents, exactly as before

#### Scenario: 白名单之外的 kind 仍被拒

- **WHEN** an event with an unknown kind posts to ingest
- **THEN** the batch is refused with 400, as before

### Requirement: Rollup 补算自进度驱动且覆盖整个保留窗口

hour×agent rollup 的补算 SHALL 由持久化的「上次已算进度」驱动（不再固定 48 小时上限），单次补算上限 SHALL 等于原始事件保留期（14 天）：服务恢复或重启后，凡仍在保留窗内的原始事件 MUST 全部进入 rollup，不因宕机时长产生永久统计空洞。

#### Scenario: 宕机 72 小时后恢复

- **WHEN** fleet-observer 停机 72 小时（超过旧 48h 上限）后恢复
- **THEN** 保留窗内的全部未算小时被补进 rollup，board 与 stats 面在该时段无空洞

#### Scenario: 进度持久且可重放

- **WHEN** 补算进行中进程再次被杀
- **THEN** 重启后从已持久化的进度续算，已算小时幂等覆盖不叠加

### Requirement: Each agent carries a derived health state

The observer SHALL derive, from the existing hourly rollup, a health state per agent over a bounded window and SHALL expose it as `ok`, `degraded`, `silent`, `paused`, or `failing`. The state SHALL distinguish "no turns" from "all turns failing" — a window with zero turns SHALL be reported as `silent`, never as healthy and never as failing.

`failing` SHALL require both that every turn in the window failed and that the agent's consecutive failure volume reaches an independently configured minimum; it SHALL NOT be derived from a percentage alone. `degraded` SHALL require a mix of successful and failed turns with the failure ratio at or above an independently configured threshold. An agent whose registry entry marks it paused SHALL be reported as `paused` regardless of its turn outcomes.

#### Scenario: An agent that fails every turn is failing

- **WHEN** an agent has at least one turn in the window, every turn failed, and its consecutive failure volume reaches the configured minimum
- **THEN** its health state is `failing` and the response carries how long it has been failing

#### Scenario: No traffic is silent, not healthy and not failing

- **WHEN** an agent has zero turns in the window
- **THEN** its health state is `silent`

#### Scenario: A paused agent is never reported as failing

- **WHEN** an agent's registry entry marks it paused and its recent turns all failed
- **THEN** its health state is `paused` and it is excluded from the unhealthy set

#### Scenario: A mixed agent is degraded, not failing

- **WHEN** an agent has both successful and failed turns and its failure ratio is at or above the configured threshold but not every turn failed
- **THEN** its health state is `degraded`

#### Scenario: Thresholds are independent of any polling period

- **WHEN** the failing minimum, the degraded ratio, and the window length are configured
- **THEN** each is read from its own setting and none is computed from a scheduler or poll interval

### Requirement: Health carries a failure cause, and "unknown" is distinct from "none"

A health entry SHALL carry the kind of the most recent failure, derived from existing turn event payloads where available, and SHALL answer `unknown` when a failure occurred but no classification could be derived. For an agent with no failure in the window the field SHALL be absent or null — never the string `unknown`.

#### Scenario: A cold-start failure is classified

- **WHEN** the most recent failure was a cold-start resolution failure
- **THEN** the health entry reports that cause rather than a generic error

#### Scenario: Unclassified failure is unknown, healthy is null

- **WHEN** a failing turn carried no recognisable cause
- **THEN** the entry answers `unknown`; and when the agent has no failure in the window the field is null

#### Scenario: An unreachable dependency does not fabricate a state

- **WHEN** the registry cannot be reached so the pause flag cannot be read
- **THEN** that agent's health is skipped as stale for the pass instead of being reported as healthy

### Requirement: Health transitions emit one edge event

The observer SHALL emit an `agent_unhealthy` event when an agent's health crosses into `failing`, and a paired recovery event when it leaves, at most once per transition rather than once per failing turn. The event payload SHALL carry the agent, the failing-since timestamp, the consecutive volume, the failure cause, and the window length. A repeated computation for a transition already emitted SHALL NOT emit again.

#### Scenario: Crossing into failing emits once

- **WHEN** an agent's health changes from a non-failing state to `failing`
- **THEN** exactly one `agent_unhealthy` event is emitted for that transition

#### Scenario: Continued failing does not re-emit

- **WHEN** a subsequent computation still finds the same agent failing with the same start
- **THEN** no further event is emitted

#### Scenario: Recovery is emitted in the same shape

- **WHEN** a failing agent's health returns to a non-failing state
- **THEN** one recovery event is emitted carrying the same failing-since reference so the pair can be matched

### Requirement: A silent agent declares whether it was expected to be silent

A health entry reporting `silent` (no turns in the window) SHALL additionally report the agent's
declared rhythm interval, the number of turns that interval implies for the window, and whether the
agent is stalled — stalled meaning its declared rhythm implies at least a configured minimum number
of turns while the window observed none. The state itself SHALL remain `silent`: the extra fields
annotate the observation, they do not replace it.

An agent whose entry carries no recognisable rhythm declaration SHALL report no implied turn count
and SHALL NOT be marked stalled — zero turns is that agent's normal life. A paused agent SHALL
remain `paused` and SHALL NOT be evaluated for staleness. When the rhythm declaration cannot be
read because its source is unavailable, the entry SHALL degrade to "no declared rhythm" rather than
guessing, and SHALL NOT be marked stalled.

#### Scenario: A rhythmic agent with zero turns is stalled

- **WHEN** an agent declares an hourly rhythm and its window contains zero turns while the implied count reaches the configured minimum
- **THEN** the entry stays `silent` and additionally reports the declared interval, the implied turn count, and `stalled` true

#### Scenario: A non-rhythmic agent is silent, not stalled

- **WHEN** an agent has no recognisable rhythm declaration and its window contains zero turns
- **THEN** the entry reports `silent` with no implied count and is not marked stalled

#### Scenario: Too few implied turns is not evidence

- **WHEN** an agent's declared rhythm implies fewer turns for the window than the configured minimum
- **THEN** it is not marked stalled even though it observed none

#### Scenario: A paused agent is never stalled

- **WHEN** an agent is paused and its window contains zero turns
- **THEN** the entry reports `paused` and carries no staleness verdict

#### Scenario: An unreadable declaration degrades to no declaration

- **WHEN** the rhythm declaration is unavailable or in a shape the observer cannot parse
- **THEN** the entry reports no implied count and is not marked stalled, and the rest of the health entry is unaffected

#### Scenario: An agent with turns carries no implied count

- **WHEN** an agent's window contains at least one turn
- **THEN** its entry carries no implied turn count and no staleness verdict

### Requirement: Registry paths and rollup identities are mapped by one rule

Every component of this repository that derives an agent's public identity (slug) from a registry path — the observer and the facade, including every face the facade mounts — SHALL use ONE shared derivation, and SHALL NOT maintain a second, divergent derivation inside this repository. A path that fails to map SHALL be treated as having no declaration rather than as a distinct agent. The derivation's behavior SHALL additionally be pinned by a published fixture (`contracts/agent-identity.fixture.json`) covering the boundary cases — leading slashes, upper case, underscores, runs of disallowed characters (which collapse per run, not per character), non-ASCII runs, the empty path, and an already-slugged path — so sibling repositories can assert the same behavior without sharing code.

#### Scenario: A registry path maps to the rollup identity

- **WHEN** the registry reports a deployment at a path containing upper case and underscores
- **THEN** the derived slug equals the identity the rollup uses for that agent's turns, so its declared rhythm is applied to the right entry

#### Scenario: Mapping happens in exactly one place

- **WHEN** any part of the observer needs an agent's slug from its registry path
- **THEN** it uses that single shared derivation

#### Scenario: The facade derives identity from the same function

- **WHEN** a component of the facade (public catalog, self-service deploy path, or any other face) needs an agent's slug from a registry path
- **THEN** it uses the same shared derivation as the observer, not a local re-implementation

#### Scenario: The fixture pins the boundary behavior

- **WHEN** the shared derivation's output for any fixture case differs from the published expectation
- **THEN** the test fails and names the offending input path

#### Scenario: A sibling implementation diverges

- **WHEN** a sibling repository's implementation disagrees with the published fixture
- **THEN** that repository's own fixture test fails, without either repository importing the other's code

### Requirement: 事件摄取接受附加字段且未知不补零

观测面 SHALL 接受 `turn_started` / `turn_ended` 事件中的可选字段
`lease_id`、`attempt`、`credential_lane`、`latency`（`queue_ms / spawn_ms / first_token_ms / tools_ms / settle_ms`）。
缺失或类型不符的字段 SHALL 存为 `null`，读面渲染为 `unknown`；MUST NOT 以 `0` 代替。

#### Scenario: 旧事件不受影响

- **WHEN** 一个不带任何新字段的旧 `turn_ended` 事件到达
- **THEN** 它照常被接收和聚合，新字段为 `null`，既有统计不变

#### Scenario: 坏类型不污染统计

- **WHEN** `latency.queue_ms` 是字符串 `"abc"`
- **THEN** 该字段存 `null`，读面显示 `unknown`，聚合不把它当 0

### Requirement: 回合记录保存租约标识与时延分解

回合记录 SHALL 保存 `lease_id`、`attempt`、`credential_lane` 与五段时延（队列、冷启、首 token、工具、收尾），全部可空。
旧库 SHALL 原地升级（幂等加列），既有行保持 `NULL`，MUST NOT 重写或删除既有数据。

#### Scenario: 旧库升级后旧行仍在

- **WHEN** 一个已有历史回合的库升级到新结构
- **THEN** 历史行仍可读，新列为 `NULL`，新事件可写入新列

### Requirement: 聚合提供容量指标

`hour × agent` 聚合 SHALL 增加平均回合时长、cold/warm 唤醒计数与 `error_kind` 分布；
SHALL 提供 `hour × harness` 聚合（turns、errors、p50/p95、cold/warm）。
cold/warm 判定 SHALL 沿用既有 `wake_ms` 阈值，不另造一套。
没有错误时错误分布 SHALL 为 `null`，MUST NOT 写成空对象或 0。

#### Scenario: 按 harness 回答时延

- **WHEN** 最近 2h 同时有 `acp-claude-code` 与 `dsh` 的回合
- **THEN** 观测面能分别给出两者的 turns、p50/p95 与错误数

### Requirement: 观测 API 暴露 capacity 块且诚实标注未知

观测 API SHALL 在既有响应中追加 `capacity` 对象，包含窗口、turns、qps、平均回合时长、冷启占比、
按 harness 时延、租约覆盖率、延迟分段均值（`latency_ms`）、队列深度与 `unknowns` 列表；既有键 MUST NOT 改变。
`latency_ms` SHALL 包含 `queue_ms / spawn_ms / first_token_ms / tools_ms / settle_ms` 五段
（窗口内已上报值的均值，毫秒取整；某段无人上报时该段为 `null`）。
`queue_depth` SHALL 由窗口内回合记录的 `(ts, duration_ms, queue_ms)` 重建峰值并发排队数：
`queue_ms > 0` 的回合占用 `[ts - duration_ms - queue_ms, ts - duration_ms)`，取窗口内重叠峰值；
窗口内无人上报 `queue_ms` 时为 `null`，上报了但都未排队时为 `0`。
任一输入（或某个延迟分段）缺失时对应字段 SHALL 为 `null` 并出现在 `unknowns` 中
（延迟分段以 `latency.<段名>` 点名）；MUST NOT 以 `0` 冒充未知。

#### Scenario: 带延迟分段的回合批次

- **WHEN** 窗口内有一批带 `latency` 五段与 `queue_ms` 的 `turn_ended` 回合，且有排队等待重叠
- **THEN** `capacity.queue_depth`、`capacity.cold_wake_ratio` 与 `capacity.latency_ms` 五段都有值，
  `unknowns` 不再点名它们

#### Scenario: 未上报的延迟分段

- **WHEN** 窗口内所有回合都没有上报 `tools_ms`
- **THEN** `capacity.latency_ms.tools_ms` 为 `null`，`unknowns` 含 `latency.tools_ms`，不返回 0

#### Scenario: 没有队列数据

- **WHEN** 窗口内没有任何回合上报 `queue_ms`
- **THEN** `capacity.queue_depth` 为 `null`，`unknowns` 含 `queue_depth`，不返回 0

#### Scenario: 租约尚未接线

- **WHEN** 所有回合都没有 `lease_id`
- **THEN** `capacity.lease_coverage` 为 `null`，不是 `0`

### Requirement: 容量报告可由定时器运行并按退出码判失败

系统 SHALL 提供 `scripts/capacity-report.mjs`，从 rollup 计算
`进程数 ≈ ceil(QPS × 平均回合秒 / 每进程会话数)`，产出 JSON 与 Markdown，打印公式与参数来源。
报告 SHALL 包含 `latency_ms`、`queue_depth` 与 `unknowns`（缺失的延迟分段以 `latency.<段名>` 点名）。
读者 SHALL 支持 `--replay <sample.json>`：从固定样本的回合记录重算实测并发（`[ts - duration_ms, ts)` 区间重叠峰值）
与全部字段，并输出 `calibration`（`measured_concurrency / measured_processes / estimated_processes /
deviation / tolerance / within_tolerance`）；偏差 = |估算进程数 − 实测并发所需进程数| / 实测并发所需进程数，
超过 20% SHALL 触发告警。
退出码 SHALL 为：`0` 正常、`2` 数据不足、`1` 运行失败或超阈值（含校准偏差超 20%）。
读者 SHALL 只读，MUST NOT 写事件或改 rollup。

#### Scenario: 数据不足

- **WHEN** 窗口内 turns 为 0 或平均回合时长缺失
- **THEN** 报告标注数据不足，进程退出码为 2

#### Scenario: 超过阈值

- **WHEN** 估算进程数超过 `CAPACITY_WARN_PROCESSES`
- **THEN** 报告给出告警，进程退出码为 1

#### Scenario: 固定样本回放校准

- **WHEN** 用固定样本（`scripts/fixtures/capacity-replay-sample.json`）回放运行容量报告
- **THEN** 估算进程数与实测并发所需进程数的偏差 ≤ 20%，报告输出 `calibration.within_tolerance=true`
  与可复核的 `unknowns` 清单

#### Scenario: 校准偏差超过 20%

- **WHEN** 回放样本的估算进程数与实测并发所需进程数偏差 > 20%
- **THEN** 报告 `calibration.within_tolerance=false`、`warnings.calibration_out_of_tolerance=true`，退出码为 1

### Requirement: 新字段对旧读面完全向后兼容

所有新字段 SHALL 可空；旧事件、旧查询与既有 rollup 列 MUST NOT 因本能力改变语义。
回滚代码后，新增列 SHALL 可闲置而不影响既有读面。

#### Scenario: 回滚不破坏数据

- **WHEN** 读面代码回滚到引入本能力前
- **THEN** 既有查询仍返回原结果，新增列不被读取，数据不丢失

### Requirement: 观测面与门面的 liveness/readiness 分层探针

fleet-observer 与 wanxing-facade SHALL 各暴露 `/healthz` 与 `/readyz`：`/healthz` 仅表达进程存活
MUST 恒返回 200 且 MUST NOT 因 PostgreSQL 或上游不可用而返回非 200；`/readyz` SHALL 实时探测
自身依赖（observer：`store`、`stats_store`、`registry`；facade：`store`、`sub2api`、`registry`、`packs`），
全部可用返回 200，任一不可用返回 503 并在 `reasons[]` 点名失败依赖与原因；依赖恢复后 `/readyz`
SHALL 无需重启即回到 200。

#### Scenario: 依赖不可用时 liveness 仍 200、readiness 503 带原因

- **WHEN** observer 的 store 或 registry 上游、facade 的 store 或上游、或 PostgreSQL 连接不可用（含启动时即不可用）时请求 `/healthz` 与 `/readyz`
- **THEN** `/healthz` 200；`/readyz` 503 且 `reasons` 含 `<依赖名>: <原因>`（如 `store: ... ECONNREFUSED`）

#### Scenario: 依赖恢复后 readiness 回到 200

- **WHEN** 上述依赖恢复可达
- **THEN** `/readyz` 返回 200，进程未重启

### Requirement: Prometheus 文本指标端点且不伪造无数据指标

fleet-observer 与 wanxing-facade SHALL 各暴露 `/metrics`，以合规 Prometheus 文本输出（每个 metric
一组 HELP/TYPE，标签转义，非有限值省略）。observer 指标 MUST 至少包含活动租约数
（`wanxing_active_leases`）、队列深度（`wanxing_queue_depth`）、冷启计数（`wanxing_cold_wakes_total`）
与存活/就绪 gauge；facade MUST 暴露 `wanxing_facade_up`、`wanxing_facade_ready` 与逐依赖 check gauge。
当事件库或统计库降级无真实读数时 MUST NOT 输出伪造的 0（对应序列省略）。

#### Scenario: 有租约与排队时 /metrics 含三类指标

- **WHEN** observer 正常运行且账本/rollup 有活动租约、排队深度与冷启回合
- **THEN** `/metrics` 200，文本含 `wanxing_active_leases`、`wanxing_queue_depth`、`wanxing_cold_wakes_total` 等指标且格式合规

#### Scenario: 降级时不伪造计数

- **WHEN** 事件库不可用导致队列/冷启读数缺失
- **THEN** 响应中不出现伪造的 `wanxing_cold_wakes_total` / `wanxing_queue_depth` 值

### Requirement: /metrics 抓取短 TTL 缓存与并发合并

`fleet-observer` 的 `/metrics` MUST 支持短 TTL 缓存（默认 1000ms，`WANXING_METRICS_CACHE_MS` 可调、`0` 关闭并保持读穿）；TTL 内重复抓取 MUST 返回同一 body 且不重复读取依赖存储；并发抓取 MUST 合并为一次依赖读；响应 MUST 声明 `X-Wanxing-Metrics-Cache`(hit|miss)、`X-Wanxing-Metrics-Age-Ms`、`X-Wanxing-Metrics-Cache-Ms`，发生合并时声明 `X-Wanxing-Metrics-Coalesced: 1`。

#### Scenario: A1 命中/过期/并发合并/关闭缓存四种抓取语义

- **GIVEN** 运行中的 observer，缓存开启（默认 1000ms）
- **WHEN** 运行 `node scripts/test-wanxing-runtime-stories.mjs --story us-wxr-metrics-scrape-cache --scenario A1`
- **THEN** 退出 0：TTL 内第二次抓取为 `hit` 且 `Age=0`、不再读 store；过期后重算并反映新租约计数；5 个并发抓取只读一次 store（慢依赖 harness 下 `coalesced>=1`）；`metricsCacheMs:0` 时两次抓取读穿 2 次

### Requirement: 维护巡检不得以同步长阻塞饿死存活探针

`fleet-observer` 的周期维护巡检（rollup / health / stats hygiene / retention）MUST NOT 在一次同步调用里完成超过存活探针超时窗口的存储写入：原始事件保留清理 MUST 按有界批次（默认 2000 行/批，`retentionBatchRows` 可调）删除，批与批之间 MUST 让出事件循环（`setImmediate`）；巡检各阶段之间 MUST 让出事件循环；同一时刻 MUST 最多只有一个维护巡检在跑（重入保护），定时器回调 MUST 捕获巡检 promise 的拒绝。

#### Scenario: 大批保留积压被分批清理且批次间事件循环获得执行

- **GIVEN** 事件库内有 3000 行已超出 14 天保留窗的原始事件，`retentionBatchRows` 为默认 2000
- **WHEN** 维护巡检运行一次
- **THEN** `store.retain` 至少被调用 2 次且每次 `limit` 都在 (0, 2000] 内；在第一批期间排入 `setImmediate` 的回调 MUST 在第二批发出前已执行；巡检结束后积压清空、`retentionSnapshot().state === "ok"` 且 `retained_rows === 3000`

### Requirement: 事件循环延迟与维护巡检分阶段耗时可见

`fleet-observer` SHALL 用 `monitorEventLoopDelay` 暴露事件循环延迟：`/healthz` 的 `event_loop` 字段 MUST 含 `p50_ms`/`p99_ms`/`max_ms`/`mean_ms`（进程启动以来），`/metrics` MUST 暴露 `wanxing_observer_event_loop_lag_ms{quantile="0.5|0.99|1"}`。维护巡检每轮 MUST 记录 `maintenance`（`total_ms` 与 `flush_ms`/`rollup_ms`/`health_ms`/`stats_ms`/`retention_ms`），`total_ms ≥ WANXING_SLOW_MAINTENANCE_MS`（默认 800）MUST 打 `maintenance pass slow` 日志；`/metrics` MUST 暴露 `wanxing_observer_maintenance_duration_ms`。任何请求耗时 `≥ WANXING_SLOW_REQUEST_MS`（默认 500）MUST 打 `slow request` 日志；pg-sync 单条 SQL 阻塞 `≥ PG_SYNC_SLOW_MS`（默认 300）MUST 打 `[pg-sync] slow query` 日志。

#### Scenario: healthz 与 metrics 含 lag 与维护阶段耗时

- **GIVEN** 新起的 observer（尚未跑过巡检）
- **WHEN** 读取 `/healthz` → 跑一轮 `maintenancePass()` → 再读 `/healthz` 与 `/metrics`
- **THEN** 第一次 `/healthz` 有数值型 `event_loop.max_ms` 且 `maintenance === null`；第二次 `maintenance` 含 `total_ms` 与五个阶段毫秒数且 `total_ms ≥ rollup_ms`；`/metrics` 文本含 `wanxing_observer_event_loop_lag_ms{quantile="0.99"}`、`{quantile="1"}` 与 `wanxing_observer_maintenance_duration_ms`

### Requirement: Rollup 补算与 stats 日汇总必须让出事件循环

`fleet-observer` 的 `rollupPass` MUST 为异步：fast path 与 catch-up 每处理完一个小时桶后 MUST `yieldToEventLoop()` 再处理下一桶；`maintenancePass` MUST `await rollupPass()`；`/api/fleet/v1/board` 首次读取 MUST await 首次补算后再读 rollup rows；stats hygiene 的两次 `rollupDay` 与 `pruneDetail` 之间 MUST 让出事件循环。

#### Scenario: catch-up 期间排入的 setImmediate 回调先于整轮补算完成执行

- **GIVEN** progress 落后 72h、待补算 ≥2 个小时桶的 observer
- **WHEN** 调用 `const p = obs.rollupPass(); setImmediate(() => order.push("tick")); await p; order.push("pass-done")`
- **THEN** `res.catchUp >= 2` 且 `order[0] === "tick"`、`order[1] === "pass-done"`（回调用排入时机早于整轮补算结束）

### Requirement: Board 读面必须让出事件循环并可短 TTL 合并并发

`GET /api/fleet/v1/board` 的计算 MUST 拆成 `async computeBoard()`：在 `rollupRows` 之后、每个 `kindSince` 之后、`capacitySnapshot` 前后 MUST `await yieldToEventLoop()`。当选项 `boardCacheMs`（env `WANXING_BOARD_CACHE_MS`，默认 0 关闭）>0 时，MUST 以 `now()` 做短 TTL 缓存并用 single-flight 把并发请求合并为一次计算（并发请求拿到同一快照）；超过 TTL 后 MUST 重新计算。

#### Scenario: 并发轮询拿到同一快照、TTL 内命中缓存、超时后重算

- **GIVEN** `boardCacheMs: 60000` 的 observer，已写入一个 agent 的 `state_changed`
- **WHEN** 同时发 3 次 `/api/fleet/v1/board`，随后写入新 agent 再读（时钟 +100ms），最后时钟 +60000ms 再读
- **THEN** 前 3 次返回同一 `capacity.generated_at` 且 `agents_total === 1`；TTL 内读取仍返回旧快照；超过 TTL 后 `generated_at` 变大且 `agents_total === 2`

### Requirement: Board 读面必须 stale-while-revalidate 且计算全程分段让出

当 `boardCacheMs`（env `WANXING_BOARD_CACHE_MS`，默认 0 关闭）>0 且已有快照时，`GET /api/fleet/v1/board` MUST 在超过 TTL 后立即返回上一份快照并在后台触发刷新（single-flight，同一时刻最多一次计算）；只有尚无快照的首次请求 MUST await 计算。后台刷新失败且已有快照时 MUST 继续返回旧快照并记录 `board refresh failed` 日志，不得返回 500。`computeBoard()` 的尾段投影（`runner_liveness`、`collector_liveness`、`leases`、`ingest_lag`、`managed_infra`、`workloads`）MUST 逐项求值并在每项之后 `await yieldToEventLoop()`。

#### Scenario: 超 TTL 立即返回旧快照、后台刷新完成后被替换

- **GIVEN** `boardCacheMs: 60000` 的 observer，已写入一个 agent 的 `state_changed`
- **WHEN** 首次并发 3 次读 board 后写入第二个 agent；时钟 +60000ms 再读一次（超 TTL），随后轮询直到 `capacity.generated_at` 变大
- **THEN** 超 TTL 的第一次读取立即返回旧 `generated_at` 且 `agents_total === 1`；后台刷新落地后读取返回更大的 `generated_at` 且 `agents_total === 2`

#### Scenario: board 投影计算期间事件循环可执行其他回调

- **GIVEN** 已写入一个 agent 的 `state_changed` 的 observer（缓存关闭）
- **WHEN** 发起 `/api/fleet/v1/board` 请求并在同一 tick `setImmediate(() => order.push("tick"))`，请求返回后 `order.push("board-done")`
- **THEN** `agents_total === 1` 且 `order[0] === "tick"`、`order[1] === "board-done"`

### Requirement: Rollup fast path 必须仅每轮重算当前小时，尾部补漏按间隔节流

`rollupPass` 在已追平（`startHour >= prevHour`）时 MUST 每个 pass 重算当前小时桶；尾部 2 小时迟到数据修补窗口 MUST 仅在距上次完整重算 ≥ `rollupFullEveryMs`（env `WANXING_ROLLUP_FULL_EVERY_MS`，默认 300000ms）时执行，并在返回体以 `full` 布尔值标明本轮是否完整窗口；catch-up 完成后 MUST 视为已完整重算（重置计时）。

#### Scenario: 首轮完整窗口、间隔内仅当前小时、间隔后再次完整

- **GIVEN** `rollupFullEveryMs: 300000` 且已追平的 observer
- **WHEN** 依次调用 `rollupPass()`：首轮 → 时钟 +60000ms → 时钟再 +300000ms
- **THEN** 首轮 `full === true, hours === 3`；+60s 轮 `full === false, hours === 1`；+300s 轮 `full === true, hours === 3`

### Requirement: Rollup 小时桶 upsert 必须批量往返而非逐行往返

`rollupHourImpl` 写 `rollup_agent_hour` 与 `rollup_harness_hour` MUST 使用分块多行 `INSERT ... VALUES (...) ON CONFLICT (...) DO UPDATE SET ...`（每块 ≤100 行、单次往返），不得在同步事务内按 agent/行逐个 `prepare().run()` 往返；同一 `(hour, agent)` / `(hour, harness)` 的幂等覆盖语义 MUST 与逐行写入一致。

#### Scenario: 多 agent 桶一次性写入且重复计算幂等

- **GIVEN** 一个小时桶内 3 个 agent 的事件（turn_started/turn_ended/settled/paused/resumed/budget_killed）
- **WHEN** 连续两次调用 `rollupPass()`
- **THEN** 该小时桶 `rollup_agent_hour` 中 3 个 agent 各一行且两次结果一致（turns/errors/budget_kills/wake_p50_ms/wake_p95_ms/paused_minutes 不翻倍）

### Requirement: Workload 快照必须按快照聚合一次而非逐 workload 重查

`workloadPlane.snapshot()` 对 invocation totals、24h SLA window、租户 quota、active/recent lease 计数、admission policy、spend budget、active rollout、maintenance active/upcoming MUST 每个聚合只查询一次并以共享上下文传给每个 workload 视图；`viewOf` 的单 workload 路径（`get()` 等）MUST 保持原有逐条查询结果语义。`maintenance` 批量选择 MUST 与 `runtimeWorkloadMaintenanceActive`（latest starts_at 胜）与 `runtimeWorkloadMaintenanceUpcoming`（earliest starts_at 胜，均只取未取消且 ends_at > now）一致。

#### Scenario: 多 workload 快照一次生成且视图结构不变

- **GIVEN** 注册了多个 workload、存在租户 quota 覆盖、admission allowlist、预算、active rollout 与 maintenance 窗口的 plane
- **WHEN** 调用 `snapshot()`
- **THEN** 每个 workload 视图含 `sla_window`/`quota`/`admission`/`budget`/`rollout`/`maintenance` 字段且与逐条 `get()` 读出的对应字段一致；`summary.total` 等于 workload 数

### Requirement: 沙箱必须一会话一隔离单元且工作区可暂停唤醒

万星 MUST 为每个被认领的沙箱租约分配独立的 pod 与独立的持久卷，pod MUST 以 `runtimeClassName`（默认 `gvisor`）运行且 MUST NOT 挂载 ServiceAccount token；`suspend` MUST 只删除 pod 而保留工作区卷，`resume` MUST 把同一个卷挂回新 pod 并递增 `wake_count`；`release` 默认删除工作区，`keep_workspace` 时保留。

#### Scenario: 暂停后唤醒仍能看到原工作区

- **GIVEN** 一个已 `claimed` 的沙箱租约，其 pod 内 `/data` 写入了文件
- **WHEN** 调用 suspend 再 resume
- **THEN** 新 pod 的 `/data` 仍挂载同一个 PVC，租约 `wake_count` 加一，事件流里出现 `sandbox.suspended` 与 `sandbox.resumed`

#### Scenario: 租户并发上限显式拒绝

- **GIVEN** 租户并发上限为 N，该租户已有 N 个活跃沙箱
- **WHEN** 该租户再次申请沙箱
- **THEN** 返回 HTTP 429 且错误码为 `sandbox_quota_exceeded`，其他租户不受影响

### Requirement: 热池认领优先于冷启动且池深受资源约束

`claim` MUST 先接管热池中已就绪的槽位（复用其 PVC，返回 `from_pool=true`），热池为空时才新建 pod；控制器 MUST 持续把热池补到模板声明的 `warm_size`，但总池深 MUST 受 `poolMaxTotal` 限制（磁盘是 cheap 集群的真实瓶颈）。

#### Scenario: 热池接管不新建 pod

- **GIVEN** 某模板热池中有一个 ready 槽位
- **WHEN** 认领该模板
- **THEN** 返回 `from_pool=true`、租约直接为 `claimed`、`pvc_name` 等于热池槽位的卷名，且不产生新的 pod 创建

### Requirement: 沙箱出网默认拒绝且每次判定可审计

沙箱出网 MUST 经过 egress 代理并以租约级凭证认证；未带凭证 MUST 407，租约不存在或已释放 MUST 403；不在模板 `egress_profile` 白名单内的目标 MUST 403；每次判定（allow/deny/error，含 host/port/bytes）MUST 落 `sandbox_egress_audit`。observer 不可达时代理 MUST fail-closed，MUST NOT 回退为放行。

#### Scenario: 白名单外被拒、白名单内放行并注入凭证

- **GIVEN** profile 只放行 `127.0.0.1:<port>` 且该条目声明注入 `Authorization` 头
- **WHEN** 带有效租约凭证经代理访问白名单内主机
- **THEN** 上游收到代理注入的 `Authorization`，沙箱自身请求头里没有该凭证；访问白名单外主机返回 403，两条判定都出现在审计里

### Requirement: 沙箱面关闭时必须显式缺能力

未启用沙箱面的 observer MUST 对 `/api/fleet/v1/sandboxes*` 返回 `503 SANDBOX_PLANE_DISABLED`，MUST NOT 返回空列表冒充"没有沙箱"；`/api/fleet/v1/sandboxes/health` MUST 无凭证可读并如实报告 `enabled`。

#### Scenario: 关闭时列表不是空数组

- **WHEN** 在 `WANXING_SANDBOX_ENABLED` 未开启的 observer 上请求沙箱列表
- **THEN** 返回 503 与错误码 `SANDBOX_PLANE_DISABLED`；未带服务凭证时返回 401
