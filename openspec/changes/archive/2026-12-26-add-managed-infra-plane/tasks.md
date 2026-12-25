# Tasks

> 勾选证据格式：`path:line` + 实际命令 + 实际输出摘要。全部命令在本仓根目录执行。

## 1. 契约与存储

- [x] 1.1 `services/fleet-observer/managed-infra.js`：声明校验（id/kind/display_name/owner/endpoints；health 必选、capacity/usage 可选；未知端点键与内嵌凭据拒绝）与诚实状态判定（healthy / unhealthy / unreachable / unknown / no_data）。
  - 证据：`services/fleet-observer/managed-infra.js:55`（`validateDeclaration`）、`:138`（`evaluateStatus`）、`:21`（kind 枚举）。
  - 命令：`node --test scripts/test-managed-infra.mjs`
  - 输出：`✔ managed-infra: invalid declarations are refused with what is missing; nothing registers`；`✔ managed-infra: pure helpers — declaration validation and status derivation`。

- [x] 1.2 `services/fleet-observer/store.js` + `scripts/sql/fleet-observer.sql`：新增 `managed_infra_objects`（声明，长期）与 `managed_infra_readings`（最近一次探测快照）两表；`managedInfraUpsert/Get/List/SaveReading/GetReading/Readings` 方法。
  - 证据：`services/fleet-observer/store.js:310`（SQLite DDL）、`:653`（`managedInfraUpsert`）、`:684`（`managedInfraSaveReading`）；`scripts/sql/fleet-observer.sql:77`（PG `observer.managed_infra_objects`）、`:87`（`observer.managed_infra_readings`）。
  - 命令：`node --test --test-name-pattern "survive an observer restart" scripts/test-managed-infra.mjs`
  - 输出：`✔ managed-infra: registration and last readings survive an observer restart`（注销后重开同一 data root 仍读到对象与读数）。

## 2. 注册 / 探测 / 读面 API

- [x] 2.1 `services/fleet-observer/observer.js`：`createManagedInfraPlane` 接线 + 四条路由（`POST /api/fleet/v1/managed-infra`、`GET /api/fleet/v1/managed-infra`、`GET /api/fleet/v1/managed-infra/:id`、`POST /api/fleet/v1/managed-infra/:id/probe`）；全部走既有 fleet service credential 门禁，`?refresh=1` 触发现场探测。
  - 证据：`services/fleet-observer/observer.js:123`（工厂接线）、`:1141`（POST 注册/重指向）、`:1150`（GET 快照）、`:1159`（GET 单对象）、`:1170`（POST probe）。
  - 命令：`node --test scripts/test-managed-infra.mjs`
  - 输出：`✔ managed-infra: anonymous requests are refused on every route`；`✔ managed-infra: register → no_data until probed; …`；`✔ managed-infra: single-object read, 404 on unknown id, GET ?refresh=1 probes on demand`。

- [x] 2.2 重指向与只读产权：同一 id 再 POST 更新端点（`registered_at` 保留、`updated_at` 刷新），旧端点不再被调用；探测只发 GET；对象视图带 `ownership: "owner-kept"` / `reads_only: true` 且 `owner` 原样保留。
  - 证据：`services/fleet-observer/observer.js:1141-1148`；`services/fleet-observer/managed-infra.js:190`（register）、`:198`（probe）。
  - 命令：`node --test scripts/test-managed-infra.mjs`
  - 输出：`✔ managed-infra: re-declaring the same id re-points endpoints; caller-visible id unchanged`（旧端点调用数不变）；`✔ … ownership stays with owner`（`owner.calls` 全为 `GET /healthz|capacity|usage`，`ownership === "owner-kept"`）。

- [x] 2.3 诚实状态：不可达 → `unreachable` + `status_reason`（`health: …`）；health `ok=false` → `unhealthy`；health 缺布尔 `ok` → `unknown`；未探测/未声明端点 → `no_data`（绝不当健康）；探测失败不删对象。
  - 证据：`services/fleet-observer/managed-infra.js:138`（`evaluateStatus`）、`:111`（`readEndpoint`）。
  - 命令：`node --test scripts/test-managed-infra.mjs`
  - 输出：`✔ … unreachable object is reported with a reason, never silently healthy`；`✔ … undeclared optional endpoints read as no_data with a reason`；`✔ … health ok=false → unhealthy; missing ok → unknown; non-JSON → unreachable`。

## 3. 契约、文档与全量验证

- [x] 3.1 契约 `contracts/managed-infra.v1.json`（`x-contract-rev: 1`、`x-ownership: owner-kept`）、文档 `docs/managed-infra-plane.md`、README 两处（能力表行 + 被管基础设施条目）、`CONTEXT.md` 词条（被管对象 / 契约纳管）。
  - 证据：`contracts/managed-infra.v1.json:5`（`x-contract-rev`）、`:6`（`x-ownership`）；`docs/managed-infra-plane.md`；`README.md`（managed infra plane 表行）；`CONTEXT.md`（**被管对象（Managed Object）** / **契约纳管（Contract Management）**）。

- [x] 3.2 全量测试 `npm test` 通过（新套件 10 用例全绿，既有套件无回归）。
  - 命令：`npm test`
  - 输出：`ℹ tests 577 / ℹ pass 574 / ℹ fail 0 / ℹ skipped 3`；`node --test scripts/test-managed-infra.mjs` → `tests 10 / pass 10 / fail 0`。

- [x] 3.3 `openspec validate add-managed-infra-plane --strict` 通过并归档（delta 合入 `openspec/specs/managed-infra-plane/spec.md`）。
  - 命令：`openspec validate add-managed-infra-plane --strict` → `Change 'add-managed-infra-plane' is valid`；`openspec archive add-managed-infra-plane --yes` → 合入 spec 并移入 `openspec/changes/archive/2026-12-26-add-managed-infra-plane`。