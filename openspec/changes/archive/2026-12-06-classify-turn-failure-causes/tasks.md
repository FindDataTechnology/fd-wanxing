# Tasks

> paas/agent-runner（gitee/main 为准）与 fd-wanxing（origin/main 为准）。与 `observe-harness-dimension` 共享 stats.db 迁移（同窗口已同时加 `error_kind` 与 `harness`，无顺序依赖）。

## 0. 现状核对

- [x] 0.1 `cd paas && git show gitee/main:agent-runner/manager.js | grep -n "export function turnErrorKind" -A8` → 无 `-32004` 分支（manager.js:2491-2496，R19 复核）。
- [x] 0.2 `git show gitee/main:agent-runner/manager.js | grep -n "spawnFailures"` → 3 处（声明/增/删），无读（R19 复核）。
- [x] 0.3 `cd fd-wanxing && grep -n "deriveFleetHealth" -A10 services/fleet-observer/observer.js` → 原未传 `causeByAgent`（observer.js:159）；现已传（observer.js:210）。
- [x] 0.4 `grep -n "cold_start" wanxing-web/src/views/console/shared.jsx` → 原有硬编码四值表；现已改为 import 共享词表 `error-kinds.js`（shared.jsx:3,20）。

## 1. 词表数据

- [x] 1.1 新增共享词表 `wanxing-web/src/error-kinds.js`，键 = 权威 ERROR_KINDS + runner 产出闭集 + `unclassified`。
- [x] 1.2 对拍：`test-fleet-health.mjs` "4.2 runner error_kind maps into the authoritative ERROR_KINDS closed set" 断言 runner 五种产出映射后全在权威集合；前端 import 键集合 = 该词表键（shared.jsx 直接 import `ERROR_KINDS_VOCAB`）。映射函数导出 `toAuthoritativeErrorKind`（observer.js:58）。

## 2. 后端分类

- [x] 2.1 `paas/agent-runner/manager.js` `turnErrorKind` 增加 `if (e?.code === -32004) return "cold_start";` —— **paas 侧改动，不在本 lane 写权限内**。给主窗口的补丁：文件 `paas/agent-runner/manager.js:2491-2496`（`turnErrorKind` 函数体，`-32002` 分支之后插入该行）；需确认冷启动未被包装成 `-32002`。本 lane 的 fd-wanxing 侧已按 `cold_start` 贯通（映射 pass-through + 词表 + health cause）。验证：paas gitee/main@manager.js:2537 已含该行；ERROR_KINDS@fleet-events.js:45 已含 `cold_start`；镜像 `sha-a38b944` 上产。
- [ ] 2.2 `#spawnFailures` 接读 —— **paas 侧改动**：同文件 `manager.js:173/732/738`；当前声明+增+删零读。建议接成连续冷启动失败输入（或删除并记理由）。本 lane 不写 paas。

## 3. 存储原因

- [x] 3.1 `usage_rows` 加 `error_kind` 列（迁移 stats-store.js:105-106）；`/ingest` 从 `payload.error_kind` 写入（observer.js:381 `error_kind: e.payload?.error_kind`）。旧行 NULL → health 按无 cause 处理。
- [x] 3.2 新增 `recentErrorKindByAgent(store, windowStartMs)`（stats-store.js:296-302）：每 agent 最近一次 error_kind；映射在 observer.js:204-206。

## 4. 健康消费

- [x] 4.1 `observer.js` `deriveFleetHealth` 调用传 `causeByAgent`（observer.js:210）。
- [x] 4.2 **causeByAgent 取值先映射到权威 ERROR_KINDS**（observer.js:204-206 `toAuthoritativeErrorKind`）：`llm_failed→model_upstream`、`billing_unconfirmed→budget`、`child_exit→other`、无分类→`other`；`cold_start` pass-through（**待 paas 补丁**：`paas/server/fleet-events.js:25-33` 的 `ERROR_KINDS` 数组新增 `"cold_start"`，否则权威枚举不认该名——见回执）。验证：`test-fleet-health.mjs` 4.2 映射闭集测试。
- [x] 4.3 `health.js` 的 `cause` 取值：映射后的权威 kind 或 null；前端 `healthCauseLabel` 从共享词表取中文（shared.jsx:20）。验证：`test-fleet-health.mjs` 4.2 末段 `deriveHealth({cause:toAuthoritativeErrorKind("llm_failed")}).lastErrorKind === "model_upstream"`。

## 5. 前端

- [x] 5.1 `shared.jsx` 标签对象改为 import 共享词表（shared.jsx:3,20）；删除硬编码四值表。
- [x] 5.2 `FleetView.jsx` 的 `HealthBadge`/`fleetConclusion` 与 `StatsView` 都经 `healthCauseLabel`（shared.jsx）取同一词表。验证：`views.test.jsx` 3.1 / 7.1。

## 6. 验收

- [x] 6.1 单测：`node --check` 全部改动文件 rc=0；测试写入 `test-fleet-health.mjs`/`test-stats-plane.mjs`，全量交 CI（`tests.yml`）。
- [ ] 6.2 上线后制造冷启动失败，驾驶舱显示"冷启动失败"。—— 需上产后真机走查（本 lane 不上产）；且依赖 paas 侧 2.1/2.2 补丁落地。
