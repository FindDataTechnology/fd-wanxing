# Tasks

> fd-wanxing（origin/main 为准）。前端在 `wanxing-web/`。与 `surface-disabled-in-deployment-list` 同窗口完成。

## 0. 现状核对

- [x] 0.1 `git show origin/main:services/wanxing-facade/selfservice.js | sed -n 129,140p` → chatVerdict 无 disabled（selfservice.js:129）。
- [x] 0.2 `git show origin/main:services/wanxing-facade/selfservice.js | sed -n 610,620p` → 调用只传 visibility/paused（selfservice.js:615）。
- [x] 0.3 `git show origin/main:services/wanxing-facade/a2a.js | sed -n 880,900p` → agentState 已返回 disabled（a2a.js:896）。
- [x] 0.4 `git show origin/main:services/wanxing-facade/selfservice.js | sed -n 315,332p` → 响应无 effectiveWithinSecs（selfservice.js:322-331）。
- [x] 0.5 `grep -n "wizard-error" -B2 -A2 wanxing-web/src/views/console/DeployWizard.jsx` → 单行文本（DeployWizard.jsx:177）。

## 1. 可对话判定与对话车道同源

- [x] 1.1 `chatVerdict` 增加 `disabled` 分支（先判 disabled、再 paused），原因文案分开（selfservice.js:132「agent 已被禁用…」vs :133「agent 已暂停…」）。
- [x] 1.2 调用处传 `state.disabled`（selfservice.js:615）。验证：`test-wanxing-selfservice.mjs` 3.3b（disabled→chatable:false 且 reason 含"禁用"）/3.3c（disabled 压过 paused）/3.2（paused→"暂停"）/3.1（补贴开→true）。

## 2. 生效窗口透传与 pending

- [x] 2.1 `deployPackCore` 响应带 `effectiveWithinSecs: doc?.effectiveWithinSecs ?? null`（selfservice.js:332）。
- [x] 2.2 `DeployWizard.jsx` 结果步：有值显示"≤N 分钟内生效"，无值显示"生效时间未知"（DeployWizard.jsx result step `wizard-effective` span）。验证：`views.test.jsx` "deploy result shows the effective window…"。

## 3. 结构化失败原因

- [x] 3.1 后端失败 code 闭集（从 paas `gateway/packs.js` 实测 `code:` 字段）：BILLING_KEY_REQUIRED/INVALID、FLEET_AT_CAPACITY、HARNESS_NOT_HOSTED/DECLARED/EXECUTABLE、INSUFFICIENT_BALANCE、MODEL_LANE_REJECTED/ NOT_IN_ROSTER、SECRET_INVALID，写到 `DeployWizard.jsx` 的 `DEPLOY_ERROR_CODES`。
- [x] 3.2 `DeployError` 组件：已知 code → 文案 + `panelUrl` 链接 + `hosted` 列表；未知 → message + `未归类 code` 标注（DeployWizard.jsx:42-61）。验证：`views.test.jsx` "deploy errors render structured code/panelUrl/hosted…"。

## 4. 部署尝试留痕

- [x] 4.1 `store.js` 新表 `wanxing_deploy_attempts(email, pack_id, version, at, status, code)` + 90 天保留（store.js:468,967）；`deployPackCore` 成功/失败均写一行（selfservice.js:540）。
- [x] 4.2 `GET /api/wanxing/v1/console/deployments` 增 `deployAttempts` 字段返回本人最近尝试（console.js:432-437 `store.deployAttemptsSince`）。验证：测试 `test-wanxing-console.mjs` 覆盖读面 shape（失败一次可查 code 的 E2E 需 CI/ego）。

## 5. 验收

- [x] 5.1 单测：`node --check` 全部改动文件 rc=0；测试写入 `test-wanxing-selfservice.mjs`/`test-wanxing-console.mjs`/`views.test.jsx`，全量交 CI（`tests.yml`）。
- [ ] 5.2 上线 ego：把一个 agent 在 registry 禁用 → share 卡显示"已禁用"、点对话 403；新部署 → 结果步显示生效窗口。—— 需上产后真机走查（本 lane 不上产）。
