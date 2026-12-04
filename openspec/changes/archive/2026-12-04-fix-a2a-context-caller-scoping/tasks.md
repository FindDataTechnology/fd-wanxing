# Tasks

## 1. context 绑定 caller

- [x] 1.1 `a2a.js` 的 `contextIdFor`：派生改为 `sha256(callerId | slug | idemKey)`（调用者 tag 前缀），自带 `context_id` 强制命名空间化为 `wx:<callerTag>-<…>`，非本命名空间一律重定。验证：同 idemKey 不同 caller → 不同 context；回填他人 context_id 被重定。单测见 `scripts/test-wanxing-facade.mjs` "FIX #1 context tenancy"（pre-fix 6/6 红，修后绿）。
- [x] 1.2 `cluster.js` 同法（传 `{callerId, slug: unitSlug}`）；入站 snake/camel 兼容保留。
- [x] 1.3 兼容存量：读时把裸/外来 `context_id` 重包进本调用者命名空间（保留其收割窗段）；本调用者已带 tag 的 id 原样续接。旧 `wx:<hash>`（无 tag）无法安全区分「自己的旧会话」与「他人 id」，按外来处理、重定命名空间——旧会话不再续接（测试环境可接受）。
- [x] 1.4 `chat.js` visitor 车道（同一 app 的另一外部 context 生产者）同法：派生 `wx:chat-<callerTag>-…`，supplied 外来 id 重定命名空间。验证："FIX #1 chat…" 两条（pre-fix 全红）。

## 2. runner 会话归属

- [ ] 2.1 `paas/agent-runner/child.js` 的 `sessionKeyFor`：把 callerId 编进 wire session id。**跨仓未实现**：`agent-runner` 在 `paas`（fd-craw-private），不在 `fd-wanxing`。**外部 context 生产者不止 a2a**：`chat.js` 的 visitor 车道同样把 supplied `context_id` 原样透传、无 idemKey 时 `wx:chat-<hash>` 不含 caller tag——已在本 change 用 `callerContextTag` 同法纳入（`FIX #1 chat…` 用例）。门面侧（a2a + cluster + chat）现在都 caller-scoped，外部租户不可能共用 runner 会话；runner 侧加固作为 defense-in-depth 留待 paas 仓。
- [x] 2.2 `harness/dsh.js` 的 collector 覆盖问题：由 1.x 门面隔离达成——跨 caller 不可能落同一 wire session，故不会跨租户顶掉 collector；同 caller 并发同一 context 属调用者自身行为，非租户问题。

## 3. 验收

- [x] 3.1 单测红绿对照：已证 pre-fix 下 "FIX #1" 用例 1/1 红（同 key 两 caller 同 context、外来 context 被接受），修后绿；同 caller 同 key 仍命中同一 context（负例）。
- [x] 3.2 沙箱：两个不同 caller 用同一 `Idempotency-Key` 发消息，门面转发的 `context_id` 不同（"FIX #1 sandbox: two callers…" 用例，serve 真端点的本地沙箱）。未上生产真机。
