# Proposal: borrow-shared-agent-workspace

## Why

paas 已把"多 agent 共享工作区"落成能力（`paas/openspec/changes/shared-agent-workspace`，已合 main）：一个共享盘 + 认领租约 + 共享模型网关，由 `fd-workspace-service`（多租户 HTTP + bearer token）提供。萬星的多租户 agent-runner 正是它的天然消费者——但它属兄弟线、不归本仓。按 `wanxing-borrowed-contracts` 的纪律，萬星对该能力只能**经 HTTP + env 编址**借用，不得进程内耦合或直连其存储。

本变更把"共享工作区服务"登记为**第六条借用边界**，让萬星的 facade/runner 侧能按既有纪律接入，而不在本仓复制实现。

## What Changes

- 在 `wanxing-borrowed-contracts` 中把**共享工作区服务**列为第六条借用边界：只经 HTTP + 环境变量编址（`WORKSPACE_SERVICE_URL` / `WORKSPACE_SERVICE_TOKEN`），凭据缺失时显式降级（不认领、不声称共享），MUST NOT 直连其目录/数据库或进程内 import。
- 该边界的入向面（认领/续租/释放/状态）同属契约；发端观测到的字段必须在契约里具名。
- 把该边界加入"变量编址清单"（spec 与 README 借用契约段），按「边界 × 组件族」列出。

## Capabilities

### Modified Capabilities
- `wanxing-borrowed-contracts`: 新增第六条借用边界"共享工作区服务"，及其 env 编址、降级语义、入向消费者义务；更新变量编址清单。

### New Capabilities
- 无。

## Impact

- **只改契约与文档**，不改运行时调用（接入代码可作为后续 change；本变更先把边界钉进契约，防止有人直连）。
- 上游：`fd-workspace-service`（PyPI `fd-workspace-mcp` 0.7.1，HTTP `/v1/tenants/<owner>/claim|renew|release|status`，bearer token）。
- 不改任何既有五条边界的行为。owning plane 之间仍是 HTTP 契约。