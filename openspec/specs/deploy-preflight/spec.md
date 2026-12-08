# deploy-preflight Specification

## Purpose
部署前的 harness / 模型 / 凭据车道一致性校验：把“部署成功但第一次回合 403”挡在部署记录产生之前；只对非默认 harness 生效，可关闭，有界，留证据。

## Requirements

### Requirement: 非默认 harness 的部署必须先过预检

对声明了非默认 harness 的部署，facade SHALL 在向 facet 发起部署调用之前执行预检；预检失败时 SHALL 返回结构化错误，且 MUST NOT 产生部署记录、MUST NOT 铸键、MUST NOT 留下半成品部署。

harness 缺省或为 `dsh` 时，预检 SHALL 整体跳过，调用序列与引入本能力前逐字节一致。

#### Scenario: 错误车道被挡在部署之前

- **WHEN** 一个 descriptor 声明 `acp-claude-code`，而它将使用的凭据组不允许 `/v1/messages`
- **THEN** 部署请求在预检阶段被拒，返回 `PREFLIGHT_LANE_MISMATCH`，且没有任何部署记录产生

#### Scenario: 默认 harness 不受影响

- **WHEN** 一个 descriptor 未声明 harness（默认 dsh）
- **THEN** 预检不执行、不新增任何上游调用，部署行为与今天一致

### Requirement: 预检覆盖声明、模型与车道三项

预检 SHALL 至少校验：

1. 声明的 harness 在 pack 的 `serving.harnesses` 集合内；
2. 该 agent 的模型可被该 harness 的 provider 路由解析；
3. 凭据车道允许该 harness 的协议车道（ACP 需要 `/v1/messages`；dsh 走 chat/completions）。

任一项不通过 SHALL 拒绝部署，并给出对应错误码：
`PREFLIGHT_HARNESS_NOT_DECLARED`、`PREFLIGHT_MODEL_UNRESOLVED`、`PREFLIGHT_LANE_MISMATCH`。
车道既无元数据、又无法做探针时 SHALL 拒绝并给 `PREFLIGHT_LANE_UNVERIFIABLE`，MUST NOT 猜测放行。

#### Scenario: 未声明的 harness 被拒

- **WHEN** descriptor 选择了一个不在 pack `serving.harnesses` 内的 harness
- **THEN** 返回 `PREFLIGHT_HARNESS_NOT_DECLARED`，部署不发生

#### Scenario: 车道不可验证时 fail closed

- **WHEN** 组元数据不可读，且没有可用于探针的服务键
- **THEN** 返回 `PREFLIGHT_LANE_UNVERIFIABLE`，部署不发生

### Requirement: 预检有界且显式失败

预检 SHALL 有总超时上限（默认 10s，env 可调），MUST NOT 无限等待；超时或连接失败 SHALL 返回
`PREFLIGHT_UPSTREAM_UNREACHABLE`，部署被拒。预检 MUST NOT 重试或退避。

#### Scenario: 上游挂起不拖住部署

- **WHEN** sub2api 或 provider 目录在预检期间不响应
- **THEN** 在超时窗口内返回 `PREFLIGHT_UPSTREAM_UNREACHABLE`，请求不挂起

### Requirement: 预检可关闭且关闭即回到旧行为

`WANXING_DEPLOY_PREFLIGHT=0` SHALL 关闭预检；关闭时 MUST NOT 新增任何上游调用，部署行为与引入本能力前一致。

#### Scenario: 关闭后零新增调用

- **WHEN** 预检关闭，部署一个非默认 harness 的 descriptor
- **THEN** 调用序列与关闭前一致，不产生预检读取或探针

### Requirement: 预检结论留证据且不含密钥

通过时，部署响应 SHALL 带 `preflight` 结论（`verdict`、`harness`、`lane`、逐项 `checks`、`latency_ms`），
并以 `deploy_preflight` 事件进入观测面；响应与事件 MUST NOT 包含密钥、组密钥或 token。

#### Scenario: 通过也有证据

- **WHEN** 预检通过并完成部署
- **THEN** 部署响应与观测事件都能读到同一份预检结论，且不含任何密钥形状
