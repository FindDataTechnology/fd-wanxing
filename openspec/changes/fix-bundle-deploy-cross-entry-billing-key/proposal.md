# Proposal

## Why

M4「集合→部署」链：套装手填一个计费键会被静默绑到**所有条目**的 agent，违反「一键一 agent」计费归因规则——单包内守卫已修（`fix-bundle-deploy-multi-agent-key`），但**跨条目**这层没覆盖：

- `services/wanxing-facade/selfservice.js`：套装部署循环对**每个条目**各自转发同一个 `billingKey`（`:700-701`）；每条目 `selected` 只含 1 个 agent，故 `:254` 的 `if (billingKey && selected.length > 1)` 守卫永不触发。
- `paas/gateway/packs.js:2719-2740` 的重复键检查只在**本 pack 本次请求**的 `servingIds/deployIds` 内比（错误文案「one key cannot serve two agents of this pack」），跨条目/跨 pack 的同一键查不到。
- UI `wanxing-web/src/components/BundleDeployDialog.jsx` manual 模式允许粘贴单个 sk- 键套用全部条目，而下行提示却写「多 agent 条目不能共用一个键」——后端行为与自家文案相反。

结果：用户照 UI「按 agent 拆条目」做，仍是一键服务套装内 N 个 agent，破坏按 agent 归因。

## What Changes

- 套装 deploy 入口：`billingKey` 显式提供且（条目数 >1 或会部署的 agent 总数 >1）时直接 400，引导留空走自动铸键（每个 agent 自动一把）；与单 pack 的 `:254` 守卫同一口径。
- 或跨条目/跨 pack 的键唯一性在 facet 侧真校验（不只是单请求内）。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。补 `fix-bundle-deploy-multi-agent-key` 的跨条目互补面，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/wanxing-facade/selfservice.js`、`wanxing-web/src/components/BundleDeployDialog.jsx`。
- 影响人群：套装部署多 agent 的部署者（计费归因错）。

**Non-goals**：不改单 pack 内的守卫（已修）；不改 auto-mint 逻辑。
