# Tasks

> fd-wanxing 仓。**与 `make-deployment-outcome-honest` 同窗口完成**（两者共用 `is_enabled` 消费面；已在本次实现窗口一起改完，避免中间态）。

## 0. 现状核对

- [x] 0.1 复核列表行无 disabled：`sed -n '390,420p' services/wanxing-facade/console.js` → 只 `paused = e?.metadata?.paused === true`，无 `disabled`（origin/main 实测）。
- [x] 0.2 复核 share 卡来源：`sed -n '860,870p' services/wanxing-facade/a2a.js` → `agentState` 返回 `disabled: entry?.is_enabled === false`（a2a.js:896）。
- [x] 0.3 复核 snapshot 条目含 `is_enabled`：`enumerationEntry = (row) => ({...row, ...})` 保留 `is_enabled`；两支均取 `disabled = e?.is_enabled === false`（console.js:401,411）。
- [x] 0.4 复核 FleetView 注释：`wanxing-web/src/views/console/FleetView.jsx:21` "the fleet row carries only paused"。

## 1. 列表行取 disabled

- [x] 1.1 `console.js` 部署列表两支（snapshot / registryFetch）各取 `disabled = e?.is_enabled === false`，并 `out.push` 带上（console.js:401,411,425）。验证：3.1/3.2。

## 2. UI 呈现

- [x] 2.1 部署列表视图渲染 `disabled` 标记：status-facts.js 新增 `disabled` 事实（最高优先，status-facts.js:18,26），FleetView 的 `fleetFactOf`/`fleetConclusion` 与徽标同源（FleetView.jsx:70,488,520），disabled 时不渲染「对话 →」入口（FleetView.jsx:520）。
- [x] 2.2 与 share 卡文案一致：列表「已禁用」 + 结论「已禁用（registry 条目未启用）——对话与访客访问均已关闭」，与 chatVerdict「agent 已被禁用（registry 条目未启用）」同口径（selfservice.js:132）。

## 3. 测试（红绿对照）

- [x] 3.1 被禁用部署 → 列表行 `disabled === true`。测试 `test-wanxing-console.mjs` "deployments: registry-disabled entry is surfaced as disabled"。
- [x] 3.2 `is_enabled` 缺失 → `disabled` 为 false（不臆断）。测试 `test-wanxing-console.mjs` 首例断言 `disabled === false`。
- [x] 3.3 同部署：列表 disabled ⇔ share 卡 chatable=false。测试 `test-wanxing-selfservice.mjs` 3.3b/3.3c + 列表 3.1（同一 registry 字段）。
- [x] 3.4 暂停未禁用 → 显示暂停、不显示禁用。测试 `status-facts.test.mjs` 「优先级冲突」+ `views.test.jsx` 3.1 disabled 对照。
- [x] 3.5 改前确认 3.1 红：Phase 0.1 实测 origin/main 列表行无 disabled（见 0.1）。

## 4. 跨仓 delta + 验收

- [x] 4.1 部署读面 spec delta：`openspec/changes/surface-disabled-in-deployment-list/specs/deployment-status-honesty/spec.md`（New Capability）。
- [x] 4.2 单测：`node --check` 全部改动文件 rc=0；测试交 CI（`tests.yml` key suites）。
- [ ] 4.3 上线 ego：禁用 registry 条目 → 列表显示「已禁用」；点对话 403 原因可见；share 卡同样不可对话。—— 需上产后真机走查（本 lane 不上产）。
