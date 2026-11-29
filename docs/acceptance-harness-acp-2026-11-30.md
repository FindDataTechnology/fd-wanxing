# ACP 第二 harness 探针报告（2026-11-30）

## 结论

**运行时链路已通，回合被计费 group 车道拒绝。** 一句话：ACP 不是「不能部署」，是
「部署成功后模型调用被 key 所属 group 拒绝」。

## 实测路径

1. `harness-selection` 实现上线后，用 ops 通道把一个真实 pack
   （柏讯·决策复盘套件）部署到 `acp-claude-code`：
   - ops deploy → 200，`agentPath` 正常
   - registry descriptor `metadata.harness = "acp-claude-code"`
   - runner `agent-runner-serving` 监听就位（:8794）
2. 直接向 runner 的 A2A 端点投一回合（带门面同款内部双凭据）：
   - HTTP 200 + JSON-RPC error `-32603`
   - 原文：`ACP Internal error: Failed to authenticate. API Error: 403
     {"message":"This group does not allow /v1/messages dispatch"}`
3. 已将探针 agent 切回 `dsh`，恢复原状态。

## 断点

Claude Code 的 ACP 走 Anthropic **`/v1/messages`** 协议调度，而自动铸出的键属于
`CIYUAN_MINT_GROUP_ID=3`，该 group 未放开 `/v1/messages`。因此失败发生在模型鉴权面，
不在适配器、部署面或代理面。

## Go / No-Go

- **Go（有条件）**：为 ACP 准备可 dispatch `/v1/messages` 的 group（或给 group3
  加该车道），并在部署时按 harness 选择对应 mint group。
- **No-Go（当前配置）**：直接对外开放 ACP 选择会让用户「部署成功但回合必失败」。

## 后续项

1. 词元侧为 ACP 规划 group 车道（产品/计费决策）。
2. 自动铸键按 harness 选 group：`SUB2API_MINT_GROUP_ID_ACP` 或类似映射。
3. 启用 ACP 前补一条「首个成功回合」冒烟门（未验证标记已在控制台实现）。

## 成本与容量

本次未取得成功回合，token/内存成本样本缺失；ACP 子进程的内存与冷启数据需在 group
放开后补测。
