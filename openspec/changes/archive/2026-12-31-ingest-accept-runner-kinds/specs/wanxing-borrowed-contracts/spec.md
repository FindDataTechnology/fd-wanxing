# wanxing-borrowed-contracts Specification

## ADDED Requirements

### Requirement: agent-runner 发出的每种事件类型都被 ingest 接受

`fleet-observer` 的 `EVENT_KINDS` MUST 覆盖 paas `agent-runner` 实际 emit 的每一种事件类型（含 `tenant_quota_invalid`、`subagent_turn`）；未注册的 kind MUST 继续整批 400（不可观测不等于健康），因此新增 kind MUST 与 emitter 同一次发布登记；契约用例 MUST 在 CI 真跑 `paas/agent-runner` 的 emitter 扫描而不是 skip。

#### Scenario: CI 真跑跨仓契约，runner 的每种 kind 都被接受

- **GIVEN** CI 稀疏检出兄弟仓 `paas/agent-runner`
- **WHEN** 运行 `tests.yml` 的 `Backend suites`（含 `scripts/test-fleet-observer.mjs` 的契约用例）
- **THEN** 契约用例 pass，日志 `# skipped 0`；不一致时该用例列出缺注册的 kind 并红
