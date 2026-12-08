# Design

## Context

- 部署入口：`services/wanxing-facade/selfservice.js` 的 `deployPackCore(who, packId, body, opts)`，在把 `agents / models / budgets / rhythms / harnesses` 转发给 facet 的 packs 面之前做成员与形状校验。
- 已存在的事实：自动铸键已经按**实际 harness** 选组（`SUB2API_MINT_GROUP_ID_ACP` 等），2026-11-30 的 403 就是“组存在但不允许 `/v1/messages`”。组元数据在 sub2api，不在 facade。
- 已存在的事实面：非默认 harness 的部署在首个成功回合前显示“未验证”（`harness-selection` D4），但那发生在部署之后。
- 本 change 只加一道**部署前门**，不改 facet 契约、不改 registry、不改 runner。

## Decisions

### D1 门放在 facet 调用之前，部署记录产生之前

预检在 `deployPackCore` 内、`facetCall(identity, …deploy…)` 之前执行；失败直接返回结构化错误，不写 bookkeeping、不铸键、不产生半成品部署。检查只读上游，不做任何写操作。

### D2 只对非默认 harness 生效，dsh 路径零改动

`harness` 缺省或为 `dsh` 时，预检整体跳过，调用序列与今天逐字节一致。只有声明了 pack `serving.harnesses` 中的非默认 harness（当前为 `acp-claude-code`）才走预检。这样存量部署与默认路径不受影响。

### D3 三项检查，缺一即拒

1. **声明一致**：harness 必须在 pack 的 `serving.harnesses` 集合内；不在集合内 → `PREFLIGHT_HARNESS_NOT_DECLARED`。
2. **模型可解析**：`models[agent]` 能被该 harness 的 provider 路由解析（provider 目录/registry 读面）；解析不到 → `PREFLIGHT_MODEL_UNRESOLVED`。
3. **车道可说话**：该 harness 的协议车道必须被凭据组允许——ACP 需要 `/v1/messages`，dsh 走 chat/completions。优先读组元数据；元数据不可读时，用该组下的一把服务键做一次最小 dispatch 探针（单次、有界）。两者都不可得 → `PREFLIGHT_LANE_UNVERIFIABLE`（fail closed，不猜）。

### D4 有界：总预算 10s，单次，不重试

预检整体 `AbortController` 超时 10s（env 可调）。超时或连接失败 → `PREFLIGHT_UPSTREAM_UNREACHABLE`，部署被拒；绝不无限等待。预检不重试、不做退避——部署请求本身可以重试。

### D5 错误码与响应

沿用 facade 的结构化 400 风格：

| 码 | 触发 |
|---|---|
| `PREFLIGHT_HARNESS_NOT_DECLARED` | harness 不在声明集合 |
| `PREFLIGHT_MODEL_UNRESOLVED` | 模型解析不到 |
| `PREFLIGHT_LANE_MISMATCH` | 组明确不允许该协议车道 |
| `PREFLIGHT_LANE_UNVERIFIABLE` | 元数据与探针都不可得 |
| `PREFLIGHT_UPSTREAM_UNREACHABLE` | 超时/连接失败 |

响应体带 `preflight: {verdict, harness, lane, checks: [{name, ok, detail}], latency_ms}`；**不出现密钥、组密钥、token**。

### D6 关闭开关

`WANXING_DEPLOY_PREFLIGHT=0` 关闭预检；未设或 `1` 时对非默认 harness 开启。关闭时不得新增任何上游调用，部署行为与今天一致。

### D7 证据进部署事实

通过时，预检结论随部署响应返回，并以 `deploy_preflight` 事件（kind 追加或 payload 附加）进入观测面，便于回答“这个部署当时验过什么”。拒绝时不产生部署事件，只返回错误。

## Risks / Trade-offs

- [预检误拒合法部署] → 只对非默认 harness 生效；错误码区分“明确不允许”与“不可验证”；提供关闭开关。
- [上游不可达导致部署不可用] → 这是有意的 fail-closed；部署请求可重试，且错误码明确指向上游。
- [组元数据形状变化] → 读面与探针二选一，任一可得即可判定；两者都不可得才拒。
- [把密钥写进日志] → D5 明确禁止；测试断言响应与事件里没有密钥形状。

## Migration Plan

1. 落预检模块与单测（不接线）。
2. 接进 `deployPackCore`，默认只对非默认 harness 生效；dsh 路径回归对照。
3. 用真实 ACP descriptor 做一次“错误车道被拒 / 合法车道通过”的验收。
回滚：`WANXING_DEPLOY_PREFLIGHT=0` 即回到今天；代码可整段删除，无数据迁移。

## Open Questions

- 组元数据读不到时是否允许“仅元数据、无探针”放行？本设计选择 fail closed；若运营面证明元数据长期不可读，再单独开 change 放宽。
- 探针使用哪把服务键由实现决定，但不得使用调用者键、不得铸新键。
