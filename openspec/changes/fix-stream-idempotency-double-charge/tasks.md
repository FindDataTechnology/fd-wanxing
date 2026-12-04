# Tasks

## 1. stream 幂等边界诚实

- [x] 1.1 `services/wanxing-facade/chat.js:677` 与 `services/wanxing-facade/a2a.js:1543`：`method === "message/stream"` 且请求携带 `Idempotency-Key` 时，返回结构化 `409`（code `STREAM_NOT_IDEMPOTENT` / `IDEMPOTENCY_KEY_REUSE`），MUST NOT 当作 `new` 继续转发扣费。验证：同键两次 `message/stream`，第二次 409 且不产生新 `wanxing_usage` 行。
- [x] 1.2 无 `Idempotency-Key` 的 stream 保持现有行为（转发、计费一次）。验证：无键 stream 正常转发一次并只记一条用量。
- [x] 1.3 spec 注明「幂等仅 `message/send`；stream 带键即拒」。验证：`wanxing-facade` spec 增一句边界说明。

## 2. 验收

- [x] 2.1 单测红绿对照：先写「同键 stream 重试产生 2 条用量」的失败用例，再修到绿（第二条 409、只 1 条用量）。
- [ ] 2.2 真机：对同一 agent 用同一 `Idempotency-Key` 连发两次 `message/stream`，`wanxing_usage` 只增一行、sub2api 只扣一次；附证据（账本查询 + 响应码）。
