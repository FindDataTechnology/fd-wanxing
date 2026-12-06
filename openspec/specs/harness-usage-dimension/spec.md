# harness-usage-dimension Specification

## Purpose
把 harness 做成用量事实与聚合读面的一等维度：从回合事件携带实际 harness、到用量行保存它、到 rollup 可按它聚合、到读面能回答"每个 harness 上跑得怎么样"，并让"声明 harness ≠ 实际 harness"成为可判定的状态。

## Requirements

### Requirement: 回合事件携带实际 harness

每个回合结束事件（成功与失败两支）SHALL 携带本回合**实际**驱动它的 harness 名。该值 MUST 来自运行时的适配器/注册表判定，MUST NOT 来自部署声明的回填。无法判定时 SHALL 明确为 `unknown`，MUST NOT 留空或与"未部署"混淆。

用量事实行 SHALL 保存该 harpness 值；上游载荷缺省时记为 `unknown`，MUST NOT 恒写为空/null 再在后端补猜。

#### Scenario: 两支事件都带 harness

- **WHEN** 一个回合成功结束、另一个回合失败结束
- **THEN** 两条 `turn_ended` 事件都带同一 agent 的实际 harness 名

#### Scenario: 上游缺失不冒充

- **WHEN** 事件载荷没有 harness 字段（旧 runner）
- **THEN** 用量行记为 `unknown`，读面与"该 harness 无回合"可分

### Requirement: rollup 可按 harness 聚合

日聚合 SHALL 把 harness 作为分组维度之一，使"某 harness 在某日的回合数/用量/成功数"可查询。历史行（无 harness）SHALL 归入 `unknown` 桶，MUST NOT 触发历史重算。幂等重算语义 MUST 保持不变。

#### Scenario: 同 agent 跨 harness 不合并

- **WHEN** 同一 agent 先在一支 harness、后在另一支 harness 上跑
- **THEN** 日聚合出现两行而非一行合并值

#### Scenario: 历史行归 unknown

- **WHEN** 聚合覆盖到引入该维度之前的日期
- **THEN** 那些日期以 `unknown` 桶呈现，数值与未引入维度前一致

### Requirement: 声明 harness 与实际 harness 不一致必须可见

部署的读面 SHALL 同时呈现"声明的 harness"与"最近成功回合的实际 harness"。两者不一致时 MUST 标为"实际非声明"（降级/越界），MUST NOT 显示为一个没有任何提示的正常态。

#### Scenario: 声明 A 实际 B

- **WHEN** 某 agent 声明跑在 A，其最近成功回合记录的 harness 是 B
- **THEN** 读面标"实际 B（非声明）"，而不是仅显示"在役/已验证"

#### Scenario: 一致即正常

- **WHEN** 声明的与最近成功回合的实际 harness 相同
- **THEN** 读面按正常态显示，并给出该实际 harness

### Requirement: 本地采集覆盖显式化

本地用量采集器 SHALL 对每个可执行 harness 要么有解析器，要么在一处清单中显式声明 `unsupported` 并给理由。MUST NOT 以"没有解析器"等同于"该 harness 没有本地用量"。

#### Scenario: 未支持的 harness 有清单

- **WHEN** 某可执行 harness 没有本地解析器
- **THEN** 它出现在清单的 `unsupported` 集里，读者知道"这里采不到"而不是"没有数据"
