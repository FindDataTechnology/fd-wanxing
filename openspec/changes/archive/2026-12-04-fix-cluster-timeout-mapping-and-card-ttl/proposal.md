# Proposal

## Why

两处独立验证方登记的缺口，都属于「失败形态被错误地报成另一种东西」：

- **跨进程 claim 超时错报为 200**：`core.idempotentSend()` 在原子 claim 失败、等不到拥有者的终态时抛 `TURN_IN_FLIGHT`（`core.js`「Lost the atomic claim: another process owns this key」）。cluster 的 slot 抢占（`acquireSlot` 返回 false）已经正确地回 409，但 `idempotentSend()` 抛出的这个 `TURN_IN_FLIGHT` 落在 `cluster.js` 的 catch 兜底分支：catch 只特判 `IDEMPOTENCY_KEY_REUSE`，于是返回 **HTTP 200 + JSON-RPC -32032**。调用方看到的是「协议错误」而不是「同一键正在跑，稍后重试」的可重试冲突。
- **单条目卡片缓存无硬 TTL**：枚举快照（catalog/status）在 300s 硬窗后由成功重读决定，绝不无限期服务 last-good。但 `a2a.js` 的 `entryFor()`（卡片 / `agentState` 的单 agent 读）只检查软 TTL，读失败时只要有任何缓存就无条件返回。长故障期间，卡片会无限期服务旧的可读快照。

## What Changes

- `services/wanxing-facade/cluster.js`：catch 把 `TURN_IN_FLIGHT` 与 `IDEMPOTENCY_KEY_REUSE` 一样映射为 HTTP 409（带该 code 的 body），不再落 200 JSON-RPC。
- `services/wanxing-facade/a2a.js`：`entryFor()` 的 last-good 回退加上与枚举快照相同的 `entryHardTtlMs`（300s）硬窗；超硬窗且重读失败 → 抛 `REGISTRY_UNAVAILABLE`（503），不再无限期服务旧卡片。
- 补两条单测：丢 claim → 409 `TURN_IN_FLIGHT` 且不执行 turn；卡片缓存跨硬窗 → 503，硬窗内仍 last-good。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。实现既有 `wanxing-facade`（准入拒绝映射、快照降级）与 `wanxing-resilience`（硬陈旧窗）需求，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/wanxing-facade/cluster.js`、`services/wanxing-facade/a2a.js`。
- `scripts/test-wanxing-clusters.mjs`、`scripts/test-wanxing-facade.mjs`。

**Non-goals**：不重写 `idempotentSend` 的 claim 等待策略；不改直连 A2A 路径已正确的 409 映射；不引入新的缓存层。
