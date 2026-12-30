---
lane: fix
---

# Change: ingest-accept-runner-kinds

## Why

`ci-verify` 把「借边界契约」这条用例从 skip 改成真跑之后，CI 立刻红在它身上：

```
agent-runner emits kind(s) the observer rejects with 400 (one such event blocks the whole batch):
  tenant_quota_invalid ← manager.js:822
  subagent_turn ← manager.js:2183
```

也就是说 paas agent-runner 已经在发 `tenant_quota_invalid`（拒绝一个它无法兑现的租户配额声明）与 `subagent_turn`（成员子代理的回合，区别于成员自己的 `turn_ended`），而 fd-wanxing 的 ingest 白名单里没有它们——按本仓既有规则（见 `store.js` 里 `minted` 事故注释），一个未注册的 kind 会让**整批事件**被 400 拒绝，facade 的 spool 会无界增长。这条跨仓缺口此前一直存在，只是被「契约用例 skip」挡住了。

## What Changes

- `services/fleet-observer/store.js`：`EVENT_KINDS` 注册 `tenant_quota_invalid`、`subagent_turn`，附上「为什么必须与 emitter 同一次发布登记」的说明。

## 判据口径（2026-12-31 实测）

- CI run 52849444713（commit 6f5faeb）：`not ok 147 - contract: every kind the agent-runner emits is accepted by ingest`，列出上述两个 kind，`# skipped 0`
- 本地：`WANXING_PG_URI=… node --test --test-concurrency=1 scripts/test-fleet-observer.mjs` → 36/36 pass、0 skip（本地 paas 检出与 CI 快照可能存在 emit 面差异，权威判据以 CI 复跑为准）

## 已知遗留

- 这类「emitter 先行、ingest 滞后」的缺口仍可能出现在 paas 新增事件类型时；契约用例现在真跑，等于把发现提前到 CI，但它仍只能覆盖 `agent-runner` 目录（稀疏检出范围），facade 侧的 `#fleetEmit` 扫描是另一条。
