# Tasks

> paas/agent-runner（gitee/main 为准）与 fd-wanxing（origin/main 为准）。与 `observe-harness-dimension` 共享 stats.db 迁移，先跑完那边的迁移或合并。

## 0. 现状核对

- [ ] 0.1 `cd paas && git show gitee/main:agent-runner/manager.js | grep -n "export function turnErrorKind" -A8` → 无 `-32004` 分支。
- [ ] 0.2 `git show gitee/main:agent-runner/manager.js | grep -n "spawnFailures"` → 3 处（声明/增/删），无读。
- [ ] 0.3 `cd fd-wanxing && grep -n "deriveFleetHealth" -A10 services/fleet-observer/observer.js` → 未传 `causeByAgent`。
- [ ] 0.4 `grep -n "cold_start" wanxing-web/src/views/console/shared.jsx` → 有标签、后端无生产者。

## 1. 词表数据

- [ ] 1.1 新增共享词表（`error-kinds.json`），键 = 后端可产出的原因闭集 + `unclassified`。
- [ ] 1.2 对拍脚本：`turnErrorKind` 的返回字面量 ⊆ 表键；前端 import 键集合 == 表键。挂 CI。
      验证：刻意删一个键 → 判红点名。

## 2. 后端分类

- [ ] 2.1 `turnErrorKind` 增加 `if (e?.code === -32004) return "cold_start";`；确认没有把冷启动包装成 `-32002` 的分支。
      验证：单测——`{code:-32004}` → `cold_start`；`{code:-32002}` → `child_exit`。
- [ ] 2.2 `#spawnFailures` 接读：连续 N 次冷启动失败 → health cause 带出（或按所选方案删除并记理由）。
      验证：构造连续失败 → health cause 反映。

## 3. 存储原因

- [ ] 3.1 `usage_rows` 加 `error_kind` 列（迁移，与 harness 维度迁移协调）；`/ingest` 从 `payload.error_kind` 写入。
      验证：投一批失败回合 → 列保存原因；旧行 NULL → 读面按 `unclassified` 处理。
- [ ] 3.2 新增 `recentErrorKindByAgent(store, windowStartMs)`：每 agent 最近一次 error_kind（含 unclassified 判定）。

## 4. 健康消费

- [ ] 4.1 `observer.js:159` 调用 `deriveFleetHealth` 时传 `causeByAgent`。
- [ ] 4.2 **causeByAgent 取值必须先映射到权威 `ERROR_KINDS`**（`paas/server/fleet-events.js:25`），MUST NOT 把 runner 的私有名字直接喂进 health。runner `turnErrorKind` 现产 `child_exit`/`llm_failed`/`billing_unconfirmed`（`manager.js:2491-2495`）——均在权威枚举之外。映射（根 spec `fleet-turn-outcome:41`）：`llm_failed→model_upstream`、`billing_unconfirmed→budget`、`child_exit→other`（它是 status:interrupted 的形态，非分类），无分类→`other`。若本 change 确需表达「冷启动」，SHALL 先把 `cold_start` 加进权威 `ERROR_KINDS`（一处扩展、一处消费），MUST NOT 只在 health 侧造一个新名字而权威枚举仍不认它。
      验证：单测——runner 的四种 error_kind 经映射后每个都落在 `ERROR_KINDS` 内；`cold_start` 若启用则同时在 `ERROR_KINDS` 里。
- [ ] 4.3 `health.js` 的 `cause` 取值：闭集原因或 `null`（无失败）；`unclassified` 时附原始错误码（若有）。
      验证：单测——冷启动失败 agent 的 health.cause === "cold_start"（且 `cold_start` ∈ ERROR_KINDS，见 4.2）。

## 5. 前端

- [ ] 5.1 `shared.jsx` 标签对象改为 import 共享词表；删除硬编码四值表。
- [ ] 5.2 `StatsView.jsx` / `FleetView.jsx` 均用同一函数。
      验证：后端产出 `child_exit` → 界面显示对应中文标签，不出现"原因未归类"。

## 6. 验收

- [ ] 6.1 单测（manager 分类、health cause、对拍脚本）；全量交 CI。
- [ ] 6.2 上线后：制造一次冷启动失败（指向不存在的 harness 二进制），驾驶舱显示"冷启动失败"而非"原因未归类"。
