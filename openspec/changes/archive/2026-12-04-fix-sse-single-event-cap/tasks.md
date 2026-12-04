# Tasks

## 1. 单帧上限

- [x] 1.1 `services/wanxing-facade/a2a.js` SSE 解析循环：已终止事件 `Buffer.byteLength(event) > sseBufferMaxBytes` 时断流（`overflowed`/`outcome="error"`、`reader.cancel()`、丢弃后续解析）。验证：单帧超限用例由「记 ok」转「记 error」。
- [x] 1.2 正常小帧行为不变（现有 3.1 透传/分割用例保持绿）。

## 2. 验收

- [x] 2.1 红绿对照：先写「单个已终止事件超上限仍被接受并记 ok」的失败用例，修到绿。
- [x] 2.2 单文件 `node --test scripts/test-wanxing-facade.mjs` 全绿。
- [x] 2.3 `openspec validate fix-sse-single-event-cap --strict` 通过。
