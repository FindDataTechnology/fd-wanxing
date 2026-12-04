# Proposal

## Why

访客对话车道的 `message/stream` 完全跳过幂等保护，带同一个 `Idempotency-Key` 的重试会重复扣款：

- `chat.js:677`：`const prior = method === "message/send" ? core.idempotencyState(...) : "new";`——非 send 一律 `"new"`。
- `a2a.js:1543`：同一模式。
- 随后 stream 走单独的转发分支（`chat.js:768` / `a2a.js:1593`），**从不调用** `core.idempotentSend`（`:211-259` 只对 send 生效）。
- 结果：前端网络抖动自动重试 `message/stream`、或调用方用同键重试，都会重新抢槽 → 再次上游转发 → 再次 `recordUsage` → 再次结算扣费，账本无去重痕迹。

这是真实计费事故面：访客/调用者被双倍扣费，且平台补贴/主人额度被重复消耗。

## What Changes

二选一，建议先做 A：
- **A（最小、安全）**：stream 入口若携带 `Idempotency-Key`，显式返回 `409 IDEMPOTENCY_KEY_REUSE`（或 `400 STREAM_NOT_IDEMPOTENT`），把幂等保护显式限定在 `message/send`，并在 spec 写明「stream 不支持幂等重放」。
- **B（完整、工程量大）**：把 stream 转发纳入 `idempotentSend` 的 exec 分支，SSE 响应可序列化存储、重放返回缓存的流。适合后续。

至少不得继续「静默当作 new 然后重复扣费」。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。补 `wanxing-facade` 幂等边界的诚实语义，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/wanxing-facade/chat.js:677`、`services/wanxing-facade/a2a.js:1543` 及 stream 转发分支。
- 影响人群：访客、API-lane 调用者、平台补贴账本、部署者额度。

**Non-goals**：不改 `message/send` 的幂等（已正确）；不改计费单价。
