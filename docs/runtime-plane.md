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

### 2.4 SLA 公开读数、结算记录与调用争议（v5）

**SLA 公开读数（`us-wx-sla-readout`）**

- `GET /api/fleet/v1/workloads/:id/sla?window_hours=24`（`1..168`，缺省 24；非法 `400 INVALID_QUERY`）→ `{generated_at, contract, workload_id, sla_window}`；workload 视图的 `sla_window` 是同一形状（24h 窗口）。
- `sla_window`：`{window_hours, window_start, window_end, calls, ok, failed, availability, latency_ms:{samples, p50_ms, p95_ms, max_ms}, target}`。窗口从 `window_end=now` 向前 `window_hours*3600s`，按 `started_at` 统计 `ok/failed` 已结束调用（`rejected/pending` 不计）；延迟取 `duration_ms`，最近秩（nearest-rank）百分位。
- **无数据不编造**：`calls=0` 时 `availability=null` 且 `p50_ms/p95_ms/max_ms=null`，目录/运行面显示「暂无数据」，绝不显示 100% 或 0ms。
- 控制台读路径 `GET /api/fleet/v1/workloads/:id/sla` 经 console gate 原样转发；`OpsView` workload 行展示可用率 + P50 / P95 / max + 窗口时间。

**结算记录（`us-wx-billing-dispute`）**

- `POST /api/fleet/v1/workloads/:id/settlements` `{since?, until?, note?}`（epoch ms 或 ISO-8601；缺省近 24h）→ `201` 明细视图。只对已定单价（`unit_price_usd`）workload 生成：未定价 → `409 WORKLOAD_NOT_PRICED`；区间内无 `ok/failed` 调用 → `400 NO_BILLABLE_CALLS`；字段/格式非法 → `400 INVALID_SETTLEMENT` / `400 INVALID_QUERY`。
- 结算时快照区间内全部可计费调用及 `cost_usd = round6(unit_price_usd)` 到 `runtime_settlement_items`（不可变行项目）。结算视图 `{id:"stl_...", workload_id, tenant, period_start, period_end, calls_count, amount_usd, disputed_count, disputed_usd, payable_usd, status:"settled|frozen", frozen, created_at, created_by, note}`。
- `GET /api/fleet/v1/workloads/:id/settlements?limit=` 列表；`GET /api/fleet/v1/workloads/:id/settlements/:settlementId` 明细返回 `{workload_id, settlement, invocations:[{...轨迹字段, cost_usd, dispute}], reconciliation:{item_count, calls_count, items_total_usd, amount_usd, matches_amount}}`；明细行合计恒等于 `amount_usd`，缺记录 `404 SETTLEMENT_NOT_FOUND`。
- 写操作入审计事件 `settlement_created`。

**调用争议**

- `POST /api/fleet/v1/workloads/:id/invocations/:invocationId/dispute` `{reason?}`：仅 `ok/failed` 可标记（非计费调用 `409 INVOCATION_NOT_BILLABLE`），不存在 `404 INVOCATION_NOT_FOUND`，非法请求 `400 INVALID_DISPUTE_REQUEST`；幂等，写 `invocation_disputed` 事件。返回 `{workload_id, invocation, affected_settlements:[settlementView]}`。
- 调用轨迹新增 `dispute:{status:"none"|"disputed", reason, marked_at, marked_by}`。争议不删除调用、不改变已生成结算的 `amount_usd` 与明细；含争议项的结算 `status="frozen"`、`frozen=true`，`disputed_count/disputed_usd` 汇总该争议项，`payable_usd = amount_usd - disputed_usd`。
- 控制台（console gate）同形：`POST .../console/workloads/:id/settlements`、`POST .../console/workloads/:id/invocations/:invocationId/dispute`，读 `GET /api/fleet/v1/workloads/:id/{sla,settlements,settlements/:settlementId}` 经 gate 转发；`OpsView` 提供「结算与争议」面板（生成近 24h 结算、列表、明细、标记争议、冻结提示），轨迹表新增争议列/标记按钮。

### 2.5 目录上架审核、试调与下架迁移（v6）

**上架审核（`us-wx-listing-review`）**

- workload 声明（含再次声明）默认 `listing.status="unlisted"`，不会自动进公共目录；审核状态：`unlisted | pending | approved | rejected`。
- `POST /api/fleet/v1/workloads/:id/listing/submit` `{description, category, calling_method, playground_enabled?, playground_path?, playground_method?}`：`description`(≤1000)/`category`(≤80)/`calling_method`(≤300) 必填；`playground_path` 须以 `/` 开头、非 `//`、无空白、≤500；`playground_method` 仅 `GET|POST`。提交后 `listing.status="pending"` 并记 `listing_submitted_at`；非法 → `400 INVALID_LISTING_REQUEST`，已退役 → `409 INVALID_LISTING_STATE`。
- `POST /api/fleet/v1/workloads/:id/listing/approve`：仅 `pending` 可审核通过（否则 `409 INVALID_LISTING_STATE`），置 `approved` 并记 `reviewed_at/reviewed_by`；已通过再调幂等（`changed:false`）。
- `POST /api/fleet/v1/workloads/:id/listing/reject` `{reason}`：`reason` 必填 ≤500（否则 `400 INVALID_LISTING_REVIEW`），置 `rejected`，原因写入 workload 视图 `listing.rejection_reason` 供提供者查看。
- 公共目录只返回 `listing.status="approved"` 且 `status="online"` 的 workload；`GET /api/fleet/v1/catalog/workloads`（observer token）与 `GET /api/wanxing/v1/catalog/workloads`（公开站，无需 token）同形；`/catalog/workloads/:id` 对未过审/未上架返回 `404 CATALOG_WORKLOAD_NOT_FOUND`。目录字段与提交/声明一致：`description、category、calling_method、pricing{currency:"USD",unit_price_usd,priced,basis:"calls"}、playground{enabled,path,method}、entry、sla_window`。
- 提供者视图 `GET /api/fleet/v1/workloads/:id`（经 console gate 的 board）含 `listing`；`GET /api/fleet/v1/listings?status=` 列出任意状态的申请。控制台提交/审核接口：`POST /api/wanxing/v1/console/workloads/:id/listing/{submit,approve,reject}`（console gate）。

**购买前试调（`us-wx-playground-before-buy`）**

- 公共目录卡片在试调前展示定价（`$x/次` 或「未定价」）和「试调不扣额度」说明；`playground.enabled=false` 时显示「试调未开通」且不渲染可点试调按钮。
- `POST /api/fleet/v1/workloads/:id/playground` 与公开代理 `POST /api/wanxing/v1/catalog/workloads/:id/playground`，body 仅允许 `{method?, path?, payload?}`；`payload` 仅 `POST` 且 ≤32KB，其余 → `400 INVALID_PLAYGROUND_REQUEST`。
- 试调做一次**真实上游调用**并原样返回 `upstream_status/ok/content_type/body/latency_ms`；响应带 `trial:true` 与 `billing:{currency:"USD", charged:false, amount_usd:0, quota_deducted:false, unit_price_usd, note:"试调不扣额度：不计费、不消耗租户配额、不写入计量与结算"}`。试调不创建 invocation、lease 或 settlement，不扣租户配额。
- 不可试调时明确报缺什么：`409 PLAYGROUND_NOT_OPEN` + `missing:["listing"]|["service_online"]|["playground"]`；声明凭据缺失 → `409 PLAYGROUND_CREDENTIAL_MISSING` + `missing:["credentials:<NAME>"]`/`credential_names[]`；已退役 → `410 WORKLOAD_RETIRED` + 迁移建议；上游非 2xx 如实 `ok:false` 返回真实状态/响应，上游不可达 `502 UPSTREAM_UNREACHABLE`、超时 `504 UPSTREAM_TIMEOUT`，不伪装成功。
- 公开站目录页（`CatalogView`）新增「AI 运行面 · 已上架服务」区：展示上架服务的 SLA、定价、调用方式/入口与鉴权要求，并提供试调表单/结果。请求经 facade `publicRuntimeForward` 用服务凭据转发，不向浏览器暴露 observer token。

**下架与迁移（`us-wx-retire-service`）**

- `POST /api/fleet/v1/workloads/:id/retire {reason?, migration_advice?}`：`migration_advice` 提供时必须非空字符串且 ≤1000，否则 `400 INVALID_RETIREMENT`；已退役再调用只更新原因/迁移建议（`retired_at` 不变）。
- 下架后公共目录立即不再列出；入口调用、租约申请与试调均返回 `410 WORKLOAD_RETIRED`，错误体结构化携带 `error.migration_advice` 与 `error.migration:{advice, reason, retired_at}`。
- workload 视图 `retirement:{retired_at, reason, migration_advice, notice, subscribers_notified}`；`subscribers_notified` 列出下架时仍在活跃的调用方凭据 `{key_id, label, key_prefix, tenant, pinned_version}`（存量订阅者迁移提示）。
- 历史调用轨迹、结算与 SLA 读数对已退役 workload 保持可查；结算/邀请/轨迹记录不删除。
- 控制台 `OpsView` 每个 workload 行有「上架与退役」展开面板：提交上架（描述/分类/调用方式/试调配置）、审核通过/驳回（驳回原因）、下架原因与迁移建议输入、存量订阅者通知展示；`CatalogView` 提供公开目录与试调。

### 2.6 准入白名单与花费预算护栏（v7）

**准入白名单（`us-wx-admission-budget`）**

- 每个 workload 默认 `admission.mode="open"`（所有租户可调）；`POST /api/fleet/v1/workloads/:id/admission` `{mode:"allowlist", allowed_tenants:["tenant-a", ...]}` 启用白名单（1–100 个合法租户，去重）；`{mode:"open"}` 恢复开放（此时 `allowed_tenants` 必须省略或为空）。
- 非法请求 → `400 INVALID_ADMISSION` + `details`；已退役 workload → `409 WORKLOAD_RETIRED`；观察面/控制台写入均记事件 `admission_updated`（含 actor 与白名单摘要）。
- 执行点在租约获取：入口调用或显式 `POST /leases` 解析出租户后先检查白名单；不在白名单 → `403 CALLER_NOT_ALLOWED`（`error:{code, message, workload_id, tenant, mode:"allowlist"}`），不创建租约/计量。入口路径记为 `outcome="rejected"`、无成本。
- workload 视图含 `admission:{workload_id, mode, allowed_tenants, updated_at, updated_by, source:"configured"|"default"}`；控制台接口 `POST /api/wanxing/v1/console/workloads/:id/admission`。

**花费预算护栏（`us-wx-admission-budget`）**

- `POST /api/fleet/v1/workloads/:id/budget` `{limit_usd, period:"daily"|"monthly"}`：`limit_usd` 必须为有限数字、`≤ 1e9`、> 0 且不少于当前 `unit_price_usd`（至少够一次调用）；workload 必须有正的 `unit_price_usd`，否则 `400 INVALID_BUDGET`。预算周期按 UTC 自然日/自然月计算（`period_start` / `period_end` / `resets_at` 均为 epoch ms），跨周期自动重置。
- 已接受调用（`outcome != "rejected"`，含 `pending/ok/failed`）在当前周期内按当前 `unit_price_usd` 累计为 `spent_usd`（6 位小数）；拒绝的调用永不计入预算、用量或结算。
- 租约获取前按本次单价预判：`spent_usd + unit_price_usd > limit_usd` → `429 WORKLOAD_BUDGET_EXCEEDED` + `Retry-After`（秒，至 `resets_at`），错误体携带 `{workload_id, period, limit_usd, spent_usd, unit_price_usd, calls_in_period, period_start, period_end, resets_at, retry_after_sec}`，不创建租约/调用。入口路径记为 `outcome="rejected"`、无成本。
- `POST /api/fleet/v1/workloads/:id/budget/clear` 清除预算并记事件 `budget_cleared`；设置/修改记事件 `budget_set`。已配置预算的 workload 再声明时若把 `unit_price_usd` 去掉或设为 ≤0 → `400 INVALID_DECLARATION`（不允许静默关闭护栏）。
- workload 视图含 `budget:{workload_id, configured, enforceable, period, limit_usd, unit_price_usd, priced, calls_in_period, spent_usd, remaining_usd, remaining_calls, period_start, period_end, resets_at, exceeded, updated_at, updated_by, source:"configured"|"none"}`；`exceeded=true` 表示下一次调用将被 429 拒绝。无预算或未定价时不编造数字（`spent_usd:null`）。
- 控制台接口：`POST /api/wanxing/v1/console/workloads/:id/budget`、`POST .../budget/clear`；`OpsView` 每个 workload 行新增「准入与预算」展开面板（白名单租户、预算上限/周期/已用/剩余/可调次数/重置时间/触顶提示、保存与清除）与摘要徽标。
- 能力开关 `admission_budgets`：被禁用的私有化部署写入路由返回 `501 CAPABILITY_NOT_AVAILABLE` 且不启用执行；视图字段仍按默认/未配置返回（同形交付）。

### 2.7 租户预算、预算告警与调用方凭据作用域（v8）

**租户级花费预算**

- `PUT /api/fleet/v1/tenants/:tenant/budget` `{limit_usd, period:"daily"|"monthly", alert_percent?}` 设置跨该租户所有 workload 的 UTC 周期花费上限；`GET /api/fleet/v1/tenants/:tenant/budget` 读视图，`GET /api/fleet/v1/tenant-budgets` 列出已配置的租户预算，`POST /api/fleet/v1/tenants/:tenant/budget/clear` 清除。`limit_usd` 为有限数字、>0、≤1e9；`alert_percent` 1–100，默认 80（省略时保留已有阈值）；非法 → `400 INVALID_BUDGET` + `details`。
- `spent_usd` = 该租户当前 UTC 周期内已接受调用（`outcome != "rejected"`）按 workload 当前正单价汇总；未定价 workload 成本记 0 且不受租户预算拦截；拒绝调用不消耗预算。
- 执行点在 `acquireLease`（workload 预算之后、租户配额之前）：对已定价 workload，若 `spent_usd + unit_price_usd > limit_usd` → `429 TENANT_BUDGET_EXCEEDED` + `Retry-After`（至 `resets_at`），错误体携带 `{tenant, workload_id, period, limit_usd, spent_usd, unit_price_usd, projected_usd, calls_in_period, period_start, period_end, resets_at, retry_after_sec, alert_percent}`；不创建租约，入口路径记 `outcome="rejected"` 且无成本。`exceeded=true` 表示已无剩余额度供下一次已定价调用。
- 视图字段：`{tenant, configured, period, limit_usd, alert_percent, calls_in_period, spent_usd, remaining_usd, period_start, period_end, resets_at, exceeded, alert:{level, threshold_percent, percent_used}, by_workload:[{workload_id, display_name, calls, priced, unit_price_usd, spent_usd}], updated_at, updated_by, source}`；未配置时 `configured:false, spent_usd:null, alert.level:"none"`（不编造数字）。

**预算告警**

- workload 与租户预算均可带 `alert_percent`（1–100，默认 80）；视图返回 `alert:{level:"none"|"unknown"|"ok"|"warning"|"exceeded", threshold_percent, percent_used}`：未配置 `none`；已配置但无法计价 `unknown`；下一次调用会被拒或租户已无剩余额度 `exceeded`；`percent_used >= threshold_percent` 为 `warning`；否则 `ok`。
- `GET /api/fleet/v1/budget-alerts`：`{generated_at, alerts:[{scope:"workload"|"tenant", id, display_name, tenant, level:"warning"|"exceeded", period, limit_usd, spent_usd, remaining_usd, percent_used, threshold_percent, resets_at, updated_at}], summary:{total, warning, exceeded}}`；只列出已配置且越过阈值/超限的预算，已退役 workload 不计入，未配置时 `alerts:[]`、summary 全 0。

**调用方凭据作用域权限**

- `POST /api/fleet/v1/workloads/:id/keys` 支持可选 `permissions:{methods?: string[], path_prefixes?: string[]}`；省略或 `{}` 表示不限（既有 key 同形：`permissions:{restricted:false, methods:null, path_prefixes:null}`）。`methods` 非空数组，归一化为大写并限定 `GET/HEAD/POST/PUT/PATCH/DELETE/OPTIONS`；`path_prefixes` 为最多 20 个绝对路径前缀（以 `/` 开头、≤200 字符、无 query/fragment/空白/`..`，尾部 `/` 归一化）；非法 → `400 INVALID_KEY_REQUEST` + `details`。
- 视图返回 `permissions:{restricted, methods, path_prefixes}`，`key_created` 审计事件记录作用域摘要。
- 入口路径对 workload-key 校验方法与路径：前缀 `/a` 匹配 `/a` 与 `/a/...`，不匹配 `/ab`；越权 → `403 KEY_SCOPE_DENIED`，错误体携带 `{method, path, allowed_methods, allowed_path_prefixes}`，记 `outcome="rejected"`（带 `key_id`）且不建租约、不计量、不计费。平台服务凭据不受作用域限制。
- 控制台接口：`POST /api/wanxing/v1/console/tenants/:tenant/budget`、`POST .../budget/clear`；`GET /api/fleet/v1/budget-alerts`、`/tenant-budgets`、`/tenants/:tenant/budget` 走 console gate 读面。`OpsView` 新增：workload 预算告警阈值输入与告警徽标、「租户级花费预算」表单/列表（编辑/清除）、预算告警条、凭据表单的方法/路径前缀输入与列表作用域列。

### 2.8 告警通知 Webhook、全局运行审计与租户配额控制台（v9）

**告警通知 Webhook（能力开关 `alert_webhooks`）**

- 两类来源、不推断不编造：① 预算告警（`GET /api/fleet/v1/budget-alerts` 里的 `warning`/`exceeded`，覆盖 workload 与租户预算）；② 被管基础设施退化（managed-infra summary 里状态为 `unhealthy` 或 `unreachable` 的对象）。没有来源就 `evaluated=0`，不会生成虚假告警。v10 又新增 `workload_health` 与 `sla_breach` 两类运行质量事件（见 §2.9）。
- 管理接口（fleet service credential）：`GET /api/fleet/v1/alert-webhooks` 列出（**永不返回 secret**）；`POST /api/fleet/v1/alert-webhooks` `{label, url, events?[], cooldown_secs?}` → `201` 且**仅此一次**返回 `secret`（`whsec_...`）；`POST /api/fleet/v1/alert-webhooks/:id/test` 立即发一条 `event="test"`；`DELETE /api/fleet/v1/alert-webhooks/:id` 移除；`POST /api/fleet/v1/alert-webhooks/dispatch` 手动触发一次扫描；`GET /api/fleet/v1/alert-deliveries?limit=&webhook_id=` 读投递记录。
- 校验：`label` 非空 ≤100 单行；`url` http(s) 且不内嵌凭据；`events` 默认 `["budget","managed_infra"]`，合法值为 `budget|managed_infra|workload_health|sla_breach|managed_sla_breach|managed_cost_threshold`（v10/v12 新事件需显式订阅，未传时默认保持旧两项）；`cooldown_secs` 整数 0–86400 默认 300；非法 → `400 INVALID_ALERT_WEBHOOK` + `details`；未知 id → `404 ALERT_WEBHOOK_NOT_FOUND`。
- 告警键与冷却：`alert_key` 为 `budget:<scope>:<id>:<level>`、`managed_infra:<id>:<status>`、`workload_health:<id>:<health_status>` 或 `sla_breach:<id>:<window_hours>h`，冷却按 `(webhook, alert_key)` 计；同一状态在冷却内不重复投递，升级（`warning`→`exceeded`、`unhealthy`→`unreachable`）因 key 变化立即再投。
- 投递与签名：向 webhook URL 发 `POST` JSON `{contract, id, event, alert_key, level, generated_at, alert}`，头带 `x-wanxing-signature: sha256=<对原始请求体算的 HMAC-SHA256 hex>`、`x-wanxing-timestamp`、`x-wanxing-event`、`x-wanxing-delivery`；2xx 记 `delivered`，其余/超时记 `failed`（带 `http_status` 或 `error`）。**每次尝试**（含失败与测试）都落 `runtime_alert_deliveries`，并更新 webhook 的 `last_attempt_at/last_status/last_error`。
- 节奏：observer 每 60s 自动 `dispatchAll()`，启动后 15s 先跑一次；能力被禁用时路由 `501 CAPABILITY_NOT_AVAILABLE`、定时器跳过。
- 控制台：facade 增加读面 `GET /api/fleet/v1/alert-webhooks`、`/alert-deliveries`；写路由 `POST /api/wanxing/v1/console/alert-webhooks`、`.../alert-webhooks/dispatch`、`.../alert-webhooks/:id/test`、`.../alert-webhooks/:id/delete`（上游 `DELETE`）。`OpsView` 新增「告警通知 Webhook」面板：创建表单（名称/URL/事件勾选/冷却秒数；创建后一次性展示 secret 与验签说明）、手动扫描、列表最近投递状态/时间、每项发送测试/移除、最近投递记录。

**全局运行审计（`GET /api/fleet/v1/audit`）**

- 一次读出全部 workload 的生命周期审计事件（声明/更新/pause/resume/retire/版本/凭据/上架审核/准入/预算/结算与争议；租户配额属于租户级配置，不写入 workload 审计），按 `at DESC, id DESC` 排序：`?limit=`（默认 50，最大 500）、`&workload_id=`、`&action=`、`&since=&until=`（epoch ms 或 ISO-8601，非法或 `since > until` → `400 INVALID_QUERY`）。
- 响应：`{contract, generated_at, filters, total, shown, events:[{id, workload_id, action, actor, reason, at}]}`；`total` 是过滤后的总数，`shown` 是本页条数。控制台读面 `GET /api/fleet/v1/audit` 走 console gate；`OpsView` 新增「运行审计」面板展示最近 20 条并可刷新。
- 审计事件只追加不删除；raw 事件清理不影响 `runtime_workload_events`。

**租户配额控制台编辑**

- observer 既有 `GET/PUT /api/fleet/v1/tenants/:tenant/quota`；v9 在 facade 增加 `POST /api/wanxing/v1/console/tenants/:tenant/quota`（console gate，`PUT` 转发，`x-wanxing-actor` 为控制台身份），并在 `OpsView` 的「AI 运行面」面板内新增「租户并发与速率配额」表单：按租户填最大并发租约 / 每分钟调用上限（可只填一项，省略字段保留已有配置或部署默认），保存后显示 observer 返回的实际配额与来源。
- 被管基础设施移除纳管：observer `DELETE /api/fleet/v1/managed-infra/:id`，facade `POST /api/wanxing/v1/console/managed-infra/:id/remove`（上游 `DELETE`），`OpsView` 每对象「移除纳管」按钮；只删萬星侧声明与最近一次读数，对象本身继续由原主运行，未知 id `404 MANAGED_INFRA_NOT_FOUND`。

### 2.9 运行质量告警、租户配额恢复默认与租户级配置审计（v10）

**运行质量告警事件（webhook 事件扩展）**

- 事件集合扩为 `budget | managed_infra | workload_health | sla_breach`；默认订阅仍为 `budget + managed_infra`，两个新事件必须显式勾选/传入，保持已有 webhook 行为不变（契约 `alerts.default_events` 可见）。
- 信号源 `workloadPlane.alertSignals()` 只投影 `status=online` 的 workload（paused/retired 不告警）：
  - `workload_health`：health 状态为 `unhealthy` 或 `unreachable`；`alert_key=workload_health:<id>:<status>`，从 `unhealthy` 恶化为 `unreachable` 换键立即再投；恢复 healthy 后不再产生告警自然停止。
  - `sla_breach`：声明了有限 `sla_target`，近 24h 窗口 `calls > 0` 且 `availability != null` 且 `availability < sla_target`；`alert_key=sla_breach:<id>:24h`，payload 带 `availability / target / window_hours / calls / ok / failed / window_start / window_end`；无调用（暂无数据）或 healthy 不告警。
- 签名、冷却、投递留痕、测试与扫描节奏完全沿用 v9；OpsView 创建表单新增「工作负载健康」「SLA 违约」两个勾选项（默认不勾），行内事件名显示「健康退化 / SLA 违约」。

**租户配额恢复默认**

- observer 新增 `DELETE /api/fleet/v1/tenants/:tenant/quota`：删除该租户覆盖行，返回生效的部署默认配额（`source="default"`，并发 8 / 每分钟 240，随部署 env 可调）并带 `reset:true`；无覆盖行时幂等返回 `reset:false` 且不写审计；非法租户 400 `INVALID_QUOTA`。
- facade 新增 `POST /api/wanxing/v1/console/tenants/:tenant/quota/reset`（console gate，上游 `DELETE`，`x-wanxing-actor` 为控制台身份）；OpsView 租户配额面板新增「恢复默认配额」按钮（`tenant-quota-reset`），成功后刷新 board 与租户审计。
- 重置后限流立即按默认值执行（不需要重启），原有 `PUT` 覆盖仍可用。

**租户级配置审计（`GET /api/fleet/v1/tenant-audit`）**

- 新表 `runtime_tenant_events(id, tenant, action, actor, reason, at)` + `(tenant, at)` / `(at)` 索引（PG 在 `scripts/sql/fleet-observer.sql`，SQLite 在 `store.js` 自动建表迁移旧库）。
- 动作集合 `quota_set | quota_reset | tenant_budget_set | tenant_budget_clear`：`setQuota` 成功写 `quota_set`（reason 记并发/速率值）；`resetQuota` 仅在删到行时写 `quota_reset`；`setTenantBudget` 写 `tenant_budget_set`（limit/period/alert%）；`clearTenantBudget` 仅在 `changed=true` 时写 `tenant_budget_clear`；actor 截断 200，控制台写入归属 console actor。
- 读面 `GET /api/fleet/v1/tenant-audit?limit=&tenant=&action=&since=&until=`（能力 `workloads` + service credential）：`limit` 默认 50 最大 500；`since/until` 接受 epoch ms 或 ISO-8601，非法或 `since > until` → `400 INVALID_QUERY`；按 `at DESC, id DESC` 返回 `{contract, generated_at, filters, total, shown, events}`，与 workload 审计分开（`runtime_workload_events` 不含租户配额/租户预算变更）。
- facade 读转发 `GET /api/fleet/v1/tenant-audit`（保留 query，console gate）；`OpsView` 新增「租户配置审计」面板（最近 20 条、刷新、错误提示、total/shown 与端点文案），保存配额/恢复默认/保存或清除租户预算后自动刷新。


### 2.10 版本激活/回滚、告警静默与 SLA/成本读数（v11）

**版本激活 / 回滚（无需重发 entry_url）**

- `POST /api/fleet/v1/workloads/:id/versions/:version/activate`（能力 `workloads` + service credential）把 `active_version` 与线上 `entry_url` 切到已存在的非退役版本；返回 `{workload_id, changed, previous_version, active_version, version, workload}`。已是当前版本 → `200 changed:false`（幂等，不写审计）；未知版本 → `404 VERSION_NOT_FOUND`；非法版本名 → `400 INVALID_VERSION`；目标版本已退役 → `409 VERSION_RETIRED`（需发布新 tag 回滚）；workload 已退役 → `409 WORKLOAD_RETIRED`。成功写 `version_activated` 审计（reason `activated version <v> (previous <old>)`），稳定入口下一次调用即带新的 `X-Wanxing-Version`。
- 控制台路由 `POST /api/wanxing/v1/console/workloads/:id/versions/:version/activate`（console gate，归属 console actor）；OpsView 版本表对非当前、非退役版本提供「设为当前」按钮（`workload-version-activate-<id>-<version>`），点击后刷新版本与凭据读数。

**告警静默（维护窗口）**

- 新表 `runtime_alert_silences(id, event, target, reason, created_at, created_by, expires_at, cancelled_at, cancelled_by)`；行在过期/取消后保留（`state=active|expired|cancelled`）用于追溯，不静默删除。
- `POST /api/fleet/v1/alert-silences`（能力 `alert_webhooks`）：`{event?, target?, reason?, duration_secs?}`。`event` 省略 = 全部事件；`target` 省略 = 全部目标，否则按精确词匹配告警 `alert_key`、其冒号分段（workload id / 被管对象 id / 租户 / 预算 scope）或 payload 的 `id/tenant/scope`，绝不做子串匹配；`duration_secs` 范围 60–604800，默认 3600；非法输入 `400 INVALID_ALERT_SILENCE`（`details` 列原因）。`GET /api/fleet/v1/alert-silences?active=1` 返回 `{generated_at, summary:{total,active,expired,cancelled}, silences}`（最新在前）；`DELETE /api/fleet/v1/alert-silences/:id` 取消静默（成功 `{cancelled:true, silence}`，幂等，重复取消 `cancelled:false`，未知 `404 ALERT_SILENCE_NOT_FOUND`）。
- 告警扫描 `dispatchAll` 在评估前过滤活跃静默：被静默的告警不触发投递、不消耗冷却、不落投递记录；返回摘要新增 `silenced`（被静默跳过的告警信号数），`evaluated` 为过滤后的告警数；测试通知 `POST /alert-webhooks/:id/test` 不受静默影响。
- facade：`GET /api/fleet/v1/alert-silences` 读转发（保留 query），`POST /api/wanxing/v1/console/alert-silences` 创建、`POST /api/wanxing/v1/console/alert-silences/:id/cancel` 以 `DELETE` 转发并归属 console actor。OpsView 新增「告警静默」面板（`alert-silences-panel`：事件/目标/时长/原因表单、创建、取消、状态与到期时间、刷新）；告警扫描完成提示包含「静默跳过」。

**被管基础设施 SLA / 成本读数**

- `docs/managed-infra-plane.md` 的只读契约端点扩为 `health`（必选）+ `capacity | usage | sla | cost`（可选）：`sla`（可用性/SLO 读数）与 `cost`（成本读数）是独立契约端点，原样保存对象返回的 JSON 不重算；未声明 = `no_data`，绝不从 health 推断。汇总新增 `sla_reported` / `cost_reported`（`state=ok` 的对象数），board 与 snapshot 同步可见；OpsView 登记表单新增两个可选 URL 输入，读数行与汇总同步展示。
### 2.11 告警投递重试/死信/重放、灰度发布与自动回滚、被管阈值告警（v12）

**告警投递重试、死信与手动重放（能力 `alert_webhooks`）**

- `runtime_alert_deliveries` 新列：`job_id / attempt_number（默认 1）/ max_attempts（默认 4）/ retry_state / next_attempt_at / dead_lettered_at / replay_of`；PG 与 SQLite 旧库启动自动幂等迁移，新增索引 `(retry_state, next_attempt_at)`。读面 `deliveries` 返回 `{generated_at, summary:{total,delivered,retrying,dead_letter,superseded}, deliveries}`，每条在原始 `status`（`delivered|failed`）之外派生 `state`：`delivered` → delivered；`retry_state=scheduled` → retrying；`retry_state=superseded`（已被后续重试取代的早期失败尝试）→ superseded；其余失败/旧行 → dead_letter。
- 投递失败且 `attempt < max_attempts`：`retry_state=scheduled`，`next_attempt_at = t + 60000 * 2^(attempt-1)`（60s / 120s / 240s，封顶 1h）；达到 4 次仍失败 → `retry_state=dead_letter` 并记 `dead_lettered_at`。每次尝试都新增一条投递行（首 attempt 行 id = job id，后续新 `wxad_` id 共享 `job_id`），请求头带 `x-wanxing-delivery: <job_id>` 与 `x-wanxing-attempt: <n>`，沿用原 payload 与 HMAC 签名。
- `dispatchAll` 先处理到期重试再扫描新告警：返回摘要新增 `retried / retry_delivered / retry_failed / dead_lettered`；重试成功会刷新 webhook 最近投递时间，从而按冷却抑制同一 `alert_key` 的重复新告警；webhook 已删除/禁用时到期重试标 `dead_letter` 并记 `error=webhook_removed`。冷却仍基于最新 attempt（含重试）。
- `POST /api/fleet/v1/alert-deliveries/:id/replay`（service credential，控制台转发 `POST /api/wanxing/v1/console/alert-deliveries/:id/replay`）：仅最终 dead_letter（或旧版无重试调度的 failed 行）可重放；已送达或已被后续重试取代的历史尝试（superseded）→ `409 ALERT_DELIVERY_NOT_REPLAYABLE`；仍在重试等待 → `409 ALERT_DELIVERY_RETRY_PENDING`；未知交付 → `404 ALERT_DELIVERY_NOT_FOUND`；webhook 不存在/禁用 → `404 ALERT_WEBHOOK_NOT_FOUND`。重放创建全新 job id，重新签名 payload（`id` 为新 job、`replayed_from` 为原 job），新行记录 `replay_of=原 job`，返回 `{replayed_from, delivery}`；重放失败仍进入新的重试阶梯。
- 控制台 `OpsView` 投递记录按 `state` 显示「送达 / 重试中 / 死信 / 历史尝试」、第 `attempt/max` 次、下次重试时间与 `replay_of`，仅死信行提供「手动重放」按钮（历史尝试不可重放）。

**工作负载灰度发布（canary）与自动回滚（能力 `workloads`）**

- 新表 `runtime_workload_rollouts`（PG/SQLite）：`id / workload_id / stable_version / candidate_version / weight_percent / status(active|promoted|aborted) / reason / started_at / started_by / ended_at / ended_by / end_reason / auto_aborted / candidate_health_status / candidate_health_reason / candidate_health_probed_at`。
- 路由：`GET /api/fleet/v1/workloads/:id/rollout`（`{generated_at, workload_id, active_version, active_rollout, rollouts(最近 20 条)}`）；`POST .../rollout` `{candidate_version, weight_percent(整数 1..99), reason?}`；`POST .../rollout/promote`；`POST .../rollout/abort`。控制台转发 `POST /api/wanxing/v1/console/workloads/:id/rollout[/promote|/abort]`，读面 `GET /api/fleet/v1/workloads/:id/rollout` 走 console gate。`workload` 视图与 `GET .../versions` 新增 `rollout`（活动灰度视图或 null）。
- 校验/冲突：权重越界、非整数、body 携带禁止字段 → `400 INVALID_ROLLOUT`；候选版本不存在 → `404 VERSION_NOT_FOUND`；候选已退役 → `409 VERSION_RETIRED`；候选等于当前 stable → `409 ROLLOUT_SAME_VERSION`；已有活动灰度 → `409 ROLLOUT_ACTIVE`；无活动灰度时 promote/abort → `409 ROLLOUT_NOT_ACTIVE`。灰度活动期间禁止发布/激活其它版本（`409 ROLLOUT_ACTIVE`，激活目标等于稳定版本仍幂等）与退役候选版本（`409 VERSION_IN_ROLLOUT`）。
- 分流：稳定入口对未 pin 版本、未显式传 `x-wanxing-version` 的 online workload，按 `sha256("<workload_id>:<tenant>:<holder>")` 前 4 字节 / 2^32 * 100 落桶，`bucket < weight_percent` 走候选版本，否则走稳定版本；同一 tenant+holder 在灰度生命周期内粘住同一版本。上游请求与响应头带 `X-Wanxing-Rollout: stable|candidate` 与 `X-Wanxing-Rollout-Id`，响应仍带 `X-Wanxing-Version`；显式 `x-wanxing-version` 或 pin 凭据绕过灰度。每次入口调用完成后评估灰度。
- 审计：开始/提升/中止分别写 `rollout_started / rollout_promoted / rollout_aborted`（actor 取调用者，自动回滚为 `system`，reason 记版本切换或中止原因）。
- 自动回滚（`evaluateRollout`，入口调用后与定时/手动探测后触发）：候选版本被退役或删除、候选健康探测为 `unhealthy`/`unreachable`、或 workload 声明了数值型 `sla_target` 且候选版本近 24h 窗口 `calls > 0` 且 `availability < sla_target` → 自动中止（`auto_aborted=true`, `ended_by="system"`, `end_reason` 以 `auto (<source>):` 开头），稳定版本保持当前版本。未声明 `sla_target` 或候选无调用不推断 SLA 违约，不自动中止。
- 探测：`probeWorkload` 先探稳定版本健康并写 health；若存在活动灰度且候选版本存在，则按候选版本的 `entry_url/requirements` 探 `/health`（或声明的绝对 `health_url`），把结果写入 `candidate_health`（缺候选记 `no_data candidate_version_missing`）并随即评估自动回滚。无灰度时行为与 v11 一致。
- 控制台 `OpsView` 版本表下方新增灰度面板：活动时展示 stable/candidate/权重/候选健康/候选 24h SLA 窗口，并提供「提升为当前」「中止灰度」；无活动灰度时提供候选版本/权重/原因表单、启动按钮与历史列表。

**被管基础设施 SLA / 成本阈值告警（联动 managed-infra）**

- `contracts/managed-infra.v1.json` 升至 `x-contract-rev: 4`：声明新增可选 `thresholds`（`sla_min_availability ∈ (0,1]` 需声明 `endpoints.sla`；`cost_max_usd > 0` 需声明 `endpoints.cost`；`cost_period ∈ day|month|total` 默认 `day` 且需 `cost_max_usd`；未知字段 400），持久化到 `managed_infra_objects.thresholds_json`（旧库自动加列），对象视图返回 `thresholds` 与 `threshold_status`（`sla/cost` 各自 `{declared,threshold,period?,value?,state:not_declared|no_data|ok|breached,reason?}`）。
- 评估只看「已声明阈值 + 最近读数为 `state=ok` + 字段类型合法」：SLA 取读数 `data.availability`（0..1 数字）与阈值比较，`< threshold` 为 `breached`；成本取 `data.cost_usd`（>=0 数字），若读数带 `period` 字符串必须等于阈值 period（否则 `no_data period_mismatch:<p>`），`> cost_max_usd` 为 `breached`。未声明阈值 / 无读数 / 非 ok / 类型缺失 / 周期不匹配一律不告警，绝不从 health 或其它端点推断。
- 告警 webhook 事件集合扩为 `budget | managed_infra | workload_health | sla_breach | managed_sla_breach | managed_cost_threshold`（默认订阅仍为 `budget + managed_infra`，新事件须显式订阅）；被管对象 `threshold_status.sla.state=breached` 生成 `managed_sla_breach`（key `managed_sla_breach:<id>`，payload 带 `availability/threshold`），`cost.state=breached` 生成 `managed_cost_threshold`（key `managed_cost_threshold:<id>:<period>`，payload 带 `cost_usd/threshold_usd/period`），复用签名、冷却、重试/死信与静默（静默目标可按对象 id 匹配）。
- 控制台：登记表单新增可选 SLA/成本阈值与成本周期；对象行展示阈值评估状态；Webhook 事件勾选与静默下拉新增两项；`OpsView` 汇总仍显示 `sla_reported/cost_reported`。契约错误码与字段见 `contracts/wanxing-runtime.v1.json`（`rollout`、`alert_delivery` 新字段、`VERSION_IN_ROLLOUT / INVALID_ROLLOUT / ROLLOUT_ACTIVE / ROLLOUT_NOT_ACTIVE / ROLLOUT_SAME_VERSION / ALERT_DELIVERY_NOT_FOUND / ALERT_DELIVERY_NOT_REPLAYABLE / ALERT_DELIVERY_RETRY_PENDING`）。

### 2.12 灰度自动晋级、调用方凭据过期与按 key 限速、死信批量重放（v13）

**灰度自动晋级（auto-promote，能力 `workloads`）**

- `POST /api/fleet/v1/workloads/:id/rollout` 新增可选策略字段：`auto_promote_after_secs`（整数 30..86400）与 `auto_promote_min_calls`（整数 0..100000，默认 1；提供时必须同时提供 `auto_promote_after_secs`，否则 `400 INVALID_ROLLOUT`）。未提供 `auto_promote_after_secs` 时行为与 v12 完全一致。
- `runtime_workload_rollouts` 新增列 `auto_promote_after_secs / auto_promote_min_calls / auto_promoted`（PG 幂等 `ADD COLUMN IF NOT EXISTS`，SQLite `CREATE TABLE` + `PRAGMA table_info` 迁移）。rollout 视图新增 `auto_promote`（未配置为 `null`，配置后 `{after_secs, min_calls, due_at}`）与 `auto_promoted` 布尔值。
- 评估仍在入口调用后与健康探测后（`evaluateRollout`，含每 60s 的定时 health probe）执行，**先判自动回滚**：任何自动中止条件成立时仍按 v12 规则中止，不会晋级。无中止条件且到达 `due_at`（`started_at + after_secs*1000`）时，只有以下条件全部满足才自动提升：候选健康 `candidate_health.status === "healthy"`；候选近 24h 已接受调用数达到所需下限（声明数值 `sla_target` 时下限为 `max(1, min_calls)`，未声明时为 `min_calls`）；声明了 `sla_target` 时还要求候选 24h `availability >= sla_target`。任一条件不满足保持 active，不写审计；不推断 SLA 或健康。
- 自动晋级走与手动 promote 相同的 active_version 切换（稳定版本留在历史中可回滚），结束 rollout `status=promoted / auto_promoted=true / ended_by=system`，写 `rollout_promoted` 审计（`actor=system`，reason 以 `auto (<source>):` 开头）。手动 promote 的 `auto_promoted=false`。
- 控制台 `OpsView` 灰度表单新增「自动晋级秒数」「最少候选调用」输入；活动灰度显示策略与到期时间（`workload-rollout-auto-*`），历史列表用 `(auto)` 标注自动晋级、`(auto-abort)` 标注自动回滚。

**调用方凭据过期与按 key 速率限制（能力 `workloads`）**

- `runtime_workload_keys` 新增列 `expires_at`（epoch ms，可空）与 `rate_limit_per_minute`（整数，可空）；PG 幂等 `ADD COLUMN IF NOT EXISTS` 与 SQLite 迁移同步。`POST .../keys` 新增可选字段 `expires_at`（必须为未来时间且不晚于 2100-01-01，否则 `400 INVALID_KEY_REQUEST`）与 `rate_limit_per_minute`（整数 1..100000）。key 视图新增 `expires_at / expired / rate_limit_per_minute`；`active` 仅当未吊销且未过期时为 true；过期凭据不再阻塞旧版本退役或 `VERSION_PINNED` 检查（`activeKeysPinned`）。
- 入口鉴权：过期 key 返回 `401 CALLER_KEY_EXPIRED`（响应 error 带 `expired_at`），写入拒绝轨迹（`caller_kind=workload-key`、保留 `key_id`、`error_code=CALLER_KEY_EXPIRED`），不建租约、不计费。
- 按 key 限速：对配置了 `rate_limit_per_minute` 的凭据，在入口鉴权/版本解析通过后、建租约之前统计该 key 最近 60s 的已接受调用（`outcome != 'rejected'`，含 pending/ok/failed，新增索引 `(key_id, started_at)`）；达到上限返回 `429 KEY_RATE_LIMITED` 与 `Retry-After`（按窗口内最早一次已接受调用计算秒数，向上取整且至少 1s），error details 带 `key_id / limit_per_minute / retry_after_secs`，写拒绝轨迹（不消耗配额、不建租约、不计费）。平台服务凭据不受 key 限速影响。
- 控制台 `OpsView` 凭据表新增「有效期 / 限速」列（`workload-key-limits-*`）与状态「有效 / 已过期 / 已吊销」，签发表单新增「有效秒数」「每分钟调用上限」，签发结果与说明同步展示 `CALLER_KEY_EXPIRED`/`KEY_RATE_LIMITED`。

**死信批量重放（能力 `alert_webhooks`）**

- `POST /api/fleet/v1/alert-webhooks/:id/replay-dead-letters`（service credential；控制台转发 `POST /api/wanxing/v1/console/alert-webhooks/:id/replay-dead-letters`）请求体可选 `{limit}`（整数 1..100，默认 20；非法 `400 INVALID_REPLAY_REQUEST`）。webhook 不存在或禁用 → `404 ALERT_WEBHOOK_NOT_FOUND`。
- 选出该 webhook 未重放的死信行（含旧版无重试调度 failed 行；排除 `scheduled` 重试中与 `superseded` 历史尝试），按 `attempted_at ASC, id ASC` 最早优先，最多 `limit` 条；已经存在 `replay_of = 原 job` 的投递行视为已重放并跳过，因此重复调用不会重复发送。
- 每条复用单条 `replayDelivery` 语义（新 job id、重新签名、`replay_of` 追溯、首投失败照常进入重试阶梯）；返回 `{generated_at, webhook_id, found, replayed, failed, jobs:[{delivery_id, replayed_from, job_id, state}], failures:[]}`。
- 控制台 `OpsView` 每个 Webhook 行新增「重放死信」按钮（`alert-webhook-replay-dead-*`），调用后提示发现/成功/失败数量并刷新投递列表。

### 2.13 工作负载容量上限、调用方凭据轮换、告警 Webhook 编辑与密钥轮换（v14）

**工作负载容量上限（能力 `admission_budgets`）**

- `runtime_workloads` 新增可空列 `max_concurrent_leases`（整数 1..100000 或 NULL）与 `max_calls_per_minute`（整数 1..1000000 或 NULL）；PG 幂等 `ADD COLUMN IF NOT EXISTS` 与 SQLite `ensureWorkloadCol` 迁移同步。workload 视图新增 `limits:{max_concurrent_leases, max_calls_per_minute}`（NULL=不设工作负载级上限；租户配额与预算仍独立生效）。
- `PUT /api/fleet/v1/workloads/:id/limits`（控制台转发 `POST /api/wanxing/v1/console/workloads/:id/limits`，上游 `PUT`）请求体仅允许这两个字段、至少一个；值可为 `null`（清除）或整数；未知字段/越界/空体 → `400 INVALID_WORKLOAD_LIMITS` + `details`；已退役 workload → `409 WORKLOAD_RETIRED`。PUT 为整体替换（省略字段视为清除）；无变化返回 `changed:false` 不写审计；变化写 workload 审计 `limits_set`；返回 `{workload_id, changed, limits, workload}`。
- 准入：`acquireLease` 在准入白名单/预算/租户预算之后、租户配额之前检查工作负载容量上限。活动租约数达到并发上限 → `429 WORKLOAD_QUOTA_EXCEEDED` + `Retry-After: 1`（error 带 `workload_id / active / limit / retry_after_ms:1000`）；该 workload 最近 60s 创建租约数达到每分钟上限 → `429 WORKLOAD_RATE_LIMITED` + `Retry-After: 1`（error 带 `workload_id / used_last_minute / limit / retry_after_ms:1000`）；新增索引 `(workload_id, created_at)`。入口路径的拒绝写 rejected 轨迹、不建租约、不计费。
- 控制台 `OpsView` 行内汇总新增 `workload-limits-summary-*`；「准入与预算」面板新增容量上限表单（`workload-limits-concurrency-* / -rate-* / -save-* / -clear-*`），展示当前值与近 60 秒租约数。

**调用方凭据轮换（能力 `workloads`）**

- `runtime_workload_keys` 新增可空列 `rotated_from TEXT`；key 视图新增 `rotated_from`（非轮换签发为 `null`）。
- `POST /api/fleet/v1/workloads/:id/keys/:keyId/rotate`（控制台转发 `POST /api/wanxing/v1/console/workloads/:id/keys/:keyId/rotate`）请求体可选 `{revoke_old?: boolean 默认 true, expires_at?: epoch-ms 未来时间或 null, rate_limit_per_minute?: 1..100000 或 null}`，未知字段/类型错误/越界 → `400 INVALID_KEY_REQUEST` + `details`。新 key 继承源 key 的 `label / tenant / pinned_version / permissions` 与未覆盖的 `expires_at / rate_limit_per_minute`（显式 `null` 清除），`rotated_from = 源 key_id`。源 key 不存在或不属于该 workload → `404 KEY_NOT_FOUND`；源 key 已吊销 → `409 KEY_NOT_ROTATABLE`；源 key 已过期但未吊销时，允许轮换但必须显式给出未来 `expires_at` 或 `null`，否则 `400 INVALID_KEY_REQUEST`。`pinned_version` 按现有版本解析规则校验。
- 响应 `201 {rotated_from, revoked_old, key:{...keyView, key: 新原始密钥（仅此一次）}, previous_key: keyView}`；`revoke_old !== false` 时源 key 在同一请求内被吊销，写 `key_created`（reason 含 rotated from 源 key）与 `key_revoked`（reason 含 rotated to 新 key）审计；`revoke_old:false` 时旧 key 保持有效，便于平滑切换。
- 控制台 `OpsView` 凭据表对有效凭据新增「轮换」按钮（`workload-key-rotate-*`），点击以 `{revoke_old:true}` 轮换并在现有一次性 secret 框展示新密钥与 `rotated_from`；新 key 行显示「轮换自 源 key_id」（`workload-key-lineage-*`）。

**告警 Webhook 编辑、启停与密钥轮换（能力 `alert_webhooks`）**

- `runtime_alert_webhooks` 新增可空列 `secret_rotated_at`（epoch ms）；webhook 视图与契约 `alert_webhook` 新增 `secret_rotated_at`（从未轮换为 `null`）。
- `PATCH /api/fleet/v1/alert-webhooks/:id`（控制台转发 `POST /api/wanxing/v1/console/alert-webhooks/:id/update`，上游 `PATCH`）请求体仅允许 `label / url / events / cooldown_secs / enabled` 中至少一项；未知字段、空体、非法 label/url/events/cooldown（0..86400 整数）/enabled（布尔）→ `400 INVALID_ALERT_WEBHOOK` + `details`；不存在 → `404 ALERT_WEBHOOK_NOT_FOUND`。编辑不读取也不改写签名密钥；无变化不写 `updated_at/updated_by`；有变化写 `updated_at/updated_by`（控制台操作 actor 归属 console 身份），返回 webhook 视图 + `changed`。
- `POST /api/fleet/v1/alert-webhooks/:id/rotate-secret`（控制台转发 `POST /api/wanxing/v1/console/alert-webhooks/:id/rotate-secret`）生成新 `whsec_...`，写 `secret_rotated_at = now` 与 `updated_at/updated_by`，仅本次响应返回 `secret`；列表/编辑永不返回密钥；旧密钥立即失效，后续测试、重试与重放一律使用新密钥签名；不存在 → `404 ALERT_WEBHOOK_NOT_FOUND`。
- 启停语义：新鲜告警扫描继续只匹配 `enabled=true` 的 webhook；到期重试遇到已禁用 webhook 时**不再标死信**，保持 scheduled 并计入 dispatch 摘要 `skipped`，重新启用后由下一轮扫描继续处理；webhook 被移除时才把待重试投递标死信 `webhook_removed`；单条重放/批量重放对禁用 webhook 仍返回 404。
- 控制台 `OpsView` Webhook 行新增「编辑 / 停用·启用 / 轮换密钥」按钮与内联编辑表单（`alert-webhook-edit-*`、`alert-webhook-toggle-*`、`alert-webhook-rotate-secret-*`），显示「已停用」徽标与密钥最近轮换时间；轮换后的新密钥复用一次性 `alert-webhook-secret` 框展示并标注旧密钥立即失效。

### 2.14 工作负载计划维护窗口、调用方凭据轮换宽限期、告警 Webhook 重试策略（v15）

**工作负载计划维护窗口（能力 `admission_budgets`）**

- 新增表 `runtime_workload_maintenances`（`id` `wxm_` 开头、`workload_id`、`starts_at`、`ends_at`、`reason`、`created_at`、`created_by`、`cancelled_at`、`cancelled_by`；索引 `(workload_id, starts_at, ends_at)`）；PG 与 SQLite 建表同步。状态完全按 `now` 与 `starts_at/ends_at` 及 `cancelled_at` 派生：`cancelled` / `active`（`starts_at <= now < ends_at`）/ `upcoming` / `ended`，无需定时任务；结束与取消行保留用于审计。
- `GET /api/fleet/v1/workloads/:id/maintenance`（控制台只读转发）→ `{generated_at, workload_id, active_maintenance, summary:{total,upcoming,active,ended,cancelled}, maintenances}`（最新在前）；未知 workload → `404 WORKLOAD_NOT_FOUND`。
- `POST /api/fleet/v1/workloads/:id/maintenance`（控制台转发 `POST /api/wanxing/v1/console/workloads/:id/maintenance`）请求体仅允许 `starts_at / duration_secs / ends_at / reason`：`starts_at` 缺省=now（可空、整数 epoch-ms 且不得早于 now-5s）；`duration_secs` 与 `ends_at` 必须二选一，时长范围 60..604800 秒（7 天）；`reason` 可空、单行 ≤200 字符。未知字段/非法值 → `400 INVALID_MAINTENANCE` + `details`；未知 workload → `404 WORKLOAD_NOT_FOUND`；已退役 → `409 WORKLOAD_RETIRED`；与同 workload 任何未取消且未结束窗口重叠 → `409 MAINTENANCE_OVERLAP`（error 带 `overlapping_id / overlapping_starts_at / overlapping_ends_at`）。成功 `201 {workload_id, maintenance, active_maintenance, workload}` 并写审计 `maintenance_scheduled`。
- `POST /api/fleet/v1/workloads/:id/maintenance/:maintenanceId/cancel`（控制台转发 `POST /api/wanxing/v1/console/workloads/:id/maintenance/:maintenanceId/cancel`）可取消 upcoming/active 窗口并写审计 `maintenance_cancelled`；已结束/已取消幂等返回 `200 {changed:false, cancelled:false, maintenance}` 且不写审计；未知窗口或不属于该 workload → `404 MAINTENANCE_NOT_FOUND`。
- 准入：`acquireLease` 在 paused 检查之后、准入白名单/预算/计费之前检查活动维护窗口；命中时返回 `503 WORKLOAD_MAINTENANCE` + `Retry-After: max(1, ceil((ends_at-now)/1000))`，error 带 `workload_id / maintenance_id / starts_at / ends_at / retry_after_secs / reason`。窗口内稳定入口与显式 `POST /leases` 均返回该 503，不建租约、不写调用、不计费；入口拒绝照常写 rejected 轨迹；到 `ends_at` 自动恢复，无需任何定时任务。
- workload 视图新增 `maintenance:{active, upcoming}`（无则 `null`），board 摘要新增 `maintenance_active / maintenance_upcoming`；控制台 `OpsView` 行内新增 `workload-maintenance-summary-*`，「准入与预算」面板新增维护窗口表单（`workload-maintenance-form-*`、`-minutes-*`、`-reason-*`、`-schedule-*`）与当前窗口取消按钮（`workload-maintenance-row-*`、`-cancel-*`）。

**调用方凭据轮换宽限期（能力 `workloads`）**

- `POST /api/fleet/v1/workloads/:id/keys/:keyId/rotate` 请求体新增可选 `grace_period_secs`（整数 1..86400）；未知字段/非法值仍为 `400 INVALID_KEY_REQUEST`。`grace_period_secs` 与显式 `revoke_old:true` 互斥，且要求源 key 当前未过期（已过期 → 400）；提供宽限期时强制不吊销源 key。
- 宽限期语义：源 key 的 `expires_at` 被改写为 `min(源 key 原有 expires_at（若非空）, now + grace_period_secs*1000)`（通过 `runtimeWorkloadKeySetExpiresAt` 仅更新未吊销行），不写 `key_revoked` 审计；宽限期内新旧 key 同时有效，到期后旧 key 由既有过期检查返回 `401 CALLER_KEY_EXPIRED`（`revoked_at` 保持 `null`，列表/视图 `expired:true / active:false`）。新 key 仍继承源 key 原始有效期/限速（未显式覆盖时）。
- 响应 `201 {rotated_from, revoked_old, grace_period_secs, grace_expires_at, key:{...keyView, key}, previous_key:keyView}`；`key_created` 审计 reason 记录宽限秒数与旧 key 到期时间。未给宽限期时 v14 立即吊销/平滑切换行为不变。
- 控制台 `OpsView` 凭据表有效 key 行新增可选宽限秒数输入 `workload-key-rotate-grace-*`（空=立即吊销；1..86400=宽限期），一次性密钥框按响应显示「旧凭据宽限 Ns 保留至 …」。

**告警 Webhook 重试策略（能力 `alert_webhooks`）**

- `runtime_alert_webhooks` 新增列 `max_attempts INTEGER NOT NULL DEFAULT 4`、`retry_base_secs INTEGER NOT NULL DEFAULT 60`（PG 幂等 `ADD COLUMN IF NOT EXISTS` + SQLite 表结构/PRAGMA 迁移）；webhook 视图与契约 `alert_webhook` 新增两字段，默认 4/60 与 v12 完全兼容。
- 创建与 `PATCH /api/fleet/v1/alert-webhooks/:id` 支持 `max_attempts`（整数 1..10）与 `retry_base_secs`（整数 1..3600），非法值 `400 INVALID_ALERT_WEBHOOK` + `details`；无变化仍不写 `updated_at/updated_by`。
- 投递退避改为按 webhook 计算：`next_attempt_at = now + min(3600000, retry_base_secs*1000 * 2^(attempt-1))`；达到该 webhook 的 `max_attempts` 进入 `dead_letter`。修改 `max_attempts` 时立刻同步该 webhook 下 `retry_state='scheduled'` 的在途投递行（新上限对下一次重试立即生效）；重放（单条与批量）生成的新 job 使用 webhook 当前 `max_attempts`。
- 控制台 `OpsView` Webhook 创建/编辑表单新增 `alert-webhook-max-attempts / alert-webhook-retry-base` 与 `alert-webhook-edit-max-attempts-* / -retry-base-*`，行内显示 `alert-webhook-retry-policy-*`「重试 N 次 · 间隔 Ms」。

### 2.15 灰度权重在线调整、告警 Webhook 工作负载过滤、维护窗口自动静默运行质量告警（v16）

**灰度权重在线调整（能力 `workloads`）**

- 新端点 `POST /api/fleet/v1/workloads/:id/rollout/weight`（控制台转发 `POST /api/wanxing/v1/console/workloads/:id/rollout/weight`，归属 console 身份）。请求体仅允许 `weight_percent`（必填、整数 1..99）与可选 `reason`（单行 ≤500 字符）；未知字段/非法值 → `400 INVALID_ROLLOUT` + `details`；未知 workload → `404 WORKLOAD_NOT_FOUND`；已退役 → `409 WORKLOAD_RETIRED`；无活动灰度 → `409 ROLLOUT_NOT_ACTIVE`。
- 语义：直接更新当前活动灰度行的 `weight_percent`，不新建灰度记录、不重置计时/健康读数/自动晋级到期时间；路由按 `active.weight_percent` 实时分桶，下一次未锁定入口调用立即生效。权重与当前相同返回 `200 {workload_id, changed:false, rollout, workload}` 不写审计；发生变化写审计 `rollout_weight_changed`（reason 记录 `旧权重% -> 新权重%`、candidate/stable 与可选原因），返回 `200 {workload_id, changed:true, rollout, workload}`。契约 `rollout.weight_endpoint / weight_adjust` 与 `audit_actions` 同步。
- 控制台 `OpsView` 活动灰度块新增在线调整表单（`workload-rollout-weight-form-*`、`workload-rollout-weight-adjust-*`、`-reason-*`、`-save-*`），并提示即时生效与审计动作名。

**告警 Webhook 工作负载过滤（能力 `alert_webhooks`）**

- `runtime_alert_webhooks` 新增列 `workload_ids_json TEXT`（PG 幂等 `ADD COLUMN IF NOT EXISTS` + SQLite 表结构/PRAGMA 迁移）；旧行为缺省 `[]` = 全部工作负载。webhook 视图与契约 `alert_webhook` 新增 `workload_ids`（排序去重数组）。
- 创建与 `PATCH /api/fleet/v1/alert-webhooks/:id` 接受可选 `workload_ids`：0..50 个、每项匹配 `^[a-z0-9][a-z0-9._-]{1,63}$`、自动去重排序；`null` / 空串 / `[]` 表示清空过滤；非数组/超限/非法 id → `400 INVALID_ALERT_WEBHOOK` + `details`。PATCH `workload_ids` 参与 changed 判定（同值无变化不写 `updated_at/updated_by`）。
- 投递过滤：`workload_ids` 非空时，新鲜告警仅当携带工作负载 id 且命中列表才投递——工作负载 id 取 `alert.scope ∈ {workload, workload_health, sla_breach}` 时的 `alert.id`；租户级预算告警（scope=tenant）与被管基础设施退化/阈值（scope=managed_*）无工作负载 id，被过滤掉且计入 dispatch 摘要 `workload_filtered`。`test` 通知、到期重试、单条重放与批量重放不受过滤影响（直接按 webhook 投递）。
- 控制台 `OpsView` 创建/编辑表单新增逗号分隔输入 `alert-webhook-workloads` / `alert-webhook-edit-workloads-*`，行内显示 `alert-webhook-workloads-summary-*`（「限定负载 N 个：…」或「负载范围：全部」）。

**维护窗口自动静默运行质量告警（能力 `alert_webhooks` + `admission_budgets`）**

- `workloadPlane.alertSignals()` 的每个 online 工作负载投影新增 `maintenance_active / maintenance_id / maintenance_ends_at`（按当前时间与活动维护窗口派生）；告警收集器遇到 `maintenance_active=true` 时跳过该工作负载的 `workload_health` 与 `sla_breach` 信号并计数：不投递、不消耗冷却、不落投递行；其他工作负载、手动 alert silences 叠加不变；`test`/到期重试/重放不受影响。
- `collectAlertsWithSilences` 返回 `maintenance_silenced`；dispatch 摘要新增 `maintenance_silenced`（被维护窗口自动静默的告警数）与 `workload_filtered`（被 Webhook 负载过滤跳过的次数）；`evaluated`/`silenced` 语义保持为「维护窗口与手动静默过滤后的信号数 / 手动静默计数」。
- 契约 alerts 段新增 `maintenance_silence` 与 `workload_filter` 说明；`OpsView` 告警面板新增提示 `alert-maintenance-silence-hint`。

### 2.16 SLA 目标在线调整、租约管理员强制回收、审计 CSV 导出（v17）

**SLA 目标在线调整（能力 `workloads`）**

- 新端点 `POST /api/fleet/v1/workloads/:id/sla-target`（控制台转发 `POST /api/wanxing/v1/console/workloads/:id/sla-target`，actor 归属 console 身份）。请求体仅允许必填 `sla_target`（`(0, 1]` 的数字，或 `null` 清除）与可选单行 `reason`（≤500 字符）；未知字段/非法值 → `400 INVALID_SLA_TARGET` + `details`；未知 workload → `404 WORKLOAD_NOT_FOUND`；已退役 → `409 WORKLOAD_RETIRED`。
- 语义：直接更新已声明 workload 的 `sla_target`，无需重新声明；与当前值相同返回 `200 {workload_id, changed:false, sla_target, workload}` 且不写审计；变化写审计 `sla_target_updated`（reason 记录新旧值与可选原因）并返回 `200 {workload_id, changed:true, sla_target, workload}`。新目标立即作用于 `alertSignals` 的 `sla_breach` 判定、灰度自动回滚与自动晋级判定以及 `/sla` 读数。
- 契约新增 `workload_sla_target` 段；控制台 `OpsView` 准入与预算面板新增 SLA 表单（`workload-sla-form-*`、`workload-sla-value-*`、`-reason-*`、`-save-*`、`-clear-*`），当前值以百分比展示。

**租约管理员强制回收（能力 `leases`）**

- 新端点 `POST /api/fleet/v1/leases/:id/reclaim`（控制台转发 `POST /api/wanxing/v1/console/leases/:id/reclaim`），请求体可选单行 `reason`（≤200 字符）；未知字段/非法值 → `400 INVALID_LEASE_RECLAIM`；未知租约 → `404 LEASE_NOT_FOUND`；非 active 租约 → `409 LEASE_NOT_ACTIVE`（error 带 `lease`）。
- 语义：无需等待 expiry 立即把 active 租约置为 `reclaimed`，同时写 `reclaimed_at` 与 `released_at`，活跃并发/租户配额立即释放；在所属 workload 写审计事件 `lease_reclaimed`（记录 lease_id、holder、tenant 与可选原因）；已发生的调用计费不变。租约状态枚举扩展为 `active | released | expired | reclaimed`，`GET /leases` 的 `summary` 新增 `reclaimed` 且 `total = active + released + expired + reclaimed`。
- 契约新增 `lease_control` 段；控制台 `OpsView` 运行面面板新增活跃租约管理块（`runtime-leases-panel`、`runtime-lease-row-*`、`lease-reclaim-reason-*`、`lease-reclaim-*`），可填原因并强制回收。

**审计 CSV 导出（能力 `workloads`）**

- 新端点 `GET /api/fleet/v1/audit/export?workload_id=&action=&since=&until=&limit=`（控制台经 `GET /api/wanxing/v1/console/audit/export` 同参数转发）。复用全局审计的 `workload_id/action/since/until` 过滤与校验（非法时间或 `since > until` → `400 INVALID_QUERY`）；`limit` 默认 1000、上限 5000。
- 响应：`Content-Type: text/csv; charset=utf-8`、`Content-Disposition: attachment; filename="wanxing-audit-<ms>.csv"`，列固定为 `id,at,workload_id,action,actor,reason`（`at` 为 ISO-8601），带 UTF-8 BOM 与 RFC 4180 引号转义；以 `= + - @` 或 tab 开头的单元格前置单引号防止电子表格公式注入；响应头 `X-Wanxing-Audit-Total` / `X-Wanxing-Audit-Shown` / `X-Wanxing-Audit-Limit` 报告计数。
- 契约新增 `audit_export` 段；控制台 `OpsView` 运行审计面板新增「导出 CSV」按钮（`audit-export`），经 console gate 下载当前审计 CSV。

### 2.17 调用方凭据策略在线更新、工作负载批量回收活跃租约、调用轨迹 CSV 导出（v18）

**调用方凭据策略在线更新（能力 `workloads`）**

- 新端点 `PATCH /api/fleet/v1/workloads/:id/keys/:keyId`（控制台转发 `POST /api/wanxing/v1/console/workloads/:id/keys/:keyId/update`，以 PATCH 发往 observer，actor 归属 console 身份）。请求体至少包含一个字段，仅允许 `label` / `permissions` / `rate_limit_per_minute` / `expires_at`；未知字段或非法值 → `400 INVALID_KEY_REQUEST` + `details`；未知 workload → `404 WORKLOAD_NOT_FOUND`；未知 key 或属于其他 workload → `404 KEY_NOT_FOUND`；已退役 workload → `409 WORKLOAD_RETIRED`；已吊销或已过期 key → `409 KEY_NOT_ACTIVE`（error 带 `key_id / workload_id / status=revoked|expired`，不允许借更新复活）。
- 语义：在线修改凭据的非密钥策略——`label`、`permissions`（`null` 或 `{}` 清空作用域）、`rate_limit_per_minute`（`null` 清空限速）、`expires_at`（未来 epoch-ms 或 `null` 清除有效期）；secret、tenant 与 pinned_version 不可改（要换请轮换或重新签发）。与当前策略相同返回 `200 {workload_id, changed:false, key}` 且不写审计；发生变化写审计 `key_updated`（reason 含 label/prefix 与变更摘要）并返回 `200 {workload_id, changed:true, key}`；新策略立即作用于入口鉴权、作用域、限速与过期判定。
- 契约 `caller_keys.update_endpoint / console_update_endpoint` 与 `versions_and_credentials.update` 同步，`error_codes` 新增 `KEY_NOT_ACTIVE`；控制台 `OpsView` 凭据行新增「编辑」按钮与行内编辑表单（`workload-key-edit-open-*`、`-label-*`、`-methods-*`、`-prefixes-*`、`-rate-*`、`-expires-*`、`-save-*`、`-cancel-*`），提示立即生效、审计名与 `KEY_NOT_ACTIVE`。

**工作负载批量回收活跃租约（能力 `leases`）**

- 新端点 `POST /api/fleet/v1/workloads/:id/leases/reclaim`（控制台转发 `POST /api/wanxing/v1/console/workloads/:id/leases/reclaim`）。请求体可选且仅允许单行 `reason`（≤200 字符）；未知字段/非法值 → `400 INVALID_LEASE_RECLAIM` + `details`；未知 workload → `404 WORKLOAD_NOT_FOUND`；允许 retired / paused workload。无分页上限，取该 workload 全部 active 租约。
- 语义：逐个把 active 租约置为 `reclaimed` 并写 `reclaimed_at / released_at`，立即释放并发与租户配额；每租约写一条 `lease_reclaimed` workload 审计（reason 形如 `reclaimed lease <id> (holder X, tenant Y) — note [bulk]`，actor 为 console/service）。返回 `{workload_id, changed, reclaimed_count, lease_ids, leases, workload}`；无活跃租约返回 `200 changed:false` 且不写审计。单条回收（§2.16）行为不变。
- 契约 `lease_control` 段补 `bulk_reclaim_endpoint / console_bulk_reclaim_endpoint` 与 `bulk_reclaim_semantics`；控制台 `OpsView` 活跃租约面板新增批量回收表单（`runtime-leases-bulk-form`、`runtime-leases-bulk-workload`、`runtime-leases-bulk-reason`、`runtime-leases-bulk-reclaim`、`runtime-leases-bulk-msg`）。

**调用轨迹 CSV 导出（能力 `workloads`）**

- 新端点 `GET /api/fleet/v1/workloads/:id/invocations/export?outcome=&tenant=&since=&until=&limit=`（控制台经 `GET /api/wanxing/v1/console/workloads/:id/invocations/export` 专用代理，保留 `content-type`、`content-disposition` 与计数头并逐字节透传 BOM）。过滤与校验同 `GET /workloads/:id/invocations`：`outcome ∈ all|ok|failed|pending|rejected`，非法 outcome/时间或 `since > until` → `400 INVALID_QUERY`；未知 workload → `404 WORKLOAD_NOT_FOUND`；`limit` 默认 1000、上限 5000（超出按 5000）。
- 响应：`Content-Type: text/csv; charset=utf-8`、`Content-Disposition: attachment; filename="wanxing-invocations-<workloadId>-<ms>.csv"`；列固定为 `id,started_at,ended_at,outcome,http_status,error_code,tenant,caller,caller_kind,key_id,version,holder,method,path,duration_ms,cost_usd,dispute_status`；时间为 ISO-8601；`cost_usd` 仅在已定价且 outcome 非 `pending/rejected` 时输出 `round6(unit_price_usd)`，否则为空；UTF-8 BOM、RFC 4180 引号转义与公式注入防护（与审计导出共用 `csvCellText`）；响应头 `X-Wanxing-Invocations-Total` / `X-Wanxing-Invocations-Shown` / `X-Wanxing-Invocations-Limit`。
- 契约新增 `invocation_export` 段；控制台 `OpsView` 调用轨迹面板新增「导出轨迹 CSV」按钮（`workload-trace-export-*`）与错误行（`workload-trace-export-error-*`），按当前时间窗请求并下载附件。

### 2.18 调用方凭据批量吊销、租约管理员在线延长、调用轨迹调用方聚合（v19）

**调用方凭据批量吊销（能力 `workloads`）**

- 新端点 `POST /api/fleet/v1/workloads/:id/keys/revoke-all`（控制台转发 `POST /api/wanxing/v1/console/workloads/:id/keys/revoke-all`）。请求体可选，仅允许 `reason`（单行 ≤200 字符）与 `keep_key_id`（非空 key id ≤100 字符或 null）；未知字段/非法值 → `400 INVALID_KEY_REQUEST` + `details`；未知 workload → `404 WORKLOAD_NOT_FOUND`；已退役 workload → `409 WORKLOAD_RETIRED`。
- 语义：吊销该 workload 全部活跃凭据（`revoked_at == null` 且未过期）但保留 `keep_key_id` 指定的一个；按创建时间从旧到新逐个写 `revoked_at` 并各写一条 `key_revoked` workload 审计（reason 含 label/prefix、可选备注与 `[bulk]`，actor 为 console/service）；`keep_key_id` 未知或属于其他 workload → `404 KEY_NOT_FOUND`，已吊销/已过期 → `409 KEY_NOT_ACTIVE`（带 `key_id / workload_id / status`）；已吊销/已过期凭据不重复处理。返回 `200 {workload_id, changed, revoked_count, key_ids, keys, kept_key_id}`；无活跃凭据返回 `changed:false` 且不写审计。
- 契约 `caller_keys` 段新增 `bulk_revoke_endpoint / console_bulk_revoke_endpoint / bulk_revoke_fields / bulk_revoke_semantics`；`OpsView` 凭据区新增批量吊销表单（`workload-keys-bulk-form-*`、`-keep-*`、`-reason-*`、`-revoke-*`、`-msg-*`）。

**租约管理员在线延长（能力 `leases`）**

- 新端点 `POST /api/fleet/v1/leases/:id/extend`（控制台转发 `POST /api/wanxing/v1/console/leases/:id/extend`）。请求体仅允许必填 `ttl_ms`（整数，范围同租约 TTL 1000..300000ms）与可选单行 `reason`（≤200 字符）；未知字段/非法值 → `400 INVALID_LEASE_EXTEND` + `details`；未知租约 → `404 LEASE_NOT_FOUND`；非 active 租约 → `409 LEASE_NOT_ACTIVE`（error 带 lease）。
- 语义：`new_expires_at = max(current_expires_at, now + ttl_ms)`，绝不缩短租约；无变化返回 `200 {lease, changed:false, previous_expires_at}` 且不写审计；延长成功写 `lease_extended` workload 审计（reason 含 lease/holder/tenant、旧/新 expires_at ISO 时间与可选备注，actor 为 console/service）并返回 `200 {lease, changed:true, previous_expires_at}`；不触碰 `heartbeat_at`、`status`，不改变已计提费用。租约 list/heartbeat 等 §3 行为不变。
- 契约 `lease_control` 段新增 `extend_endpoint / console_extend_endpoint / extend_ttl_range_ms / extend_semantics`，`error_codes` 新增 `INVALID_LEASE_EXTEND`；`OpsView` 活跃租约行新增延长秒数输入与「延长有效期」按钮（`lease-extend-secs-*`、`lease-extend-*`），结果/错误行 `runtime-leases-msg` / `runtime-leases-error`。

**调用轨迹按调用方筛选与聚合（能力 `workloads`）**

- 过滤：`GET /api/fleet/v1/workloads/:id/invocations` 与 `GET /api/fleet/v1/workloads/:id/invocations/export` 在 `outcome/tenant/since/until`（与导出 `limit`）之外新增 `caller`（精确匹配，≤200 字符）与 `key_id`（精确匹配，≤100 字符）；超长 → `400 INVALID_QUERY`；`filters` 返回 `caller/key_id`，筛选子集对账标记 `scope=filtered`。
- 聚合：新端点 `GET /api/fleet/v1/workloads/:id/invocations/stats?window_hours=1..168&tenant=`（控制台经 `GET /api/wanxing/v1/console/workloads/:id/invocations/stats` 同参数转发；`/api/fleet/v1/workloads/:id/invocations/stats` 也受 console gate 保护）。`window_hours` 默认 24，非法或越界以及 tenant >100 字符 → `400 INVALID_QUERY`；未知 workload → `404 WORKLOAD_NOT_FOUND`。
- 响应：`{workload_id, generated_at, window:{since, until}, window_hours, filters:{tenant}, summary:{total, ok, failed, pending, rejected}, by_caller_total, by_caller:[{caller, caller_kind, key_id, total, ok, failed, pending, rejected, last_call_at, top_error_code, top_error_count}], by_error_total, by_error:[{error_code, count}]}`；`by_caller` 按 caller+caller_kind+key_id 分组，按 total 降序再按 caller/caller_kind/key_id 升序，取前 20；`by_error` 只统计非空 `error_code`，按 count 降序再按 error_code 升序，取前 20。
- 契约新增 `invocation_stats` 段并同步 `invocation_export.query/semantics`、`endpoints.invocations / console_invocations / invocation_stats / console_invocation_stats`；`OpsView` 调用轨迹面板新增聚合摘要行（`workload-trace-stats-*`）与聚合错误行（`workload-trace-stats-error-*`），随当前时间窗（1h/24h/全部→168h）刷新。

### 2.19 凭据到期预警、租约心跳停滞检测、调用方错误率告警（v20）

**凭据即将到期（能力 `workloads`）**

- 新端点 `GET /api/fleet/v1/workloads/:id/keys/expiring?within_hours=`（控制台经 `GET /api/wanxing/v1/console/workloads/:id/keys/expiring` 同参数转发）。`within_hours` 为 1..720 的整数，默认 168；非纯数字或越界 → `400 INVALID_QUERY`；未知 workload → `404 WORKLOAD_NOT_FOUND`。
- 语义：只读列出该 workload 仍有效（未吊销、未过期）且 `expires_at` 落在 `(now, now + within_hours)` 内的调用方凭据；返回 `{generated_at, workload_id, within_hours, window:{since, until}, count, keys}`，`keys` 为 key 视图（永不包含 secret）外加 `hours_remaining`（保留 2 位小数），按 `expires_at` 升序再按 `key_id` 升序。
- 契约 `caller_keys` 段新增 `expiring_endpoint / console_expiring_endpoint / expiring_within_hours_range / expiring_within_hours_default / expiring_alert_hours / expiring_semantics`；`OpsView` 凭据区展示 168h 内到期摘要（`workload-keys-expiring-*`，最多列出 3 个及剩余小时数）。

**租约心跳停滞检测（能力 `leases`）**

- 新端点 `GET /api/fleet/v1/leases/stale?threshold_secs=&workload_id=`（控制台经 `GET /api/wanxing/v1/console/leases/stale` 同参数转发）。`threshold_secs` 为 10..3600 的整数，默认 90；非法 → `400 INVALID_QUERY`；`workload_id` 可选过滤。
- 语义：只读检测；先 sweep 过期租约，再返回仍 active、`expires_at > now` 且 `now - heartbeat_at > threshold_secs*1000` 的租约，附 `heartbeat_age_ms / expires_in_ms / stale:true`，按 `heartbeat_at` 升序再按 `lease_id` 升序；返回 `{generated_at, threshold_secs, filters:{workload_id}, summary:{active_total, stale, threshold_secs}, leases}`。不修改租约，需处理时走既有回收/延长端点。
- 契约 `lease_control` 段新增 `stale_endpoint / console_stale_endpoint / stale_threshold_range_secs / stale_default_threshold_secs / stale_alert_threshold_secs / stale_semantics`；`OpsView` 活跃租约面板新增心跳停滞摘要（`runtime-leases-stale`），最多列出 3 个停滞租约及未心跳秒数。

**调用方错误率、租约心跳停滞、凭据到期 Webhook 告警（能力 `alert_webhooks`）**

- `ALERT_WEBHOOK_EVENTS` 新增三个可选事件（默认事件仍只有 `budget` + `managed_infra`）：`caller_error_rate`、`lease_stale`、`caller_key_expiring`，均按 workload 归属 id（`alert.id`），可被 `workload_ids` 过滤与手动静默匹配。
- `caller_error_rate`：对每个 online workload，取最近 1 小时调用轨迹按 `caller+caller_kind+key_id` 分组；仅 `caller_kind ∈ workload-key|platform`，且 `total >= 5`、`(failed + rejected) / total >= 0.5` 时产生 warning。`alert_key = caller_error_rate:<workload_id>:<caller_kind>:<key_id|caller>`；payload 携带 caller/key_id、total/ok/failed/pending/rejected、error_rate、top_error_code/top_error_count、window_hours=1/window_start/window_end、min_calls=5/threshold=0.5；匿名与 invalid-key 拒绝不计入。每 workload 最多 20 组。
- `lease_stale`：对每个 online workload，任一 active 且未到期租约的 `heartbeat_at` 超过 90s 未更新产生 warning；`alert_key = lease_stale:<workload_id>:<lease_id>`；payload 携带 lease_id/holder/lease_tenant/heartbeat_at/heartbeat_age_ms/expires_at/expires_in_ms/threshold_secs=90。
- `caller_key_expiring`：对每个 online workload，任一有效凭据的 `expires_at` 落在 168h 内产生 warning；`alert_key = caller_key_expiring:<workload_id>:<key_id>:<expires_at>`（有效期变化会产生新的 alert_key）；payload 携带 key_id/label/key_tenant/expires_at/hours_remaining/alert_window_hours=168，不含 secret。
- 维护窗口自动静默范围同步扩展为 `workload_health / sla_breach / caller_error_rate / lease_stale / caller_key_expiring`，仍计入 `maintenance_silenced` 且不消耗冷却/不落投递；`alertSignals` 的 workload 视图新增 `caller_error_breaches / caller_error_window_* / caller_error_min_calls / caller_error_threshold / expiring_keys / stale_leases`。契约 `alerts` 段与 `contracts/wanxing-runtime.v1.json` 的 `alert_webhooks` 同步。
- `OpsView` 告警 Webhook 创建/编辑表单新增三个事件勾选（`alert-webhook-event-caller-error-rate`、`alert-webhook-event-lease-stale`、`alert-webhook-event-caller-key-expiring`），告警静默事件下拉同步新增三项；列表/静默行展示中文事件名。

### 2.20 告警投递筛选、健康统计与 CSV 导出（v21）

**告警投递列表筛选（能力 `alert_webhooks`）**

- `GET /api/fleet/v1/alert-deliveries?limit=&webhook_id=&event=&state=&since=&until=`（控制台经既有 `GET /api/fleet/v1/alert-deliveries` 代理同参转发）：原 `webhook_id`/`limit` 保持兼容；新增 `event`（告警事件或 `test`）、`state`（`delivered|retrying|dead_letter|superseded`）、`since`/`until`（epoch 毫秒或 ISO-8601，`since <= until`）。`webhook_id` 最长 100 字符；非法过滤统一 `400 INVALID_QUERY`（`error.details` 列明细）。
- 排序仍按 `attempted_at desc, id desc`；`state` 依据 `deliveryView` 派生状态过滤后再按 `limit` 截断（默认 50、上限 500）。响应 `{generated_at, summary:{total,delivered,retrying,dead_letter,superseded}, filters:{webhook_id,event,state,since,until,limit}, deliveries}`，`summary` 统计返回行。

**告警投递健康统计（能力 `alert_webhooks`）**

- 新端点 `GET /api/fleet/v1/alert-deliveries/stats?window_hours=1..720&webhook_id=`，同时经控制台 `GET /api/wanxing/v1/console/alert-deliveries/stats` 与 `GET /api/fleet/v1/alert-deliveries/stats` 同参代理。`window_hours` 默认 24，须为 1..720 的整数；非法或 `webhook_id` 超长 → `400 INVALID_QUERY`。
- 窗口为 `[now - window_hours, now]` 闭区间；按 `deliveryView` 派生状态统计 `summary:{total,delivered,retrying,dead_letter,superseded,delivery_rate}`（`delivery_rate = round4(delivered/total)`，total=0 时为 0）；`by_event` 按事件分组（含总数/状态数/delivery_rate，按 total desc → event asc 取前 20，`by_event_total` 为截断前组数）；`by_webhook` 按 Webhook 分组（附 `label`，已删除 Webhook 为 null；排序 total desc → webhook_id asc 取前 20，`by_webhook_total` 同理）；响应含 `contract / generated_at / window_hours / window / filters / summary / by_event_total / by_event / by_webhook_total / by_webhook`。

**告警投递 CSV 导出（能力 `alert_webhooks`）**

- 新端点 `GET /api/fleet/v1/alert-deliveries/export?webhook_id=&event=&state=&since=&until=&limit=`，控制台经 `GET /api/wanxing/v1/console/alert-deliveries/export` 代理；过滤与校验复用列表规则（非法 400 `INVALID_QUERY` JSON）。`limit` 默认 1000、上限 5000，条件不合法/为 0 时回落默认值；`total` 为截断前匹配总数、`shown` 为导出行数。
- 固定 18 列：`id, webhook_id, event, alert_key, level, state, status, http_status, error, attempted_at, duration_ms, attempt_number, max_attempts, retry_state, next_attempt_at, dead_lettered_at, replay_of, job_id`；时间为 ISO-8601 或空。UTF-8 BOM + RFC 4180 引号 + 公式注入防护；响应头 `Content-Type: text/csv; charset=utf-8`、`Content-Disposition: attachment; filename="wanxing-alert-deliveries-<ms>.csv"`、`X-Wanxing-Alert-Deliveries-Total/Shown/Limit`；控制台代理保留文件名、计数头与 BOM 字节。
- 契约 `contracts/wanxing-runtime.v1.json` 的 `endpoints` 与 `audit_and_alert_webhooks.alert_webhooks` 新增 `delivery_stats / delivery_export` 并更新 `deliveries`；`OpsView` 告警面板新增 24h 投递健康摘要（`alert-delivery-stats-*`）、事件/状态/Webhook 筛选（`alert-delivery-filter-*`）与「导出投递 CSV」按钮（`alert-delivery-export-*`）。

### 2.21 租户运行总览、租户审计导出与结算明细导出（v22）

**租户运行总览（能力 `workloads`）**

- 新端点 `GET /api/fleet/v1/tenants/:tenant/overview?window_hours=`，控制台经 `GET /api/wanxing/v1/console/tenants/:tenant/overview` 与 `GET /api/fleet/v1/tenants/:tenant/overview` 两条代理同参数转发。`tenant` 须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`；`window_hours` 默认 24，须为 1..720 的整数；非法统一 `400 INVALID_QUERY`。
- 返回 `{contract,generated_at,tenant,known,window_hours,window:{since,until},quota,budget,workloads,health,leases,calls}`：`quota` 为有效租户配额（`source=configured|default`）；`budget` 为完整 `tenantBudgetView`（含当前周期 `calls`/`spend`/`by_workload`，未配置时 `configured:false`）；`workloads` 为该租户全部工作负载按 `online/paused/retired` 与 `total` 计数；`health` 对非退役工作负载计 `healthy/unhealthy/unreachable/unknown/no_data`；`leases.active` 先 sweep 过期租约后统计该租户活跃未到期租约；`calls` 汇总 `[now-window_hours*3600s, now]` 内该租户调用轨迹 `total/accepted/ok/failed/pending/rejected`，`accepted=total-rejected`，`availability=round4(ok/(ok+failed))`（无已完成调用为 `null`）。未知租户返回零计数与默认配额/未配置预算（`known:false`），不虚构数据。
- 契约 `tenant_overview` 段与 `contracts/wanxing-runtime.v1.json` 同步；`OpsView` 新增「租户运行总览」面板（`tenant-overview-panel`、`tenant-overview-tenant`、`tenant-overview-window`、`tenant-overview-load`、`tenant-overview-error`、`tenant-overview-summary`、`tenant-overview-workloads`、`tenant-overview-calls`、`tenant-overview-leases`、`tenant-overview-quota`、`tenant-overview-budget`）。

**租户配置审计 CSV 导出（能力 `workloads`）**

- 新端点 `GET /api/fleet/v1/tenant-audit/export?tenant=&action=&since=&until=&limit=`，控制台经 `GET /api/wanxing/v1/console/tenant-audit/export` 代理；过滤与校验复用 `GET /tenant-audit`（`since/until` 支持 epoch 毫秒或 ISO-8601，`since<=until`，非法/时间反转 `400 INVALID_QUERY`）。`limit` 默认 1000、上限 5000；`total` 为截断前匹配总数。
- 固定 6 列：`id, at, tenant, action, actor, reason`；`at` 为 ISO-8601；UTF-8 BOM + RFC 4180 引号 + 公式注入防护；响应头 `Content-Type: text/csv; charset=utf-8`、`Content-Disposition: attachment; filename="wanxing-tenant-audit-<ms>.csv"`、`X-Wanxing-Tenant-Audit-Total/Shown/Limit`；控制台代理保留文件名、计数头与 BOM 字节。
- 契约 `tenant_audit_export` 段同步；`OpsView` 租户审计面板新增「导出 CSV」按钮（`tenant-audit-export`）与错误提示（`tenant-audit-export-error`），导出沿用当前封装的租户/动作筛选可扩展参数（面板默认最近 500 条导出）。

**结算明细 CSV 导出（能力 `workloads`）**

- 新端点 `GET /api/fleet/v1/workloads/:id/settlements/:settlementId/export?limit=`，控制台经 `GET /api/wanxing/v1/console/workloads/:id/settlements/:settlementId/export` 代理。未知 workload `404 WORKLOAD_NOT_FOUND`，未知 settlement `404 SETTLEMENT_NOT_FOUND`；`limit` 默认 1000、上限 5000（非法/小于 1 回落默认值），`total` 为结算项总数、`shown` 为导出行数。
- 固定 19 列：`settlement_id, invocation_id, workload_id, tenant, started_at, ended_at, outcome, http_status, error_code, caller, caller_kind, key_id, version, holder, method, path, duration_ms, cost_usd, dispute_status`；时间 ISO-8601 或空；`cost_usd` 取结算快照值（round6），`dispute_status` 取该调用实时争议状态；UTF-8 BOM + RFC 4180 引号 + 公式注入防护；响应头 `Content-Type: text/csv; charset=utf-8`、`Content-Disposition: attachment; filename="wanxing-settlement-<settlementId>-<ms>.csv"`、`X-Wanxing-Settlement-Items-Total/Shown/Limit`；控制台代理保留文件名、计数头与 BOM 字节。
- 契约 `settlement_export` 段同步；`OpsView` 结算明细面板新增「导出明细 CSV」按钮（`workload-settlement-export-<workloadId>-<settlementId>`）与错误提示（`workload-settlement-export-error-<workloadId>`）。
- v22 无新表/列，沿用 v15 基线 schema。

## 3. 租约与配额公平（us-wx-lease-fair）

租约 API（observer service credential）：

- `POST /api/fleet/v1/leases` `{workload_id, tenant?, holder?, ttl_ms?}` → `201 {lease_id, status:"active", created_at, heartbeat_at, expires_at, ...}`；`ttl_ms` 默认 15s，范围 1s–300s。
- `POST /api/fleet/v1/leases/:id/heartbeat` `{ttl_ms?}` → 延长 `expires_at`；非 active 返回 `409 LEASE_NOT_ACTIVE`（过期租约不能心跳复活）。
- `POST /api/fleet/v1/leases/:id/release` → `released`。
- `POST /api/fleet/v1/leases/:id/reclaim` `{reason?}` → `reclaimed`（v17 管理员强制回收：立即释放并发/配额、写 `lease_reclaimed` workload 审计；非 active 409 `LEASE_NOT_ACTIVE`，未知 404 `LEASE_NOT_FOUND`）。
- `POST /api/fleet/v1/leases/:id/extend` `{ttl_ms, reason?}` → 管理员在线延长 active 租约（v19：`expires_at = max(当前, now+ttl_ms)`，`ttl_ms` 1000..300000；不变 changed=false 不写审计，变化写 `lease_extended`；非法 400 `INVALID_LEASE_EXTEND`、未知 404、非 active 409）。
- `GET /api/fleet/v1/leases/stale?threshold_secs=&workload_id=` → 心跳停滞检测（v20：只读，先 sweep 过期；默认 90s，范围 10..3600；返回 `summary:{active_total, stale, threshold_secs}` 与停滞租约及 `heartbeat_age_ms / expires_in_ms / stale:true`）。
- `POST /api/fleet/v1/workloads/:id/leases/reclaim` `{reason?}` → 批量回收该 workload 全部活跃租约（v18：无分页上限，每个租约独立留 `[bulk]` 审计，无活跃返回 `changed:false`；非法 body 400 `INVALID_LEASE_RECLAIM`，未知 workload 404 `WORKLOAD_NOT_FOUND`）。
- `GET /api/fleet/v1/leases?status=&workload_id=&tenant=&limit=` → `{summary:{active, released, expired, reclaimed, leaked_active, total}, leases:[...]}`（`status=reclaimed` 可过滤）。
- 过期回收：observer 每 `FLEET_LEASE_SWEEP_SECS`（默认 5s）跑一次 sweeper；所有租约读路径（list/detail/board）也先同步 sweep。整秒超过 `expires_at` 的 active 租约被标 `expired` 并写 `reclaimed_at`；`summary.leaked_active` 恒为 0。runner 被 `kill -9` 后最迟 `ttl_ms + sweep`（默认 20s，30s 内）被回收。

租户配额（`tenant_quotas` 能力）：

- `GET /api/fleet/v1/tenants/:tenant/quota` / `PUT .../quota` `{max_concurrent_leases, max_calls_per_minute}` / `DELETE .../quota`（v10 恢复默认，见 §2.9）。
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

- 表在 `observer` schema（PG：`scripts/sql/fleet-observer.sql`；SQLite 测试夹具：`services/fleet-observer/store.js`）：`runtime_workloads`（`active_version`）、`runtime_workload_events`（v9 增 `at` 索引）、`runtime_workload_versions`、`runtime_workload_keys`（含 `permissions_json`；v13 增 `expires_at / rate_limit_per_minute`；v14 增 `rotated_from`）、`runtime_tenant_quotas`、`runtime_admission_policies`、`runtime_workload_budgets`（含 `alert_percent`）、`runtime_tenant_budgets`、`runtime_alert_webhooks`（v9；v14 增 `secret_rotated_at`；v15 增 `max_attempts / retry_base_secs`；v16 增 `workload_ids_json`）、`runtime_workload_maintenances`（v15，计划维护窗口）、`runtime_alert_deliveries`（v9；v12 增 `job_id / attempt_number / max_attempts / retry_state / next_attempt_at / dead_lettered_at / replay_of`）、`runtime_tenant_events`（v10，租户级配置审计）、`runtime_alert_silences`（v11，告警静默/维护窗口）、`runtime_workload_rollouts`（v12，灰度发布；v13 增 `auto_promote_after_secs / auto_promote_min_calls / auto_promoted`）、`runtime_leases`（v14 增索引 `(workload_id, created_at)`）、`runtime_invocations`（`caller_kind / key_id / version / dispute_status / dispute_reason / disputed_at / disputed_by`）、`runtime_settlements`、`runtime_settlement_items`、`runtime_workloads` 的 v14 容量上限列（`max_concurrent_leases / max_calls_per_minute`）、v15 维护窗口表与 Webhook 重试策略列、v6 上架/退役列（`listing_status / listing_description / listing_category / listing_calling_method / listing_playground_enabled / listing_playground_path / listing_playground_method / listing_submitted_at / listing_reviewed_at / listing_reviewed_by / listing_rejection_reason / retire_reason / retire_migration / retired_at`）。
- 定时器：租约 sweeper（5s）、workload health 探测（60s，boot 后 10s 先探一次；`FLEET_WORKLOAD_HEALTH_SECS` 可调）、告警 webhook 扫描（60s，boot 后 15s 先跑一次；`alertWebhookIntervalMs` 可替换供测试）。read 路径不触发上游探测（`POST /workloads/:id/probe` 才主动探）。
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
| `us-wx-sla-readout` | 近周期成功率/延迟读数/窗口；无调用显示暂无数据不编造 100% | 本文件 §2.4；`scripts/test-runtime-v5.mjs`；Web 运维面 SLA 行；生产实测见 change tasks |
| `us-wx-billing-dispute` | 结算明细列出原始调用且合计等于结算值；争议保留记录并冻结结算项 | 本文件 §2.4；`scripts/test-runtime-v5.mjs`；Web 运维面结算与争议面板；生产实测见 change tasks |
| `us-wx-deploy-serve` | 服务发布后驻留运行、目录可见、经统一门面可调且鉴权 | 本文件 §1/§2.5；`scripts/test-runtime-v6.mjs` 第 1 组；生产实测见 change tasks |
| `us-wx-playground-before-buy` | 任一在架服务试调返回真实响应；计费事先明示；缺凭据/未开通明确报缺不伪造成功 | 本文件 §2.5；`scripts/test-runtime-v6.mjs` 第 2 组；`CatalogView` 试调面板；生产实测见 change tasks |
| `us-wx-retire-service` | 下架后目录不再列出；在调返回结构化已下架 + 迁移建议；存量订阅者收到迁移提示；历史用量结算可查 | 本文件 §2.5；`scripts/test-runtime-v6.mjs` 第 3 组；`OpsView` 上架与退役面板；生产实测见 change tasks |
| `us-wx-listing-review` | 提交上架审核通过才进目录；未过审目录不可见；提供者可见未过审原因；通过后目录字段与提交一致 | 本文件 §2.5；`scripts/test-runtime-v6.mjs` 第 1 组；`OpsView`/`CatalogView`；生产实测见 change tasks |
| `us-wx-admission-budget` | 白名单外租户调用 403 无租约/计量；预算触顶 429 + Retry-After 无租约/计量/结算，跨周期/清除后恢复 | 本文件 §2.6；`scripts/test-runtime-v7.mjs`；`OpsView` 准入与预算面板；生产实测见 change tasks |
| `us-wx-tenant-budget-alerts` | 租户级预算跨 workload 聚合生效，超限 429 TENANT_BUDGET_EXCEEDED 无租约/无消耗；预算告警阈值返回 warning/exceeded 且读面只列已越过阈值的预算 | 本文件 §2.7；`scripts/test-runtime-v8.mjs`；`OpsView` 租户预算/告警条/告警阈值；生产实测见 change tasks |
| `us-wx-caller-key-scope` | 带 permissions 的调用方凭据只允许指定方法与路径前缀；越权 403 KEY_SCOPE_DENIED 记拒绝轨迹、不建租约/不计费；未配置作用域的旧凭据不受影响 | 本文件 §2.7；`scripts/test-runtime-v8.mjs`；`OpsView` 凭据作用域表单/列；生产实测见 change tasks |
| `us-wx-runtime-health-alerts` | 运行质量告警事件 `workload_health` / `sla_breach` 需显式订阅（默认仍只有 budget+managed_infra）；online 且 health 为 unhealthy/unreachable 或 24h 有完成调用且 availability < sla_target 才告警；healthy/paused/retired/无调用不告警；换键立即再投、签名/冷却/留痕沿用 v9 | 本文件 §2.9；`scripts/test-runtime-v10.mjs`；`OpsView` Webhook 新事件勾选；生产实测见 change tasks |
| `us-wx-tenant-quota-reset` | `DELETE /api/fleet/v1/tenants/:tenant/quota` 删覆盖回退部署默认 8/240，幂等（无覆盖 `reset:false` 不写审计），非法租户 400 INVALID_QUOTA；控制台按钮经 gate 以 DELETE 转发并归属 console actor | 本文件 §2.9/§3；`scripts/test-runtime-v10.mjs`；`test-wanxing-console.mjs`；`OpsView` 配额面板「恢复默认配额」；生产实测见 change tasks |
| `us-wx-tenant-audit` | 租户级配置审计表记录 quota_set/quota_reset/tenant_budget_set/tenant_budget_clear；`GET /api/fleet/v1/tenant-audit` 支持 tenant/action/since/until/limit 过滤、非法 400 INVALID_QUERY；控制台只读受 gate 保护，OpsView 租户审计面板可看；console 操作的 actor 归属控制台身份 | 本文件 §2.9；`scripts/test-runtime-v10.mjs`；`test-wanxing-console.mjs`；`OpsView` 租户配置审计面板；生产实测见 change tasks |
| `us-wx-version-activate` | `POST /workloads/:id/versions/:version/activate` 把 active_version 与稳定入口切到非退役版本（无需重发 entry_url），入口响应带新 `X-Wanxing-Version`；已当前幂等 `changed:false`，未知/非法/已退役/已退役 workload 分别 404/400/409；写 `version_activated` 审计；控制台按钮经 gate 归属 console actor | 本文件 §2.10；`scripts/test-runtime-v11.mjs`；`test-wanxing-console.mjs`；`OpsView` 版本表「设为当前」；生产实测见 change tasks |
| `us-wx-alert-silences` | 维护窗口静默：`POST/GET/DELETE /alert-silences` 创建/列出/取消；event 省略=全部、target 精确词匹配（不做子串）；有效期内匹配告警不投递、不耗冷却、不落投递，`dispatch.silenced` 计数；取消或到期自动恢复；测试通知绕过静默；过期/取消行保留；控制台/ OpsView 面板可用 | 本文件 §2.10；`scripts/test-runtime-v11.mjs`；`test-wanxing-console.mjs`；`OpsView` 告警静默面板；生产实测见 change tasks |
| `us-wx-managed-infra-sla-cost` | 被管基础设施只读契约新增 `sla` / `cost` 端点：声明可带、探测只发 GET、读数原样保存不重算，未声明 `no_data` 不推断；summary 新增 `sla_reported` / `cost_reported`，board/snapshot 与 OpsView 表单/读数/汇总可见 | 本文件 §2.10；`docs/managed-infra-plane.md`；`scripts/test-runtime-v11.mjs`；`OpsView` SLA/成本读数；生产实测见 change tasks |
| `us-wx-alert-delivery-retry` | 告警投递失败按 60s/120s/240s 退避重试最多 4 次后进死信，每次尝试留痕 attempt/job/状态，dispatch 摘要含 retried/retry_delivered/retry_failed/dead_lettered；死信可手动重放生成新 job 并带 replay_of/replayed_from，已送达与重试中 409；控制台 OpsView 显示送达/重试中/死信并可手动重放 | 本文件 §2.11；`scripts/test-runtime-v12.mjs`；`test-wanxing-console.mjs`；`OpsView` 投递记录；生产实测见 change tasks |
| `us-wx-canary-rollout` | 灰度发布支持按 tenant+holder 哈希稳定权重分流、响应头标注 stable/candidate、pin/显式版本绕过；支持提升与中止并写审计；活动期间禁止发布/激活/退役候选；候选健康劣化或候选 24h SLA 低于 sla_target 自动回滚（actor=system），未声明 sla_target 不推断；控制台面板可读可控 | 本文件 §2.11；`scripts/test-runtime-v12.mjs`；`test-wanxing-console.mjs`；`OpsView` 灰度面板；生产实测见 change tasks |
| `us-wx-managed-infra-thresholds` | 被管对象可声明 SLA/成本阈值（rev 4），仅「已声明 + 读数 ok + 字段合法」才判定 breach，no_data/周期不匹配/未声明不告警；breach 生成 managed_sla_breach / managed_cost_threshold 事件复用签名/冷却/重试/静默；控制台与契约可见阈值与 threshold_status | 本文件 §2.11；`docs/managed-infra-plane.md`；`scripts/test-runtime-v12.mjs`；`OpsView` 阈值表单/读数；生产实测见 change tasks |
| `us-wx-rollout-auto-promote` | 灰度可在启动时声明到期自动晋级策略（30..86400s + 最少候选调用），到期且自动回滚条件未触发、候选健康 healthy、候选调用数达标（声明 SLA 目标时可用率亦达标）才自动提升，actor=system、auto_promoted=true，未达标保持灰度不误晋级；控制台可配可见 | 本文件 §2.12；`scripts/test-runtime-v13.mjs`；`test-wanxing-console.mjs`；`OpsView` 灰度自动晋级；生产实测见 change tasks |
| `us-wx-caller-key-lifecycle` | 调用方凭据可设过期时间与每分钟调用上限；过期 key 401 CALLER_KEY_EXPIRED 记拒绝轨迹且不再阻塞旧版本退役；超限 429 KEY_RATE_LIMITED + Retry-After 不建租约不计费，拒绝不消耗配额，窗口滑出后恢复；控制台可配可见 | 本文件 §2.12；`scripts/test-runtime-v13.mjs`；`test-wanxing-console.mjs`；`OpsView` 凭据有效期/限速；生产实测见 change tasks |
| `us-wx-alert-dead-letter-batch-replay` | 按 Webhook 批量重放未重放死信（最早优先、limit 1..100 默认 20），跳过已重放死信避免重复发送，条目复用单条重放签名/replay_of/重试阶梯；控制台按钮可见并汇总结果 | 本文件 §2.12；`scripts/test-runtime-v13.mjs`；`test-wanxing-console.mjs`；`OpsView` 重放死信；生产实测见 change tasks |
| `us-wx-workload-protection-limits` | 工作负载可设并发租约与每分钟调用上限（可空可清）；超并发 429 WORKLOAD_QUOTA_EXCEEDED、超每分钟 429 WORKLOAD_RATE_LIMITED + Retry-After，不建租约不计费并记拒绝轨迹；控制台可配可清可见 | 本文件 §2.13；`scripts/test-runtime-v14.mjs`；`test-wanxing-console.mjs`；`OpsView` 工作负载容量上限；生产实测见 change tasks |
| `us-wx-caller-key-rotation` | 调用方凭据可轮换：新 key 继承作用域/租户/锁版/权限与有效期/限速（可覆盖清除），记录 rotated_from，默认同请求吊销旧 key；旧 key 立即失效，revoke_old=false 时平滑双活；吊销 key 不可轮换；新密钥只显示一次；控制台可操作并展示轮换来源 | 本文件 §2.13；`scripts/test-runtime-v14.mjs`；`test-wanxing-console.mjs`；`OpsView` 凭据轮换；生产实测见 change tasks |
| `us-wx-alert-webhook-edit-rotate` | 告警 Webhook 可编辑名称/URL/事件/冷却/启停且不泄露密钥；可轮换签名密钥（旧密钥立即失效、新密钥仅显示一次、记录 secret_rotated_at）；禁用 Webhook 的待重试投递保留并在重新启用后恢复，不再误标死信；控制台可编辑、启停、轮换并显示状态 | 本文件 §2.13；`scripts/test-runtime-v14.mjs`；`test-wanxing-console.mjs`；`OpsView` Webhook 编辑/轮换；生产实测见 change tasks |
| `us-wx-workload-maintenance-window` | 工作负载可安排立即或未来的维护窗口（60s..7d）；窗口内稳定入口与显式租约 503 WORKLOAD_MAINTENANCE + Retry-After，不建租约/不写调用/不计费，入口拒绝记 rejected 轨迹；重叠窗口 409；可取消且幂等；到点自动恢复无需定时任务；控制台可安排/取消/查看状态 | 本文件 §2.14；`scripts/test-runtime-v15.mjs`；`test-wanxing-console.mjs`；`OpsView` 维护窗口；生产实测见 change tasks |
| `us-wx-caller-key-rotation-grace` | 调用方凭据轮换可带 grace_period_secs（1..86400）：旧 key 不吊销，有效期收紧为 min(原有效期, now+宽限)，宽限期内新旧 key 同时可用，到期后旧 key 401 CALLER_KEY_EXPIRED（非吊销）；与 revoke_old=true 或已过期源 key 冲突 400；默认轮换行为不变；控制台可填宽限并显示到期时间 | 本文件 §2.14；`scripts/test-runtime-v15.mjs`；`test-wanxing-console.mjs`；`OpsView` 凭据轮换宽限；生产实测见 change tasks |
| `us-wx-alert-webhook-retry-policy` | 每个告警 Webhook 可配 max_attempts（1..10，默认 4）与 retry_base_secs（1..3600，默认 60）；退避按 webhook 基数指数增长、到上限进死信；修改 max_attempts 立即同步在途 scheduled 重试；重放使用当前策略；控制台可配可改并显示策略 | 本文件 §2.14；`scripts/test-runtime-v15.mjs`；`test-wanxing-console.mjs`；`OpsView` Webhook 重试策略；生产实测见 change tasks |
| `us-wx-rollout-weight-adjust` | 活动灰度可在线调整权重（1..99）：即时影响下一次未锁定入口分桶，不重启计时/健康；同权重 changed=false 不写审计；变化写 rollout_weight_changed；非法 400 INVALID_ROLLOUT、无活动灰度 409、已退役 409；控制台可填可调 | 本文件 §2.15；`scripts/test-runtime-v16.mjs`；`test-wanxing-console.mjs`；`OpsView` 灰度权重调整；生产实测见 change tasks |
| `us-wx-alert-webhook-workload-filter` | 告警 Webhook 可配 workload_ids（0..50 个合法 id、去重排序、空=全部）；非空时仅投递命中工作负载的告警，租户预算/被管基础设施告警被过滤并计 workload_filtered；测试/重试/重放不受影响；PATCH 可改可清；控制台可配并显示摘要 | 本文件 §2.15；`scripts/test-runtime-v16.mjs`；`test-wanxing-console.mjs`；`OpsView` Webhook 工作负载过滤；生产实测见 change tasks |
| `us-wx-maintenance-alert-silence` | 维护窗口内的工作负载自动静默其 fresh workload_health/sla_breach 告警：不投递、不耗冷却、不落投递，summary 计 maintenance_silenced；窗口结束后恢复；其他工作负载/手动静默/测试/重试/重放不受影响；契约与 OpsView 提示可见 | 本文件 §2.15；`scripts/test-runtime-v16.mjs`；`test-wanxing-console.mjs`；`OpsView` 告警面板维护静默提示；生产实测见 change tasks |
| `us-wx-sla-target-adjust` | 已声明 workload 可在线修改/清除 SLA 目标，无需重新声明；变更写 sla_target_updated 审计并立即作用于 sla_breach 告警、灰度自动回滚/晋级与 SLA 读数；未变化不写审计；控制台可填可清 | 本文件 §2.16；`scripts/test-runtime-v17.mjs`；`test-wanxing-console.mjs`；`OpsView` SLA 表单；生产实测见 change tasks |
| `us-wx-lease-admin-reclaim` | 管理员可强制回收 active 租约：状态变 reclaimed、释放并发/配额、写 lease_reclaimed 审计，非 active 409、未知 404；summary 含 reclaimed 并计入 total；控制台活跃租约面板可填原因并强制回收 | 本文件 §2.16/§3；`scripts/test-runtime-v17.mjs`；`test-wanxing-console.mjs`；`OpsView` 活跃租约管理；生产实测见 change tasks |
| `us-wx-audit-csv-export` | 全局运行审计可按 workload/action/时间窗导出 CSV（默认 1000、上限 5000 行）：UTF-8 BOM、RFC 4180 转义、公式注入防护、下载文件名与计数响应头；控制台审计面板可一键导出 | 本文件 §2.16；`scripts/test-runtime-v17.mjs`；`test-wanxing-console.mjs`；`OpsView` 导出 CSV；生产实测见 change tasks |
| `us-wx-key-policy-update` | 调用方凭据可在线更新标签/作用域/限速/有效期且立即生效：密钥、租户、锁定版本不可改；同值 changed=false 不写审计，变化写 key_updated；未知 workload/key 404、已退役 409 WORKLOAD_RETIRED、已吊销/已过期 409 KEY_NOT_ACTIVE，非法 body 400 INVALID_KEY_REQUEST；控制台行内编辑并展示提示 | 本文件 §2.17；`scripts/test-runtime-v18.mjs`；`test-wanxing-console.mjs`；`OpsView` 凭据行内编辑；生产实测见 change tasks |
| `us-wx-workload-bulk-lease-reclaim` | 按工作负载一次回收全部活跃租约（无分页上限）：逐个置 reclaimed+reclaimed_at/released_at 并立即释放并发/配额，每租约写 lease_reclaimed `[bulk]` 审计；无活跃 200 changed=false 不写审计；非法 body 400 INVALID_LEASE_RECLAIM、未知 workload 404；允许 retired/paused；控制台可填原因批量回收 | 本文件 §2.17/§3；`scripts/test-runtime-v18.mjs`；`test-wanxing-console.mjs`；`OpsView` 活跃租约批量回收；生产实测见 change tasks |
| `us-wx-invocation-csv-export` | 调用轨迹可按 outcome/tenant/时间窗导出 CSV（默认 1000、上限 5000 行）：固定 17 列、ISO-8601 时间、cost_usd 仅已定价且非 pending/rejected、UTF-8 BOM、RFC 4180 转义、公式注入防护、文件名与三计数响应头；非法过滤 400 INVALID_QUERY、未知 workload 404；控制台轨迹面板一键导出 | 本文件 §2.17；`scripts/test-runtime-v18.mjs`；`test-wanxing-console.mjs`；`OpsView` 导出轨迹 CSV；生产实测见 change tasks |
| `us-wx-caller-key-bulk-revoke` | 按工作负载批量吊销全部活跃调用方凭据，可选 `keep_key_id` 保留一个：逐 key 写 `revoked_at` 与 `key_revoked` `[bulk]` 审计；未知/跨负载 keep 404、失效 keep 409 KEY_NOT_ACTIVE、非法 body 400 INVALID_KEY_REQUEST、退役 409 WORKLOAD_RETIRED；无活跃 200 changed=false 不写审计；控制台凭据区可填保留 ID/原因批量吊销 | 本文件 §2.18；`scripts/test-runtime-v19.mjs`；`test-wanxing-console.mjs`；`OpsView` 凭据批量吊销；生产实测见 change tasks |
| `us-wx-lease-admin-extend` | 管理员可在线延长 active 租约：`ttl_ms` 1000..300000 必填，新到期时间 `max(当前, now+ttl_ms)` 不缩短；不变 changed=false 不写审计，变化写 `lease_extended`；非法 400 INVALID_LEASE_EXTEND、未知 404 LEASE_NOT_FOUND、非 active 409 LEASE_NOT_ACTIVE；控制台活跃租约行可填秒数延长 | 本文件 §2.18/§3；`scripts/test-runtime-v19.mjs`；`test-wanxing-console.mjs`；`OpsView` 租约在线延长；生产实测见 change tasks |
| `us-wx-invocation-caller-insights` | 调用轨迹列表/CSV 导出支持 caller（≤200）与 key_id（≤100）精确过滤，非法 400 INVALID_QUERY；新增 `GET /workloads/:id/invocations/stats?window_hours=1..168&tenant=` 返回 summary、by_caller（前 20，含主错码/last_call_at）与 by_error（前 20）；控制台轨迹面板展示聚合摘要 | 本文件 §2.18；`scripts/test-runtime-v19.mjs`；`test-wanxing-console.mjs`；`OpsView` 调用方聚合摘要；生产实测见 change tasks |
| `us-wx-caller-key-expiring` | 凭据到期预警：`GET /workloads/:id/keys/expiring?within_hours=1..720`（默认 168）只读列出 168h 内到期的有效凭据（无 secret，含 hours_remaining，按 expires_at 排序），非法 400 INVALID_QUERY、未知 404；online workload 触发 `caller_key_expiring` Webhook；控制台凭据区与 OpsView 展示到期摘要 | 本文件 §2.19；`scripts/test-runtime-v20.mjs`；`test-wanxing-console.mjs`；`OpsView` `workload-keys-expiring-*`；生产实测见 change tasks |
| `us-wx-lease-stale-detection` | 租约心跳停滞检测：`GET /leases/stale?threshold_secs=10..3600&workload_id=`（默认 90）只读返回 active 未到期但未心跳超过阈值的租约与 summary；`lease_stale` Webhook 对 online workload 90s 阈值告警；控制台代理同参转发；OpsView 活跃租约面板展示 `runtime-leases-stale` 摘要 | 本文件 §2.19/§3；`scripts/test-runtime-v20.mjs`；`test-wanxing-console.mjs`；`OpsView` `runtime-leases-stale`；生产实测见 change tasks |
| `us-wx-caller-error-rate-alert` | 调用方错误率告警：Webhook 新事件 `caller_error_rate`，online workload 最近 1h 内认证调用方（workload-key/platform）调用数 ≥5 且 `(failed+rejected)/total >= 0.5` 时告警，payload 含调用方/凭据、错误率与主错码；支持 workload_ids 过滤、维护窗口自动静默与 OpsView 事件勾选/静默下拉 | 本文件 §2.19；`scripts/test-runtime-v20.mjs`；`test-wanxing-console.mjs`；`OpsView` Webhook 事件表单；生产实测见 change tasks |
| `us-wx-alert-delivery-filter` | 告警投递列表支持 webhook_id/event/state/since/until 过滤：event 含 test，state 为派生状态并在截断 limit 前过滤，since/until 支持 epoch 毫秒或 ISO-8601，非法 400 INVALID_QUERY；返回 filters 与状态汇总；OpsView 提供事件/状态/Webhook 筛选与刷新 | 本文件 §2.20；`scripts/test-runtime-v21.mjs`；`test-wanxing-console.mjs`；`OpsView` `alert-delivery-filter-*`；生产实测见 change tasks |
| `us-wx-alert-delivery-stats` | 告警投递健康统计：`GET /alert-deliveries/stats?window_hours=1..720&webhook_id=`（默认 24，非法 400）返回 window/summary 含 delivery_rate、by_event 与 by_webhook 前 20（附 label）及截断前组数；控制台两条只读代理均可访问；OpsView 展示 24h 摘要 | 本文件 §2.20；`scripts/test-runtime-v21.mjs`；`test-wanxing-console.mjs`；`OpsView` `alert-delivery-stats-*`；生产实测见 change tasks |
| `us-wx-alert-delivery-csv-export` | 告警投递可按 webhook_id/event/state/时间窗导出 CSV（默认 1000、上限 5000）：固定 18 列、ISO-8601、UTF-8 BOM、RFC 4180 转义、公式注入防护、文件名与三计数响应头；非法过滤 400 INVALID_QUERY；控制台代理保留头与 BOM，OpsView 可导出 | 本文件 §2.20；`scripts/test-runtime-v21.mjs`；`test-wanxing-console.mjs`；`OpsView` `alert-delivery-export-*`；生产实测见 change tasks |
| `us-wx-tenant-runtime-overview` | `GET /tenants/:tenant/overview?window_hours=1..720` 汇总有效配额、租户预算、工作负载状态/健康计数、活跃租约与窗口调用摘要（accepted/availability），非法租户/窗口 400 INVALID_QUERY，未知租户零计数；控制台两条代理可访问，OpsView 租户运行总览面板可见 | 本文件 §2.21；`scripts/test-runtime-v22.mjs`；`test-wanxing-console.mjs`；`OpsView` `tenant-overview-*`；生产实测见 change tasks |
| `us-wx-tenant-audit-csv-export` | 租户审计可按 tenant/action/时间窗导出 CSV（默认 1000、上限 5000）：固定 6 列、ISO-8601 at、UTF-8 BOM、RFC 4180 转义、公式注入防护、文件名与三计数响应头；非法时间 400 INVALID_QUERY；控制台代理保留头与 BOM，OpsView 租户审计面板可导出 | 本文件 §2.21；`scripts/test-runtime-v22.mjs`；`test-wanxing-console.mjs`；`OpsView` `tenant-audit-export`；生产实测见 change tasks |
| `us-wx-settlement-csv-export` | 结算明细可导出 CSV（默认 1000、上限 5000）：固定 19 列（快照 cost_usd、实时 dispute_status、ISO-8601 时间）、UTF-8 BOM、RFC 4180 转义、公式注入防护、文件名与三计数响应头；未知 workload/settlement 404；控制台代理保留头与 BOM，OpsView 结算明细面板可导出 | 本文件 §2.21；`scripts/test-runtime-v22.mjs`；`test-wanxing-console.mjs`；`OpsView` `workload-settlement-export-*`；生产实测见 change tasks |
