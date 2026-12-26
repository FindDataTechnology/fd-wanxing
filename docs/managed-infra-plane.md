# 被管基础设施（Managed Infra Plane）一页纸

萬星 v4「AI 原生云端基础设施」的第三条 outcome：负责 AI 的线上运行，并把其他 AI 原生基础设施
（runner 机群、词元/模型网关、registry、记忆、共享工作区、沙箱、抓取/数据作业）的线上运行
纳管到同一个平面。

纪律：**契约纳管，不夺产权**（ADR-0005 借用契约不动）。被管对象仍归原主、实现不变；萬星只
持有声明 + 只读 HTTP 契约读数（health / capacity / usage / sla / cost），不向对象写入、不存对象的业务数据
也不存凭据。

## 1. 声明

`POST /api/fleet/v1/managed-infra` 提交一份声明（`contracts/managed-infra.v1.json`，`x-contract-rev: 3`）：

```json
{
  "id": "agent-runner-fleet",
  "kind": "runner-fleet",
  "display_name": "agent-runner 机群",
  "owner": "paas/agent-runner",
  "endpoints": {
    "health": "http://agent-runner.internal:4100/healthz",
    "capacity": "http://agent-runner.internal:4100/capacity",
    "usage": "http://agent-runner.internal:4100/usage",
    "sla": "http://agent-runner.internal:4100/sla",
    "cost": "http://agent-runner.internal:4100/cost"
  }
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | `^[a-z0-9][a-z0-9._-]{1,63}$`；稳定身份。同一 id 再 POST 即**重指向**（更新端点/元数据，id 不变） |
| `kind` | 是 | `runner-fleet` / `model-gateway` / `registry` / `memory` / `shared-workspace` / `sandbox` / `crawl-data` / `other` |
| `display_name` | 是 | 列表显示名，≤200 字 |
| `owner` | 是 | 原主（归属不改写） |
| `endpoints.health` | 是 | 只读健康端点（2xx JSON，`{"ok": true|false, "reason"?: "..."}`） |
| `endpoints.capacity` | 否 | 容量读数（任意 JSON，原样保存不重算） |
| `endpoints.usage` | 否 | 用量读数（任意 JSON，原样保存不重算） |
| `endpoints.sla` | 否 | v11 可用性 / SLO 读数（任意 JSON，原样保存不重算） |
| `endpoints.cost` | 否 | v11 成本读数（任意 JSON，原样保存不重算）；与 `usage` 独立，未声明 = `no_data`，不从 health/usage 推断 |

约束：端点必须是 http(s) URL，且不得内嵌凭据（`user:pass@` 会被 400 拒绝）；未知端点键（如
`logs`）会被 400 拒绝，避免"声明了却从不探测"的假承诺。声明无效时 400 返回 `details`（缺什么、
哪个字段不合格），**不产生半注册**。

首批纳管顺序（蓝图默认口径）：`runner-fleet` → `model-gateway` → `memory` + `shared-workspace`
→ `sandbox` → `crawl-data`。

## 2. API（全部要求 fleet service credential：`Authorization: Bearer <FLEET_OBSERVER_TOKEN>`，匿名 401）

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/api/fleet/v1/managed-infra` | 注册（201）或重指向（200）一个被管对象；不现场探测 |
| `GET` | `/api/fleet/v1/managed-infra` | 快照：`{generated_at, ownership:"owner-kept", reads_only:true, objects:[...], summary:{total,healthy,unhealthy,unreachable,unknown,no_data,capacity_reported,usage_reported,sla_reported,cost_reported}}`；`capacity_reported/usage_reported`（v2）与 `sla_reported/cost_reported`（v11）统计最近一次已存读数中对应端点 `state="ok"` 的对象数（不推断、不编造）；`?refresh=1` 先现场探测全部对象 |
| `GET` | `/api/fleet/v1/managed-infra/:id` | 单个对象；`?refresh=1` 现场探测该对象；未知 id 404 |
| `POST` | `/api/fleet/v1/managed-infra/:id/probe` | 立即探测一次并落读数；未知 id 404 |
| `DELETE` | `/api/fleet/v1/managed-infra/:id` | v9 移除纳管：只删萬星侧的声明与最近一次读数，对象本身仍由原主运行；返回 `{removed:true, id, object:{id,kind,display_name,owner}}`，未知 id `404 MANAGED_INFRA_NOT_FOUND` |

每个对象都带 `ownership: "owner-kept"`、`reads_only: true`，`owner` 与声明一致。

## 3. 状态词（对象级，互斥）

| `status` | 判定 |
|---|---|
| `healthy` | health 端点 2xx + JSON 且 `ok === true` |
| `unhealthy` | health 端点 2xx + JSON 且 `ok === false`（`status_reason` 取返回的 `reason`，缺省 `health reported ok=false`） |
| `unreachable` | health 请求失败 / 超时 / 非 2xx / 非 JSON；`status_reason` 以 `health: ` 开头并带原因（如 `health: http_500`、`health: invalid_json`） |
| `unknown` | health 返回了 JSON 但没有布尔 `ok`（不猜成健康） |
| `no_data` | 尚未探测（`not_probed_yet`） |

每个端点的读数三态：

- `{ "state": "ok", "data": <端点返回体> }`
- `{ "state": "unreachable", "reason": "http_500" | "invalid_json" | "fetch failed..." }`
- `{ "state": "no_data", "reason": "not_probed_yet" | "endpoint_not_declared" }`

没有读数就是 `no_data`，**绝不静默当成健康**；一次探测失败也不删对象，只记原因。

## 4. 定时探测、看板与可见面

- **定时探测**：观测面每 `FLEET_MANAGED_INFRA_PROBE_SECS`（默认 300 秒）自动 `refreshAll()` 一次，
  启动后 8 秒先探一次；页面读到的 `probed_at` 不再依赖有人手动 `?refresh=1`。
- **看板**：`GET /api/fleet/v1/board` 新增 `managed_infra` 段（`summary` 计数 + 每个对象的
  `id/kind/display_name/owner/status/status_reason/probed_at`）。该段只读**已存读数**，不触发探测。
- **控制台（v8/v9/v11）**：`#/console/ops`「运维面」的「被管基础设施」面板展示状态、归属、最近探测时间、原因，以及各对象最近一次 health / capacity / usage / sla / cost 读数（`ok` 原样展示 JSON，`no_data`/`unreachable` 明示原因）与汇总里的容量/用量/SLA/成本读数数量。面板内提供「登记 / 重指向被管对象」表单（id/kind/display_name/owner + health/capacity/usage/sla/cost URL，v11 增 sla/cost）与每对象「重新探测」按钮（v8）、每对象「移除纳管」按钮（v9，只移除萬星侧登记与读数）；浏览器读走 facade console gate（`GET /api/fleet/v1/managed-infra[/:id]`，转发时**丢弃 `refresh` 参数**，打开页面不触发探测）；写操作走 console gate `POST /api/wanxing/v1/console/managed-infra` 与 `POST /api/wanxing/v1/console/managed-infra/:id/probe`、`POST /api/wanxing/v1/console/managed-infra/:id/remove`（上游 `DELETE`），由控制台记录操作者身份转发到 observer，observer 仍是唯一校验/审计点。

- **告警联动（v9）**：状态为 `unhealthy` 或 `unreachable` 的对象会进入 runtime plane 的告警 webhook 扫描（见 `docs/runtime-plane.md` §2.8）；`healthy/unknown/no_data` 不触发告警。

## 5. 持久化

- `managed_infra_objects`：声明（id/kind/display_name/owner/endpoints_json/registered_at/updated_at），**长期保留**——
  不随原始事件 14 天清理消失（注册表不是事件流）。
- `managed_infra_readings`：每个对象最近一次探测的快照（probed_at/status/status_reason/readings_json），覆盖写；移除纳管时与声明一起删除（`store.managedInfraRemove`）。
- 两表同时落在 SQLite（`services/fleet-observer/store.js` 建表）与 PG（`scripts/sql/fleet-observer.sql`，
  schema `observer`）。观测面重启后注册与读数仍在（`scripts/test-managed-infra.mjs` 有重启用例）。

## 6. v0 边界 / 还没做的

- 不做写操作、不代管对象：不改归属、不改实现、不复制对象业务数据（只读契约读数）。
- 未做凭据下发：被管端点假定内网可达；URL 禁嵌凭据、凭据不落库。
- 成本 / SLA 读数：v11 起为独立只读端点 `endpoints.cost` / `endpoints.sla`（读数原样保存不重算）；仍不向对象写入、不要求特定 JSON 形状。
- 控制台可见面（v8 起）已提供注册/重指向与显式探测入口；v9 起提供「移除纳管」（只删萬星侧声明与读数，不是去停止/删除对象）；不自动把 health 推断成 capacity/usage，没有读数就是 `no_data`。