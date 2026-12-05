# Design

## chatVerdict 加 disabled

`agentState` 已返回 `disabled`（`a2a.js:867`，注释记录了 2026-11-24 的假绿事故）。改动只在消费侧：

```js
// selfservice.js:615 之前
const state = agentState ? await agentState(slug).catch(() => null) : null;
const verdict = state?.exists
  ? chatVerdict({ slug, visibility: state.visibility, paused: state.paused, disabled: state.disabled })
  : { chatable: false, reason: "未部署或部署信息不可达" };

// chatVerdict 内，paused 之后加：
if (entry.disabled === true) return { chatable: false, reason: "agent 已被禁用（registry 条目未启用）——重新启用后开放对话" };
```

顺序：disabled 在 paused **之后**（暂停更常见，先报）还是之前？两者互斥性未知，取"更具体者优先"：disabled 是 registry 级、paused 是 metadata 级。定 disabled 先判，因为它决定对话车道直接 403（比"暂停"更硬）。

## effectiveWithinSecs 透传

paas 的 deploy 响应已有 `effectiveWithinSecs`（`lib/agent-serving.js:1041`）。门面 `deployPackCore` 的返回体（`selfservice.js:320-330`）只回 `deployed[] / version`；加 `effectiveWithinSecs: doc?.effectiveWithinSecs ?? null`（不在门面臆造默认值——缺就显示未知，见 spec）。

前端 `DeployWizard.jsx:258` 的结果步：有值 → "已部署 v{version}，≤{n/60} 分钟内生效"；无值 → "已部署 v{version}（生效时间未知）"。在窗口内不显示绿色"在役"。

## 结构化错误渲染

`DeployWizard.jsx` 现在 `d.error?.message || d.error`。改为：

```jsx
<DeployError d={d} />
```
- 若 `d.code` 已知：按 code 映射文案 + 渲染 `d.panelUrl`（<a>）/ `d.hosted`（列表）。
- 未知 code：显示 message，并标 `code`。

已知 code 集合（后端已产）：`FLEET_AT_CAPACITY`、`HARNESS_NOT_HOSTED`、`HARNESS_NOT_DECLARED`、`BILLING_KEY_REQUIRED`、`INSUFFICIENT_BALANCE`、`PACK_...`（其余从后端 `packs.js` 汇总一次再定闭集）。闭集与后端对拍（同 `classify-turn-failure-causes` 的手法）。

## 部署尝试留痕（可选层）

最小实现：门面 `recordDeployAttempt` 写一张 `deploy_attempts`（email, pack_id, version, at, status, code），列表路由 `GET /api/wanxing/v1/console/my/deployments`。若本变更窗口不做，则至少把 `code` 写进既有日志并可 grep ——但那不满足 spec「可查询的记录」，所以要么做表，要么把 spec 这条降为非目标。**决定**：做表（轻量，一张 + 一个读路由）。

## 风险

- 前端 Wizard 改动面广（错误渲染 + 结果步 + share 卡），逐块改、每块有红绿对照。
- 部署尝试表若是新表，注意 db 迁移与保留期；不做清理会成为又一张无限增长表——加一个 90 天保留即可。
