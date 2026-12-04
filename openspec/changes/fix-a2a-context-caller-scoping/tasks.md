# Tasks

## 1. context 绑定 caller

- [ ] 1.1 `a2a.js` 的 `contextIdFor`：派生改为 `sha256(callerId | slug | idemKey)`；自带 `context_id` 强制命名空间化为 `wx:<callerHash>:<supplied>`，非本命名空间拒绝（或忽略并告警）。验证：同 idemKey 不同 caller → 不同 context；回填他人 context_id 被拒。
- [ ] 1.2 `cluster.js` 同法；保留入站 snake/camel 兼容。
- [ ] 1.3 兼容存量：对已发出的裸 context_id 做一次命名空间包裹迁移或读时兼容，避免破坏续话。

## 2. runner 会话归属

- [ ] 2.1 `paas/agent-runner/child.js` 的 `sessionKeyFor`：把 callerId 编进 wire session id（如 `srv-<callerHash>-<ctx>`），或建会话归属表并在续接前校验归属。验证：不同 caller 不可能复用同一 dsh 会话。
- [ ] 2.2 `harness/dsh.js` 的 collector 覆盖问题：并发同会话不再互相顶掉（归属隔离后自然缓解；若仍可能，按 wireId+caller 分键）。

## 3. 验收

- [ ] 3.1 单测红绿对照：先写「同 idemKey 不同 caller 落同一 context」「回填他人 context_id 被接受」的失败用例，再修到绿。
- [ ] 3.2 真机/沙箱：两个不同 caller 用同 Key 发消息，会话历史互不可见；附证据。
