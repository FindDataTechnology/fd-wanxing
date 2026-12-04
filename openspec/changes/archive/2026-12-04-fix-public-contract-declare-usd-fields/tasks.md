# Tasks

## 1. 证伪

- [x] 1.1 在 pristine `origin/main` worktree 跑 `NODE_ENV=test node --test scripts/test-public-contract.mjs`，确认红：`populated usageBoard() emits undeclared fields`，列出 `byCaller[0]` / `byAgent[0]` 的 `listValueUsd`、`chargedUsd`、`usdDeprecated`。

## 2. 声明字段

- [x] 2.1 `contracts/wanxing-public-api.v1.json` 的 `opsUsageResponse.byCaller[].properties` 与 `.byAgent[].properties` 增加 `listValueUsd`(number)、`chargedUsd`(number)、`usdDeprecated`(boolean)，各带语义 description，并加入 `required`。
- [x] 2.2 给已弃用的 `usd` 补 description，指向 `chargedUsd`。

## 3. 验收

- [x] 3.1 `NODE_ENV=test node --test scripts/test-public-contract.mjs` 绿（14/14）。
- [x] 3.2 `NODE_ENV=test node --test scripts/test-wanxing-collections.mjs` 不退化（15/15）。
- [x] 3.3 `openspec validate fix-public-contract-declare-usd-fields --strict` 通过后归档。
