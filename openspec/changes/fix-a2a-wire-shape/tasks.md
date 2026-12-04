# Tasks

## 1. 出站 shape 映射

- [ ] 1.1 `a2a.js` 的 `tasks/get|resubscribe|cancel` 出口：映射为 A2A 标准 `{ id, contextId, status: { state } }`，state 用 `completed|canceled|failed|working|unknown`；保留内部字段为可选扩展。验证：标准 SDK/按规范解析能取到 `status.state`。
- [ ] 1.2 message 回包出口：`messageId`/`contextId`（camelCase）随回复返回；内部 snake 字段保留不变。验证：客户端用 `contextId` 续话成功。
- [ ] 1.3 映射集中在门面一层（不散落），入站兼容不动。

## 2. 契约与文档

- [ ] 2.1 对外 `wanxing-api.md` 与出站 shape 对齐；无标准对应的字段标为扩展。
- [ ] 2.2 补一条 shape 断言测试：tasks/* 响应含 `status.state ∈ 词表`、message 回包含 `messageId/contextId`。

## 3. 验收

- [ ] 3.1 用标准 A2A 客户端/规范解析对一条 send 的回复与 tasks/get 验证：`status.state` 非 undefined、`contextId` 可续话。
- [ ] 3.2 真机/沙箱证据；入站老客户端不回归。
