# Proposal

## Why

部署向导把「单个 pack 详情读取失败」断言成「无 serving 契约 / 目录空」：

- `selfservice.js:120` 的 `directoryDetail` catch → `{agents:[],cluster:null}`，注释直说「detail failure lists the pack as not-deployable」。
- `/my/packs`（`:400-408` 一带）与 `/catalog/packs`（`:453` `deployable = agents.length>0`）用同一 detail；失败包被过滤出「可部署」列表。
- 前端 `DeployWizard.jsx:351-352`：agents 为空时渲染「无契约 —— pack 内没有带 serving 契约的 agent，不可部署为服务」；全失败时显示「目录里暂无可部署的 pack」，无错误、无重试入口（`dirErr` 只覆盖 browse 失败）。

负例：facet `GET /api/packs/:id` 超时/5xx 而 browse 正常时，作者自己的包在「我的 pack」变成「无契约」、公开包从目录消失——不能部署还被给了错误原因。与已修的「registry 抖动 → /agents 200 空表」同形，但 `degrade-wanxing-catalog-honestly` 只覆盖 a2a.js，不覆盖 selfservice。

## What Changes

- detail 失败时给行带 `detailUnavailable:true`（或该请求 503），前端渲染「读取失败，重试」而不是「无契约」；目录行不因详情失败被静默剔除。
- 提供重试/降级路径，避免把「读不到」当「没有」。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。修复部署向导失败诚实性，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/wanxing-facade/selfservice.js`（directoryDetail、my/packs、catalog/packs）、`wanxing-web/src/views/console/DeployWizard.jsx`。
- 影响人群：部署者（自己的包被误判不可部署）。

**Non-goals**：不改真实「无契约」的判定；不改部署执行。
