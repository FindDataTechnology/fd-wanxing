# Tasks

## 1. chat SSE 行缓冲上限

- [x] 1.1 红：写「无换行巨型单行在 chat 面被接受」的失败用例（小上限注入）。
- [x] 1.2 `chat.js` 接入 `sseBufferMaxBytes`（默认 `WANXING_SSE_BUFFER_MAX_BYTES` || 4 MiB）；剩余缓冲超限 → 取消上游、断流、outcome=error。

## 2. 丢认领回放前的指纹重查

- [x] 2.1 红：写「NULL-hash 赢家 + 异体请求在 poll 后被回放」的失败用例。
- [x] 2.2 `core.js` 丢认领分支在 poll 结束后、回放前重比指纹；不符/缺失 → 409 `IDEMPOTENCY_KEY_REUSE`。

## 3. chat 面准入拒绝映射 409

- [x] 3.1 红：写「chat 丢认领返回 200 + -32032」与「chat 同键异体返回 200 + -32032」的失败用例。
- [x] 3.2 `chat.js` catch 将 `TURN_IN_FLIGHT` / `IDEMPOTENCY_KEY_REUSE` 映射为 409，不记 usage、释放 slot。

## 4. 验收

- [x] 4.1 单文件 `node --test scripts/test-wanxing-facade.mjs` 全绿。
- [x] 4.2 `openspec validate fix-chat-stream-line-cap-and-claim-recheck --strict` 通过。
- [x] 4.3 非 force 推 origin/main，归档。
