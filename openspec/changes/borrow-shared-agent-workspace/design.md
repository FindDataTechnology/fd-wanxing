# Design: borrow-shared-agent-workspace

## Context

动机见 `proposal.md`。上游能力 `shared-agent-workspace` 已在 paas 合入 main（`fd-workspace-service` 0.7.1：`/v1/tenants/<owner>/claim|renew|release|status|sweep|doctor`，bearer HMAC token，原子 `mkdir` 落宿主本地）。萬星对本仓的纪律：唯一合法访问形态是 HTTP + env 可重指，不做进程内耦合（`wanxing-borrowed-contracts` 首条 requirement）。

## Goals / Non-Goals

**Goals**
- 把共享工作区钉为第六条借用边界，使接入合法化且防退化为直连。
- 给出稳定的 env 编址与降级语义，其他组件（facade、fleet-observer、后续自研）共用同一规则。

**Non-Goals**
- 不在本变更里写运行时代码（接入调用是后续 change）。
- 不改任何既有五条边界的行为。

## Decisions

### D1. 边界粒度 = 整个"共享工作区服务"，env 两个变量

用一个服务 URL + 一个 token 编址，而非拆成多个端点变量。理由：与服务实际的鉴权模型一致（token 覆盖该租户全部操作），也与既有 `FACET_BASE_URL`/`FACET_INTERNAL_TOKEN` 的成对风格一致。端点路径属契约（spec 具名），换端点不改 env 名。

### D2. 降级 = 显式不可用，绝不静默共享

根因：把"没有认领"误当"拿到认领"会静默覆盖他人写入（3 机验收里 `fdmac` 的 root 错配正是同类缺陷）。所以缺 URL/token 或服务不可达时，必须如实报告并**不**发起写入——fail-closed，不 fail-quiet。

### D3. 认领语义"写入以认领为前提"进 spec

不只接线，更把行为契约写进 spec：受门控写入必须在持有认领下发生；冲突不覆盖；失联可夺。这样任何消费组件的实现都可被这条检验。

## Risks / Trade-offs

- **上游单点**：工作区宿主不可用则共享写入停摆 → 接受（与上游设计一致：可用性可短暂中断，靠 TTL 不锁死 + 快照恢复）。
- **token 轮换**：边界只给 URL/Token 两变量，轮换即换 env，代码零改。
- **误把本仓复制上游逻辑**：spec 的"直连被拒"场景即为护栏。

## Migration Plan

1. 本变更只更新 `wanxing-borrowed-contracts` 契约与变量清单。
2. 后续接入 change：facade/runner 读 `WORKSPACE_SERVICE_URL`/`_TOKEN`，经 HTTP 认领；缺则降级。
回滚：契约增补无运行时影响，回滚即删 spec delta。

## Open Questions

- 共享工作区在萬星侧是由 runner 代成员持认领，还是由成员工具自持？（接入 change 前定；不影响本条契约的两条行为要求）