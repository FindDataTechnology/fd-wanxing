# Tasks

## 1. 出站 shape 映射

- [x] 1.1 `tasks/get|resubscribe|cancel` 出口：映射为 A2A 标准 `{ kind:"task", id, contextId?, status:{ state } }`，state 用 `completed|canceled|failed|working|unknown`；内部扁平字段（`task_id`/`state`/`opened_at`/`closed_at`/`result`）保留为扩展。验证："FIX #3 tasks/get emits A2A…"。
- [x] 1.2 message 回包出口：`messageId`/`contextId`（camelCase）随回复返回；执行侧 snake 字段保留不变。helper 同时覆盖顶层 `result.message_id` 与 cluster 的嵌套 `result.message.message_id`，cluster 出口复用同一 helper。验证："FIX #3 tasks/get emits A2A…" 与 "FIX #3 cluster send reply…"（后者 pre-fix 红：`messageId` undefined）。
- [x] 1.3 映射集中在门面一层（`a2a.js` 的 `a2aTaskState`/`withA2aMessageFields`），入站兼容不动。

## 2. 契约与文档

- [x] 2.1 `docs/wanxing-serving-api.md` 与出站 shape 对齐；无标准对应的扁平字段明确标为扩展；补记 seat ULID 例外与 cancel 诚实规则。
- [x] 2.2 shape 断言测试：tasks/* 响应含 `status.state ∈ 词表`、message 回包含 `messageId/contextId`（"FIX #3" 用例）。

## 3. 验收

- [x] 3.1 按规范解析 send 回复与 `tasks/get`：`status.state` 非 undefined、`contextId` 可取（单测断言）；入站老客户端不回归（既有 facade/prefs/clusters/public-contract 用例全绿）。
- [x] 3.2 沙箱证据：本地 serve 真端点的用例按规范解析 send 回复与 `tasks/get`，`status.state` 非 undefined、`contextId` 可取；入站老客户端不回归（facade/prefs/clusters/public-contract 全绿）。未上生产真机。
