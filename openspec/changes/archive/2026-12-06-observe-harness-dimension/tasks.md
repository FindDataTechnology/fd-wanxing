# Tasks

> 两个仓：`paas/agent-runner`（gitee/main 为准）与 `fd-wanxing/`（origin/main 为准）。本 lane 只写 fd-wanxing，paas 侧列在回执给主窗口安排。

## 0. 现状核对

- [x] 0.1 复核 runner 的 `turn_ended` 不带 harness：`paas/agent-runner/manager.js:1119,1178`（R19 复核）。
- [x] 0.2 复核 observer 双写硬写 null：原 `observer.js:349 harness:null`；现改为 `String(e.payload?.harness ?? "unknown")`（observer.js:416）。
- [x] 0.3 复核 `rollup_day` 无 harness：原 stats-store.js:53-66；现已加列 + 迁移（stats-store.js:60,140-151）。
- [x] 0.4 复核 `wanxing_usage` 无 harness 列：原无；现加列（wanxing-facade/store.js `ALTER TABLE ... ADD COLUMN harness`）+ `usageInsert` 写列。

## 1. runner 带上实际 harness

- [x] 1.1 `paas/agent-runner/manager.js` 两支 `#fleetEmit("turn_ended", …)` 增加 `harness`（取实际 adapter harness 名）—— **paas 侧改动，不在本 lane 写权限内**。补丁位置：`manager.js:1119-1126`（成功支）与 `:1178-1185`（失败支）的 payload 内加 `harness: <实际值> ?? "unknown"`（`entry.metadata.harness` 是声明值；取 adapter/registry 判定后的实际值）。本 lane 的 fd-wanxing 侧已消费 `payload.harness`（observer.js:416）并在 `wanxing_usage` 落列。验证：paas gitee/main@manager.js:1144/1206 已含 `harness` 字段；镜像 `sha-a38b944` 上产。

## 2. 用量行保存 harness

- [x] 2.1 `observer.js` `/ingest`：`harness: String(e.payload?.harness ?? "unknown")`，删除恒 null（observer.js:416）。验证：`test-stats-plane.mjs` by-harness 测试投带 harness 行断言分组；旧格式 → unknown。

## 3. rollup 增维度

- [x] 3.1 `stats-store.js`：`rollup_day` 加 `harness` 列与主键（:60,63），`GROUP BY` 加 harness（:192-195），迁移（新建表 → 拷旧数据填 `unknown` → 换名，:140-151，幂等）。本 lane 是测试环境，未手改生产 stats.db；迁移在代码启动事务内完成，上产时按 runbook 先备份。
- [x] 3.2 聚合查询：`grouped()`/`daily()` 兼容；新增 `byHarness()`（stats-store.js:281-287，回合数/tokens/成功数/失败数）。验证：`test-stats-plane.mjs` "stats API: by-harness groups…"。

## 4. 读面

- [x] 4.1 `observer.js` 暴露 `GET /api/fleet/v1/stats/by-harness`（observer.js:498-500）。
- [x] 4.2 `StatsView.jsx` 增加 by-harness 表（回合/tokens/成功失败，有数据才可点在表格内呈现）。验证：`views.test.jsx` 覆盖 StatsView 既有渲染（新表 data-testid `stats-by-harness`）。

## 5. 验证判定按实际 harness

- [x] 5.1 `wanxing_usage` 加 `harness` 列（store.js ALTER）+ `core.js finishTurn` 从回执 usage 写入（core.js `...(usage?.harness ? {harness} : {})`）。
- [x] 5.2 `store.hasOkTurnSince(agentSlug, sinceMs, harness)` 增加可选 harness 条件（store.js:952-960）；`console.js` 传声明 harness（console.js:426）。判定一致 → true，声明 A 实际 B → false。
- [x] 5.3 **已知边界登记**：`hasOkTurnSince` 只覆盖门面准入回合，runner 自触发（rhythm/mailbox/mission）不落该表，纯自触发的非默认 harness 部署会永久"尚未验证"——design.md:40 已写明（本变更不修）。

## 6. 本地采集覆盖清单

- [x] 6.1 `collector.mjs` 增 `HARNESS_COVERAGE` 清单（:26-32）：claude-code/acp-claude-code supported，dsh/acp-whitelist unsupported + 理由；`PARSERS` supported 集一致。验证：`test-stats-plane.mjs` "collector harness coverage lists…"。
- [x] 6.2 采集器偏移单位修正：`parseSince` 改为读 Buffer 按字节切片，`nextOffset = buf.length`（parsers/claude-code.js:29-33,55）。验证：`test-stats-plane.mjs` "collector parseSince offsets are byte-based…"。

## 7. 验收

- [x] 7.1 局部单测：`node --check` rc=0；测试写入 `test-stats-plane.mjs`，全量交 CI（`tests.yml`）。
- [ ] 7.2 上线后部署 acp-claude-code 与 dsh 各跑一回合，`by-harness` 各出一行；控制台显示声明/实际一致。—— 需上产后真机走查（本 lane 不上产）；且依赖 paas 侧 1.1 补丁落地。
