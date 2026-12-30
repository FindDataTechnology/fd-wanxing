# fleet-observability Specification

## ADDED Requirements

### Requirement: /metrics 抓取短 TTL 缓存与并发合并

`fleet-observer` 的 `/metrics` MUST 支持短 TTL 缓存（默认 1000ms，`WANXING_METRICS_CACHE_MS` 可调、`0` 关闭并保持读穿）；TTL 内重复抓取 MUST 返回同一 body 且不重复读取依赖存储；并发抓取 MUST 合并为一次依赖读；响应 MUST 声明 `X-Wanxing-Metrics-Cache`(hit|miss)、`X-Wanxing-Metrics-Age-Ms`、`X-Wanxing-Metrics-Cache-Ms`，发生合并时声明 `X-Wanxing-Metrics-Coalesced: 1`。

#### Scenario: A1 命中/过期/并发合并/关闭缓存四种抓取语义

- **GIVEN** 运行中的 observer，缓存开启（默认 1000ms）
- **WHEN** 运行 `node scripts/test-wanxing-runtime-stories.mjs --story us-wxr-metrics-scrape-cache --scenario A1`
- **THEN** 退出 0：TTL 内第二次抓取为 `hit` 且 `Age=0`、不再读 store；过期后重算并反映新租约计数；5 个并发抓取只读一次 store（慢依赖 harness 下 `coalesced>=1`）；`metricsCacheMs:0` 时两次抓取读穿 2 次
