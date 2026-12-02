# Proposal

## Why

公开套装今天只有一个**单条分享链接**（`GET /api/wanxing/v1/collections/:id` + `#/bundle/:id`）：没有凭据的访客无法发现有哪些公开套装，未登录进 `#/collections` 只能看到一个登录门。这让「一键部署套装」这条供给侧产品线在首访面上不可见——明明存在，却只有拿到链接的人知道。

## What Changes

- facade 新增公开读面 `GET /api/wanxing/v1/collections`：只列 `visibility=public` 的集合摘要（id/name/description/entry 数/updatedAt），不泄露 owner 邮箱、不列私有集合；与既有单条分享面同一条匿名解析路径。
- `#/collections` 未登录态从纯登录门改为「公开套装列表 + 登录门」：列出公开套装卡片，点进既有 `#/bundle/:id` 分享页；没有公开套装时显示明确的空态而不是死胡同。已登录部署者仍看自己的集合管理面。
- 公开列表是**纯附加读面**：不改既有集合 CRUD、分享面或部署契约；`x-contract-rev` 不动。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `wanxing-facade`: 新增公开套装列表读面（只列 public、无凭据、无 owner 身份），与既有单条分享面共用匿名解析。
- `wanxing-web`: 未登录的集合视图 SHALL 先呈现公开套装列表与空态，而不是只有登录门；已登录管理面不变。

## Impact

- 代码：`services/wanxing-facade/store.js`（`collectionListPublic`）、`services/wanxing-facade/selfservice.js`（新路由）、`wanxing-web/src/views/CollectionsView.jsx`。
- 数据：只读 `wanxing_collections`，新增按 `visibility='public'` 的查询走既有索引；无迁移。
- 契约：新增公开 GET 为附加面；README 的公开读面清单与 `contracts/wanxing-public-api.v1.json` 增补声明，不升修订号。
- 现状：生产目前只有 1 个公开集合——本变更让「有公开套装时可被发现」，不承诺数量。
