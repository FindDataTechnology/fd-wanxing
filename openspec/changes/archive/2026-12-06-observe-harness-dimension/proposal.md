# Proposal

## Why

「智能体跑在哪个 harness 上、跑得怎么样」是萬星作为运行管理平台的核心读面事实。今天它有一半是断的：

**一、用量维度里 harness 被丢在最后一跳。**
`usage_rows` 明确有 `harness TEXT` 列（`services/fleet-observer/stats-store.js:39`），本地采集车道（`/ingest/local`）会把 harness 写进去（`observer.js:391`）。但**平台 runner 的回合车道把它写成 `null`**：

- runner 的 `turn_ended` 事件载荷（`paas/agent-runner/manager.js:1119`、`:1178`）只有 `turn_kind / session / duration_ms / outcome / tokens / cpu_ms / mem_mb_ms`——**没有 harness 字段**；
- observer 的 `/ingest` 把它转成用量行时硬写 `harness: null`（`observer.js:349`）。

后果：一个部署在 `acp-claude-code` 上的 agent 与一个部署在 `dsh` 上的 agent，在用量事实表里**完全同形**。而 `rollup_day` 的 `GROUP BY` 与主键也不含 harness（`stats-store.js:160,163`），所以就算写入修好，按 harness 的聚合面仍然不存在。

**二、harness 抽取只有一个解析器。**
`services/stats-collector/collector.mjs` 的 `PARSERS = [claudeCode]`——本地采集只能从 Claude Code 的会话文件解析用量。萬星今天支持 14 个 install harness、3 个 execute harness（dsh / acp-claude-code / ACP 白名单任意）。采不到的那些 harness 的本地用量，在 `local:<harness>` 这个 agent 维度下**根本不存在行**，读面上与"该 harness 没跑过"不可区分。

**三、验证口径与用量口径是两条互不相通的链。**
`harness-selection` 规格要求"非默认 harness 的部署在首个成功回合前显示尚未验证，判定 SHALL 使用平台用量台账里该部署在部署时间之后的成功回合"。实现（`wanxing-facade/store.js:931` 的 `hasOkTurnSince`）查的是 `wanxing_usage`（门面自己的账单表），不是 observer 的 `usage_rows`；而 `wanxing_usage` 表本身**没有 harness 列**。也就是说：verification 只看"有没有成功回合"，看不出"是不是在**声明的那个** harness 上成功的"——一个 agent 声明跑在 A harness、实际被 runner 降级到 B harness 跑成功，标记照样会解除。

## What Changes

- **回合事件携带实际 harness**：runner 在 `turn_ended`（成功与失败两支）带上本回合实际驱动它的 harness 名；observer 把它写进 `usage_rows.harness`，不再恒为 null。
- **rollup 增加 harness 维度**：`rollup_day` 增加 `harness` 维度（GROUP BY 与主键），使"按 harness 的回合数/用量/成功率"成为可查询事实。历史行以空 harness 归入 `unknown` 桶，不重算旧数据。
- **验证口径必须基于实际 harness**：`hasOkTurnSince` 的判定加入"该成功回合的 harness 等于声明（或 override 后的）harness"；不一致时状态显示为"声明 A、实际 B"，而不是解除标记。
- **本地采集器覆盖所有 execute harness**：至少覆盖万星当前可执行的 harness 集合；无法解析的 harness MUST 以显式 `unsupported` 出现在一处清单里，而不是静默不采。
- **board/console 增加按 harness 的读面**：至少能回答"每个 harness 上有几个 agent、多少回合、成功率、最近一次成功回合"。

## Capabilities

### New Capabilities

- `harness-usage-dimension`：harness 作为用量事实与 rollup 的一等维度，从回合事件到读面的端到端契约；含"声明 harness ≠ 实际 harness"的标记规则。

### Modified Capabilities

无本变更窗口内的 delta（`fleet-observability` 与 `harness-selection` 的 delta 在 tasks 7.x 里按需复核后再落，避免与正在进行的 spec 工作冲突）。

## Impact

- `paas/agent-runner/manager.js`：两支 `turn_ended` 增加 harness 字段（从 adapter / registry 取实际名）。
- `fd-wanxing/services/fleet-observer/observer.js`：`/ingest` 的 usageRows 读取 `payload.harness` 而非硬写 null。
- `fd-wanxing/services/fleet-observer/stats-store.js`：`rollup_day` 增维度与迁移；聚合查询。
- `fd-wanxing/services/wanxing-facade/store.js` / `console.js`：`hasOkTurnSince` 加 harness 条件；console 暴露"声明/实际"。
- `fd-wanxing/services/stats-collector/`：新增 parser 或在清单里显式声明不支持。
- `fd-wanxing/openspec/specs/fleet-observability`、`harness-selection`：本仓 spec delta。

**Non-goals**：不改 harness 适配层本身的契约（`facet-kernel` 的 `ADAPTER_CAPABILITIES`）；不重算历史 rollup；不做跨 harness 的成本对比（先有维度，再有分析）。
