# Tasks

## 1. 摄取与存储（先能收，再谈聚合）

- [ ] 1.1 `observer.js` 解析 `lease_id / attempt / credential_lane / latency.*`，类型不符或缺失存 `null`（不补 0）。
- [ ] 1.2 `store.js` 的回合表幂等追加可空列：`lease_id / attempt / credential_lane / queue_ms / spawn_ms / first_token_ms / tools_ms / settle_ms`。
- [ ] 1.3 迁移用 `PRAGMA table_info` 判存在；旧行保持 `NULL`；补一条“旧库升级后历史可读”的测试。

## 2. 聚合

- [ ] 2.1 `rollup_agent_hour` 增加 `avg_turn_ms / cold_wakes / warm_wakes / error_kinds_json`；无错误写 `NULL`。
- [ ] 2.2 新增 `rollup_harness_hour(hour, harness, turns, errors, p50_ms, p95_ms, cold_wakes, warm_wakes)` 并写入。
- [ ] 2.3 cold/warm 沿用既有 `wake_ms` 阈值，不新增阈值常量。

## 3. 观测 API

- [ ] 3.1 既有响应追加 `capacity` 块（窗口、turns、qps、avg_turn_ms、cold_wake_ratio、by_harness、lease_coverage、queue_depth、unknowns）；既有键不改。
- [ ] 3.2 缺失输入 → `null` + `unknowns`；加测试断言不会出现“未知写成 0”。

## 4. 容量读者

- [ ] 4.1 `scripts/capacity-report.mjs`：读 rollup，按 `ceil(QPS × 平均回合秒 / 每进程会话数)` 计算；打印公式与参数来源。
- [ ] 4.2 产出 JSON + Markdown 到 `CAPACITY_OUT_DIR`；退出码 0/2/1 按 design D5。
- [ ] 4.3 用真实 2h 数据跑一次，确认“数据不足”与“超阈值”两条路径都能触发。

## 5. 验收

- [ ] 5.1 事件带新字段与不带新字段各跑一遍，旧统计不变。
- [ ] 5.2 报告在 turns=0 时退出码 2，在超阈值时退出码 1。
- [ ] 5.3 `openspec validate fleet-capacity-readers --strict` 通过。

## 6. 文档

- [ ] 6.1 观测面一页纸补：新增字段、capacity 块、报告公式、退出码语义。
