# Proposal

## Why

萬星控制台两处产品级缺陷：

1. **目录/「我的 pack」/集合选择器只读第一页（100 行）。** `services/wanxing-facade/selfservice.js:383`（`/my/packs`）、`:429`（`/catalog/packs`）、`:337`（集合 `resolveEntries`）都只拉 `pageSize=100` 单页且不翻页。线上共 **155** 个包，控制台只见前 100；作者自己的包若排 101–155 位（或私有/未上架靠后）在「我的 pack」直接不出现 → 无法部署自己的包。对照 `routes.js` 的公共目录已用 `collectPackPages` 翻页，只有 console 子面漏了。同类：`console.js` 的部署列表 `slice(0,200)`、公开集合 `collectionListPublic(50)` 静默截断。
2. **未知可见性/暂停态渲染成已知。** registry 不可达或快照缺行时，后端对每行 `visibility`/`paused` 用默认 `null`/`false`（`console.js:337`），前端 `FleetView.jsx:492` `visibility === "private" ? "私有" : "公开"`、`:556/560` `d.paused ? "恢复" : "暂停"` 把未知一律说成「公开且运行中」——部署者会误信私有 agent 是公开的、停着的 agent 在跑。

## What Changes

- **浏览面翻页**：`selfservice.js` 三处改走 `collectPackPages`（复用 a2a 的 helper，或等价分页），保证 155 个包全部可达；`resolveEntries` 同理。`console.js` 的部署列表/公开集合去掉静默截断（或分页返回）。验证：`/my/packs`、`/catalog/packs` 覆盖全部 155；作者第 101+ 位的包可见。
- **unknown 状态诚实**：后端区分 unknown（`visibility:null`/`paused:null` 或 `enrichment:"unavailable"`），前端三态渲染「未知」并禁用依赖它的动作（暂停/恢复按未知处理，不反向假定）。验证：registry 不可达时卡片显示「未知」而非「公开/运行中」。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。修复既有 console browse 与状态诚实性，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/wanxing-facade/selfservice.js`、`console.js`、`wanxing-web/src/views/console/FleetView.jsx`、`CollectionsView.jsx`、`DeployWizard.jsx`。
- 影响人群：部署者（看不到自己的包 / 误信暴露面与运行态）。

**Non-goals**：不改目录准入与策展；不改包字节。
