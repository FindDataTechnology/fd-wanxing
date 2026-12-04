# Tasks

## 1. 分页遍历

- [x] 1.1 `listUserApiKeys` 走全部页（`pages` → `total` → 短页），`page_size` 上限 1000。
  验证：150 键、目标在第二页时 `findUserByKey` 能证明归属。
- [x] 1.2 中途页失败抛错，`findUserByKey` 返回 null（fail closed）。验证：第 2 页 500 时
  `findUserByKey("sk-first")` 为 null。

## 2. 验收

- [x] 2.1 先红：新增用例在旧实现下 `listUserApiKeys` 只回 100 条、第二页键判 null。
- [x] 2.2 后绿：`node --test scripts/test-wanxing-sub2api-key-lookup.mjs` 6/6。
- [x] 2.3 `node --test scripts/test-wanxing-selfservice.mjs`（26/26）与
  `scripts/test-wanxing-console.mjs`（11/11）全绿。

## Evidence

- Red: `listUserApiKeys` actual 100, expected 150；后页失败用例 actual `{userId:7,...}`, expected null（旧实现从不读第二页）。
- Green: 6/6 key-lookup、26/26 selfservice、11/11 console。
