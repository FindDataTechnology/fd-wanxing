# wanxing-facade Specification

## ADDED Requirements

### Requirement: 回调审计按天轮转且测试句柄必须显式暴露

`createCallbackDispatcher` MUST 在 `auditFile` 给出时按 UTC 日轮转写 `callback-audit-YYYYMMDD.jsonl`，旧文件由 tick 清理；供测试直接驱动轮转的句柄 MUST 显式暴露（`exposeAudit: true` 或 `NODE_ENV=test`），验证该行为的用例 MUST 断言句柄存在后调用，MUST NOT 用可选调用让缺失的句柄静默变成空断言。

#### Scenario: 两天的审计落两个文件，旧文件被清掉

- **GIVEN** 一个 `exposeAudit: true` 的 dispatcher 与独立审计目录
- **WHEN** `node --test --test-concurrency=1 scripts/test-wanxing-facade.mjs`（`retention 2.2`）
- **THEN** 退出 0：两天各落一个 `callback-audit-YYYYMMDD.jsonl`，人工做旧的 14 天前文件被 tick 清掉，句柄存在性由断言保证
