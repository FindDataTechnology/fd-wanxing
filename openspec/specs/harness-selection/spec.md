# harness-selection Specification

## Purpose
万星多 harness 的部署语义：包声明自己能在哪些底座上跑，部署者只能在声明集合内选择，
运维可在集合外做实验探针，且每个部署都诚实显示它实际跑在哪个 harness、是否已被真实回合验证过。

## Requirements

### Requirement: A pack declares the harnesses it supports

pack 的 serving 契约 SHALL 可声明 `harnesses: string[]`。未声明时 SHALL 视为仅支持平台
默认 harness（dsh），行为与引入本能力前一致。部署的 harness override SHALL 仅在其落在
该 agent 的声明集合内时被接受。

#### Scenario: 声明集合内的选择被接受

- **WHEN** 一个声明了 `["dsh","acp-claude-code"]` 的 pack 以 `acp-claude-code` 部署某 agent
- **THEN** 部署被接受，descriptor 记录该 harness

#### Scenario: 未声明的 harness 被拒绝

- **WHEN** 部署为某 agent 选择了一个不在其声明集合内的 harness
- **THEN** 部署被拒绝并指名该 harness 未被该 agent 声明，不产生半成品部署

#### Scenario: 未声明的旧包行为不变

- **WHEN** 一个没有 `harnesses` 声明的 pack 按今天的方式部署
- **THEN** 它运行在默认 harness，行为与引入本能力前一致

### Requirement: The deployed harness is observable

部署详情与舰队卡 SHALL 以次级信息显示每个部署实际运行的 harness，MUST NOT 混入
agent 健康状态的主徽标词汇。

#### Scenario: 舰队卡标出 harness

- **WHEN** 部署者查看舰队卡
- **THEN** 卡片显示该部署的 harness，主状态徽标仍是七事实之一

### Requirement: A non-default harness is marked unverified until a real turn succeeds

非默认 harness 的部署 SHALL 在首个成功回合之前显示「尚未验证」。判定 SHALL 使用平台
用量台账里该部署在部署时间之后的成功回合；不得引入独立计数器或由前端猜测。首个成功
回合后 SHALL 转为正常显示。

#### Scenario: 上线后未验证

- **WHEN** 一个 agent 刚以非默认 harness 部署且尚无成功回合
- **THEN** 它显示「尚未验证」，而不是「在役」

#### Scenario: 首个成功回合解除标记

- **WHEN** 该部署完成一笔成功回合
- **THEN** 未验证标记消失，状态按正常事实表呈现

### Requirement: Ops may probe harnesses outside the declaration, visibly marked

运维凭据 SHALL 可在声明集合之外为某 agent 选择任一 runner 已托管的 harness，用于可移植性
探针。此类部署 SHALL 在控制台明确标记为实验/未验证；部署者面 MUST NOT 出现该越界入口。
未知或目标 runner 未托管的 harness SHALL 被结构化拒绝并指名原因。

#### Scenario: ops 越界探针

- **WHEN** 运维用一个未声明的 harness 部署某 agent
- **THEN** 部署被接受并标记实验/未验证，部署者面不出现该入口

#### Scenario: 未托管 harness 被拒绝

- **WHEN** 选择的 harness 不被目标 runner 托管
- **THEN** 部署被拒绝并列出该 runner 实际托管的 harness
