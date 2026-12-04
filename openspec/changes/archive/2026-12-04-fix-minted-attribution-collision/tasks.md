# Tasks

## 1. 服务端铸造 id 回传（paas）

- [x] 1.1 `gateway/packs.js` 自动铸键时记录 `agentId → key id`；部署成功响应带
  `mintedKeyIds`，粘贴键路径/铸键降级不带。验证：`scripts/test-deploy-harness-gate.mjs`
  的 auto-mint 用例断言 `body.mintedKeyIds` 等于 stub 铸造返回的 `[9001]`；粘贴键用例
  断言该字段为 `undefined`。

## 2. facade 按 id 记账（fd-wanxing）

- [x] 2.1 `selfservice.js` 的 `recordMintedKeys` 改为写部署响应里的 `mintedKeyIds`；
  删除 `mintedKeySnapshot`、前后差集与名字匹配。响应无 id / 账户解析失败 → 不记录。
  验证：`scripts/test-wanxing-selfservice.mjs`——账本只含 facet 报的 41；部署者自建的
  `wanxing:p1:chat-agent` 同名键（id 42）不进账本，且全程不调用 `listUserApiKeys`；
  响应无 `mintedKeyIds` 时账本为空。

## 3. 验收

- [x] 3.1 单文件 node 测试：fd-wanxing `test-wanxing-selfservice.mjs`（24/24）、
  `test-wanxing-console.mjs`、`test-wanxing-sub2api-key-lookup.mjs` 全绿；
  paas `test-deploy-harness-gate.mjs`（10/10）、`test-platform-billing.mjs` 全绿。
- [x] 3.2 `openspec validate --strict` 通过，tasks 勾选后归档。
- [~] 3.3 集群验收未做：本机按仓库约束只跑受影响单文件，全量交 CI。
