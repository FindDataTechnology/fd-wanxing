# turn-reconciliation Specification

## Purpose
让一次被计费的回合在账本与观测两份记录间可解析、可逐值核对，并由一条定时机检断言持续
自证；同时诚实地把上游（sub2api）逐回合精确关联记为已知的借用边界缺口。

## Requirements

### Requirement: A settled turn resolves to its observation event

系统 SHALL 由账本行的 `idem_key` 派生确定性相关性键（`sha256(idem_key)` 前 16 位十六进制），
并在观测面的 `turn_ended` 事件中按该键（会话名 `srv-wx-…` 的同源尾哈希）定位到同一回合。

#### Scenario: Ledger row finds its turn event

- **WHEN** 取一个已结算的 API 回合，其账本行带 `idem_key`
- **THEN** 系统按派生键在观测保留窗内定位到恰好一条 `turn_ended`，并给出两者关联

#### Scenario: No matching event is reported, not passed

- **WHEN** 一个已结算回合在观测保留窗内找不到匹配的 `turn_ended`
- **THEN** 该回合被判为未对账（非「通过」），并计入未对账计数与其可能原因（超出保留窗／事件丢失）

### Requirement: Operators can read per-turn figures for reconciliation

系统 SHALL 提供一个仅限运营凭据访问的只读读面，逐回合给出 `idem_key`、token 分项、计费分钟
与 outcome；非运营身份 SHALL 被拒绝，且该读面 SHALL NOT 改变任何既有对外消费契约的形状。

#### Scenario: Ops reads recent settled turns

- **WHEN** 运营凭据请求近窗回合读数
- **THEN** 返回每个回合的 `idem_key`、token 分项、计费分钟与 outcome

#### Scenario: Non-ops is refused

- **WHEN** 一个非运营身份请求该读面
- **THEN** 请求被拒绝，不返回任何回合数据

### Requirement: The two records of a turn must agree

对同一回合，账本 token 合计 SHALL 与观测 `turn_ended` 的 token 读数一致，outcome 分类 SHALL
相容；任一不一致 SHALL 判为违规并指名字段，而不是静默通过。

#### Scenario: Agreeing turn passes

- **WHEN** 一个回合在账本的 token 合计与观测 token 读数相等且 outcome 相容
- **THEN** 该回合判为对账通过

#### Scenario: Disagreeing turn is a violation

- **WHEN** 同一回合的两份 token 读数或 outcome 分类不一致
- **THEN** 判为违规，指出差异字段与两侧数值

### Requirement: Upstream exact per-turn linkage is a declared gap

系统 SHALL NOT 声称与 sub2api 的逐回合精确关联；跨上游 SHALL 只做窗口聚合的容差带对账，
并 SHALL 在探针输出中把该环标注为「近似」。

#### Scenario: Window aggregate is tolerance-banded and labeled approximate

- **WHEN** 对账探针比较我方窗口 token 聚合与 sub2api 同期读数
- **THEN** 以容差带判定并在输出中标注该环为近似，不产出「逐回合已精确对账」的结论

### Requirement: Reconciliation is a self-proving chain probe

该对账 SHALL 由一条链探针执行，采用四态退出码（通过／违规／无法判定／未通电），证据 SHALL
取自上游原生返回，并由一个定时读者无人值守运行。

#### Scenario: Probe distinguishes chain states

- **WHEN** 探针运行
- **THEN** 以四态退出码报告：全对账通过、存在违规、凭据或不可达无法判定、保留窗内无回合可对

#### Scenario: Scheduled reader runs unattended

- **WHEN** 每日定时读者触发
- **THEN** 探针在集群内无人值守执行，其结果作为该链的持续证据
