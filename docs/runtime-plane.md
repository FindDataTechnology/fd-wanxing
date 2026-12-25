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
| `usage` | `{calls_total, calls_ok, calls_failed, calls_pending, calls_rejected}`（`calls_total` 只计已受理调用，`calls_rejected` 为被拒调用数，不参与成本） |
| `cost` | `{currency:"USD", usd, unit_price_usd, priced, basis:"calls"}`；未声明单价或无调用时 `usd=null`（暂无数据） |
| `sla_window` | `{window_hours:24, calls, ok, failed, availability, target}`；窗口内无完成调用时 `availability=null`（暂无数据，不编造 100%） |
| `quota` | 当前租户配额与 `active_leases` / `calls_last_minute` |
| `entry.stable_path` / `entry.upstream_url` | 稳定入口路径 / 当前上游 |

生命周期动作（都写审计事件，`GET /api/fleet/v1/workloads/:id/events`）：

- `POST /api/fleet/v1/workloads/:id/pause` → `paused`，入口调用返回 `503 WORKLOAD_PAUSED`
- `POST /api/fleet/v1/workloads/:id/resume` → `online`
- `POST /api/fleet/v1/workloads/:id/retire` → `retired`（终态，入口 `410 WORKLOAD_RETIRED`；该 workload 的 active 租约一并回收；retired id 不能再声明）

控制台（Web 运维面 `OpsView`）的「AI 运行面 · workloads」面板读取 `board.workloads` 展示同一套字段，并提供暂停/恢复/退役按钮（经 `POST /api/wanxing/v1/console/workloads/:id/{pause,resume,retire}`，console gate 校验后换 observer 凭据，actor 记控制台身份）。

### 2.1 调用轨迹（who / when / status / latency / cost）

`GET /api/fleet/v1/workloads/:id/invocations?limit=&outcome=&tenant=&since=&until=`（observer service credential；控制台经 console gate 走同一路径）

- query：`limit`（1..500，默认 50）、`outcome=ok|failed|pending|rejected|all`（其他值 → `400 INVALID_QUERY`）、`tenant`（精确过滤）、`since` / `until`（epoch 毫秒或 ISO-8601，按 `started_at` 闭区间过滤；格式非法或 `since > until` → `400 INVALID_QUERY`）。未知 workload → `404 WORKLOAD_NOT_FOUND`。
- 返回 `{generated_at, contract, workload_id, filters:{outcome,tenant,since,until}, pricing, summary:{shown,limit,total,ok,failed,pending,rejected}, reconciliation:{...}, invocations:[...]}`；按 `started_at DESC, id DESC` 排序。`summary` 的计数是对**全部匹配记录**的统计（`shown` 是本次返回条数，`total` 是匹配总数）。
- 每行：`id / workload_id / tenant / caller / holder（由 lease 关联，无租约则 null）/ lease_id / method / path / http_status / outcome / error_code / started_at / ended_at / duration_ms / cost`。
- 拒绝调用也入轨迹：入口鉴权失败（`401 AUTH_REQUIRED`）、workload 已退役（`410 WORKLOAD_RETIRED`）、已暂停（`503 WORKLOAD_PAUSED`）、租户并发/速率配额拒绝（`429 TENANT_QUOTA_EXCEEDED` / `TENANT_RATE_LIMITED`）与能力缺失（`501 CAPABILITY_NOT_AVAILABLE`）记为 `outcome=rejected`：无租约（`lease_id=null`）、`duration_ms=0`、`cost.usd=null`，**不计入** `usage.calls_total`、不产生成本；`caller` 取请求头 `x-wanxing-holder`（未带且为鉴权失败时记 `unauthenticated`，其余记 `entry-invocation`）。`caller` 在入口受理时一并写入，`holder` 仍由租约关联。
- 成本口径与总成本一致：仅已受理的非 `pending` 调用（不含 `rejected`）且 workload 已声明 `unit_price_usd` 时 `cost.usd = round6(unit_price_usd)`；未定价、进行中或已拒绝一律 `null`（界面「暂无数据」/「不计量」，不编造 0 元）。
- 对账：`reconciliation.scope` 为 `all`（无筛选）时 `matches_usage = (trace_accepted_calls === usage_calls_total && trace_cost_usd === usage_cost_usd)`，其中 `trace_accepted_calls = ok+failed+pending`、`usage_calls_total` 为 workload `usage.calls_total`（不含 rejected）；带任一筛选时为 `filtered`，`matches_usage=null`，界面提示「筛选子集（对账按全部）」。
- `OpsView` 每个 workload 行有「查看调用轨迹」按钮，展开最近调用表格（时间、方法/路径、租户/caller、结果/错误码、耗时、成本/不计量），并提供「近1小时 / 近24小时 / 全部」时间窗切换、拒绝数与对账结果提示。

### 2.2 控制台自助声明 / 更新 workload

`POST /api/wanxing/v1/console/workloads`（console gate：service credential 或 Logto 身份）

- body 与 observer `POST /api/fleet/v1/workloads` 的声明完全同形（`id/display_name/kind/owner/tenant/entry_url/requirements/sla_target/unit_price_usd`）；facade 不重复校验，原样转发给 observer 这一唯一校验点，状态码与 JSON 逐项透传（含 `400 INVALID_DECLARATION` 的 `details`）。
- facade 设置 `x-wanxing-actor` 为控制台身份（不信任客户端自带的 actor），observer 的事件记录 actor。
- `OpsView` 面板提供「＋ 声明 / 更新 workload」折叠表单：ID、显示名、类型、归属团队、租户、入口 URL、健康检查、超时、并发、副本、SLA 目标、单次调用价（留空不发字段 = 保持未定价）、凭据名；提交后刷新 board 并显示结果或逐项错误。

### 2.3 版本锁定与调用方凭据（v4）

**版本（immutable，`active_version` 默认 `v1`）**

- `GET /api/fleet/v1/workloads/:id/versions` → `{workload_id, active_version, versions:[{version, entry_url, requirements, status:"active|retired", active, pinned_keys, created_at, created_by, retired_at}]}`。
- `POST /api/fleet/v1/workloads/:id/versions` `{version, entry_url}` → 发布新版本并把它切为 `active_version`；workload 行同步新入口（旧调用方不换地址），健康状态重置为 `no_data/version_published`；写 `version_published` 审计事件。版本发布后**不可变**：同 tag 不同入口 → `409 VERSION_ALREADY_PUBLISHED`；同 tag 同入口重复提交幂等（200）。
- `POST /api/fleet/v1/workloads/:id/versions/:version/retire` → 下线非 active 版本；若仍有 active 调用方凭据锁定该版本 → `409 VERSION_IN_USE`，响应带 `pinned_by:[{key_id,label,key_prefix}]`（不静默切断）；下线 active 版本 → `409 VERSION_ACTIVE`；无锁定时标 `retired` 并写 `version_retired` 事件，之后带该版本的调用返回 `410 VERSION_RETIRED`（入门轨迹记 rejected）。
- 平台 token 调用可用请求头 `x-wanxing-version: <version>` 按次选版本；缺省走 `active_version`。未知版本 → `404 VERSION_NOT_FOUND`，格式非法 → `400 INVALID_VERSION`；二者都入拒绝轨迹（带请求的 version 字段）。

**调用方凭据（凭据即门面，`wxk_...`）**

- `POST /api/fleet/v1/workloads/:id/keys` `{label, tenant?, pinned_version?}` → `201`；响应里的 `key`（`wxk_...` 原始密钥）**只在签发时返回一次**，服务端只存 SHA-256 hash，`GET /keys` 仅返回 `key_id / label / key_prefix / tenant / pinned_version / created_at / created_by / revoked_at / active`。
- `GET /api/fleet/v1/workloads/:id/keys` 列出凭据元数据；`POST /api/fleet/v1/workloads/:id/keys/:keyId/revoke` 吊销（幂等）。
- 入口鉴权同时接受平台 service token 与 `Authorization: Bearer wxk_...`。`wxk_` 凭据只对一个 workload 有效，并绑定调用方标签（`caller=label`）、租户（`tenant=凭据租户`）与可选 `pinned_version`；无效/已吊销/跨 workload 的 key → `401 INVALID_CALLER_KEY`（入轨迹 `outcome=rejected`、`caller_kind=invalid-key`，不计量）。`pinned_version` 创建时校验版本存在且未退役；新版本发布不会移动锁定调用，锁定调用始终走锁定版本入口，轨迹 `version` 字段记锁定版本。
- 若 active 版本仍被凭据锁定，重新提交声明修改入口/requirements 会被拒绝 `409 VERSION_PINNED`（带 `pinned_by`），必须发布新版本而不是原地改被锁版本的入口。
- 调用轨迹新增 `caller_kind`（`platform | workload-key | anonymous | invalid-key`）、`key_id`、`version`；入口转发 `x-wanxing-version` 给上游并回响应头 `X-Wanxing-Version`。

控制台（console gate）同形提供 `POST /api/wanxing/v1/console/workloads/:id/versions`、`POST .../versions/:version/retire`、`POST .../keys`、`POST .../keys/:keyId/revoke`，读接口 `GET /api/fleet/v1/workloads/:id/{versions,keys}` 经 console gate 转发；`OpsView` 每个 workload 行提供「版本与凭据」面板（版本列表/发布/下线、凭据列表/签发一次显示/吊销），调用轨迹表新增「版本」列与调用方凭据标记。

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

- 表在 `observer` schema（PG：`scripts/sql/fleet-observer.sql`；SQLite 测试夹具：`services/fleet-observer/store.js`）：`runtime_workloads`（`active_version`）、`runtime_workload_events`、`runtime_workload_versions`、`runtime_workload_keys`、`runtime_tenant_quotas`、`runtime_leases`、`runtime_invocations`（`caller_kind / key_id / version`）。
- 定时器：租约 sweeper（5s）、workload health 探测（60s，boot 后 10s 先探一次；`FLEET_WORKLOAD_HEALTH_SECS` 可调）。read 路径不触发上游探测（`POST /workloads/:id/probe` 才主动探）。
- 运行面状态与 observer 的 managed-infra 纳管面并列：managed-infra 负责「纳管别人的 AI 原生基础设施（只读契约读数，不夺产权）」，runtime plane 负责「自己的 AI workload 上线运行 + 统一控制」。

## 6. 与蓝图故事的对应

| 故事 | 验收要点 | 实现/证据 |
|---|---|---|
| `us-wx-run-any-ai-workload` | 一次声明即上线、稳定入口、重调度后仍有效；缺必填/凭据明确报缺且无半上线 | 本文件 §1；`scripts/test-runtime-plane.mjs` 第 1 组 |
| `us-wx-one-plane` | 同一套字段；pause/resume/retire 状态与记录；无读数暂无数据；调用轨迹 who/when/status/latency/cost；控制台自助声明 | 本文件 §2/§2.1/§2.2；`test-runtime-plane.mjs` 第 2、5 组；`test-wanxing-console.mjs`；Web 运维面面板 |
| `us-wx-lease-fair` | 租约 + 心跳 + 30s 内过期回收（泄漏 0）；三租户压测一租户超限被限流/排队其他正常 | 本文件 §3；`test-runtime-plane.mjs` 第 3 组 |
| `us-wx-deliverable` | 公有云/私有化同一契约同形状；缺能力明确报「此部署不具备」 | 本文件 §4；`test-runtime-plane.mjs` 第 4 组 |
| `us-wx-call-trace` | 每次调用可回查（who/when/status/latency/cost），拒绝调用也入轨迹、时间窗与对账 | 本文件 §2.1/§2.3；`test-runtime-plane.mjs` v2/v3/v4 |
| `us-wx-version-pin` | 锁定 v1 后发布 v2，已锁调用仍走 v1 且轨迹版本为 v1；下线 v1 时有锁定方被拒并列出锁定方 | 本文件 §2.3；`scripts/test-runtime-versions.mjs`；生产实测见 change tasks |