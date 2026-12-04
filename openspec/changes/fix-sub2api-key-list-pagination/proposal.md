# Proposal

## Why

`services/wanxing-facade/lib/sub2api-admin.js` 的 `listUserApiKeys` 只取
`page=1&page_size=100` 一页。sub2api 的 `GET /api/v1/admin/users/:id/api-keys`
（`backend/internal/handler/admin/user_handler.go` → `response.ParsePagination`）
真实上限是 `page_size<=1000`、响应带 `{items,total,page,pages}`。账户超过 100 键时，
落在第二页的键：

- `findUserByKey` 归属复核看不到它 → pasted key 被判「不可证明」（fail closed 但错误拒绝）；
- `recordMintedKeys` 归属校验看不到它 → facet 上报的 mint id 被当作他人键丢弃 →
  该键落回 console「需 force」桶；
- console ops 列键/删除也只见首页 → 目标键 404。

## What Changes

1. `listUserApiKeys` 改为按响应 `pages`（缺失时用 `total`，再缺失时用短页）遍历全部页，
   `page_size` 上限对齐上游 1000。
2. 中途某页失败直接抛错（部分列表不能证明「不存在」），保持 fail-closed。

## Capabilities

无（`.openspec.yaml` 设 `skip_specs: true`；修正既有 client 实现，不改对外契约）。

## Non-goals

- 不改 sub2api 侧分页行为。
- 不新增按 id 精确查询端点（上游无此端点，遍历已够）。

## Impact

- `services/wanxing-facade/lib/sub2api-admin.js`（`listUserApiKeys` 及其注释）。
- `scripts/test-wanxing-sub2api-key-lookup.mjs`（>100 键跨页、后页失败的用例）。
- 影响人群：键数 >100 的部署者与 ops——归属/归属校验/删除不再漏键。
