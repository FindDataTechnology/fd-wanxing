# Tasks

## 1. 采集（runner）

- [x] 1.1 `storage_sample` 用 `agent` 键区分目标（agent 数据根用 `entry.path`，工作区盘用 `workspace:<id>`；payload 带 `deployer`）；既有 agent 样本形状不变。验证：`test-fleet-observer` 既有 agent 行数值不变。
- [x] 1.2 runner 日测循环遍历托管工作区盘：`hostedWorkspaceDisks`（导出、纯函数）决定计费盘与 deployer（绝对 root + 可归属；BYO 相对/无/不可归属跳过；按 root 去重）；测字节失败跳过不置零。验证：`workspace.test` 24/0（3 个 hosted-disk 用例）。

## 2. 聚合（observer）

- [x] 2.1 `storage_daily` 加 `deployer` 列（idempotent 迁移）；`resourcesBetween` 按 agent 分组并带出 `deployer`；resources API 返回 `deployer`。验证：`test-fleet-observer` 新增用例（workspace:<id> 行 deployer 带出且小写、agent 行为 null）。

## 3. 账单（deployer-resource-bill）

- [x] 3.1 账单归属优先用行自带 `deployer`（workspace 行），否则回落 agent→deployer bookkeeping；存储 SKU 公式/单价/扣款闸不变、不新增 SKU。验证：`test-wanxing-facade` 103/0（无回归）。

## 4. 验收

- [~] 4.1 端到端（**部分**）：三层各自验证（runner 出 workspace 样本 / observer 带 out deployer / bill 归属）。完整「一个部署者盘 5GB+数据 2GB→账单 7GB」需部署环境真跑（本地无 billing collect + observer 链路），交部署后验收。
