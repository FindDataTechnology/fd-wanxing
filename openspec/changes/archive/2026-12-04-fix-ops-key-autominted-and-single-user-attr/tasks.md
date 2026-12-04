# Tasks

## 1. 铸造记录 + ops 判定

- [x] 1.1 `store.js` 新增 `wanxing_minted_keys` 表与 `mintedKeyRecord` / `mintedKeyIds`；ops 列/删的 `autoMinted` 改读账本，名字前缀不再参与判断。验证：`scripts/test-wanxing-console.mjs` 的 ops key lifecycle——键 11 有账本记录 → `autoMinted:true`；键 12（无前缀）与键 13（名为 `wanxing:user-named`、无记录）均 `false`，无 force 删除返回 409 `KEY_NOT_AUTO_MINTED`。
- [x] 1.2 `selfservice.js` 部署 core 在自动路径前后各读一次键列表，只把「新出现 + 名字等于 `wanxing:<packId>:<agentId>`」的键 id 写入账本；BYOK 路径不读不记；任何读失败不记录（fail closed）。验证：`scripts/test-wanxing-selfservice.mjs` 的 auto-mint 用例——账本只含 41，部署者原有的 40 不入账；粘贴键部署不增加调用。

## 2. 键归属严格哈希复核

- [x] 2.1 `lib/sub2api-admin.js` 的 `findUserByKey`：唯一命中行之后读该用户键列表，要求某把键明文值的 `sha256` 与请求摘要严格相等，否则返回 `null`；键列表不可读同样 `null`。验证：`scripts/test-wanxing-sub2api-key-lookup.mjs`——单用户上游忽略过滤 + 不匹配哈希 → `null`；可读列表打 500 → `null`；匹配哈希照常解析；URL 始终无原始 key。

## 3. 验收

- [x] 3.1 单文件 node 测试全绿：`node --test scripts/test-wanxing-console.mjs`（10/10）、`scripts/test-wanxing-selfservice.mjs`（23/23）、`scripts/test-wanxing-sub2api-key-lookup.mjs`（4/4）。
- [x] 3.2 `openspec validate --strict` 通过，tasks 勾选后归档。
- [~] 3.3 真机/集群验收未做：本机无生产集群访问，按仓库约束全量交 CI。
