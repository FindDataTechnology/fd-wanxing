# Tasks: metrics-scrape-cache

## 1. 实现（us-wxr-metrics-scrape-cache）

- [x] 1.1 `services/fleet-observer/observer.js`：`metricsCacheMs` 选项 + TTL 缓存 + 并发单飞 + 响应头（hit/miss、Age、Cache-Ms、Coalesced）
- [x] 1.2 `services/fleet-observer/observer.js`：`WANXING_METRICS_CACHE_MS` env（`0` 关闭缓存）
- [x] 1.3 `scripts/test-deploy-probes.mjs`：A3 用例（命中/过期/并发/单飞/关闭缓存）

## 2. 验证（2026-12-31 实测）

- [x] 2.1 `node --test scripts/test-deploy-probes.mjs` → 12/12 pass
- [x] 2.2 `node scripts/test-wanxing-runtime-stories.mjs --story us-wxr-metrics-scrape-cache --scenario A1` → `pass`

## 3. 备注

- 单飞断言用慢 registry（60ms）harness 才能真正观测到合并；只用快依赖时 5 个并发抓取也可能依次完成，测不出单飞。
