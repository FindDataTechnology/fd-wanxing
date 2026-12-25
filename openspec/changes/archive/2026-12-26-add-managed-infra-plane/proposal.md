# Proposal: add-managed-infra-plane — 被管基础设施纳管面 v0（契约纳管、只读探测）

## Why

- **2026-12-25 定位裁定后的下一步**：`product-blueprints/wanxing.yaml` v4（paas-tide）写了 O3「纳管其他 AI 原生基础设施：runner 机群、词元/模型网关、registry、记忆、共享工作区、沙箱等成为被管对象——清单、健康、容量、成本、SLA、生命周期，契约接入、可重指向」，但仓库里没有任何被管对象登记/读数实现：`services/fleet-observer/` 只有面向自有 agent 的事件观测面。
- **继续迭代（2026-12-26）**：把新定位里最实的一条（契约纳管）做成可测试的读面 v0，而不是停留在文案。
- **纪律不变**：ADR-0005 借用契约纪律——被管对象产权与实现不变，萬星只持有声明 + 只读契约读数；不做写操作。

## What Changes

- **新增模块** `services/fleet-observer/managed-infra.js`：声明校验（id/kind/display_name/owner/endpoints，health 必选；capacity/usage 可选；URL 禁嵌凭据）、只读探测（只发 GET，2xx JSON；超时/非 2xx/非 JSON 记 `unreachable` + 原因）、诚实状态词（healthy / unhealthy / unreachable / unknown / no_data），同一 id 重声明 = 重指向端点。
- **存储**：`managed_infra_objects`（声明，长期）+ `managed_infra_readings`（最近一次探测快照）；SQLite（`store.js`）与 PG（`scripts/sql/fleet-observer.sql`）同构，不随 14 天事件清理消失。
- **观测面 API**（fleet service credential 门禁，匿名 401）：
  - `POST /api/fleet/v1/managed-infra`（201 新建 / 200 重指向）
  - `GET /api/fleet/v1/managed-infra`（快照 + summary；`?refresh=1` 现场探测）
  - `GET /api/fleet/v1/managed-infra/:id`（单对象；`?refresh=1`）
  - `POST /api/fleet/v1/managed-infra/:id/probe`
- **契约与文档**：`contracts/managed-infra.v1.json`（`x-contract-rev: 1`，`x-ownership: owner-kept`）、`docs/managed-infra-plane.md`、README / CONTEXT 词条（被管对象 / 契约纳管）。
- **测试**：`scripts/test-managed-infra.mjs`（10 用例：鉴权、校验、注册→no_data→probe→healthy、产权与只读、重指向、不可达、可选端点 no_data、health 三态诚实、重启持久化、单对象与 refresh）。

## Capabilities

### New Capabilities

- `managed-infra-plane`: 被管对象登记、重指向、只读契约探测与诚实状态读面。

### Modified Capabilities

- 无（既有观测面只是新增路由与两张表）。

## Impact

- `services/fleet-observer/observer.js`（+ 路由与工厂接线）、`services/fleet-observer/store.js`（+ 2 表 DDL + 注册表/读数方法）、`services/fleet-observer/managed-infra.js`（新）。
- `scripts/sql/fleet-observer.sql`（+ 2 张 PG 表）、`contracts/managed-infra.v1.json`、`docs/managed-infra-plane.md`、`scripts/test-managed-infra.mjs`、`README.md`、`CONTEXT.md`。
- 非目标：不写回被管对象、不改其归属/实现；不做定时探测调度与看板接线；不部署生产（部署走 fd-infra-deploy）；蓝图故事 `us-wx-managed-infra` 仍为 draft——验收还差生产实例实测证据。