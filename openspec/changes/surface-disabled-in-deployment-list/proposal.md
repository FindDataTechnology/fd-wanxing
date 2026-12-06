# Proposal

## Why

2026-11-24 的假绿事故：一个 agent 被 registry 禁用（`is_enabled: false`）后，share 卡仍显示「可对话」，点进去 403 `AGENT_DISABLED`。`make-deployment-outcome-honest` 已针对**share 卡**修这条（`chatVerdict` 消费 `state.disabled`）。

但**「我的部署」列表是同一个事故的另一个未被修的消费点**。`services/wanxing-facade/console.js:390-420` 的部署列表行只取 `paused` 与 `harness`：

```js
out.push({
  slug, agentPath, packId, agentId, version, name, visibility,
  paused,            // ← 有
  harness, harnessVerified, memory,
  // disabled ——没有
});
```

`paused` 取的是 `e?.metadata?.paused === true`。而 `disabled` 是 `e?.is_enabled === false`（registry 级，`agentState` 在 `a2a.js:867` 早已返回它）。列表行**能拿到**这个字段（else 分支已经 `registryFetch('/api/agents' + agentPath)` 取详情），只是没取、没吐。

### 后果

一个被禁用的 agent 在「我的部署」列表里显示为**正常**（`visibility: public`、`paused: false`、没有任何禁用标记），用户点进去对话 403。这与 share 卡的假绿同源同形，只是发生在列表这个消费点。`FleetView.jsx:21` 的注释也印证：「the fleet row carries only `paused`」——列表面只认 paused。

### 为什么在途 change 没覆盖

`make-deployment-outcome-honest` 的 Impact 只列了 `chatVerdict`（share 卡）与部署失败 code 透传；它的 design 明确「改动只在 share 卡的消费侧」。列表行（`console.js` 部署列表）不在其列。两者是同一条「disabled 假绿」的两处消费点，一条修了、一条没修。

## What Changes

- **列表行消费 `disabled`**：`console.js` 的部署列表每行 SHALL 取并吐出 `disabled`（`e?.is_enabled === false`），与 `paused` 并列。
- **UI 呈现**：部署列表在 `disabled: true` 时 SHALL 显示「已禁用（registry 条目未启用）」类标记，MUST NOT 让被禁用的部署看起来可正常对话。
- **与 share 卡一致**：同一 agent 的「可否对话」判断在列表与 share 卡 SHALL 同源（都考虑 `disabled`），MUST NOT 出现列表说正常、share 卡说不可对话的分叉。
- **判据**：一条——被禁用的部署在列表行 `disabled === true` 且 UI 有标记；一条——`is_enabled` 缺失时（旧 registry）`disabled` 为 `false`/未知而非猜测。

## Capabilities

### New Capabilities

- `deployment-status-honesty`：部署列表与 share 卡对「可对话/已禁用」的判断同源——被 registry 禁用的部署在任何读面都不显示为正常。

### Modified Capabilities

无（本仓自有；`harness-selection` / 部署读面相关 delta 随实现提交，见 tasks 4.1）。

## Impact

- `fd-wanxing/services/wanxing-facade/console.js`：部署列表行增 `disabled` 字段（snapshot 分行与 registryFetch 分行各取 `is_enabled`）。
- `fd-wanxing/wanxing-web/src/views/console/`（部署列表视图）：渲染 `disabled` 标记。
- 测试：被禁用部署的列表行含 `disabled:true`；UI 标记存在。

**Non-goals**：不改 share 卡（`make-deployment-outcome-honest` 负责）；不改 `agentState`（已返回 disabled）；不新增禁用/启用动作。只让列表这个第二消费点与 share 卡同源。