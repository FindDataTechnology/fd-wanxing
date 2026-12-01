# Design

## Context

见 proposal.md「Why」。关键现状（读代码得出）：

- 门面 `contextIdFor` 把 `idem_key` 哈希成 `wx:<seg>-<sha256(idemKey)[:16]>`（`a2a.js`）；
  runner `sessionKeyFor` 把同一 `contextId` 归一成 `srv-wx-<seg>-<sha256(idemKey)[:16]>`
  （`paas/agent-runner/child.js`）。**尾哈希同源且只取决于 `idem_key`**，`<seg>`（reap 窗）
  在前者会用后即弃、不落库，但尾哈希不需要它即可匹配。
- 观测面 `post /ingest` 收 `turn_ended`，payload 带 `session`/`tokens`/`outcome`（`observer.js`）；
  逐 agent 读面 `GET /api/fleet/v1/agents/:slug/timeline` 返回原始事件（含 `session`）。
  原始事件保留 14 天，之后只剩 hour×agent rollup（无 `session`，不可逐回合对）。
- 门面账本 `wanxing_usage` 有 `idem_key`、`tokens_in/out/cache_read/cache_write`、`minutes_billed`、
  `outcome`；token 来自 A2A 回执 `metadata.usage`，而观测 `turn_ended.tokens` 来自同一
  `tokensOf(out.usage)`。**理论上逐值相等，但两侧分项口径（cache 是否计入）未实证。**

约束：`wanxing-borrowed-contracts` 纪律——sub2api/runner 只经 HTTP+env，不改其 schema。

## Goals / Non-Goals

**Goals:**
- 用既有 `idem_key` 派生键，把一次已结算回合对到它的 `turn_ended`，不加新列、不改对外契约。
- 把「账本 ↔ 观测逐值一致」写成一条每天自证的机检断言。
- 对 sub2api 只做窗口容差带，并在输出里标明近似。

**Non-Goals:**
- 不做门面 ↔ sub2api 逐回合精确关联（需 sub2api 持久化我方相关性头，兄弟仓，不在本变更）。
- 不落新列持久化 `context_id`（v1 用派生即可；见 D1 备选）。
- 不改 `x-contract-rev`、不改任何被外部消费的读面形状。

## Decisions

### D1 持久化 context_id 为血缘键，历史行退回 idem 哈希

**实证修正（2026-12-01，生产真回合）**：纯 idem 哈希只覆盖 API 车道与「无上下文 chat」；
**chat 车道带客户端 `context_id`（`conv-<uuid>`）时，runner 会话由该 context 派生**
（`srv-wx-conv-…`），不由 idem 派生——纯 idem 哈希会漏掉这类回合（实测 5 个 chat 回合
unreconciled，5 个 API 回合精确对上）。故：
- 新回合：门面把实际使用的 `context_id` 落 `wanxing_usage.context_id`（可空加列，无回填），
  对账时 `sessionNameFor(context_id)` 精确匹配。
- 历史行（`context_id` 为 NULL）：退回 `srv-wx-<sha256(idem_key)[:16]>` 按**尾哈希后缀**匹配，
  覆盖 API 车道与无上下文 chat。
备选（否）：只做 idem 哈希不落列——会把 chat 主航道排除在对账之外。
备选（否）：落「会话名」瞬间值而非 context_id——丢信息且不可回溯；context_id 更通用。

### D2 对账读面 = 门面新增 ops-only 只读端点

复用既有运营凭据（`registryToken()`）与 `store` 读法。新增 `GET /api/wanxing/v1/ops/turns`，
返回近窗已结算回合的 `idem_key`/`context_id`/token 分项/`minutes_billed`/`outcome`。
不扩 `/ops/usage`（那是被跨线消费的聚合形状，动它要升契约号）。纯附加、ops 门禁。
备选（否）：把逐回合总线塞进 `/api/fleet/v1/board`——会改动被壹座 ops-console 消费的形状。

### D3 相等口径：已由生产实测确定

**实证（5/5 API 回合 + 1/1 chat 回合精确相等）**：观测 `turn_ended.tokens`（`tokensOf` 取
`usage.total_tokens`）== 门面 `tokens_in + tokens_out + cache_read`（**cache_read 是 in 之外的
增量，不是子集**，实测 1024+69+1024=2117）。cache_write 是否计入随 provider 而异：按
`in+out+cr+cw` 比较，不等再试 `in+out+cr`，命中即记「cache_write 未计入」而非误报。探针把该
规则写进 `--self-test`，避免口径漂移。

### D4 sub2api 环 = 容差带 + 显式「近似」

`usage_logs.upstream_request_id` 是模型 provider 的响应头 id，非我方回合 id，且无我能方
写入的关联列。故跨上游只对「同期同 key 的 token 聚合」做容差带，输出标注 approximate。
把它写成已知缺口，而不是假装能逐回合精确对账。

### D5 探针与读者复用 serving-chain 探针的约定

`scripts/probe-turn-reconcile.py`：四态退出码 0 ok / 1 violation / 2 cannot-judge /
3 not-electrified；证据取 facade 账本与 observer 原生返回；登记
`fd-infra-deploy/tools/chain-probes.json`（line=fd-wanxing，独立条目），配每日 CronJob 读者。
与既有 `probe-serving-chain.py`（证链通）互补：本条证「数对得上」。

## Risks / Trade-offs

- [token 口径不一致导致一上来就红] → D3 先观察；红本身是有效产出（暴露真账差）。
- [14 天保留窗外的回合不可对] → 探针只看保留窗内；窗口不足判 not-electrified 而非违规。
- [`idem_key` 在 chat 车道可能非逐回合唯一] → 匹配到多条的回合跳过并计数，不猜。
- [observer timeline 分页/截断漏事件] → 以 `since`+`limit` 拉取并核对时间覆盖，覆盖不足判 cannot-judge。

## Migration Plan

- 纯附加：新增只读端点 + 新探针 + 读者清单。无数据迁移、无 schema 变更。
- 回滚：删端点路由、移除探针登记与 CronJob，即刻回到现状，不影响任何既有面。
