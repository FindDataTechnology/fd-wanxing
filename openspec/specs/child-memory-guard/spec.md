# child-memory-guard Specification

## Purpose
单 child 内存硬顶：检测超限、只处置该 child、并留下可核的事件事实，避免一个失控
agent 拖垮整台 runner 上的其他 agent。

## Requirements

### Requirement: A per-child memory hard limit is enforced on the residency tick

runner SHALL 在每个常驻采样周期检查每个驻留 child 的 RSS，并与配置的硬顶
`AGENT_RUNNER_CHILD_MEM_LIMIT_MB`（默认 1024，0=关闭）比较。超过硬顶且该 child
空闲（无在跑回合）时，runner SHALL 停掉该 child（退温区、下次触达热起）并记录
处置事实；MUST NOT 因单个 child 超限而停止、重启或降级其他 child。

#### Scenario: 空闲 child 超限被单独停掉

- **WHEN** 一个空闲 child 的 RSS 超过硬顶
- **THEN** 只有该 child 被停止并标记为 reaped(mem-limit)，其 agent 下次触达时热起，其他 agent 不受影响

#### Scenario: 在跑的回合不被中途杀掉

- **WHEN** 一个 RSS 超限的 child 有回合在跑
- **THEN** runner 记录超限事实并标记该 child 待停，但不在回合进行中停止它

#### Scenario: 关闭护栏

- **WHEN** 硬顶配置为 0
- **THEN** runner 不做任何超限处置，行为与未引入本能力一致

### Requirement: The over-limit fact is observable

每次处置与每次检测到「超限但在跑」SHALL 上报 `child_mem_exceeded` 事件，携带 agent
与 RSS；处置 SHALL 另外上报 `reaped`(reason=mem-limit)。事件 kind SHALL 在发送方
上线前已在 observer 登记。

#### Scenario: 事件可被观测

- **WHEN** 护栏处置或标记了一个超限 child
- **THEN** observer 收到 `child_mem_exceeded`（处置时另有 `reaped`），可按 agent 查询
