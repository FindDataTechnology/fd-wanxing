# Proposal

## Why

对外文档/技能宣称「协议 = A2A 原生（JSON-RPC 2.0）」，但出站 shape 不是 A2A 标准，任何 A2A SDK 都解不出 task 状态/contextId：

- `tasks/get|resubscribe` 返回 `{ task_id, state: "done|error|cancelled|running", opened_at, closed_at, result }`（`a2a.js:1424-1431`），不是 A2A 的 `{ id, contextId, status: { state: completed|canceled|failed|working|unknown } }`；`tasks/cancel` 同形。
- runner 回包用 `message_id`/`context_id`（`agent-runner/a2a.js`），A2A 规范是 `messageId`/`contextId`——门面原样透传，客户端拿不到标准字段去续话。
- 输入侧同时接受 snake/camel（`a2a.js`、`contextIdFor`），说明兼容只做了入站、没做出站。

对接第三方 SDK 的总入口因此失效；`status.state` 取到 undefined。

## What Changes

- 在门面**出口**做一层 shape 映射：tasks/* 与 message 回包输出 A2A 标准字段（camelCase `id/contextId/status.state` 标准词表 `completed/canceled/failed/working/unknown`；`messageId/contextId`），内部存储字段保留不变。
- 入站兼容不变（snake/camel 都收）。
- 更新对外文档口径与实际一致（若某字段确无标准对应，明确注明扩展字段）。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。修复 `wanxing-facade` A2A 出站 shape，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `fd-wanxing/services/wanxing-facade/a2a.js`（出站映射）；`agent-runner/a2a.js` 回包字段。
- 影响人群：对接第三方 A2A SDK 的调用者。

**Non-goals**：不改内部 ledger 字段；不改入站兼容。
