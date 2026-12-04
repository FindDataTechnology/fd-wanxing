# Tasks

## 1. 归属校验

- [x] 1.1 `selfservice.js` 的 `recordMintedKeys`：写账本前调用 `sub2api.listUserApiKeys(acct.userId)`
  取本账户键 id 集合，只记录集合内的 id；集合外 id 丢弃并 `log`，部署仍成功。验证：
  上报 `[99]`（账户键为 `[41]`）时 `mintedKeyIds(7)` 为空且部署 200。
- [x] 1.2 键列表不可读（抛错 / `listUserApiKeys` 缺失）→ 不记任何 id。验证：列表抛错时
  `mintedKeyIds(7)` 为空且部署 200。

## 2. 验收

- [x] 2.1 单测红绿对照：先跑 `node --test scripts/test-wanxing-selfservice.mjs` 见原 2.1 用例红
  （记录未校验的 41），修改实现与用例后全绿。
- [x] 2.2 `node --test scripts/test-wanxing-console.mjs` 全绿（console 读取路径未受影响）。

## Evidence

- Red: `scripts/test-wanxing-selfservice.mjs` 2.1 在实现前 `mintedKeyIds(7)` 为空（`expected [41], actual []`）。
- Green: 26/26 selfservice、11/11 console 通过。
