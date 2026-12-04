# Proposal

## Why

独立复核登记了一处铸造归属误判：自动部署的键归属靠「部署前后键列表差集 + 名字等于
`wanxing:<packId>:<agentId>`」推断。键名是用户可写的——用户在部署窗口内自建一把恰好
同名的键，就会被写成 auto-minted 进 `wanxing_minted_keys`，随后 ops 不带 `force=1`
即可删除这把用户自己的键。

名字与时间窗都不是服务端事实。真正的「平台铸过这把键」只存在于铸键调用本身：facet
的 `gateway/packs.js` 调 `sub2api.createUserApiKey` 时拿到了返回的 key id。把这个 id
随部署响应带回、由 facade 直接记账，归属就不再依赖任何可伪造的观察量。

## What Changes

- **facet 部署响应携带真实铸造 id**（`paas` 仓 `gateway/packs.js`）：自动路径每铸一把
  键记录 `agentId → key id`，成功响应新增 `mintedKeyIds: number[]`；粘贴键路径与铸键
  降级（无 id）时不带该字段。键值不出 facet，id 不是凭据。
- **facade 只记服务端报的 id**（`services/wanxing-facade/selfservice.js`）：自动部署成功
  后把 `mintedKeyIds` 逐个写入 `wanxing_minted_keys`（账户由 `findUserByEmail` 解析）。
  删除部署前后的键列表快照与名字匹配。响应缺 id、账户解析失败或读失败一律不记录
  （fail closed：该键按用户键处理，删除需 `force=1`）。
- **ops 判定不变**：`console.js` 的列/删仍只认 facade 自己的铸造账本，名字不参与。

## 兼容与迁移

- 旧 facet 不返回 `mintedKeyIds` → facade 不记录，键落在「需 force」桶；facade 先更新
  也不会误记。两侧各自可独立灰度。
- 本 change 之前铸出的键没有账本记录，仍按用户键处理（与既有迁移口径一致）。

## Non-goals

不改 sub2api；不改铸键名称/分组；不把键值带上 facade。

## Impact

- `paas/gateway/packs.js`：部署响应新增 `mintedKeyIds`（仅自动铸造）。
- `fd-wanxing/services/wanxing-facade/selfservice.js`：`recordMintedKeys` 改记响应 id，
  删除 `mintedKeySnapshot` 与差集/名字匹配。
- 行为回归：`scripts/test-wanxing-selfservice.mjs`（fd-wanxing）与
  `scripts/test-deploy-harness-gate.mjs`（paas）各补用例。
