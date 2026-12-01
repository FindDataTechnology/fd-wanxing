# Tasks

## 1. 观察实证与血缘键（已定口径）

- [x] 1.1 取生产真回合按血缘键对到 observer `turn_ended`，比对 token。验证：实测 API 5/5 精确相等、cache_read 为增量；chat 带 context 的回合 idem 哈希对不上（需持久化 context_id）。结论落 design D1/D3。
- [x] 1.2 把比较规则写成纯函数并自测。验证：`probe-turn-reconcile.py --self-test` 13 断言覆盖「合计相等／cache_write 未计入回退／不相等判违规」。
- [x] 1.3 `wanxing_usage` 增可空 `context_id`，a2a 与 chat 记账线程透传。验证：`scripts/test-turn-lineage.mjs` 2 用例绿（持久化/读回/NULL/重开幂等迁移）。

## 2. 门面 ops 读面（逐回合读数）

- [x] 2.1 门面新增 `GET /api/wanxing/v1/ops/turns`（ops 凭据门禁，`store.usageRecentTurns`），返回 `idem_key`/`context_id`/token 分项/`minutes_billed`/`outcome`。验证：复用 `/ops/usage` 同门禁；`test-wanxing-facade` 104/104 绿；`test-turn-lineage` 覆盖读面窗口/排序。
- [x] 2.2 确认不触碰既有对外消费契约形状（不扩 `/ops/usage`、不改 `x-contract-rev`）。验证：diff 仅新增路由 + 测试；既有集成测试全绿。

## 3. 对账探针 + 读者

- [x] 3.1 `scripts/probe-turn-reconcile.py`：拉读面、按血缘键匹配、逐回合判相等、窗口聚合对 sub2api 做容差带并标 approximate，四态退出码。验证：`--self-test` 绿；对生产历史数据实跑 API 5/5 通过、0 违规。
- [x] 3.2 在 `fd-infra-deploy/tools/chain-probes.json` 登记探针与每日 CronJob 读者（line=fd-wanxing，独立条目）；探针 Secret 补 observer 读 token。验证：`fd-infra-deploy` `b3ad0edb`；CronJob `fd-wanxing-turn-reconcile-probe`（09:50 CST）已 apply；手动起 job `recon-manual-1796141961` 集群内无人值守实跑：10 回合 / passed=6 / 0 violation / state=ok / exit 0（4 个未对上=部署前老 chat 带 context 行，24h 窗自然过期）。

## 4. 部署与文档

- [x] 4.1 出片门面（带新列/新端点）并滚 tag，确认现网 `GET /ops/turns` 返回含 `context_id` 的行、新回合 chat 也能按 context_id 对上。验证：镜像 `sha-ea71152`（run 46686560964 绿，skopeo 验 ccr）已滚 fd-prod；现网 `/ops/turns` 无 token 401、有 token 200 且带 `context_id`；真发一发 A2A 回合 → 行 `context_id=wx:39ad…`（=sha16(idem)）；探针端到端 `passed=1/0 violation/exit 0`。
- [x] 4.2 在 `docs/` 写明对账链：血缘键契约、读面用法、sub2api 逐回合精确关联是已知借用边界缺口。验证：`docs/turn-reconciliation.md` 命令照抄可跑；`--self-test` 绿。

## Workflow follow-up

- 项目评审满足后归档本 change（`openspec archive`），把 `turn-reconciliation` 主 spec 落地。
- 归档后核对主 spec 的 `## Purpose` 已被本 delta 填充，无 TBD 残留。
