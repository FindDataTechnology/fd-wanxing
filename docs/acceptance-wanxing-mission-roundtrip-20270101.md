# Acceptance: wanxing-mission-roundtrip（2027-01-01）

真环境验收：fd-prod 线上 `wanxing-facade`（镜像 `sha-1b30363`）+ 线上 PostgreSQL facade 库 + 线上 mission-planner 智能体（`packs-i262i0tuwtf9wslex12cow-mission-planner`）。
探针：`scripts/probe-wanxing-mission-roundtrip.mjs`，入口 `http://127.0.0.1:13080`（`kubectl -n fd-prod port-forward svc/wanxing-facade 13080:3080`）。

## 根因与修复

- 现象：M3 A3 `reported-artifacts-and-cost-reconcilable` 失败——mission 已 `reported`（`msn_bbf3fbe0e3247da063059152`，report `1+1=2`），`/api/wanxing/v1/ops/turns` 中对应派发回合行 `context_id: null`，无法与 mission 归因对账。
- 根因：`services/wanxing-facade/missions.js` `dispatchMission` 的 `core.recordUsage({... settler:"mission", missionId })` 漏传 `contextId`（`core.recordUsage` 已支持并写入 `wanxing_usage.context_id`）。
- 修复：`missions.js` 派发记账补 `contextId: \`mission:${mission.id}\``；`scripts/test-wanxing-missions.mjs` 4.1 增加 `context_id` 与 `usageRecentTurns` 回溯断言（32/32 pass）。
- 交付：commit `1b30363` → `fd-wanxing` 分支 `feat/wanxing-mission-roundtrip-20270101`；镜像 `ccr.ccs.tencentyun.com/yizuo/wanxing-facade:sha-1b30363`（GHA run 53042987081 全绿）；`fd-infra-deploy` main `e011fe2d` 更新 `wanxing-facade.yaml` 并 ArgoCD sync；pod `wanxing-facade-cdd665f6c-fdpdk`（cheap-5）1/1 Running，`/healthz` 200。

## 场景结果（2027-01-01，修复上线后重跑）

| 场景 | 结果 | 关键事实 |
| --- | --- | --- |
| A1 四元组与 planning 不可变闸 | PASS 8/8 | 非法四元组拒绝、合法 draft、submit 进入 planning、planning 后四元组冻结、abort 唯一出口 |
| A2 派发归因 + 成本硬闸 | PASS 5/5 | 新派发 mission 在 `ops/turns` 有 `context_id=mission:<id>` 的派发行；超 cap 不可再派发 |
| A3 reported 与结算明细对账 | PASS 3/3 | mission `msn_71c4a77051095ca4b2c9113d`：status=reported、plan+report 均有、`spentMinutes=2`、`tagged_turns=1` |
| A4 基线先红后绿 | PASS 4/4 | 行数高于基线（18 行 / 基线 5），基线后新增 reported 行且可对账 |

新派发记账行示例（修复后写入 `context_id`）：

- `msn_71c4a77051095ca4b2c9113d` → `wu_9ca616b476a8e0d8ebd62b42` `outcome=ok` `context_id=mission:msn_71c4a77051095ca4b2c9113d`
- `msn_68bdd336411ac0615767c0ee` → `wu_3aeae2451324d988749f1547` `outcome=ok` `context_id=mission:msn_68bdd336411ac0615767c0ee`

## 复跑命令

```bash
cd fd-wanxing-m3-wt
for s in A1 A2 A3 A4; do
  WANXING_FACADE_URL=http://127.0.0.1:13080 \
  WANXING_OPS_TOKEN="$(cat /tmp/.w_ops)" \
  WANXING_CONSOLE_TOKEN="$(cat /tmp/.w_con)" \
  node scripts/probe-wanxing-mission-roundtrip.mjs --scenario "$s" --json
done
```

原始输出：`/tmp/m3-A1-new.json`、`/tmp/m3-A2-new.json`、`/tmp/m3-A3-new.json`、`/tmp/m3-A4-new.json`（本地证据，已在上表汇总）。
