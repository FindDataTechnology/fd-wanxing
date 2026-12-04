# Proposal

## Why

匿名访客的「每日 3 分钟」补贴按 `vid` 分桶，而 `vid` 每次 mint 都随机重生，导致前端刷新/清存储/重复调 `/visitor-token` 就能无限拿新配额：

- `chat.js:564`：`const vid = randomBytes(16).toString("hex");`——每次 mint 新 vid。
- `chat.js:170-174` 的 `anonRemainingFor` 按 `visitorSub = anon:${vid}` 分桶（`chat.js:315` `sub: "anon:"+anon.vid`）。
- mint 仅限频 `mintRpmMax=10`（每 origin|IP 10 次/分，`chat.js:331`），不限总次数。
- 结果：同源同 IP 每 3 分钟换一个 vid 即重置配额，折合约 **30 补贴分钟/分/源**，平台补贴键可被无上限消耗。

规格说「per ephemeral identity per platform day」——「ephemeral identity」不应随一次刷新重置；当前实现把身份锚定到可任意轮换的 vid 上，形同虚设。

## What Changes

二选一，建议 A：
- **A（改桶键）**：匿名补贴桶键从 `anon:${vid}` 改为 `anon:${sha256(origin|ip)}`（同源同 IP 共享每日 3 分钟）；vid 仍可保留用于 token 签名与会话，但不再作为配额锚。
- **B（复用 token）**：同 origin|IP 存在未过期 token 时直接复用（存 Redis/内存），不再 mint 新 vid。

二者都让「每日配额」绑定到不可任意重置的锚（origin|IP），而不是客户端可清空的 vid。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。修正 `wanxing-facade` §Anonymous allowance 的真实身份锚，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/wanxing-facade/chat.js`：mint（`:564`）、`anonRemainingFor`（`:170-174`）、`visitorSub`（`:315`）。
- 影响人群：平台补贴账本、訪客体验（同源可能共享 3 分钟，需在 UI 诚实说明）。

**Non-goals**：不改匿名「每日 3 分钟」的额度值；不断言要追踪真实自然人（origin|IP 是务实锚）。
