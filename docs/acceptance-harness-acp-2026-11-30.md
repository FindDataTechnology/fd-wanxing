# ACP 第二 harness 探针报告（2026-11-30，更新）

## 结论

**ACP 端到端已跑通。** 绿地、无技能的 pack 上，部署 → 真回合 → 真实回复全链成功；
带技能的 pack 仍被 registry 的 SKILL.md 取法挡住（与 ACP 无关）。

## 成功样本（2026-11-30）

- pack：研发评审小队（`jwDL7dSYKjp7_NnQpk7DPA`，agent `code-reviewer`），绿地、无技能；
- ops 通道部署 `acp-claude-code`：200，descriptor `metadata.harness = "acp-claude-code"`；
- 直投 A2A 回合：**200 / 24.7s**，返回真实助手文本；
- 回合 `metadata.usage` 带 `cpu_ms=300`、`mem_mb_ms≈2160644`（token 字段缺席＝上游未上报，
  符合「缺测不是零」的约定）。

**前提**：铸键 group 必须允许 `/v1/messages`。本次用 `SUB2API_MINT_GROUP_ID_ACP=20`
（harness-rig-test，composite + allow_messages_dispatch）。自动铸键已按实际 harness 选组。

## 仍然存在的两个非 ACP 断点

1. **技能正文取不到**：pack 带技能时，cold start 由 registry 从
   `raw.githubusercontent.com/.../finddata-skills/...` 拉正文，国内集群不可达 → 502/504。
   本次用无技能 pack 绕开。
2. **SKILL.md URL 校验失败**：部分 pack 的技能 URL 被 registry 判 `400 Invalid SKILL.md URL`。

两者都属于 registry 技能面（mcp-registry）的取法与校验，不是 harness 适配器问题。
建议：registry 对 SKILL.md 做本地缓存/镜像源，或在集群侧提供 GitHub raw 的镜像；
修复后再复测带技能 pack 的 ACP 可移植性。

## 成本

成功回合 24.7s，ACP 冷启动包含在内；后续可按 `residency_hourly` 与回合台账取成本。

## 现场清理

- 决策复盘 agent 已切回 `dsh`；
- 探针部署（code-reviewer）已从 registry 删除（204），不留公开验收件。
