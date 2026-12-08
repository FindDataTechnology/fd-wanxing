# Proposal

## Why

2026-11-30 的 ACP 第二 harness 验收里，出现过一次“链路全通、回合 403”：适配器、部署、代理都正常，失败点是自动铸键所在的 key group 不允许 `/v1/messages`。当时的处置是“按实际 harness 选组”，但**部署前仍然没有校验**——一个 descriptor 可以在车道不匹配的情况下部署成功，直到第一次真回合才暴露。

这违反萬星已经定下的两条纪律：`harness-selection` 的“部署成功 ≠ 可服务”，以及 `deployment-outcome-truth` 的“状态要诚实”。现有部署面（`services/wanxing-facade/selfservice.js` 的 `deployPackCore`）在把 descriptor 转发给 facet 之前，只校验 agent 成员与形状，不校验“这个 harness + 这个模型 + 这条凭据车道能不能真的说话”。

本 change 把这一类失败挡在部署阶段，而不是让它在运营面变成一个已部署但第一次回合就 403 的 agent。

## What Changes

- **新增 `deploy-preflight`**：facade 在 `deployPackCore` 调 facet 部署之前，对**非默认 harness** 的部署执行一次有界预检：
  1. 声明的 harness 必须在 pack 的 `serving.harnesses` 集合内（默认 dsh 跳过此门，行为不变）；
  2. 模型可被该 harness 的 provider 路由解析；
  3. 凭据车道（key group）允许该 harness 的协议车道（ACP 需要 `/v1/messages`；dsh 走 chat/completions）。
- **结构化拒绝**：预检失败返回明确错误码与原因，**不产生部署记录**；不再让第一次回合去撞 403。
- **有界**：预检有超时上限，上游不可达时显式失败，不挂起部署请求。
- **可关**：`WANXING_DEPLOY_PREFLIGHT=0` 关闭；关闭时部署行为与今天逐字节一致。
- **留证据**：部署响应/事件里记录预检结论（通过/拒绝、车道标识、耗时），不记录密钥。

## Capabilities

### New Capabilities

- `deploy-preflight`: 部署前的 harness / 模型 / 凭据车道一致性校验——检查项、错误码、超时边界、关闭开关与证据字段。

### Modified Capabilities

（无。既有 `wanxing-facade`、`harness-selection`、`wanxing-harness-portability` 的条款不变；本 change 只新增部署前门。）

## Impact

- **代码**：`services/wanxing-facade/` 新增预检模块，`selfservice.js` 的 `deployPackCore` 在 facet 调用前接入；测试放 facade 测试目录。
- **上游读取**：sub2api 的车道/组元数据；模型解析用现有 registry/provider 信息。只读，不铸键、不改组。
- **兼容**：默认只对非默认 harness 生效；dsh 路径不新增任何调用。关闭开关后完全回到今天。
- **非目标**：不自动修复/切换 key group；不自动换模型；不做部署后探针（部署后已有回合事实）；不替 facet 做它自己的校验。

## Assumptions / Non-Goals

- 前提：非默认 harness 的部署已经有“未验证”标记（`harness-selection` D4），本 change 只是把“可服务性”的前置条件再往前推一步。
- 验证前提：必须用一次真实的“车道不允许 `/v1/messages`”的 descriptor 证明它在部署阶段被拒，且不产生部署记录；不以单测绿代替。
