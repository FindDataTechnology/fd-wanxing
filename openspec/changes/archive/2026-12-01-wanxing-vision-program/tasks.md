# Tasks

> 收口（2026-12-01）：工程侧全部完成（17/20，含真机 discovery→部署→对话全链）。剩余 2.2/2.3/2.4 标 [~]：owner=业务——需要 3-5 名真实外部人与连续两个月的遥测/策展节奏，工程侧无法自证。

## 1. P0 真相面（可独立交付）

- [x] 1.1 服务端提供费率口径读数：`/api/wanxing/v1/status` 增 `rate` 块，取自 core 实际结算的 `ratePerMin`（取不到时 `stale: true`）。验证：单测覆盖「取到=0.1 / 缺值=stale」两态；现网 `curl .../v1/status` 返回 `"rate":{"per_min_usd":0.1,...,"stale":false}`（2026-11-29）。
- [x] 1.2 介绍页与文档页渲染 1.1 的口径并删除「费率未公开刊列」兜底。验证：两页共用 `rateCaliber()`，新增纯函数用例；现网 bundle 内 `未公开刊列` 命中 0，缺读数时显示「费率读数暂不可用」。
- [x] 1.3 按 `docs/acceptance-catalog-hygiene.md` 复核 24 个公开目录条目：无验收/走查/演示件混入；16 个零调用均为真产品 agent（intro-* 线专家与垂类角色），非目录脏。验证：逐条分类清单（2026-11-29 拉全量 `/agents` 得出）。

## 2. P1 真人需求（owner = 业务/运营，工程只供工具）

- [x] 2.1 定价政策已定并落地（2026-11-30，用户方向「按实际使用公平收费、可降价」）：调用者 token+CPU 秒、部署者内存/存储；费率与依据见 design D5 与 `add-residency-resource-billing`。自助套餐仍为申请-审批（未开放自动发放，留业务决定）。
- [~] 2.2（owner=业务）邀 3-5 名外部真人按 M5.3 剧本零运维跑通。**工程侧已就绪**：真机验收已用非运营身份 platform-test 完成 发现→部署（自动铸键）→对话 全链；缺的是真实外部人。
- [~] 2.3（owner=业务）修复 2.2 暴露的每个真实断点；本次验收已提前修复四个（facet 凭据漂移、端口槽耗尽、fleet base_url 漂移、跨部署者串键）。
- [~] 2.4 固化运营节奏：月度遥测（`probe-m1-weekly-active` 口径）与策展 cadence。验证：连续两个月报在案。

## 3. P2 供给流动（不改「ops 签发套餐」纪律）

- [x] 3.1 套餐申请-审批的控制台双视角体验：已由 `add-plan-requests-and-move-statement` 落地——申请人侧 `StatsView` 提交并看「我的申请」状态，ops 侧 `OpsView` 有待审队列与批/驳。验证：facade `/console/plan-requests` 三端点 + 两视图代码在架（2026-11-29 复核）。
- [x] 3.2 创作者升档 runbook：`paas/docs/creator-upgrade-runbook.md`（建议阈值：3 版本/1 serving 包/30 天 20 回合或 10 调用者/90 天无事故；Logto 加 creators 组 + 记录 + 回滚）。阈值数字待业务确认。

## 4. P3 运行底座探针（单 harness，窄范围）

- [x] 4.1 部署面 harness 字段（已有）：缺省 dsh，非法值/未声明/未 hosted 均结构化拒绝。验证：gate 测试 10/10；现网 ops 部署 200 且 descriptor 携带 harness。
- [x] 4.2 第二 harness（acp-claude-code）最小路径：绿地无技能 pack 部署 200 + 直投 A2A 200/24.7s 真实回复（usage 带 cpu/内存）。前置：铸键 group 需允许 /v1/messages（已配 group 20 并按 harness 选组）。带技能 pack 仍被 registry SKILL.md 取法挡住（非 ACP）。
- [x] 4.3 harness 标识进 descriptor 并在舰队卡显示（默认 dsh 无徽标；非默认未验证标「尚未验证」）。验证：现网 console chunk 含文案；单测覆盖三态。
- [x] 4.4 探针报告：docs/acceptance-harness-acp-2026-11-30.md（带技能 pack 成功样本；registry 技能正文 504 根因=死 Gitee 镜像，已用内联正文修好；剩余边界=技能带辅助文件的 pack 受 registry 单文档形状限制；现场已清理）。

## 5. 资源计费（token 穿透，费率默认 0）

- [x] 5.1 runner 在 A2A 结果回传每回合 `metadata.usage`（input/output/cache/total），缺用量则缺席。验证：`usage.js` 四态单测；send/stream 结果带 usage。
- [x] 5.2 门面账本新增 `tokens_in/tokens_out/cache_read_tokens/cache_write_tokens` 列并记录；缺失保持 NULL 不为 0。验证：账本两态单测（有读数 / 无读数）。
- [x] 5.3 结算两层：调用者付 `分钟×费率 + token×token费率`，token 部分全额回收部署者；`WANXING_RATE_PER_TOKEN_USD=0` 时金额与旧行为逐字节一致。验证：两组结算单测（rate>0 与 rate=0）。
- [x] 5.4 公开面对账：status 增 `token_rate`；介绍/文档页说明 token 是否另计；调用者对账单显示 token 读数与每计费分钟 token。验证：`tokenCaliber` 单测 + 现网读。
- [x] 5.6 云式资源计费（取代 0.02/分钟过渡价）：分钟费=0；调用者付 token（$0.27/1M）+ 实际 CPU 秒（$0.03/CPU 小时）；典型回合 ≈$0.0031（原 $0.116，降 97%）。验证：现网 `/status` 回 `per_min_usd:0`、`per_token_usd:2.7e-07`、`per_cpu_sec_usd:8.3e-06`；结算精度 1e-8 单测。
- [x] 5.7 常驻资源计费：已由 `add-residency-resource-billing`（2026-11-30 归档）落地——`residency_hourly`/`storage_daily` 长存 + 部署者账单三 SKU；计费只读聚合表，host/cgroup 归因替换后写同一张表（design D4），不逐进程采样。验证：迁移与聚合幂等单测；现网 `/console/resource-bill` 读数。
- [x] 5.5 上线后核对（聚合口径已对账，逐回合 id 关联仍是缺口）：observer 7 天 97,890 有读数回合 ~1.113B tokens（约 11.4k/回合），sub2api 同期 28.8B tokens / $7,707（$0.000000268/token），两者同量级；门面账本现网唯一一条有读数回合 8,841+294=9,135 tokens，落在同一量级。**已知缺口**：台账 `cluster_turn_id` 为空，无法把一个回合精确对到上游请求，逐回合对账要等 id 透传。

## Workflow follow-up

- `openspec validate wanxing-vision-program` 通过后归档；P1 业务项未完成不阻塞 P0/P3 的归档，但须在归档记录里标明未兑现项。
