---
lane: fix
stories:
  - us-wxr-metrics-scrape-cache
---

# Change: metrics-scrape-cache

## Why

`fleet-observer` 的 `/metrics` 每次抓取都会跑一遍就绪探测加三组存储读取。Prometheus 缩短抓取间隔（或多副本被抓）时，抓取频率会线性放大数据库负载，而指标本身并不需要秒级以下精度；这条在 v7 收口时被记为「`/metrics` 无缓存」的已知遗留。

## What Changes

- `services/fleet-observer/observer.js`：新增 `metricsCacheMs` 选项（默认 `Number(process.env.WANXING_METRICS_CACHE_MS ?? 1000)`）。
  - handler 内维护 `metricsCache`（body + 时间戳）与 `metricsInflight`：TTL 内直接命中；并发抓取共享同一次依赖读（单飞）；`metricsCacheMs=0` 时完全读穿，行为与改动前一致。
  - 响应头声明缓存语义：`X-Wanxing-Metrics-Cache: hit|miss`、`X-Wanxing-Metrics-Age-Ms`、`X-Wanxing-Metrics-Cache-Ms`，合并发生时 `X-Wanxing-Metrics-Coalesced: 1`。
- `scripts/test-deploy-probes.mjs`：新增 A3 用例（miss→hit 同 body 且 Age=0；过期 2000ms 后重算并反映新租约计数；5 个并发抓取只读一次 store；慢 registry harness 验证真单飞 `coalesced>=1` 且 `reads===1`；`metricsCacheMs:0` 时两次抓取读穿 2 次）。

## 判据口径（2026-12-31 实测）

- `node --test scripts/test-deploy-probes.mjs` → 12/12 pass（含 A3）
- `node scripts/test-wanxing-runtime-stories.mjs --story us-wxr-metrics-scrape-cache --scenario A1` → `pass`

## 已知遗留

- 缓存是进程内单实例的，多副本各自缓存（抓取方看到的是本副本指标，符合 Prometheus 语义）；未做跨副本共享。
- TTL 默认 1s 是与常见 scrape_interval 对齐的取值，未按抓取间隔自适应。
