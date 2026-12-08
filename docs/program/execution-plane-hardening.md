# 执行面加固 Program（2026-12-08）

> 定位：**不是从零设计**。现有 agent-runner 已有 ACP 适配、驻留热温区、容量排队、单 child 内存硬顶、回合失败分类、账本对账、事件主干。本文只做缺口审计、契约冻结与切片排序；每个切片的细节进各自仓的 openspec change。
>
> 边界：执行面实现落在 `paas/agent-runner`（借用契约，ADR-0005），本仓只定义产品侧需求、契约与验收，不直接改 runner 代码。

## 一、现状审计（已建成，禁止重做）

| 能力 | 落点 / 证据 | 状态 |
|---|---|---|
| ACP 第二 harness | `paas/agent-runner/harness/acp.js`；`docs/acceptance-harness-acp-2026-11-30.md` | 端到端跑通（含带技能 pack，200/23.7s） |
| harness 适配器契约 | `paas/openspec/specs/harness-adapter`；`harness/adapter.js` | 已定案：agent 级契约，密度技巧明确排除在接口外 |
| 驻留与热温区 | `paas/openspec/specs/agent-residency`；`manager.js` 热温区预算 | 空闲不按定时器回收；内存预算把最闲的降为 warm |
| 容量与排队 | `manager.js` `maxChildren`（默认 4）；到容量先降最闲、全忙则排队 | 已实现，不拒绝、不驱逐忙 child |
| 同 pack 共宿 pod | `agent-runner` pod mode（默认关）；`openspec/specs/agent-runner` 共宿条款 | 仅同 pack，跨 pack/owner 永不共宿 |
| 单 child 内存硬顶 | `paas/openspec/specs/child-memory-guard` | 只处置该 child，不连坐 |
| 回合失败分类闭集 | `paas/openspec/specs/turn-failure-classification` | 冷启动/进程退出/模型/账单门/预算杀/取消可分 |
| 账本↔事件对账 | `fd-wanxing/openspec/specs/turn-reconciliation` | 已按 idem_key 派生键对账 |
| 事件主干与 rollup | `fd-wanxing/openspec/specs/fleet-observability` | 摄取幂等、保留窗、hour×agent 唯一查询面 |
| harness 作为用量维度 | `fd-wanxing/openspec/specs/harness-usage-dimension` | 实际 harness 进回合事件与 rollup |
| 出向超时与结构化降级 | `fd-wanxing/openspec/specs/wanxing-resilience` | registry/sub2api/packs 各自限时 |
| 记忆采集 | `agent-runner/memory-capture.js`；cell memory + 可见页 | 已有捕获与展示，不是空白 |

**结论：健壮的底子已经存在。缺的不是“再造一套”，而是密度、租约、配置面、记忆统一、容量观测这五块。**

## 二、真正的缺口

### G1 密度天花板

- 当前形态：一个部署角色 = 一个 child（solo），或同 pack 成员共宿一个 pod；`maxChildren` 默认 **4**（每 runner）。
- 跨 pack / 跨 owner 共宿被规格明令禁止（安全边界，不能破）。
- 后果：部署角色数上升时进程数线性增长，单 runner 4 的上限使“多角色”只能靠多 runner 摊，而放置调度尚未做。
- 这不是 ACP 的问题：`harness-adapter` 明确把“多 agent 共宿”排除在适配器接口外，密度归运行时层。

### G2 没有租约与公平

- 现状是两层各管一段：facade 有 per-caller/per-slug 的 slot（`core.releaseSlot`），runner 有全局 FIFO 队列与本地容量。
- 缺一个跨层显式的 **lease**：没有 `lease_id`、没有每 tenant 配额/预留、没有加权队列、没有租约心跳与回收。
- 后果：单 tenant 可以用满队列把别人饿死；故障后无法从事件流重建“谁占着哪个执行槽”。

### G3 配置面只开了模型一个口

- ACP 适配器只映射了 `model`（`harness/acp.js` 的 `session/set_config_option {configId:"model"}`）。
- 没有 `configOptions` 声明面（推理档、模式、其他会话旋钮），没有部署前“凭据车道 + 模型”最小探针。
- 已知教训：key group 不允许 `/v1/messages` 时，链路全通但回合 403（2026-11-30 验收报告）。自动铸键已按 harness 选组，但**部署前预检**仍缺。

### G4 记忆有两半，没接起来

- 有 cell memory、memory-capture、可见页；但写入纪律与 namespace 规则未成文。
- 没有跨 harness 的 MCP 记忆面：dsh 与 ACP 各自的记忆不能共享；跨 harness 迁移只能靠 handoff 摘要。
- `session/load` 不可跨 harness（协议事实），不能当迁移手段。

### G5 容量观测不够预测

- 板上有 wake p50/p95、驻留水位、退温驱逐、budget kill；rollup 有 turns/errors/minutes/usd。
- 缺 per-lease 的延迟分解（排队/冷启/首 token/工具/收尾）、队列深度、拒绝数、冷启占比；容量公式无法用实测校准。

## 三、冻结契约（改一次疼一次）

**C1 执行单元三层解耦**：`role`（逻辑角色）→ `pod/进程`（物理承载）→ `session`（上下文）。任何一层的变化不得隐式改变另外两层。

**C2 租约字段**（一次定死）：

```
lease_id, task_id, tenant, role, runner_id, slot,
harness, credential_lane, state, created_at, heartbeat_at,
expires_at, attempt, parent_lease_id?
```

状态闭集：`queued → leased → serving → drained → released`；异常出口只有 `failed / expired / cancelled`。租约表必须可从事件流幂等重建。

**C3 事件字段**：每个回合事件带 `lease_id / task_id / role / harness / model / credential_lane / stop_reason / error_kind / usage / latency{queue,spawn,first_token,tools,settle}`。字段一次定死，只许附加不许改语义。

**C4 配置三层**：L0 descriptor（harness/模型/预算/凭据/技能白名单，硬边界，prompt 不可越）；L1 会话级 `configOptions`（只允许 agent 声明的项与值域）；L2 prompt/`_meta`（临时约束）。业务配置留在 L0，不塞进 `configOptions`。

**C5 记忆三层**：会话内（agent 自己的 session）→ 任务间（平台生成 handoff 摘要）→ 长期（MCP memory，namespace=`tenant/project/agent`）。长期只走 MCP，写入只收“跨任务仍成立”的事实。

**C6 升级唯一通道**：沿用 drain-and-respawn，不新增第二条重启路径（ADR-0010 纪律）。

## 四、切片

| # | 切片 | 仓 | 依赖 | 退出判据 |
|---|---|---|---|---|
| S0 | 契约冻结：C1–C6 写成 openspec delta（pointer 到本文） | fd-wanxing + paas | — | 两份 delta 通过 `openspec validate --strict` |
| S1 | 密度阶梯：pod 扩到“同 tenant 多 pack 可选共宿”，安全门=同 owner+同 billing key+同 credential lane；默认关 | paas/agent-runner | sh4/acp 合入 | 20 角色共宿 1 进程，隔离/权限/计费不串；跨 tenant 共宿被拒；默认关逐字节兼容 |
| S2 | 租约与公平：lease 表 + 每 tenant 配额 + 加权队列 + 心跳回收；事件带 `lease_id` | paas/agent-runner + facade | S1（同文件域，必须串行） | 3 tenant 压测单 tenant 不超配额；kill -9 后 30s 内租约回收；泄漏=0 |
| S3 | 配置面：L0 schema 校验 + 部署前最小探针（凭据车道 + 模型）；ACP `configOptions` 先开 model/reasoning/mode | wanxing facade + paas | 无（独立文件域） | 错误车道在部署阶段被拒，403 不进运行时；非法 configId/value 被拒 |
| S4 | 记忆统一：MCP 记忆服务 + 写入纪律 + handoff 生成器 | 新服务 + 契约 | S2（事件带 lease/task 才能挂 handoff） | dsh 与 ACP 读写同 namespace 召回一致；跨 tenant 不可见 |
| S5 | 容量观测：延迟分解、队列深度、冷启占比、拒绝数；容量公式实测校准 | fd-wanxing/observer | S2 | 容量公式实测 ±20%；冷启占比 <10% |

## 五、并行与冲突纪律

- `sh4/acp` 在途（分支 `sh4/acp`，改 `agent-runner`），**先合入**；S1/S2 都动 `manager.js`，必须在其合入后开独立 worktree，单写者。
- S3 在 facade / 部署侧，文件域独立，可与 S1 并行。
- S4 是新服务 + 契约，不碰 `manager.js` 热路径，可与 S2 后半并行。
- 每个切片一个 openspec change；同一时刻只有一个会话出片（工作区规则）。

## 六、验收口径

- 每个切片都必须有**故障注入**：杀进程、断 MCP、限流、超时，各自走对降级路径且事件可查。
- 定时读者，不是一次性手测：租约泄漏数、僵尸数、队列深度、冷启占比进小时 rollup。
- 默认关 / 默认不变的切片，必须给出“逐字节兼容”的证据（同一 pack 同输入前后对照）。

## 七、风险与回滚

| 风险 | 处置 |
|---|---|
| 共宿破坏隔离（最大风险） | 安全门 + 默认关 + 金丝雀 + 逐字节兼容；任一成员越权即整组拒绝 |
| `manager.js` 与 sh4/acp 双写 | 排期：先合 sh4/acp，再开 S1/S2 独立 worktree |
| 租约表成单点 | 无状态 + 幂等 + 可从事件流重建；表只是索引不是真源 |
| 配置面膨胀 | 只允许 agent 声明的 `configOptions`；业务配置留 L0 |
| 记忆污染 | namespace 强制隔离 + 写入门槛 + 可遗忘（已有可见页） |

## 八、Change 索引（实现入口）

契约已冻结，实现按 change 逐条落；每条只在声明的文件域内改，跨域先对齐再动。

| Change | 仓 | 状态 | 范围 |
|---|---|---|---|
| `execution-lease` | `paas`（分支 `feat/execution-lease`，工作树 `.worktrees/exec-plane`） | 租约核与 10 单测已提交；接线未做 | `agent-runner/`：租约字段/状态机/配额公平队列；2.x 接线默认关 |
| `deploy-credential-preflight` | `fd-wanxing` | 已立、strict 通过，未实现 | `services/wanxing-facade/`：部署前 harness/模型/车道预检 |
| `fleet-capacity-readers` | `fd-wanxing` | 已立、strict 通过，未实现 | `services/fleet-observer/` + `scripts/`：租约字段落库、容量指标与报告读者 |
| `agent-density-ladder` | `paas`（同 A 工作树） | 已立、strict 通过，未实现 | `agent-runner/manager.js`、`compose.js`、`fleet.js`：同 tenant 跨 pack 可选共宿，默认关 |
| `agent-config-options` | `paas`（同 A 工作树） | 已立、strict 通过，未实现 | `agent-runner/harness/acp.js`：读取并设置 `model/reasoning/mode`，L0 不可改 |
| `agent-memory-mount` | `paas`（同 A 工作树） | 已立、strict 通过，未实现 | `agent-runner/compose-acp.js`、`harness/acp.js`：挂载永忆 MCP，namespace=`d/<packId>` |

并行纪律：A 的接线等 `sh4/acp` 合入后再动 `manager.js`；B 与 C 文件域不相交，可并行；`agent-density-ladder` 与 A 都改 `manager.js`，必须串行；`agent-config-options` 只碰 `harness/acp.js`，可在 A 接线前做；`agent-memory-mount` 依赖部署引用形状，先定引用再动 `compose-acp.js`。出片串行。
