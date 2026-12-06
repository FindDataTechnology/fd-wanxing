# fleet-observability Delta

## ADDED Requirements

### Requirement: 回合用量按实际模型分账

`turn_ended` 双写的用量行 SHALL 取 `payload.model` 作为 `model`（runner 不带该
字段时落 `""` 桶，保持旧数据桶语义）。同一 agent 在不同模型下的回合 SHALL 在
`grouped(by="model")` 分属不同桶，不合并。

#### Scenario: payload 带 model 写入用量行

- **WHEN** `turn_ended` 事件的 `payload.model` 为非空字符串
- **THEN** `/ingest` 双写的 `usage_rows.model` 等于该字符串，`by="model"` 读面出现该桶

#### Scenario: payload 无 model 落空桶

- **WHEN** `turn_ended` 事件不带 `model` 字段（旧 runner）
- **THEN** `usage_rows.model` 为 `""`，与升级前数据同一桶

#### Scenario: 同 agent 双模型分账

- **WHEN** 同一 agent 有两个 `turn_ended` 事件，`model` 分别为 A、B
- **THEN** `grouped(0, "model")` 出现两条 `source=fleet` 行，model 分别为 A、B