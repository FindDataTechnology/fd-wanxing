# Proposal

## Why

mission 的核心承诺之一（`openspec/specs/mission-definitions`）是「mission 级成本闸在派发边界拒绝超支」。这条闸的依据是 `store.missionSpent(missionId)`——从 `wanxing_usage WHERE mission_id = ?` 求和。`missions.js:170` 用它拒派发：`if (store.missionSpent(mission.id) >= mission.costCapMinutes)`。

问题：**mission 的执行回合根本不进这笔账。**

### 链断在哪

1. mission 的执行回合跑在 runner 上，其 session 名是 `srv-mission-<msn_…>`（`a2a.js:215`、`paas/agent-runner/manager.js:1026` 都自述「mission dispatches arrive as srv-mission-<id>」）。
2. 但 runner 的 `turn_ended` 载荷（`paas/agent-runner/manager.js:1081` 成功支、`:1140` 失败支）只带 `session`，**不带 `mission_id`**。
3. observer 的摄入（`services/fleet-observer/observer.js:680`）读的是 `e.payload?.mission_id` → 对执行回合恒 `undefined` → `if (!mid) continue;` → 执行回合的分钟数不计入 mission 账。
4. 于是 `missionSpent` 只统计到 façade 自己写的那条**派发行**（dispatch 本身，分钟约等于 0）。

### 后果

一个 mission 的 `costCapMinutes` 是真实成本的期望上限，但闸只看到「派发」那一瞬的记账，看不到 planner 随后调起的每一次执行回合。所以：**mission 可以烧掉远超上限的预算而永不触发成本闸**。`a2a.js:211` 的注释其实自己承认了这一点——「Execution turns run upstream of the facade, so `missionSpent` in practice only sees the dispatch row」。

而编排这套的 `unify-wanxing-cost-truth`（`observer.js:677` 注释）以为「each settled report carries its mission_id」就够了——但 settled 报告的 mission_id 同样来自 façade 侧 a2a 回合的 `row.missionId`，执行回合（不经 façade）不产生带 mission_id 的 settled 报告。

### 为什么这条值得单独提

`fix-mission-cost-cap` 已修过「owner 绑定」（防止他人冒名 inflate），但没修「执行回合不进账」这个更根的问题——闸的**分子**（spent）系统性偏小，闸几乎恒不触发。这是「判据域比它的名声窄」的实例：成本闸声称约束整个 mission，实际只约束派发。

## What Changes

- **runner 传播 mission id**：`turn_ended` 载荷 SHALL 携带回合所属 mission 的 id（可从 session 名 `srv-mission-<id>` 派生，或由 dispatcher 显式传入），使 observer 能归账执行回合。
- **observer 归账执行回合**：既有 `payload.mission_id` 读取路径 SHALL 在缺失时按 session 名 `srv-mission-<id>` 派生（不新增第二套真源——session 名已是既有事实）。
- **成本闸基于真实花费**：`missionSpent` 的求和基数 SHALL 包含执行回合的分钟数，使 `missionSpent >= costCapMinutes` 反映真实花费；闸 SHALL 在派发边界可靠拒绝超支。
- **判据**：一条——一个执行回合（session `srv-mission-<id>`）跑完后，`missionSpent` 增加该回合分钟数；一条——当执行回合把 spent 顶到 cap 时，下一次派发被拒。

## Capabilities

### New Capabilities

- `mission-cost-cap`：mission 的成本闸必须以真实花费（含执行回合）为基数，而非只统计派发行。

### Modified Capabilities

无（本仓自有；`mission-definitions` 的 delta 随实现提交，见 tasks 4.1）。

## Impact

- `fd-wanxing/services/fleet-observer/observer.js`：`missionMinutes` 归账时，`payload.mission_id` 缺失则从 `payload.session`（`srv-mission-<id>`）派生。
- `fd-wanxing/services/wanxing-facade/store.js`：`missionSpent` 是否已含执行回合取决于 `wanxing_usage.mission_id` 是否被填——若执行回合走 observer 而非 `wanxing_usage`，需确认闸读的是哪张表（见 design 的取舍）。
- `paas/agent-runner/manager.js`：`turn_ended` 带 `mission_id`（派生或传入）。
- 测试：执行回合后 missionSpent 增长；顶到 cap 的派发被拒。

**Non-goals**：不改 mission 的状态机与派发契约；不改 owner 绑定（`fix-mission-cost-cap` 已做）；不对历史 mission 追溯补账（新回合起正确计入即可）。只修「执行回合不进 spend、闸几乎不触发」这一条。