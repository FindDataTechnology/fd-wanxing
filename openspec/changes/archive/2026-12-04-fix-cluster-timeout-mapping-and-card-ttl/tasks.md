# Tasks

## 1. cluster 跨进程 claim 超时映射 409

- [x] 1.1 `services/wanxing-facade/cluster.js` 的 send catch：`idempotentSend()` 抛出的 `TURN_IN_FLIGHT` 与 `IDEMPOTENCY_KEY_REUSE` 一样映射为 HTTP 409（body code 保持 `TURN_IN_FLIGHT`），不得落兜底的 200 + JSON-RPC -32032。验证：丢失原子 claim 时 `POST /api/wanxing/v1/a2a/cluster/p1` 返回 409 `TURN_IN_FLIGHT`，且不执行任何 member turn。

## 2. 单条目卡片缓存硬 TTL

- [x] 2.1 `services/wanxing-facade/a2a.js` 的 `entryFor()`：last-good 回退仅在 `entryHardTtlMs`（300s，与枚举快照同窗）内；超过硬窗且重读失败 → 抛 `REGISTRY_UNAVAILABLE`，路由返回 503，绝不无限期服务旧卡片。验证：预热卡片后 registry 失败，61s 时仍 200 last-good，361s 时 503 `REGISTRY_UNAVAILABLE`。

## 3. 验收

- [x] 3.1 单测红绿对照：新增两用例在未改源码时红、改后绿。
- [x] 3.2 `scripts/test-wanxing-clusters.mjs` 与 `scripts/test-wanxing-facade.mjs` 全绿。
