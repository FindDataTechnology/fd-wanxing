# Spec Delta: wanxing-borrowed-contracts

## ADDED Requirements

### Requirement: 共享工作区服务为第六条借用边界

共享工作区服务（提供认领/续租/释放/状态与共享工作区盘的多租户 HTTP 服务）SHALL 与謙面 registry、packs 部署台账、sub2api 计费面、agent-runner、谦面 packs 自助面同列为借用边界：萬星的全部访问 SHALL 经 HTTP + 环境变量编址（`WORKSPACE_SERVICE_URL`、`WORKSPACE_SERVICE_TOKEN`），MUST NOT 直连其工作区目录/数据库或进程内 import 其实例代码。环境变量缺失或服务不可达时 SHALL 显式降级——不发起认领、并如实报告"共享工作区不可用"，MUST NOT 凭空假设已获认领或静默改为进程内共享。

#### Scenario: 经 env 接入，换址零改码

- **WHEN** 运维把 `WORKSPACE_SERVICE_URL` 指向另一台工作区宿主
- **THEN** 萬星侧仅需更新该环境变量即可恢复，代码零改动

#### Scenario: 凭据缺失显式降级

- **WHEN** `WORKSPACE_SERVICE_URL` 或 `WORKSPACE_SERVICE_TOKEN` 任一缺失
- **THEN** 萬星不发起认领，如实报告共享工作区不可用，不回落为进程内共享或直连存储

#### Scenario: 直连被拒

- **WHEN** 一个改动试图在本仓内 import 工作区服务的实例代码或直连其目录
- **THEN** 该改动不通过评审，必须改走 HTTP + env 契约

### Requirement: 共享工作区写入以认领为前提

当萬星托管的成员在多成员共享工作区上写文件时，其写入 SHALL 以该成员在共享工作区服务上持有对应工作单元的认领为前提；认领不可得（被他人持有且未过期）时 SHALL 不执行受门控的写入并如实报告，MUST NOT 覆盖他人写入。

#### Scenario: 冲突认领被拒而非覆盖

- **WHEN** 一名成员持有某工作单元的认领，另一名成员尝试对同一单元写入
- **THEN** 后者的受门控写入不执行，条件被如实报告，不静默覆盖

#### Scenario: 失联成员的租约到期可夺

- **WHEN** 持有认领的成员崩溃、停止续期、租约到期
- **THEN** 其他成员可夺取该单元并继续，不因死会话被永久阻塞