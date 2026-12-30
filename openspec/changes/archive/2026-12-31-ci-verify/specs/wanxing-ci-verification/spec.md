# wanxing-ci-verification Specification

## Purpose
fd-wanxing 的 CI MUST 真跑 PostgreSQL 存储往返与跨仓（paas/agent-runner）契约扫描，不得因缺环境变量或缺兄弟仓检出而 skip；「跳过」不得被当成「通过」。

## ADDED Requirements

### Requirement: CI 提供真实 PostgreSQL 使三套存储往返真跑

`tests.yml` 的 backend 步骤 MUST 设置 `WANXING_PG_URI` 指向 workflow 内的 PostgreSQL service，使 `scripts/test-wanxing-pg.mjs` 的三套往返（facade/observer/stats）真跑；不得通过 skip 分支让缺失环境变成绿灯。

#### Scenario: A1 三套 PG 往返 pass 3 / fail 0 / 无 SKIP

- **GIVEN** CI 提供真实 PostgreSQL 且 `WANXING_PG_URI` 已设置
- **WHEN** 运行 `node scripts/test-wanxing-runtime-stories.mjs --story us-wxr-ci-verify --scenario A1`
- **THEN** 退出 0：`pass 3`、`fail 0`、无 SKIP

### Requirement: CI 检出兄弟仓使跨仓契约扫描真跑

`tests.yml` MUST 将公开仓 `FindDataTechnology/platform` 的 `agent-runner` 稀疏检出到测试期望的 `../paas` 位置，使「agent-runner 事件类型契约」用例真扫 runner 源码而非 skip。

#### Scenario: A2 事件类型契约 pass 1 / fail 0 / 无 SKIP

- **GIVEN** CI 稀疏检出兄弟仓 `paas/agent-runner`
- **WHEN** 运行 `node scripts/test-wanxing-runtime-stories.mjs --story us-wxr-ci-verify --scenario A2`
- **THEN** 退出 0：契约用例 `pass 1`、`fail 0`、无 SKIP
