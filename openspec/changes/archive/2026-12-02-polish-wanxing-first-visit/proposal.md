# Proposal

## Why

萬星的机器已经全通（三车道门面、结算、观测、资源计费都在跑），但**首访面**还有三处让访客读不懂或走不通：目录的分类词表混了三种轴且漏译（`legal` 原样露出）、25 个条目里 13 个因没有分类在 chips 上完全不可见、首屏把「0 结算中」当信息印刷；未登录进入集合或控制台时，整页只有一个登录按钮（spec 已要求集合视图「自带登录门与说明」，说明部分未实现）。这一刀只修「看得懂、走得下去」，不动运行时。

## What Changes

- **分类轴收为单一主词表**：目录 chips 以「用途/领域」为主轴，产品线（柏讯/识律/…）降为卡片上的次级信号；补齐 `LABEL_DICT` 漏译（`legal` 等），未译值不再原样露英文。
- **未分类条目保持可达**：不为「未分类」造一个「其他」chip 来掩盖策展债；条目仍在「全部」与搜索中可达，策展补齐由数据任务完成。
- **公开读数零值策略**：语义为「越少越好」的待结算计数为 0 时不再作为首访读数印刷（或改为「无待结算」），避免三个正数后面跟一个 0 读成「没生意」。
- **未登录视图补说明**：`#/collections` 与 `#/console` 的登录门旁补「这里是什么 / 登录后能做什么 / 如何回目录」，保留登录 CTA；不向匿名访客暴露任何部署者数据。
- **策展数据补齐**：为 10 个 `intro-*` 与 `product-advisor` / `project-assessor` / `mission-planner` 补 category；精选从 1 个提升到 4–6 个（优先在役、有调用者）。此为 facet 注册表数据任务，经既有借用契约访问，不改接口形状。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `wanxing-web`: 目录的策展词表由「多轴混排 + 原文漏译」收紧为单一主词表 + 完整人读标签；公开读数增加零值呈现规则；未登录的集合/控制台由纯登录门收紧为带定位说明的登录门。

## Impact

- 代码：`wanxing-web/src/labels.js`、`components/StatusStrip.jsx`、`views/CatalogView.jsx`、`views/CollectionsView.jsx`、`views/ConsoleView.jsx`。
- 数据：facet pack 注册表的 `category` / `featured` 元数据（跨仓、经 HTTP 借用契约；不新增或改变接口形状）。
- 契约：无对外接口形状变更（`x-contract-rev` 不动）；七事实词表与 `idle → 尚无调用` 语义不动。
- 运营：策展数据由本仓之外的供给面维护，任务里标注 owner 与判据。
