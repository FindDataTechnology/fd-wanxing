# fleet-observability Specification

## ADDED Requirements

### Requirement: 沙箱必须一会话一隔离单元且工作区可暂停唤醒

万星 MUST 为每个被认领的沙箱租约分配独立的 pod 与独立的持久卷，pod MUST 以 `runtimeClassName`（默认 `gvisor`）运行且 MUST NOT 挂载 ServiceAccount token；`suspend` MUST 只删除 pod 而保留工作区卷，`resume` MUST 把同一个卷挂回新 pod 并递增 `wake_count`；`release` 默认删除工作区，`keep_workspace` 时保留。

#### Scenario: 暂停后唤醒仍能看到原工作区

- **GIVEN** 一个已 `claimed` 的沙箱租约，其 pod 内 `/data` 写入了文件
- **WHEN** 调用 suspend 再 resume
- **THEN** 新 pod 的 `/data` 仍挂载同一个 PVC，租约 `wake_count` 加一，事件流里出现 `sandbox.suspended` 与 `sandbox.resumed`

#### Scenario: 租户并发上限显式拒绝

- **GIVEN** 租户并发上限为 N，该租户已有 N 个活跃沙箱
- **WHEN** 该租户再次申请沙箱
- **THEN** 返回 HTTP 429 且错误码为 `sandbox_quota_exceeded`，其他租户不受影响

### Requirement: 热池认领优先于冷启动且池深受资源约束

`claim` MUST 先接管热池中已就绪的槽位（复用其 PVC，返回 `from_pool=true`），热池为空时才新建 pod；控制器 MUST 持续把热池补到模板声明的 `warm_size`，但总池深 MUST 受 `poolMaxTotal` 限制（磁盘是 cheap 集群的真实瓶颈）。

#### Scenario: 热池接管不新建 pod

- **GIVEN** 某模板热池中有一个 ready 槽位
- **WHEN** 认领该模板
- **THEN** 返回 `from_pool=true`、租约直接为 `claimed`、`pvc_name` 等于热池槽位的卷名，且不产生新的 pod 创建

### Requirement: 沙箱出网默认拒绝且每次判定可审计

沙箱出网 MUST 经过 egress 代理并以租约级凭证认证；未带凭证 MUST 407，租约不存在或已释放 MUST 403；不在模板 `egress_profile` 白名单内的目标 MUST 403；每次判定（allow/deny/error，含 host/port/bytes）MUST 落 `sandbox_egress_audit`。observer 不可达时代理 MUST fail-closed，MUST NOT 回退为放行。

#### Scenario: 白名单外被拒、白名单内放行并注入凭证

- **GIVEN** profile 只放行 `127.0.0.1:<port>` 且该条目声明注入 `Authorization` 头
- **WHEN** 带有效租约凭证经代理访问白名单内主机
- **THEN** 上游收到代理注入的 `Authorization`，沙箱自身请求头里没有该凭证；访问白名单外主机返回 403，两条判定都出现在审计里

### Requirement: 沙箱面关闭时必须显式缺能力

未启用沙箱面的 observer MUST 对 `/api/fleet/v1/sandboxes*` 返回 `503 SANDBOX_PLANE_DISABLED`，MUST NOT 返回空列表冒充"没有沙箱"；`/api/fleet/v1/sandboxes/health` MUST 无凭证可读并如实报告 `enabled`。

#### Scenario: 关闭时列表不是空数组

- **WHEN** 在 `WANXING_SANDBOX_ENABLED` 未开启的 observer 上请求沙箱列表
- **THEN** 返回 503 与错误码 `SANDBOX_PLANE_DISABLED`；未带服务凭证时返回 401
