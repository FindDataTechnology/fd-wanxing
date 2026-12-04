# Proposal

## Why

`scripts/test-public-contract.mjs` 在 pristine `origin/main` 上已红：`store.js` 的 `usageBoard()` 在 `byCaller[]` / `byAgent[]` 上发出 `listValueUsd`、`chargedUsd`、`usdDeprecated` 三个字段，但 `contracts/wanxing-public-api.v1.json` 的 `opsUsageResponse` 从未声明它们。`contract.coverage()` 因此报「emitted but not declared」。

漂移来源：commit `b7470ee fix(wanxing): report chargedUsd separately from list value in the cockpit` 加了字段与语义，但只改了实现与测试（`test-wanxing-collections.mjs`），漏改公开契约。契约本身仍只声明旧的 `usd`（已弃用口径），消费者读不到这三个新字段的类型与含义。

## What Changes

- 在 `opsUsageResponse.byCaller[]` / `.byAgent[]` 正式声明 `listValueUsd`（number，标价）、`chargedUsd`（number，实际收入）、`usdDeprecated`（boolean，恒 true），并列为 required（实现恒定发出）。
- 为已弃用的 `usd` 补一句 description，指向 `chargedUsd`。

属**追加式**变更，按契约文件自身约定不改 `x-contract-rev`。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。仅补齐 `wanxing-public-api` 契约已发出字段的声明，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `contracts/wanxing-public-api.v1.json`（仅声明追加，无行为变化）。
- `scripts/test-public-contract.mjs` 由红转绿；`scripts/test-wanxing-collections.mjs` 不退化。
- 消费者：`paas/server/routes/fleets.js` 等读 `opsUsageResponse` 的兄弟线，现可按契约使用新字段。
