# Proposal

## Why

套装「一键部署」强制单键，多 agent 包必被 facet 拒收；auto-mint 又被 UI 挡住：

- `services/wanxing-facade/selfservice.js:255`：套装路由把**同一个 billingKey** 映射给该条目所有 serving agent（`billingKeys: Object.fromEntries(selected.map(id => [id, billingKey]))`）。
- facet 契约 `gateway/packs.js:2698`：`keyInvalid("duplicate", "one key cannot serve two agents of this pack — create one per agent in the panel")` → 整条 entry 400 拒收。
- UI `wanxing-web/src/components/BundleDeployDialog.jsx:62` `disabled={busy || !billingKey}`：key 为空时禁用提交，堵死了后端本就支持的 auto-mint 默认路径（`packs.js:2728`，单包向导 `DeployWizard.jsx` 默认 `billingMode="auto"`）。
- 真数据：线上公开目录有 2 个多 serving-agent 包——`柏讯 · 投研三镜头`（3 agent）、`研发评审小队`（8 agent），均为 public 且在套装 picker 可选。测试 `scripts/test-wanxing-collections.mjs:219-220` 反而固化了错误形状（stub facet 不校验，真 facet 拒）。

后果：公开套装一键部署在真实多 agent 包上是坏的，且默认 auto 路径被封死。

## What Changes

- 套装弹窗允许空 key（复用单包向导的 auto/manual 二态）；空 key 时后端走 auto-mint，多 agent 包即可成功。
- 用户坚持填 key 且 entry 为整包多 agent 时，facade 提前判 `serving.length>1` 给可执行提示（「改用 auto，或按 agent 拆条目」），不等到 facet 400 后说「去面板每 agent 建一键」。
- 修测试：stub facet 按真实契约校验 duplicate key，暴露该形状。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。修复套装部署键语义，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/wanxing-facade/selfservice.js`、`wanxing-web/src/components/BundleDeployDialog.jsx`、`scripts/test-wanxing-collections.mjs`。
- 影响人群：部署多 agent 套装的使用者。

**Non-goals**：不改 facet 的「一 key 一 agent」契约；不改单包向导。
