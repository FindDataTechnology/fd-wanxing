# Tasks: fix-unauth-key-probe-rate-limit

## 1. 证伪（红）

- [x] 1.1 在 pristine worktree 先只加测试、回退实现：4 条新测试红——洪水超过阈值仍每把键打上游（`probeCalls` 不封顶）、无 429、`clientIp` 不存在。

## 2. 实现

- [x] 2.1 `core.js` 增加 `maskIp`（IPv4 归一、IPv6 /64、`::ffff:` 映射）与 `clientIp`（XFF 最右、失败回落 socket）。
- [x] 2.2 `core.js` 增加 per-IP 探测桶 `checkKeyProbeRpm`，配置 `keyProbeRpmMax`（env `WANXING_KEY_PROBE_RPM_MAX`，默认 10）与 `keyProbeWindowMs`（env `WANXING_KEY_PROBE_WINDOW_MS`，默认 60000）；缓存命中不计桶。
- [x] 2.3 `authenticate(rawKey, { ip })` 在探测前检查，超限回 `429 KEY_PROBE_RATE_LIMITED` + `retryAfter`，不发上游。
- [x] 2.4 `a2a.js` / `cluster.js` / `prefs.js` 传 `clientIp(req)`，429 时设置 `Retry-After`。

## 3. 测试

- [x] 3.1 随机键洪水：阈值 3，前 3 次上游探测，后 7 次 429 且 `probeCalls === 3`。
- [x] 3.2 不同 IP 互不影响；同一 IPv6 /64 的两个接口地址共享桶，不同 /64 与不同 IPv4 各自独立。
- [x] 3.3 窗口过后恢复（窗口 20ms，等待后再次探测成功）。
- [x] 3.4 `clientIp` 取 XFF 最右、忽略左侧伪造、IPv6 掩到 /64、`::ffff:` 归一。

## 4. 验收

- [x] 4.1 `NODE_ENV=test node --test scripts/test-wanxing-facade.mjs` 全绿（含既有用例不退化）。
- [x] 4.2 `openspec validate fix-unauth-key-probe-rate-limit --strict` 通过后归档。
