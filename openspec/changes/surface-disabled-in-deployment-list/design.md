# Design

## 取证

### 列表行只取 paused，不取 disabled

`services/wanxing-facade/console.js:390-420`（部署列表）：

```js
for (const d of scoped) {
  let name = null, visibility = null, paused = null, harness = null;
  const row = byPath?.get(d.agentPath);
  if (row) {
    const e = enumerationEntry(row);
    name = e?.name ?? null;
    visibility = e?.visibility === "private" ? "private" : "public";
    paused = e?.metadata?.paused === true;
    harness = …;
  } else {
    const r = await registryFetch(`/api/agents${d.agentPath}`);   // ← 详情，含 is_enabled
    if (r.ok) {
      const e = await r.json();
      … paused = e?.metadata?.paused === true; …                 // ← 仍未取 disabled
    }
  }
  out.push({ slug, …, paused, harness, harnessVerified, memory });  // ← 无 disabled
}
```

`disabled` 的权威来源是 `is_enabled`——`a2a.js:867` 的 `agentState` 早已返回 `disabled: entry?.is_enabled === false`，并在 `make-deployment-outcome-honest` 里被引为 2026-11-24 事故的证据。列表行的 `else` 分支已经 fetch 到同一份详情（`e`），拿 `e?.is_enabled` 是零成本，只是没取。

### 同事故两个消费点，只修了一处

- share 卡：`selfservice.js:615` → `chatVerdict({slug, visibility, paused})` 丢 disabled → `make-deployment-outcome-honest` 已立案修。
- 部署列表：`console.js` 行丢 disabled → **无 change 覆盖**（本条）。

`FleetView.jsx:21` 注释「the facade status is derived here because the fleet row carries only `paused`」——列表/舰队行的读面确实只认 paused。

### paused 与 disabled 是两个不同动作

- `paused`：`metadata.paused`——运营/部署者的暂停（软）。
- `disabled`：`is_enabled:false`——registry 条目级禁用（硬，对话车道直接 403 `AGENT_DISABLED`）。

两者可能在 UI 上同样显「停」，但成因与修复不同。列表只报 paused，被禁用的 agent 就「看起来在跑」。

## 改法

```js
// 两支都取
const paused = e?.metadata?.paused === true;
const disabled = e?.is_enabled === false;    // 新增
out.push({ …, paused, disabled, … });
```

UI（`wanxing-web` 部署列表）：`disabled` 为真时加「已禁用」标记，且不提供「去对话」入口（或点了明确 403 原因）。

### 与 share 卡同源

share 卡的 `chatable=false` 依据 `disabled`；列表的「可对话」也应据同一字段。两边读的是同一份 registry 详情（`agentState` / `registryFetch`），MUST 给出同一结论。

## 判据（改前必须红）

| 判据 | 反例 |
|---|---|
| 列表行含 disabled | 被禁用 agent 的列表行 `disabled === true` |
| UI 有标记 | 该行渲染「已禁用」 |
| 与 share 卡一致 | 同一 agent：列表说不可对话 ⇔ share 卡 chatable=false |
| 缺字段不猜 | `is_enabled` 缺失时 `disabled` 为 `false`（或 null），不臆断为 true |

## 风险

- **snapshot 条目形状**：snapshot 分支的 `e` 是否一定含 `is_enabled`——若 snapshot 只带部分字段，`disabled` 可能恒 false。tasks 0.x 核 snapshot 条目形状；取不到时退到 registryFetch 详情（else 分支已有）。
- **与 make-deployment-outcome-honest 合并**：两者都改「disabled 消费」，建议合并实施，共享一个「effectiveChatable(entry)」判定，避免列表与 share 卡各写一份。
- **旧 registry**：`is_enabled` 字段缺失时按「未知→不标禁用」（`=== false` 才标），不把缺失当禁用。