# Proposal

## Why

A2A 的会话上下文不绑定调用者：`contextIdFor` 只由 **idemKey** 派生、且调用者自带的 `context_id` 原样透传，`callerId`/`slug` 不参与；runner 直接把它当会话名（`sessionKeyFor`）。于是两个租户复用同一 Idempotency-Key（固定串/共享封装/探针命名撞车）或一方回填别人的 `context_id` 时，会落进**同一条真实对话会话**——可串读历史、可串拿对方答案。

- `fd-wanxing/services/wanxing-facade/a2a.js:193-199`：`contextIdFor` → `if (supplied) return String(supplied)`；`if (idemKey) return prefix + sha256(idemKey).slice(0,16)`（**无 caller/slug**）。
- `fd-wanxing/services/wanxing-facade/cluster.js` 同样只用它。
- `paas/agent-runner/child.js:21-30`：`sessionKeyFor(contextId)` 直接 `srv-${slug||"ctx"}`；`harness/dsh.js` 按 id 懒创建/续接 → 同一 context = 同一段历史。
- 并发同会话：`harness/dsh.js` 的 `#collectors` 后写覆盖前写，先到者 collector 被顶掉，后者累积**前者**的 assistant 文本（答案串台）。
- 直连 runner 的无 context 调用全落同一 `${entry.path}` 会话（`agent-runner/a2a.js`）。

真机现状：未观测到跨 caller 重复 context/idem key（「尚未发生」），但代码路径是确定的；触发只需客户端复用 Key 或回填他人 context_id——属安全类。

## What Changes

- context 派生改为 `sha256(callerId | slug | idemKey)`；自带 `context_id` 强制挂本调用者命名空间（如 `wx:<callerHash>:…`），非本命名空间拒绝。
- runner 侧把 callerId 编进 wire session id（或建会话归属表），使跨 caller 不可能共用会话。
- 兼容已发出的 context_id：迁移/命名空间包裹，避免破坏存量续话。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。修复 `wanxing-facade` A2A 会话归属实现，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `fd-wanxing/services/wanxing-facade/a2a.js`、`cluster.js`、`core.js`；`paas/agent-runner/child.js`、`harness/dsh.js`。
- 影响人群：所有 API-lane 调用者（跨租户会话/答读泄露）。

**Non-goals**：不改幂等指纹绑定（已正确）；不改 identity/allowlist 准入。
