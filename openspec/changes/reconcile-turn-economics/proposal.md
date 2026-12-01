# Proposal: reconcile-turn-economics

## Why

vision-program 收口把「对外经济口径可核」列为仍为 ◐ 的一柱，理由写在 5.5：台账
`cluster_turn_id` 为空，无法把一个回合精确对到上游请求。但摸底发现这句话**只对集群回合
成立**——单 agent 回合一直有一条同源的相关性键：门面把 `idem_key` 哈希成 `context_id`，
runner 再把同一 `context_id` 变成会话名 `srv-wx-…`，两处尾哈希同源。这条缝今天就能对，
只是没人对过。同时摸底澄清了另一半不是「还没做」而是「按架构做不了」：sub2api
`usage_logs.upstream_request_id` 记的是模型 provider 自己的响应头 id，不是我方回合 id，
也没有我能方写入的相关性列。

所以本变更要的不是新机制，而是**把已有的相关性缝焊成一条可机检的对账链**：让「一次被
计费的回合，其账本条与观测回合事件逐值一致」成为一条每天自证的断言，而不是运营口头保证。

## What Changes

- 定义并固化**回合相关性键契约**：`context_id = wx:<seg>-<sha256(idem_key)[:16]>`，
  runner 会话名 `srv-wx-<seg>-<sha256(idem_key)[:16]>`，二者尾哈希同源；单 agent 回合可由
  账本行的 `idem_key` 反推定位到观测面的 `turn_ended` 事件。
- 门面新增 **ops 门禁的逐回合读面**：返回近窗已结算回合的 `idem_key`、token 分项、
  计费分钟、outcome，供对账探针消费（只读，运营凭据门禁，不对外）。
- 交付**对账探针** `scripts/probe-turn-reconcile.py`：取近窗回合，按哈希匹配观测
  `turn_ended`，断言「门面 token == 观测 token、outcome 同类」；窗口聚合仅对 sub2api 做
  **容差带**对账，明确标注「近似」。
- 探针按 chain-electrification 纪律配**定时读者**并登记 `fd-infra-deploy/tools/chain-probes.json`
  （line=fd-wanxing），四态退出码 0/1/2/3，证据取上游原生返回。
- **明确非目标**：不追求门面 ↔ sub2api 的**逐回合**精确关联（需要 sub2api 接受并持久化我方
  相关性头，属兄弟仓借用边界，记缺口不假装能补）；不改任何对外消费契约形状
  （`x-contract-rev` 不动）。

## Capabilities

### New Capabilities
- `turn-reconciliation`: 一次被计费回合在账本与观测两份记录间可解析、可逐值核对，并由
  一条定时机检断言持续自证；同时明确上游（sub2api）逐回合精确关联是已知的借用边界缺口。

### Modified Capabilities
- 无。（逐回合读面是实现位置，没有改变 `wanxing-facade` 既有的对外消费契约；本能力的
  spec 拥有「可对账」这一行为。）

## Impact

- 代码：`services/wanxing-facade/` 增一个 ops 只读端点（复用既有 ops 凭据与 `store` 读法，
  不新增对外契约形状）；`wanxing_usage` 增**可空 `context_id` 列**（无回填，历史行退回 idem
  哈希）；a2a/chat 记账线程透传 `context_id`；新 `scripts/probe-turn-reconcile.py`；
  `fd-infra-deploy` 增探针登记与 CronJob 读者清单。
- 数据/接口：无对外契约变更；sub2api 侧零改动（缺口如实记录）。
- 运营：探针若红，即暴露真实的账差或口径差异；绿则「经济口径可核」从 ◐ 有机器证据转正。
