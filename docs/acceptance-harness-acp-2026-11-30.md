# ACP 第二 harness 探针报告（2026-11-30，更新）

## 结论

**ACP 端到端已跑通，带技能 pack 也可用。** 先在一技能 pack 上完成部署 → 真回合 →
真实回复（23.7s，回复点名了平台下发的技能），再在无技能 pack 上复核同一链路。
此前挡路的 registry 技能正文 504 是死掉的 Gitee 镜像导致的，已修（见下）。
只剩「技能带辅助文件」这一类 pack 受 registry 单文档形状限制，非 harness 问题。

## 成功样本（2026-11-30）

- pack：研发评审小队（`jwDL7dSYKjp7_NnQpk7DPA`，agent `code-reviewer`），绿地、无技能；
- ops 通道部署 `acp-claude-code`：200，descriptor `metadata.harness = "acp-claude-code"`；
- 直投 A2A 回合：**200 / 24.7s**，返回真实助手文本；
- 回合 `metadata.usage` 带 `cpu_ms=300`、`mem_mb_ms≈2160644`（token 字段缺席＝上游未上报，
  符合「缺测不是零」的约定）。

**前提**：铸键 group 必须允许 `/v1/messages`。本次用 `SUB2API_MINT_GROUP_ID_ACP=20`
（harness-rig-test，composite + allow_messages_dispatch）。自动铸键已按实际 harness 选组。

## 技能正文断点（已修）与树技能边界

第一次探针带技能 pack 失败在 `registry GET /api/skills/<name>/content` 504。追到根因：
85 个技能的 `skill_md_url` 指向 `gitee.com/FindDataTechnology/finddata-skills`，
该 Gitee 镜像已 404（仓不在），registry 每次回源都挂 30s 才被 nginx 504；
另有 8 个技能因此被标 `drift_detected` 并停用。

处理（2026-11-30）：用本地 `~/finddata/finddata-skills`（GitHub main 的权威副本）
把这 85 个技能的正文写入 registry 的 `skill_md_content` 内联字段，重算
`content_integrity` 基线、清 drift、恢复启用，并重启 registry 清掉积压的挂起回源。
验证：`/api/skills/<name>/content` 四个样本全部 200（1.4s-7.3s）。

带技能 pack 的 ACP 端到端复测：nano-pdf 套件（`5y0_Gislp_OgElqq4zPswA`，1 技能）
部署 `acp-claude-code` 200/28s，直投 A2A **200 / 23.7s**，回复点名了平台给它的技能
（nano-pdf、keybindings-help、fd-memory），usage 带 cpu_ms/mem_mb_ms。探针已清理。

**边界已解除（同日补做）**：技能条目带辅助文件（`files`）的 pack 原先不能部署——registry
匿名回源市场的单文档路由拿到 400（市场按 spec 拒绝「降级孪生」）。已开 change
`serve-tree-skill-bodies`：单文档路由返回合成正文并带 `X-Skill-Auxiliary-Files: <n>`，
文件仍走按文件端点。现网（platform/facet `sha-4b38661`）验收：canvas-design 路由
400 → 200 + 头 `28`；该包 ops 部署 `acp-claude-code` 200/26s，A2A 真回合 200/35s，
助手点名 Canvas Design 技能。

## 清理

- 探针部署（nano-pdf/curator）已从 registry 删除（204）；
- 两把探针 key 已删除（200/200）。

## 成本

成功回合 24.7s，ACP 冷启动包含在内；后续可按 `residency_hourly` 与回合台账取成本。

## 现场清理

- 决策复盘 agent 已切回 `dsh`；
- 探针部署（code-reviewer）已从 registry 删除（204），不留公开验收件。
