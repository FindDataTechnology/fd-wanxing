# Tasks

## 1. stream 幂等边界诚实

- [x] 1.1 `chat.js` 与 `a2a.js` 的 `message/stream` 入口：携带 `Idempotency-Key` 即结构化 `409 STREAM_NOT_IDEMPOTENT`，在抢槽/转发之前返回（proposal 方案 A 的严格读法：带键 stream 一律拒，不做"首次放行、重试拒"的伪幂等）。验证：单测断言 409、`upstreamCalls` 0、无 usage 行。
- [x] 1.2 无 `Idempotency-Key` 的 stream 行为不变：转发一次并记一条用量（既有 `3.1 stream` 三条用例仍绿；新用例的无键分支断言 200）。
- [x] 1.3 `.openspec.yaml` 设 `skip_specs: true`，边界以 proposal + 代码注释载明「幂等仅 `message/send`；stream 带键即拒」，不改 `wanxing-facade` 主 spec。

## 2. 验收

- [x] 2.1 红绿对照：`scripts/test-wanxing-facade.mjs` 的 `2.6 stream` / `2.6 chat stream`。先写用例，再临时移除两侧 guard → 两条 ✖（`actual: 200, expected: 409`，即原会转发并二次扣费）；恢复后 ✔（pass 2 / fail 0）。代码 sha `6847a76`。
- [~] 2.2 真机同键两次 stream + `wanxing_usage` / sub2api 证据未做：本机无生产集群访问且 8GB 禁 build，未跑线上部署。
