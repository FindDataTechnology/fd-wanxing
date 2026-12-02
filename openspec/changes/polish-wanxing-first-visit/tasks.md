# Tasks

## 1. 分类词表与显示

- [x] 1.1 在 `wanxing-web/src/labels.js` 的 `LABEL_DICT` 补「用途/领域」显示映射（`wire→投研`、`research→研究`、`company→企业接待`、`daas→数据`、`doc-studio→文档工坊`、`docs→文书`、`legal→法律`），并加一行注释说明这是显示层、不改数据。验证：`labels.test` 风格的纯函数用例断言每个存量值都有中文标签且未命中值原样返回。
- [x] 1.2 目录 chips 与卡片分类徽标统一走同一个 `label()`，确认 chip 行不再出现英文分类值。验证：`npm test` 中目录视图用例断言 `legal` / `wire` 渲染为中文；`grep -rn "label(c.name)"` 确认单一入口。

## 2. 公开读数零值

- [x] 2.1 在 `components/StatusStrip.jsx` 的 `statusReadouts()` 按语义方向过滤零值：`settlement_pending.count === 0` 时不产出条目，agent 数/回合数的 0 保留；`statusLine()` 随同一结果。验证：纯函数用例覆盖「0 待结算被丢弃」「0 回合保留」「stale/不可得仍降级」三种输入。
- [x] 2.2 确认 intro 的 `LandingReadouts` 与页脚 `StatusStrip` 都消费同一过滤结果，没有第二处渲染待结算。验证：`grep -rn "settlement_pending"` 只剩 status 消费点；intro 视图用例断言零待结算时该行不渲染。

## 3. 未登录视图说明

- [x] 3.1 `views/CollectionsView.jsx` 未登录分支补定位说明、登录后能力（2–3 条）与回目录/文档入口，保留登录 CTA。验证：视图用例断言未登录时出现说明文案与目录链接，且仍渲染登录按钮。
- [x] 3.2 `views/ConsoleView.jsx` 未登录分支补「部署、配置、看账、放行」定位与登录后能力，保留登录 CTA 与回目录入口。验证：视图用例断言说明与登录 CTA 并存，且未登录不发起任何需凭据的请求。
- [x] 3.3 复核两页未登录态不渲染任何部署者数据。验证：用例断言未登录渲染结果不含部署条目、调用记录、账单字段。

## 4. 策展数据补齐（实测两个结构性缺口）

- [x] 4.0 facade 读完全部 packs browse 页：`collectPackPages` 按 `total` 翻页，修掉「第 101 行之后的 pack 永远读不到」。验证：`node --test scripts/test-catalog-ordering.mjs` 覆盖两页拼接与短页停止。
- [x] 4.1 `services/wanxing-facade/curation-overrides.json` 补服务凭据不可见的 pack（`intro-*` → guide、顾问包 → consulting、planner → planning）与 3 个 serving intro agent 的 featured；`mergeCuration` 按 agent > pack > registry 合并。验证：同上测试覆盖三级优先级。
- [x] 4.2 注册表侧：可见 pack 的 featured（识律控制台、决策复盘置 true，文档工坊置 false）与 `docs` 包合并进 `doc-studio`。验证：`GET /api/packs?pageSize=100&page=2` 与目录 `facets` 逐项核对。
- [ ] 4.3 判据：`/api/wanxing/v1/agents?facets=1` 的 `categories` 计数合计等于目录条目数；`featured` 在 4–6 且至少 2 个 serving。验证：现网 curl + 目录页截图。

## 5. 集成与验收

- [ ] 5.1 出片并滚动 wanxing-web，现网逐项核对：chips 全中文、零待结算不出现在首访读数、未登录集合/控制台有说明与去处、facets 覆盖 25。验证：`ego-browser` 打开 `#/`、`#/catalog`、`#/collections`、`#/console` 截图；`curl /api/wanxing/v1/agents?facets=1` 读数对照。
- [ ] 5.2 回归既有行为：七事实徽标（含 `尚无调用`）不变、目录活动排序不变、读数不可达时仍走静态降级。验证：既有目录/首访用例全绿；现网断网/坏接口模拟下页面不空。

## Workflow follow-up

- 全部任务完成后跑 `openspec validate polish-wanxing-first-visit --strict`，通过后归档。
- 精选的 30 天复核节奏登记到运营 cadence（owner=业务）。
