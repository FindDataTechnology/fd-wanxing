# Proposal: fix-unauth-key-probe-rate-limit

## Why

门面把「调用者键是否有效」交给上游存活探测（`GET /v1/models`）来判，探不中同一把键的负缓存只有 15s。于是**每个不同的随机 `sk-…`** 都会分别穿透到 sub2api 打一次上游：未认证攻击者只要不断换键，就能把门面变成对计费面的无上限放大器（请求量 = 上游探测量的 1:1），既压垮 sub2api，也让真正的调用者被拖慢。

## What Changes

- 在**真正要发起上游探测之前**加 per-IP 准入桶：达到阈值即拒绝（`429 KEY_PROBE_RATE_LIMITED` + `Retry-After`），且**不发起任何上游调用**。
- IP 身份取 `X-Forwarded-For` **最右侧**一项（最近的可信代理追加的；左侧可被客户端伪造），IPv6 归并到 **/64**（一台主机通常拥有整个 /64，不归并就能换地址绕过）。无可用 IP 时保持原行为。
- 阈值与窗口可配：`WANXING_KEY_PROBE_RPM_MAX`（默认 10/分钟，保守）与 `WANXING_KEY_PROBE_WINDOW_MS`（默认 60000）。缓存命中不消耗桶（它本来就不打上游）。
- 三条带键路由（`/a2a/:agentSlug`、`/a2a/cluster/:clusterSlug`、`/prefs/:slug`）统一把 `clientIp(req)` 传入 `core.authenticate`，并在 429 时回 `Retry-After`。

### Non-goals

- 不改探测本身的语义（仍是计费门）与正/负缓存窗口。
- 不引入外部存储/共享限流（内存桶，单进程门面；跨副本精确限流另议）。
- 不动 chat 车道已有的匿名 mint 限流。

## Impact

- `services/wanxing-facade/core.js`：`maskIp` / `clientIp`、`keyProbeRpmMax` / `keyProbeWindowMs`、`checkKeyProbeRpm`、`authenticate(rawKey, { ip })`。
- `services/wanxing-facade/a2a.js`、`cluster.js`、`prefs.js`：传 IP 并回 `Retry-After`。
- `scripts/test-wanxing-facade.mjs`：洪水零上游、per-IP 与 IPv6 /64、窗口恢复、XFF 取右。
- 影响人群：外部调用者（正常换键极少触发）、运维（sub2api 负载）。配置新 env 默认即可用，无需部署改动。
