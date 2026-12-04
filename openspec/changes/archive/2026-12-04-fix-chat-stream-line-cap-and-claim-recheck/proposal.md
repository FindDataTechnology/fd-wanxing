# Proposal

## Why

独立复核登记了三处相邻缺口，均在既有的「上限 / 指纹」纪律旁漏接：

1. chat 面的 SSE 行扫描（`services/wanxing-facade/chat.js`）把每个 chunk 追加进
   `sseBuf` 后按 `\n` 切行，但从未给剩余缓冲设字节上限。上游若只发一条不含换行的
   巨型记录，缓冲无界增长直到 OOM——a2a 面已有 `WANXING_SSE_BUFFER_MAX_BYTES`
   （4 MiB）保护，chat 没接。
2. `core.idempotentSend` 的丢认领分支只在轮询前比对一次请求指纹。若赢家是
   pre-fingerprinting 进程（done 行、`request_hash` 为 NULL），输家带不同 body
   会在 poll 结束后被静默回放赢家的答案（reset-ticket 洞在丢认领路径重开）。
3. chat 面的 `idempotentSend` catch 把所有异常压成 HTTP 200 + JSON-RPC `-32032`，
   `TURN_IN_FLIGHT` / `IDEMPOTENCY_KEY_REUSE` 这类准入拒绝被当成回合结果并记
   usage 行（a2a 直连面已在 `f0ec1db` 映射为 409）。

## What Changes

- `chat.js`：`createChatFace` 接受 `sseBufferMaxBytes`（默认读同一 env、同一
  4 MiB）；每轮切行后剩余缓冲超限即取消上游、断流、outcome=error（不计费）。
- `core.js`：丢认领分支在 poll 结束后、回放前再次比对请求指纹；`requestHash`
  存在而记录指纹缺失或不同 → 409 `IDEMPOTENCY_KEY_REUSE`，绝不回放。
- `store.js`：丢认领方不再把指纹回填到仍在 `running` 的行——赢家完成时写自己的
  指纹，输家的回填会把异体哈希盖在赢家行上、让上面的重查失效。
- `chat.js`：catch 将 `IDEMPOTENCY_KEY_REUSE` / `TURN_IN_FLIGHT` 映射为 HTTP
  409（`TURN_IN_FLIGHT` 带 `Retry-After: 5`），不记 usage、释放 slot。
- 补测试：无换行 8 MiB 单行在 chat 面被截断并记 error；丢认领 + NULL-hash
  赢家 + 异体 → 409；chat 面丢认领 → 409 `TURN_IN_FLIGHT`、chat 同键异体 →
  409 `IDEMPOTENCY_KEY_REUSE`。

## Capabilities

### New Capabilities

无（都是既有 SSE 上限与 idempotency 语义的补漏，spec 不变）。
`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/wanxing-facade/chat.js`、`services/wanxing-facade/core.js`、
  `services/wanxing-facade/store.js`。
- `scripts/test-wanxing-facade.mjs`：四条回归用例。
- 影响：异常上游在 chat 面有界；丢认领路径不再把异体请求回放成赢家答案；
  chat 准入拒绝对调用方可见为 409 且不产生 usage 行。正常聊天、replay、
  stream 路径不变。

**Non-goals**：不改 `idempotentSend` 的 60s join 语义；不改 a2a 面（已修）；
不改 cluster 面。
