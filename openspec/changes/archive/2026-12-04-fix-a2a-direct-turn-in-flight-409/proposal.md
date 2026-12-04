# Proposal

## Why

`core.idempotentSend` 在原子认领失败（另一进程持有同键回合且 60s 内未结束）时抛
`TURN_IN_FLIGHT`。直连 A2A 路由的 `runSendFlight` catch 只重新抛出
`IDEMPOTENCY_KEY_REUSE`，`TURN_IN_FLIGHT` 被吞成回合结果，于是外层路由以
HTTP 200 + JSON-RPC `-32032` 返回——调用方看不到「同键回合仍在飞行」这一准入拒绝。
cluster 面已把同一错误映射为 HTTP 409（49179e6），直连面是同类缺口。

## What Changes

- `services/wanxing-facade/a2a.js`：`runSendFlight` catch 将 `TURN_IN_FLIGHT` 与
  `IDEMPOTENCY_KEY_REUSE` 一样原样抛出（准入拒绝不是回合结果，不记 usage）。
- 直连路由 catch 把 `TURN_IN_FLIGHT` 映射为 HTTP 409（带 `Retry-After: 5`），与
  slot 拒绝和 key 复用同形。
- 补回归测试：另一进程持有同键（原子认领丢失）时，直连面得 409
  `TURN_IN_FLIGHT`，不再是 200 `-32032`。

## Capabilities

### New Capabilities

无（错误映射收紧，spec 语义不变）。`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/wanxing-facade/a2a.js` 直连 A2A `message/send` 的准入拒绝路径。
- `scripts/test-wanxing-facade.mjs`：新增单条回归用例。
- 影响：跨进程同键冲突对调用方可见且可重试；正常回合、replay、cluster member
  路径不变。

**Non-goals**：不改 chat 面的同类映射；不改 `idempotentSend` 的 60s join 语义；
不改 cluster 面。
