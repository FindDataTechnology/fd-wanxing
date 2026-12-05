# Tasks

> 两个仓：`paas/agent-runner`（gitee/main 为准）与 `fd-wanxing/`（origin/main 为准）。

## 0. 现状核对

- [ ] 0.1 复核 runner 的 `turn_ended` 不带 harness：`cd paas && git show gitee/main:agent-runner/manager.js | sed -n 1115,1135p`（成功支）与 `:1175,1195p`（失败支）。
- [ ] 0.2 复核 observer 双写硬写 null：`cd fd-wanxing && git show origin/main:services/fleet-observer/observer.js | sed -n 340,360p`。
- [ ] 0.3 复核 `rollup_day` 无 harness：`git show origin/main:services/fleet-observer/stats-store.js | sed -n 53,66p`。
- [ ] 0.4 复核 `wanxing_usage` 无 harness 列：`git show origin/main:services/wanxing-facade/store.js | grep -n "ADD COLUMN harness\|CREATE TABLE IF NOT EXISTS wanxing_usage" -A20`。

## 1. runner 带上实际 harness

- [ ] 1.1 `agent-runner/manager.js` 两支 `#fleetEmit("turn_ended", …)` 增加 `harness`：取本回合实际 adapter 的 harness 名（`entry.metadata.harness` 是声明值；应取 adapter/registry 判定后的实际值）。无法判定时 `"unknown"`。
      验证：单测断言两支事件都含 harness；降级到默认 harness 时值等于默认值。

## 2. 用量行保存 harness

- [ ] 2.1 `fd-wanxing/services/fleet-observer/observer.js` 的 `/ingest`：`harness: String(e.payload?.harness ?? "unknown")`，删除恒 null。
      验证：投一批带 harness 的 `turn_ended` → `usage_rows.harness` 保存该值；旧格式 → `unknown`。

## 3. rollup 增维度

- [ ] 3.1 `stats-store.js`：`rollup_day` 加 `harness` 列与主键；`GROUP BY` 加 harness；迁移（新建表 → 拷旧数据填 `unknown` → 换名），先备份 `stats.db`。
      验证：同一 agent 两支 harness 产生两行；旧日期读数为 `unknown`，数值不变。
- [ ] 3.2 聚合查询：`grouped()`/`daily()`/`overview()` 兼容；新增 `by-harness`（回合数、tokens、成功数/失败数）。
      验证：单测构造跨 harness 行，断言 by-harness 正确分组。

## 4. 读面

- [ ] 4.1 `observer.js` 暴露 `GET /api/fleet/v1/stats/by-harness`。
- [ ] 4.2 `wanxing-web/src/views/console/StatsView.jsx` 增加 by-harness 视图（有数据才可点）。
      验证：真实数据下能列出每个 harness 的回合/用量/成功率。

## 5. 验证判定按实际 harness

- [ ] 5.1 `wanxing_usage` 加 `harness` 列；`core.finishTurn` 写入（runner 回执带 harness）。
- [ ] 5.2 `store.hasOkTurnSince(agentSlug, sinceMs, harness)` 增加可选 harness 条件；`console.js` 传声明 harness。
      验证：声明 A、实际 B 的成功回合 → `harnessVerified=false` 且读面标"实际 B（非声明）"；一致 → true。
- [ ] 5.3 **登记已知边界**（不在本变更修）：`hasOkTurnSince` 只覆盖门面准入回合，runner 自触发（rhythm/mailbox/mission）不落该表，纯自触发的非默认 harness 部署会永久"尚未验证"——在 design 与 spec 的注记里写明。

## 6. 本地采集覆盖清单

- [ ] 6.1 `services/stats-collector/` 增一处清单（代码常量或 JSON）：每个可执行 harness → `supported`（有 parser）或 `unsupported` + 理由。至少覆盖 dsh / acp-claude-code。
      验证：单测——清单里的 supported 集与 `PARSERS` 一致；unsupported 项带 reason。
- [ ] 6.2 采集器偏移单位修正（子代理取证的顺带缺陷）：`parseSince` 用字节偏移还是字符偏移要统一（`statSync().size` 是字节，`text.length` 是字符）；中文内容下会重复计入或漏计。
      验证：构造含中文的会话文件，跑两次断言不重复。

## 7. 验收

- [ ] 7.1 局部单测（observer/manager/stats-store）；全量交 CI。
- [ ] 7.2 上线后：部署一个 `acp-claude-code` 与一个 `dsh` agent，各跑一回合，`by-harness` 分别出现两行；控制台显示声明/实际一致。
