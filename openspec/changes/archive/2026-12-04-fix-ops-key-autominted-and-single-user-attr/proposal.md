# Proposal

## Why

验证方登记的两处失败关闭缺口，都在计费键这条链上：

1. **ops key delete 用名字判断「平台铸的」**。`services/wanxing-facade/console.js` 的
   `autoMinted` 是 `/^wanxing:/.test(k.name)`。键名是用户可写的：用户自建一把
   `wanxing:*` 的键，ops 无 `force=1` 删除时会被当成自动铸键**直接删掉**。真正的
   「平台铸过这把键」事实在部署流程里（`gateway/packs.js` 自动铸键），但响应只回
   `billingKeyRef`（随机 `pk_`），没有子2api key id；facade 侧没有任何铸造记录。
2. **`findUserByKey` 的 fail-closed 依赖 `items.length !== 1`**。上游 sub2api 若
   是单用户部署且忽略 `X-Api-Key-Hash` 与 `search`，任何 key 都会被归到那唯一的用户，
   键归属校验形同虚设（任意 `sk-` 都能冒认他人身份）。

## What Changes

- **铸造记录落在 facade 自己的账本**：新表 `wanxing_minted_keys`。部署 core 在
  **自动路径**（请求未带 `billingKey`）前后各读一次部署者的键列表；部署成功后，
  「部署前不存在 + 名字等于 `wanxing:<packId>:<agentId>`」的新键 id 写入账本。读失败
  一律不记录（fail closed）。
- **ops 列/删只认账本**：`autoMinted = 账本含该 key id`。名字不再参与判断；无账本
  记录一律按用户键，删除需要 `force=1`。
- **归属校验要求严格哈希相等**：`findUserByKey` 在用户搜索命中唯一行后，再读该用户的
  key 列表，要求其中某把键的明文值 `sha256` 与请求摘要**严格相等**；不相等或读不出
  一律返回 `null`（失败关闭）。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。修复既有 auto-billing-key / wanxing-facade 实现的两处失败关闭缺口，行为回归由
`scripts/test-wanxing-console.mjs`、`scripts/test-wanxing-selfservice.mjs`、
`scripts/test-wanxing-sub2api-key-lookup.mjs` 的三组用例覆盖，`.openspec.yaml` 设
`skip_specs: true`。

## Impact

- `services/wanxing-facade/store.js`：`wanxing_minted_keys` 表 +
  `mintedKeyRecord` / `mintedKeyIds`。
- `services/wanxing-facade/selfservice.js`：自动部署前后的键列表快照与铸造记录。
- `services/wanxing-facade/console.js`：ops key 列表/删除改读账本。
- `services/wanxing-facade/lib/sub2api-admin.js`：`findUserByKey` 增加本地哈希复核。
- 影响人群：ops（删除行为）、调用者（键归属准入）。

**迁移口径**：本 change 之前铸出的键没有账本记录，按用户键处理（删除需 force）——
与「无记录一律需 force」一致。

**Non-goals**：不改上游 sub2api；不改铸键名称/分组；不新增 ops UI。
