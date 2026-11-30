# wanxing-harness-portability Specification

## Purpose
让萬星的运行底座可替换：一个部署能指定 dsh 之外的 harness 运行，而门面、A2A、计费与
观测契约保持不随 harness 变化。该能力先由单 harness 探针取证，再据信号扩展。

## Requirements

### Requirement: A deployment may target a harness other than dsh

系统的部署面 SHALL 允许一次部署声明运行 harness（缺省 dsh）。声明为第二个 harness 时，
该部署 SHALL 由该 harness 的 runner 承载，且既有的 agent slug、可见性、节奏、预算、
允许清单与暂停语义 SHALL 不变。

#### Scenario: 第二个 harness 的部署进入舰队

- **WHEN** 部署者以一个已接入的第二 harness 部署一个 agent
- **THEN** 该部署出现在其舰队中，状态按既有七事实表呈现，且未声明 harness 的存量部署行为逐字节不变

#### Scenario: 未接入的 harness 被明确拒绝

- **WHEN** 部署声明了一个平台未接入的 harness
- **THEN** 部署被拒绝并指名该 harness 未接入，不产生半成品部署

### Requirement: The facade contract is harness-agnostic

经门面发起的 A2A、对话与嵌入回合 SHALL 对任意已接入 harness 的部署保持相同的准入、
幂等、错误码、分钟计费与收益分成语义；账本 SHALL NOT 因 harness 不同而出现第二套结算路径。

#### Scenario: 一次被叫回合在第二 harness 上照常结算

- **WHEN** 外部调用者对一个第二 harness 的部署发起 `message/send`
- **THEN** 准入、幂等、错误码与按分钟结算与 dsh 部署一致，账本记同一形状的用量行

#### Scenario: 失败回合的计费口径不变

- **WHEN** 第二 harness 的回合以平台侧错误或零可计费分钟结束
- **THEN** 该回合不计费但仍记账，与 dsh 部署的失败口径相同

### Requirement: Harness identity is observable per deployment and in the fleet board

每个部署 SHALL 携带其运行 harness 标识，部署者控制台与机群观测面 SHALL 能按 harness
区分在役单元与用量；该标识 SHALL NOT 混入 agent 健康状态的主徽标词汇。

#### Scenario: 舰队卡标出 harness

- **WHEN** 部署者查看舰队卡
- **THEN** 卡片以次级信息呈现该部署的 harness，主状态徽标仍是七事实之一

#### Scenario: 观测面按 harness 切分

- **WHEN** 机群板或 rollup 被查询
- **THEN** 能按 harness 分出在役与回合用量，且缺该字段的存量数据以「未知」诚实呈现而非归零
