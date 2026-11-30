# Tasks

## 1. 采集（runner）

- [ ] 1.1 `storage_sample` 增加 `target` 字段（agent 数据根缺省 = agent，向后兼容）；验证：既有 agent 样本形状不变、数值不变。
- [ ] 1.2 runner 日测循环遍历每个**托管**工作区盘（`address.kind` = REMOTE/PLATFORM），测字节并上报 `{target:"workspace:<id>", bytes}`；BYO(LOCAL) 盘跳过；测量失败跳过不置零。验证：托管盘出样本、BYO 不出、失败跳过。

## 2. 聚合（observer）

- [ ] 2.1 `storage_daily` 以 `target` 为维度增量存行（既有 agent 行不变）；验证：agent 行数值逐值不变，workspace 行新增。

## 3. 账单（deployer-resource-bill）

- [ ] 3.1 存储 SKU 汇总 agent + workspace 行，公式/单价/扣款闸不变，归属部署者。验证：无 workspace 行时数值逐值不变；有 workspace 行时并入存储行（不新增 SKU）。

## 4. 验收

- [ ] 4.1 端到端：部署者一个托管工作区盘 5GB + agent 数据 2GB → 账单存储 GB·月按 7GB 计；BYO 盘不出现。验证：金额按既有单价得出、无新 SKU。
