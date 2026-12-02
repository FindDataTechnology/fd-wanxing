# Design

## Context

见 `proposal.md` 的 Why。约束来自现状：

- 目录 chips 的分类值来自 facet packs browse（`services/wanxing-facade/a2a.js` 的 curation join），萬星只读不写；同一批 `category` 值也可能被 facet 自己的市场面消费，因此**不在萬星侧改写存量值**。
- 25 个在架条目里 13 个 `category` 为空，7 个非空值混着产品线（`wire`、`daas`）、领域（`legal`、`research`）与形态（`doc-studio`、`docs`、`company`）。
- 公开读数来自 `/api/wanxing/v1/status`，`StatusStrip.statusReadouts()` 对三个聚合值一视同仁。
- 未登录的 `#/collections` 与 `#/console` 都只渲染登录卡；spec 已要求集合视图「自带登录门与说明」，说明内容尚无。
- 七事实词表与 `idle → 尚无调用` 是跨面契约，不动。

## Goals / Non-Goals

**Goals:**

- 访客仅凭 chips 与卡片就能建立分类心智模型。
- 零值不再作为首访负向信号出现。
- 未登录访客在集合/控制台知道这是什么、登录后能做什么、还能去哪。
- 分类覆盖率与精选数量有可机检的判据。

**Non-Goals:**

- 不改七事实词表、不改 `idle` 的「尚无调用」文案。
- 不做匿名浏览公开集合（需要新的公开读面，另立 change）。
- 不改 facade / packs / status 的接口形状。
- 不做视觉重设计或布局改版。

## Decisions

### D1 分类轴：用途/领域为主，产品线降为次级信号

目录 chips 是**访客的发现轴**，因此用「用途/领域」。`category` 的存量值在**显示层**映射到领域词表，不改数据：

| 存量值 | 显示 |
|---|---|
| `wire` | 投研 |
| `research` | 研究 |
| `company` | 企业接待 |
| `daas` | 数据 |
| `doc-studio` | 文档工坊 |
| `docs` | 文书 |
| `legal` | 法律 |
| `consulting` | 顾问 |
| （补齐）`guide` | 导览 |
| （补齐）`advisor` | 顾问 |
| （补齐）`planning` | 计划 |

产品线仍在卡片 tag/描述里，不占 chip。**备选**：把存量值整体迁移成领域值。否决理由：facet 市场面可能同读这批值，跨面迁移的收益不抵风险；显示映射可回退，且 `LABEL_DICT` 已是现成的显示层。

`docs` 与 `doc-studio` 语义重叠：显示期先分作「文书 / 文档工坊」，策展任务里把 `docs` 合并进 `doc-studio`（数据侧、可回滚），合并后删掉显示映射中的 `docs`。

### D2 未分类：不用「其他」chip 遮盖策展债

chips 继续只渲染非空分类。13 个无分类条目通过「全部」与搜索保持可达；补齐分类是策展任务（T4），不是新 chip。**备选**：客户端按 `total - Σcategory` 造「其他」chip。否决理由：它让策展债永远不被看见，且把「分类」降级成一个垃圾桶。

### D3 公开读数的零值策略

规则按**语义方向**，不按数值：

- 语义为「越少越好」的计数（`settlement_pending.count`）：值为 0 时不进入公开读数与页脚行。
- 语义为「越多越好」或中性的计数（agent 数、7 天回合）：0 照常显示——「0 个 agent」本身是真实且重要的信息。

实现集中在 `statusReadouts()` 一处，intro 与页脚同时生效；不改 status 接口。**备选**：渲染成「无待结算」。否决理由：首访行本就已经很长，删掉比换个说法更安静；需要该数字的场景（部署者看账）在控制台里有独立面板。

### D4 未登录视图：说明 + 登录 + 去处

`#/collections` 与 `#/console` 保留登录 CTA，补三件事：

1. 一句定位（集合＝把多个 pack 组织成可一键部署的套件；控制台＝部署、配置、看账、放行）。
2. 登录后能做什么（各 2–3 条，动词开头）。
3. 回目录 / 看文档的次级链接，避免死胡同。

不渲染任何需要凭据的数据，也不改变导航可见性（集合入口对未登录保持可见，符合现有 spec）。

### D5 策展数据的来源与判据

实施时实测到两个结构性缺口（2026-12-02）：

1. packs browse 每页硬顶 100 行（`pageSize` 再大也只回 100），而目录当时有 153 个公开 pack。facade 只读第一页，所以 **第 101 行之后的 pack 即使设了 category 也进不了目录**（顾问包就在第 2 页）。
2. 私有/未列出的 pack 对 facade 的服务凭据**完全不可见**（`/api/packs/:id` 也 404），但它们的 agent 可以公开部署。10 个 `intro-*` 与 `mission-planner` 属于这种——注册表里有 category，目录却永远读不到。

修法分两层：

- **翻页**：facade 读完全部 browse 页（`collectPackPages`，按 `total` 停）。这是纯 bug 修复，不改契约。
- **萬星侧兜底**：`services/wanxing-facade/curation-overrides.json` 只补「服务凭据看不见的 pack」按 packId 的 category，以及按 slug 的 featured（agent 级 > pack 级 > registry）。可见 pack 仍以 facet 注册表为准；改这里不影响 facet 市场面。
- 注册表侧只做真正的策展决定：可见 pack 的 featured、`docs → doc-studio` 合并。

判据：`/api/wanxing/v1/agents?facets=1` 的 `categories` 计数合计等于目录条目数（无条目落在空分类）；`featured` 4–6，且至少 2 个为 `serving`。

**备选**：把私有 pack 改成公开让服务凭据可见。否决理由：会改变 facet 市场的上架面，超出「首访」范围。

## Risks / Trade-offs

- [显示映射与数据值长期分叉，新人误读] → 映射表集中在 `LABEL_DICT` 并附一句「这是显示层，不改数据」；策展任务完成后把 `docs` 合并掉，减少分叉面。
- [facet 市场面显示原始英文值，与萬星不一致] → 可接受：两面受众不同；若 facet 侧也要人读标签，另立 change，不在本仓越界。
- [精选被零调用/停用条目占据] → 判据要求至少 3 个在役/有调用，并留 30 天复核。
- [零值过滤掩盖真实故障] → 只过滤语义为「pending 且为 0」；接口不可达仍走既有「读数暂不可用」路径，不把未知当零。
- [未登录说明变成营销文案] → 说明只写「是什么/登录后能做什么/去哪」，不写产品价值主张；文案随 spec 的可验收条目走。

## Migration Plan

1. 代码面（D1 标签映射、D3 读数、D4 说明）随 wanxing-web 静态镜像发版；回滚＝回上一个 tag。
2. 策展数据（T4）先补 `category`，再调整 `featured`；每步可用 `facets=1` 读数即时核对，数据侧可逐条回改。
3. `docs` 分类合并放在最后一步，确认 facet 面无异常后删除映射项。
