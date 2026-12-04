# Proposal

## Why

套装/集合面两处诚实性缺陷：

1. **packs 面不可达时，集合条目静默渲染成「不可见或已下架的 pack」（200）。** `selfservice.js` 的 `resolveEntries` 把 browse 失败吞成空、逐条 `packName:null`，两条读面（`GET /console/collections/:id`、公开 `GET /collections/:id`）仍 200；前端 `BundleView.jsx:17` 把 null 名渲染为「不可见或已下架的 pack」。一次上游抖动被当成「这些包都下架了」。对照同类读面（catalog/packs/my/packs/share）在 facet 失败时显式 4xx/5xx。
2. **公开套装页向任意 token 展示部署 UI，但部署只对 console allowlist 开放。** `BundleView.jsx:87` `token ? 部署弹窗 : 登录提示`，登录走默认 `gate="console"`（allowlist 校验）；线上 console allowlist 仅 3 个内部/测试邮箱。普通租户用户（哪怕已用 chat gate 登录拿到 token）会看到部署弹窗、点击后 console 端点 401，页面只显示「console credential or verified identity required」，无解释。

## What Changes

- `resolveEntries` 在 browse 失败时返回/抛出 `groupUnavailable`，两条读面区分「源不可达」→ 503（或每条带 `enrichment:"unavailable"`），前端渲染独立「目录暂不可达，请重试」状态，不与「已下架」混用。
- 公开套装页：要么文案改为「需运营/已开通部署账号」并给开通入口，要么支持 chat-gate 身份 + 部署者开通（creators）后由 console 放行；至少在 token 存在但非 console 身份时，把 401 翻译成可读的「此账号未开通部署权限」。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。修复集合面源失败/鉴权诚实性，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/wanxing-facade/selfservice.js`（resolveEntries、collections 读面）、`wanxing-web/src/views/BundleView.jsx`。
- 影响人群：公开套装页访客/部署者（误导性「已下架」、无解释的部署失败）。

**Non-goals**：不改翻页/FleetView 未知态（在途 `fix-wanxing-console-browse-and-unknown-state` 覆盖）；不改 allowlist 名单本身。
