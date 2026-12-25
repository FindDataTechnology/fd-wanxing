# managed-infra-plane Specification

## Purpose
萬星对「其他 AI 原生基础设施的线上运行」的契约纳管面 v0：登记（声明/重指向）、只读契约探测（health / capacity / usage）、诚实状态词；产权与实现始终留在原主（ADR-0005）。

## Requirements

### Requirement: 被管对象注册面（服务凭据门禁 + 声明校验）

观测面 SHALL 提供 `POST /api/fleet/v1/managed-infra` 登记被管对象，要求 fleet service credential（匿名 401）。声明 MUST 含合法 `id`（`^[a-z0-9][a-z0-9._-]{1,63}$`）、`kind`（`runner-fleet|model-gateway|registry|memory|shared-workspace|sandbox|crawl-data|other`）、`display_name`、`owner` 与 `endpoints.health`（http(s) URL，禁内嵌凭据）；`capacity` / `usage` 端点可选，未知端点键 MUST 拒绝。无效声明 MUST 返回 400 与 `details` 且不产生半注册。同一 `id` 再次声明 SHALL 重指向（200，保留 `registered_at`、刷新 `updated_at`）；首次 201。

#### Scenario: 声明不完整被拒且不落库

- **WHEN** 提交缺 `endpoints.health` 或 `kind` 非法的声明
- **THEN** 响应 400，`details` 指出缺/错的字段；随后查列表对象数仍为 0

#### Scenario: 同一 id 重指向

- **WHEN** 对已存在的 `id` 用新端点再次 POST
- **THEN** 响应 200 且对象 id 不变、`registered_at` 不变；之后探测只调新端点，旧端点不再被调用

### Requirement: 只读契约探测端点

观测面 SHALL 提供 `POST /api/fleet/v1/managed-infra/:id/probe`、`GET /api/fleet/v1/managed-infra/:id`（`?refresh=1` 现场探测）与 `GET /api/fleet/v1/managed-infra` 快照（含 summary；`?refresh=1` 探测全部）；未知 `id` MUST 返回 404。探测 MUST 只发 GET，逐端点记读数 `{state: ok|unreachable|no_data, reason?, data?}`。

#### Scenario: 探测只发 GET 且未知 id 404

- **WHEN** 对已注册对象执行 probe，并对未知 id 调 probe / 单对象读
- **THEN** 对象侧只收到 GET 请求；未知 id 返回 404

### Requirement: 探测状态诚实

对象级状态 MUST 为 `healthy | unhealthy | unreachable | unknown | no_data` 之一。health 2xx JSON `{ok:true}` → `healthy`；`{ok:false}` → `unhealthy`；请求失败/超时/非 2xx/非 JSON → `unreachable`（`status_reason` 以 `health: ` 开头带原因）；无布尔 `ok` → `unknown`；未探测 → `no_data`（`not_probed_yet`）；未声明端点读数 → `no_data`（`endpoint_not_declared`）。无读数 MUST NOT 当健康；探测失败 MUST NOT 删除对象。

#### Scenario: 未探测是 no_data 而非健康

- **WHEN** 刚注册一个对象后立即读列表（无 `refresh`）
- **THEN** 该对象 `status = no_data`、`status_reason = not_probed_yet`，`summary.healthy = 0`，且未向对象发请求

#### Scenario: 探测产出健康/容量/用量读数

- **WHEN** 对象 health 返回 `{ok:true}`、capacity/usage 返回 JSON 后执行 probe
- **THEN** 对象 `status = healthy`，三个读数 `state = ok` 且 `data` 与端点返回一致，`probed_at` 被记录

#### Scenario: 不可达与异常健康不伪装成健康

- **WHEN** 对象端点关闭、返回 500、返回非 JSON、返回 `{ok:false}` 或缺布尔 `ok`
- **THEN** 状态分别为 `unreachable`（带 `health: …` 原因）、`unreachable`、`unreachable`、`unhealthy`（带 reason）、`unknown`；`summary.healthy` 为 0

### Requirement: 不夺产权与读数持久化

被管对象视图 SHALL 携带 `ownership: "owner-kept"` 与 `reads_only: true`，`owner` MUST 与声明一致；萬星 MUST NOT 向对象写入或改写归属/实现。注册声明与最近一次探测读数 SHALL 持久化在观测面存储（`managed_infra_objects` / `managed_infra_readings`；SQLite 与 PG 同构），MUST NOT 随原始事件 14 天保留清理消失；观测面重启后二者仍可读。

#### Scenario: 只读与归属不变

- **WHEN** 注册并探测一个声明 `owner` 的对象
- **THEN** 对象收到的所有请求都是 GET，返回视图的 `owner` 不变且 `ownership = owner-kept`、`reads_only = true`

#### Scenario: 重启后注册与最后一次读数仍在

- **WHEN** 写入注册并 probe 后关闭观测面，再以同一 data root 启动
- **THEN** 列表仍含该对象，`status` 与 `readings` 保持最后一次探测结果
