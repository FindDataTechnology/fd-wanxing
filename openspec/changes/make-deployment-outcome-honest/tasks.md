# Tasks

> fd-wanxing（origin/main 为准）。前端在 `wanxing-web/`。

## 0. 现状核对

- [ ] 0.1 `git show origin/main:services/wanxing-facade/selfservice.js | sed -n 129,140p` → chatVerdict 无 disabled。
- [ ] 0.2 `git show origin/main:services/wanxing-facade/selfservice.js | sed -n 610,620p` → 调用只传 visibility/paused。
- [ ] 0.3 `git show origin/main:services/wanxing-facade/a2a.js | sed -n 880,900p` → agentState 已返回 disabled。
- [ ] 0.4 `git show origin/main:services/wanxing-facade/selfservice.js | sed -n 315,332p` → 响应无 effectiveWithinSecs。
- [ ] 0.5 `grep -n "wizard-error" -B2 -A2 wanxing-web/src/views/console/DeployWizard.jsx` → 单行文本。

## 1. 可对话判定与对话车道同源

- [ ] 1.1 `chatVerdict` 增加 `disabled` 分支（先判 disabled、再 paused），原因文案分开。
- [ ] 1.2 调用处传 `state.disabled`。
      验证：单测——`{disabled:true}` → chatable:false 且 reason 含"禁用"；`{paused:true}` → 原因含"暂停"；两者都否 + 补贴开 → true。

## 2. 生效窗口透传与 pending

- [ ] 2.1 `deployPackCore` 响应带 `effectiveWithinSecs: doc?.effectiveWithinSecs ?? null`。
- [ ] 2.2 `DeployWizard.jsx` 结果步：有值显示"≤N 分钟内生效"，无值显示"生效时间未知"；窗口内不给"在役"绿标。
      验证：组件测试——有值/无值两态文案不同。

## 3. 结构化失败原因

- [ ] 3.1 汇总后端失败 code 闭集（从 paas `gateway/packs.js` 的 `code:` 字段），写到 `wanxing-web` 或共享 JSON。
- [ ] 3.2 `DeployError` 组件：已知 code → 文案 + `panelUrl` 链接 + `hosted` 列表；未知 → message + code 标注。
      验证：单测——`INSUFFICIENT_BALANCE`+panelUrl 渲染出可点链接；未知 code 显示原 message 且标未归类。

## 4. 部署尝试留痕

- [ ] 4.1 `store.js` 新表 `deploy_attempts(email, pack_id, version, at, status, code)`，90 天保留；`deployPackCore` 成功/失败均写一行。
- [ ] 4.2 `GET /api/wanxing/v1/console/my/deployments` 返回本人最近尝试。
      验证：失败一次 → 列表可查该次与 code。

## 5. 验收

- [ ] 5.1 单测（chatVerdict、DeployWizard 组件、store）；全量交 CI。
- [ ] 5.2 上线 ego：把一个 agent 在 registry 禁用 → share 卡显示"已禁用"、点对话得 403；新部署 → 结果步显示生效窗口。
