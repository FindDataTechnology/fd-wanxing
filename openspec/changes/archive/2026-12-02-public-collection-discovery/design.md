# Design

## Context

见 `proposal.md`。现状约束：

- 集合存在 `wanxing_collections`（`owner_email`、`visibility`、`entries` JSON），既有 `collectionGet`/`collectionsForOwner`，单条公开分享面已存在并复用匿名 `resolveEntries`。
- `#/collections` 在未登录时提前 return 登录门（上一轮刚补了说明文案）；已登录面是完整 CRUD。
- 公开 API 契约文档声明被消费的读面；新增公开 GET 属附加面。

## Goals / Non-Goals

**Goals:**

- 无凭据访客能发现公开套装并进入既有分享页。
- 列表不泄露 owner、私有集合或条目细节。
- 空态/错误态明确，不死胡同。

**Non-Goals:**

- 不做公开套装的搜索、分类或排序选项（数量不在那个量级）。
- 不改集合 CRUD、部署契约或 bundle 页语义。
- 不让匿名单条分享面返回 owner 或私有字段。

## Decisions

### D1 列表只回摘要，条目留给分享页

`GET /api/wanxing/v1/collections` 返回 `{collections:[{id,name,description,entryCount,updatedAt}]}`，按 `updatedAt` 倒序，上限 50。不在列表里解析 entries：解析要走 pack browse 与 serving 摘要，N 个集合会把首访读放大成 N 次 join，而摘要足够决定「点哪个」。**备选**：列表直接带解析后的条目——否决，访客点进详情即可，且详情已缓存。

### D2 只列 public，owner 不出场

查询固定 `visibility='public'`；响应不带 `owner_email`，与单条分享面「owner never rides」一致。私有集合在列表与详情都表现为不存在（既有 404 语义）。

### D3 匿名集合页 = 公开套装列表 + 登录门

`#/collections` 未登录时先渲染公开套装卡片（名称/描述/条目数/更新时间），每张链到 `#/bundle/<id>`；下方保留登录 CTA（管理自己的集合）与回目录/文档入口。已登录路径完全不变。**备选**：新开 `#/sets` 路由——否决，同一语义两个入口会分裂，且导航已有「集合」。

### D4 三种状态都要有

- 读取中：骨架行（复用现有 Skeleton 风格），不闪空白。
- 0 个公开套装：一句「还没有公开套装」+ 登录/目录入口，不是死胡同。
- 读取失败：错误行 + 重试按钮，明确「不是没有，是读不到」。

### D5 契约登记

新 GET 写进 `contracts/wanxing-public-api.v1.json` 的读面声明与 README 公开读面清单；纯附加不升 `x-contract-rev`。响应键全部具名，`contract.coverage()` 增加该 payload 覆盖。

## Risks / Trade-offs

- [公开集合只有 1 个，页面显得空] → 空态与少态都按真实数量呈现；本变更是发现通道，不是内容生产。
- [公开集合引用已下架/私有 pack] → 列表不解析条目，点进 bundle 页由既有解析与「不可部署」徽标处理。
- [列表接口被当作目录爬取] → 只读、无凭据、上限 50 条且无条目细节，信息面小于既有公开目录。
- [owner 泄露] → 响应白名单字段，测试断言不含 `ownerEmail`/`owner_email`。

## Migration Plan

1. facade 路由与 store 查询随镜像发布；回滚＝回上一个 tag，旧 web 不受影响。
2. web 匿名分支随静态镜像发布；回滚同上。
3. 契约 JSON 与 README 同批提交；`check_wanxing_contract_drift.py` 对账跨仓副本。
