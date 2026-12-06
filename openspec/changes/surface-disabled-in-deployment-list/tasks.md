# Tasks

> fd-wanxing 仓。**与 `make-deployment-outcome-honest` 合并实施**（两者都改 disabled 消费，建议共用 `effectiveChatable(entry)` 判定）。

## 0. 现状核对

- [ ] 0.1 复核列表行无 disabled：`sed -n '390,420p' services/wanxing-facade/console.js`（只 `paused = e?.metadata?.paused === true`）。
- [ ] 0.2 复核 share 卡来源：`sed -n '860,870p' services/wanxing-facade/a2a.js`（`agentState` 返回 `disabled: entry?.is_enabled === false`）。
- [ ] 0.3 复核 snapshot 条目是否含 `is_enabled`：`sed -n '28,32p' services/wanxing-facade/console.js`（`enumerationEntry = (row)=>row`）——核 registry snapshot 条目的字段形状；缺则走 else 分支 registryFetch 详情。
- [ ] 0.4 复核 FleetView 注释：`sed -n '21p' wanxing-web/src/views/console/FleetView.jsx`（fleet row carries only paused）。

## 1. 列表行取 disabled

- [ ] 1.1 `console.js` 部署列表两支（snapshot / registryFetch）各取 `disabled = e?.is_enabled === false`，并 `out.push` 带上。
      验证：3.1/3.2。

## 2. UI 呈现

- [ ] 2.1 部署列表视图渲染 `disabled` 标记（「已禁用」），且在 disabled 时不引导「去对话」。
- [ ] 2.2 与 share 卡文案一致（都用「已禁用/registry 未启用」口径）。

## 3. 测试（红绿对照）

- [ ] 3.1 被禁用部署 → 列表行 `disabled === true`。
- [ ] 3.2 `is_enabled` 缺失 → `disabled` 为 false（不臆断）。
- [ ] 3.3 同部署：列表 disabled ⇔ share 卡 chatable=false（一致）。
- [ ] 3.4 暂停未禁用 → 显示暂停、不显示禁用。
- [ ] 3.5 改前确认 3.1 红（当前列表无 disabled）。

## 4. 跨仓 delta + 验收

- [ ] 4.1 在 `fd-wanxing/openspec` 为部署读面相关 spec 提 delta（列表暴露禁用 + 与 share 卡同源）。
- [ ] 4.2 单测红绿。
- [ ] 4.3 上线 ego：禁用某部署的 registry 条目 → 「我的部署」列表显示「已禁用」；点对话得 403 且原因可见；share 卡同样不可对话。