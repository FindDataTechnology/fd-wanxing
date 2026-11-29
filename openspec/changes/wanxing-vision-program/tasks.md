# Tasks

## 1. P0 真相面（可独立交付）

- [x] 1.1 服务端提供费率口径读数：`/api/wanxing/v1/status` 增 `rate` 块，取自 core 实际结算的 `ratePerMin`（取不到时 `stale: true`）。验证：单测覆盖「取到=0.1 / 缺值=stale」两态；现网 `curl .../v1/status` 返回 `"rate":{"per_min_usd":0.1,...,"stale":false}`（2026-11-29）。
- [x] 1.2 介绍页与文档页渲染 1.1 的口径并删除「费率未公开刊列」兜底。验证：两页共用 `rateCaliber()`，新增纯函数用例；现网 bundle 内 `未公开刊列` 命中 0，缺读数时显示「费率读数暂不可用」。
- [x] 1.3 按 `docs/acceptance-catalog-hygiene.md` 复核 24 个公开目录条目：无验收/走查/演示件混入；16 个零调用均为真产品 agent（intro-* 线专家与垂类角色），非目录脏。验证：逐条分类清单（2026-11-29 拉全量 `/agents` 得出）。

## 2. P1 真人需求（owner = 业务/运营，工程只供工具）

- [ ] 2.1 定定价与套餐政策（费率数字、是否开放自助计划）。验证：一份书面决定落档，供 1.1 与 P2 引用。
- [ ] 2.2 邀 3-5 名外部真人按 M5.3 剧本零运维跑通 发现→部署→对话→（可选）发布。验证：≥3 个 agent 由非运营真人自助产出，附可核的部署记录与真回合证据。
- [ ] 2.3 修复 2.2 暴露的每个真实断点。验证：每个断点关闭或记为已知限制并说明绕行。
- [ ] 2.4 固化运营节奏：月度遥测（`probe-m1-weekly-active` 口径）与策展 cadence。验证：连续两个月报在案。

## 3. P2 供给流动（不改「ops 签发套餐」纪律）

- [x] 3.1 套餐申请-审批的控制台双视角体验：已由 `add-plan-requests-and-move-statement` 落地——申请人侧 `StatsView` 提交并看「我的申请」状态，ops 侧 `OpsView` 有待审队列与批/驳。验证：facade `/console/plan-requests` 三端点 + 两视图代码在架（2026-11-29 复核）。
- [ ] 3.2 创作者升档阈值流程化（谦面侧，跨仓）。验证：一份可执行的升档 runbook，含阈值与操作步骤。

## 4. P3 运行底座探针（单 harness，窄范围）

- [ ] 4.1 部署面新增 harness 目标字段，缺省 dsh；存量部署逐字节不变。验证：既有部署无变化，新字段被接受且非法值被明确拒绝。
- [ ] 4.2 接入第二 harness（Claude Code headless）的最小 runner 路径：部署一个 agent 并经门面 `message/send` 真回合。验证：真回合 200，账本落一行与 dsh 同形状的用量行。
- [ ] 4.3 harness 标识进部署描述符并在舰队卡与机群板可见，不混入健康主徽标。验证：卡片显示 harness；板可按 harness 切分，缺字段的存量显示「未知」。
- [ ] 4.4 探针报告：第二 harness 的真实成本、断点清单（端口/内存/usage 形状/工具权限）与 go/no-go 建议。验证：一份可复核的报告，含实测数字。

## 5. 资源计费（token 穿透，费率默认 0）

- [x] 5.1 runner 在 A2A 结果回传每回合 `metadata.usage`（input/output/cache/total），缺用量则缺席。验证：`usage.js` 四态单测；send/stream 结果带 usage。
- [x] 5.2 门面账本新增 `tokens_in/tokens_out/cache_read_tokens/cache_write_tokens` 列并记录；缺失保持 NULL 不为 0。验证：账本两态单测（有读数 / 无读数）。
- [x] 5.3 结算两层：调用者付 `分钟×费率 + token×token费率`，token 部分全额回收部署者；`WANXING_RATE_PER_TOKEN_USD=0` 时金额与旧行为逐字节一致。验证：两组结算单测（rate>0 与 rate=0）。
- [x] 5.4 公开面对账：status 增 `token_rate`；介绍/文档页说明 token 是否另计；调用者对账单显示 token 读数与每计费分钟 token。验证：`tokenCaliber` 单测 + 现网读。
- [x] 5.6 云式资源计费（取代 0.02/分钟过渡价）：分钟费=0；调用者付 token（$0.27/1M）+ 实际 CPU 秒（$0.03/CPU 小时）；典型回合 ≈$0.0031（原 $0.116，降 97%）。验证：现网 `/status` 回 `per_min_usd:0`、`per_token_usd:2.7e-07`、`per_cpu_sec_usd:8.3e-06`；结算精度 1e-8 单测。
- [ ] 5.7 常驻资源计费（下一刀）：按 agent×小时聚合内存 GB·h 与存储 GB·月，部署者账单调取；采集下沉到 cgroup/host 级以支撑万级/千万级 agent，不用逐进程采样做计费真源。验证：一条真实常驻 agent 的账单三 SKU 与观测聚合对账。
- [ ] 5.5 上线后核对：部署后第一笔真实回合，确认账本 tokens 与 observer 统计一致。**前一半已完成**：observer 7 天 97,890 有读数回合 ~1.113B tokens（约 11.4k/回合）；sub2api 同期 $7,707/28.8B tokens（$0.000000268/token）。待验：一笔真实回合的账本 tokens 与 observer 对账。

## Workflow follow-up

- `openspec validate wanxing-vision-program` 通过后归档；P1 业务项未完成不阻塞 P0/P3 的归档，但须在归档记录里标明未兑现项。
