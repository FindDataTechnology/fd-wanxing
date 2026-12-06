# Design

## 取证

### 闸读 wanxing_usage；执行回合落 usage_rows（两张表）

闸：`missions.js:170` `if (store.missionSpent(mission.id) >= mission.costCapMinutes)`。

`missionSpent`（`store.js:1074`）：

```js
missionSpent(id) {
  const r = db.prepare(`SELECT COALESCE(SUM(m), 0) AS m FROM (
    SELECT MAX(minutes_billed) AS m FROM wanxing_usage WHERE mission_id = ?
    GROUP BY CASE WHEN idem_key <> '' THEN idem_key ELSE id END
  )`).get(String(id || ""));
  return r.m;
}
```

`wanxing_usage` 是 **façade 自己的账单表**，由 façade 的 a2a/chat 结算路径（`a2a.js:1075` `note("settled", …, {mission_id: row.missionId})` → store 写行）填充——即**经过 façade 的回合**。

执行回合（mission 的 planner 调起的下游 agent 回合）跑在 **runner**，其用量经 `turn_ended` 事件进 **observer 的 `usage_rows`**（`observer.js:361` `statsStore.recordUsage(usageRows)`），**从不写 `wanxing_usage`**。

所以闸读的表，结构上不收录执行回合。`a2a.js:211` 注释承认：「Execution turns run upstream of the facade, so `missionSpent` in practice only sees the dispatch row」。

### 两个叠加的断点

1. **表错位**：闸读 `wanxing_usage`，执行回合在 `usage_rows`。即使 mission_id 传得完美，闸也看不到。
2. **mission_id 未传播**：runner `turn_ended`（`paas/agent-runner/manager.js:1081/1140`）不带 `mission_id`，所以 `usage_rows` 里的执行回合行也无法关联 mission（`observer.js:680` 读 `payload.mission_id` 得 undefined）。

两者都要修，闸才真正生效。

### 执行回合的 mission 身份是既有事实

mission 的执行回合 session 名是 `srv-mission-<msn_…>`（`a2a.js:215` 的正则 `/^(?:mission:|srv-mission-)(msn_[A-Za-z0-9]+)$/`；`paas/agent-runner/manager.js:1026` 自述）。所以 mission id 可从 session 名派生，无需新真源。

## 改法

### 1. 让执行回合的 usage 能被归属到 mission

两种落点，择一（design 主张 A）：

**A. observer 派生 + 闸改读 usage_rows 的 mission 聚合**
- observer 归账时：`mid = payload.mission_id ?? missionIdFromSession(payload.session)`；把 `srv-mission-<id>` 派生成 mission id。
- 闸改读一个包含执行回合的聚合（observer 已有 `missionMinutes` / `kindSince(["settled"])` 聚合，`observer.js:677`）。façade 需能读到这个聚合——通过 observer 的既有 mission_spend 事件（`observer.js:687` `kindSince(["mission_spend"])`）。

**B. 执行回合回写 wanxing_usage**
- 让 runner 的 turn_ended（带 mission_id）经 observer 同时写一行 `wanxing_usage`。
- 问题：跨进程写另一个服务的库，破坏「wanxing_usage 由 façade 独占写」的所有权纪律。**不主张**。

主张 A：保持 `wanxing_usage` 由 façade 独占，闸改为读「observer 聚合的真实花费」（façade 已通过 `mission_spend` 事件读到聚合，`observer.js:687` 附近就是这个路径，只需把执行回合算进去 + 闸用这个数）。

### 2. runner 传播 mission_id（让 usage_rows 有归属）

`turn_ended` 载荷加 `mission_id`（从 session `srv-mission-<id>` 派生，或 dispatcher 传入）。最小改动：在 runner 的 fleetEmit 处按 session 名派生一次。

### 3. 闸的基数

`missions.js:170` 的 `store.missionSpent` 改为「façade 派发行 + observer 执行回合」的合计，或直接用 façade 已缓存的 `mission_spend` 聚合（含执行回合后）。**闸必须基于合计**，而不是只看 `wanxing_usage`。

## 判据（改前必须红）

| 判据 | 反例 |
|---|---|
| 执行回合计入 spend | 跑一个 `srv-mission-<id>` 回合 → missionSpent 增加该回合分钟 |
| mission_id 从 session 派生 | usage_rows 行带 mission_id（源自 session 名） |
| 闸顶到 cap 即拒 | 执行回合把 spend 顶到 costCapMinutes → 下次派发被拒 |
| 不误归属 | 非 mission session 的回合不产生 mission_id |

## 风险

- **表所有权**：本变更明确不写 `wanxing_usage`（那是 façade 独占）。闸改读 observer 聚合，需确认 façade 能拿到该聚合（`mission_spend` 事件路径已存在，核其时效）。
- **session 名派生**：`srv-mission-<msn_…>` 是既有契约（`a2a.js:215` 正则钉住），派生安全；但若 session 名格式变更，派生会失效——tasks 里加一条对拍测试钉住格式。
- **时效**：observer 聚合是周期性上报（`mission_spend` 事件），闸若读「最新一次上报」可能滞后（`LIVE_FRESH_MS = 10min`，`observer.js` 附近）。窗口内可能超支一小段——可接受（比目前完全不生效好），tasks 记为已知边界。
- **与 `fix-mission-cost-cap` 边界**：那条修 owner 绑定（防冒名）；本条修「分子偏小/读错表」。互补，不重叠。