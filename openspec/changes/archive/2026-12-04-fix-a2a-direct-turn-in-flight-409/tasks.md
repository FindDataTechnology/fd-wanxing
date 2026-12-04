# Tasks

## 1. 映射修复

- [x] 1.1 `services/wanxing-facade/a2a.js`：`runSendFlight` catch 原样抛出 `TURN_IN_FLIGHT`（与 `IDEMPOTENCY_KEY_REUSE` 同列，准入拒绝不记 usage）。
- [x] 1.2 直连路由 catch 将 `TURN_IN_FLIGHT` 映射为 HTTP 409 + `Retry-After: 5`，响应体 `{error:{code:"TURN_IN_FLIGHT"}}`。

## 2. 验收

- [x] 2.1 红绿对照：先写「认领丢失时直连面返回 200 + -32032」的失败用例，修到 409。
- [x] 2.2 单文件 `node --test scripts/test-wanxing-facade.mjs` 全绿。
- [x] 2.3 `openspec validate fix-a2a-direct-turn-in-flight-409 --strict` 通过。
