# Proposal

## Why

`services/wanxing-facade/selfservice.js` 的 `recordMintedKeys` 直接把部署响应里的
`mintedKeyIds` 写进 `wanxing_minted_keys`（`{keyId, userId}`），**不校验这些 id 是否属于
该部署者账户**。当前只靠 console 删除键前按账户键表复核（`console.js:331/358`）兜底；
若 facet 被攻破/出错上报了他人账户的 key id，账本会为部署者留下一条指向他人键的
`autoMinted` 记录，ops 面把它当成「本账户自动铸造」而展示/删除。

## What Changes

1. `recordMintedKeys` 在写账本前，用 `sub2api.listUserApiKeys(acct.userId)` 取本账户键 id 集合；
   只记录集合内的 id，其余丢弃并 `log`（不阻断部署）。
2. 键列表读失败 / 不可用（`listUserApiKeys` 缺失或抛错）→ 一条都不记（fail closed，键落回
   「需 force」桶）。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。收紧 `wanxing-facade` 已有借账本归属逻辑的实现，`.openspec.yaml` 设 `skip_specs: true`。

## Non-goals

- 不改 facet 侧的 `mintedKeyIds` 生产逻辑（属于 borrowed contract）。
- 不改 console 删除前复核（仍保留，纵深防御）。
- 不新增键列表分页（沿用 `listUserApiKeys` 现有首页上限）。

## Impact

- `services/wanxing-facade/selfservice.js`（`recordMintedKeys`）。
- `scripts/test-wanxing-selfservice.mjs`（新增归属校验用例，调整原 listing 断言）。
- 影响人群：部署者/ops——伪造或串账的 key id 不再进账本；正常自动铸造不受影响。
