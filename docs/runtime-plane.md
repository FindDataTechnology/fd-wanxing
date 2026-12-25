# AI 运行面（Runtime Plane）v1

萬星 v4 定位的主干：AI 原生云端基础设施负责 **AI 的线上运行**。本文描述运行面契约、四条用户故事的落地位置与部署形态。

契约文件：`contracts/wanxing-runtime.v1.json`（`GET /api/fleet/v1/runtime/contract` 会返回当前部署的 mode / capabilities）。

## 1. 一个声明即上线（us-wx-run-any-ai-workload）

`POST /api/fleet/v1/workloads`（observer service credential）

```json
{
  "id": "facet-runtime",
  "kind": "agent-service",
  "display_name": "Facet Runtime",
  "owner": "facet",
  "tenant": "facet",
  "entry_url": "http://facet.fd-prod.svc.cluster.local:3200",
  "requirements": {
    "health_url": "/api/health",
    "replicas": 1,
    "concurrency": 16,
    "timeout_ms": 15000,
    "credentials": []
  },
  "sla_target": 0.99,
  "unit_price_usd": 0.001
}
```

- `kind`：`agent-service | model-endpoint | mcp-tool | sandbox | data-job | other`。
- **校验失败不落库**：缺必填字段、非法 URL、`requirements.credentials` 里任何一个名字在当前部署的环境/凭据面不存在 → `400 INVALID_DECLARATION`，`details` 逐项列出（含 `missing credentials: X`），不会出现半上线记录。
- 同一 `id` 再 POST 即更新/重指向（`entry_url` 或 `health_url` 变化记为 `repointed` 并把旧 health 读数清成 `no_data`）；调用方继续用同一稳定入口：

```
ANY /api/fleet/v1/workloads/:id/entry[/subpath]
```

- 稳定入口按当前 `entry_url` 转发（保留 method/path/query/JSON body），响应带 `X-Wanxing-Workload`、`X-Wanxing-Lease-Id`、`X-Wanxing-Invocation-Id`。实例重启/重调度后只需重发声明，入口地址不变。
- 每次入口调用自动获取一条租约（`lease_id`），记录一次 invocation，结束（成功/失败/超时）后释放租约。`X-Wanxing-Tenant` 可覆盖 workload 默认租户；`X-Wanxing-Holder` 记调用方。

## 2. 一个平面看清并管住所有线上运行（us-wx-one-plane）

`GET /api/fleet/v1/workloads`（也可从 `GET /api/fleet/v1/board` 的 `workloads` 段同步读到，读不触发探测）返回统一字段：

| 字段 | 含义 |
|---|---|
| `status` | `online | paused | retired` |
| `health` | `{status, reason, probed_at}`；`healthy | unhealthy | unreachable | unknown | no_data`（health 端点须返回 JSON `{ok: boolean}`，否则不猜健康） |
| `last_call_at` | 最近调用时间（从未调用 = `null`，界面显示「暂无数据」） |
| `usage` | `{calls_total, calls_ok, calls_failed, calls_pending}` |
| `cost` | `{currency:"USD", usd, unit_price_usd, priced, basis:"calls"}`；未声明单价或无调用时 `usd=null`（暂无数据） |
| `sla_window` | `{window_hours:24, calls, ok, failed, availability, target}`；窗口内无完成调用时 `availability=null`（暂无数据，不编造 100%） |
| `quota` | 当前租户配额与 `active_leases` / `calls_last_minute` |
| `entry.stable_path` / `entry.upstream_url` | 稳定入口路径 / 当前上游 |

生命周期动作（都写审计事件，`GET /api/fleet/v1/workloads/:id/events`）：

- `POST /api/fleet/v1/workloads/:id/pause` → `paused`，入口调用返回 `503 WORKLOAD_PAUSED`
- `POST /api/fleet/v1/workloads/:id/resume` → `online`
- `POST /api/fleet/v1/workloads/:id/retire` → `retired`（终态，入口 `410 WORKLOAD_RETIRED`；该 workload 的 active 租约一并回收；retired id 不能再声明）

控制台（Web 运维面 `OpsView`）的「AI 运行面 · workloads」面板读取 `board.workloads` 展示同一套字段，并提供暂停/恢复/退役按钮（经 `POST /api/wanxing/v1/console/workloads/:id/{pause,resume,retire}`，console gate 校验后换 observer 凭据，actor 记控制台身份）。

## 3. 租约与配额公平（us-wx-lease-fair）

租约 API（observer service credential）：

- `POST /api/fleet/v1/leases` `{workload_id, tenant?, holder?, ttl_ms?}` → `201 {lease_id, status:"active", created_at, heartbeat_at, expires_at, ...}`；`ttl_ms` 默认 15s，范围 1s–300s。
- `POST /api/fleet/v1/leases/:id/heartbeat` `{ttl_ms?}` → 延长 `expires_at`；非 active 返回 `409 LEASE_NOT_ACTIVE`（过期租约不能心跳复活）。
- `POST /api/fleet/v1/leases/:id/release` → `released`。
- `GET /api/fleet/v1/leases?status=&workload_id=&tenant=&limit=` → `{summary:{active, released, expired, leaked_active, total}, leases:[...]}`。
- 过期回收：observer 每 `FLEET_LEASE_SWEEP_SECS`（默认 5s）跑一次 sweeper；所有租约读路径（list/detail/board）也先同步 sweep。整秒超过 `expires_at` 的 active 租约被标 `expired` 并写 `reclaimed_at`；`summary.leaked_active` 恒为 0。runner 被 `kill -9` 后最迟 `ttl_ms + sweep`（默认 20s，30s 内）被回收。

租户配额（`tenant_quotas` 能力）：

- `GET /api/fleet/v1/tenants/:tenant/quota` / `PUT .../quota` `{max_concurrent_leases, max_calls_per_minute}`。
- 默认值：并发 8、每分钟 240（env `FLEET_TENANT_MAX_CONCURRENT` / `FLEET_TENANT_MAX_RPM` 可调）。
- 超并发 → `429 TENANT_QUOTA_EXCEEDED` + `Retry-After: 1`；近 60s 创建租约数超 RPM → `429 TENANT_RATE_LIMITED` + `Retry-After: 1`。租户之间互不影响（单租户超限不会饿死其他租户）。
- 入口调用与显式 `POST /leases` 都走同一配额裁决。

## 4. 公有云 / 私有化 / 多机同形交付（us-wx-deliverable）

同一份 observer 代码/镜像、同一份契约 `/api/fleet/v1/*`：

- 部署模式：`WANXING_DEPLOYMENT_MODE=public-cloud|private`（默认 `public-cloud`），在 `GET /api/fleet/v1/runtime/contract` 的 `deployment.mode` 中可见。
- 能力开关：`WANXING_DISABLED_CAPABILITIES=tenant_quotas,entry_proxy,...`（或 `FLEET_DISABLED_CAPABILITIES` 别名）。
- 被禁用的能力对应的路由返回 `501 CAPABILITY_NOT_AVAILABLE`，`message` 为「此部署不具备 `<capability>` 能力」，**不假装成功**。
- 同一份 workload 声明在两个部署上 POST，`GET /api/fleet/v1/workloads/:id` 与稳定入口调用的响应形状、状态字段完全一致（`contracts/wanxing-runtime.v1.json` 固定字段集合）。

## 5. 定时任务与持久化

- 表在 `observer` schema（PG：`scripts/sql/fleet-observer.sql`；SQLite 测试夹具：`services/fleet-observer/store.js`）：`runtime_workloads`、`runtime_workload_events`、`runtime_tenant_quotas`、`runtime_leases`、`runtime_invocations`。
- 定时器：租约 sweeper（5s）、workload health 探测（60s，boot 后 10s 先探一次；`FLEET_WORKLOAD_HEALTH_SECS` 可调）。read 路径不触发上游探测（`POST /workloads/:id/probe` 才主动探）。
- 运行面状态与 observer 的 managed-infra 纳管面并列：managed-infra 负责「纳管别人的 AI 原生基础设施（只读契约读数，不夺产权）」，runtime plane 负责「自己的 AI workload 上线运行 + 统一控制」。

## 6. 与蓝图故事的对应

| 故事 | 验收要点 | 实现/证据 |
|---|---|---|
| `us-wx-run-any-ai-workload` | 一次声明即上线、稳定入口、重调度后仍有效；缺必填/凭据明确报缺且无半上线 | 本文件 §1；`scripts/test-runtime-plane.mjs` 第 1 组 |
| `us-wx-one-plane` | 同一套字段；pause/resume/retire 状态与记录；无读数暂无数据 | 本文件 §2；`test-runtime-plane.mjs` 第 2 组；Web 运维面面板 |
| `us-wx-lease-fair` | 租约 + 心跳 + 30s 内过期回收（泄漏 0）；三租户压测一租户超限被限流/排队其他正常 | 本文件 §3；`test-runtime-plane.mjs` 第 3 组 |
| `us-wx-deliverable` | 公有云/私有化同一契约同形状；缺能力明确报「此部署不具备」 | 本文件 §4；`test-runtime-plane.mjs` 第 4 组 |