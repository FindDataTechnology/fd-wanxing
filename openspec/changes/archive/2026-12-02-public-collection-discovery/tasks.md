# Tasks

## 1. facade 公开列表读面

- [x] 1.1 `store.js` 增 `collectionListPublic(limit=50)`：按 `visibility='public'` 查 `updated_at DESC`，返回 `{id,name,description,entryCount,updatedAt}`，不带 owner。验证：`store` 单测断言只含 public、字段白名单、排序。
- [x] 1.2 `selfservice.js` 增 `GET /api/wanxing/v1/collections`：无凭据、`needChannel` 一致、存储失败返回 500 而非空列表。验证：facade 路由测试三态（有公开/仅私有/存储异常）。

## 2. web 匿名集合页

- [x] 2.1 `CollectionsView` 未登录分支先请求公开列表：骨架 → 列表卡片（链 `#/bundle/<id>`）→ 空态 → 错误+重试；保留登录 CTA 与回目录/文档入口。验证：`views.test.jsx` 覆盖列表、空、错误三态与登录 CTA 并存。
- [x] 2.2 已登录分支不动；补一条回归用例：有 token 时不请求公开列表（或请求后仍渲染管理面）。验证：静态渲染与源码断言。

## 3. 契约登记

- [x] 3.1 `contracts/wanxing-public-api.v1.json` 增公开列表面声明与响应键；`x-contract-rev` 不动。验证：`node --test scripts/test-public-contract.mjs` 绿，`coverage()` 覆盖新 payload。
- [x] 3.2 README 公开读面清单加一条。验证：`grep` 命中且与契约一致；跨仓副本漂移检查通过。

## 4. 集成与验收

- [x] 4.1 出片并滚 facade + web；现网匿名校验：`#/collections` 列出公开套装、点进 bundle 正常、空/错态不空白。验证：ego-browser 截图 + `curl /api/wanxing/v1/collections` 对照库内 public 计数。
- [x] 4.2 回归：已登录集合管理 CRUD 与 bundle 部署不变。验证：既有 collections 测试全绿；真机登录取一个公开套装走一遍分享页。

## Workflow follow-up

- 全部完成后 `openspec validate public-collection-discovery --strict`，通过后归档。
