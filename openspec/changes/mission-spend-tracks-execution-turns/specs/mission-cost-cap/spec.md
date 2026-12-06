# Spec Delta

## Purpose

mission 的成本闸必须以其真实花费为基数——包含执行回合，而不只是派发那一条记账。否则上限是空话：mission 可以烧掉远超上限的预算而永不触发。

## ADDED Requirements

### Requirement: mission 花费必须包含执行回合

一个 mission 的已花费 SHALL 包含它在执行期产生的执行回合的用量，而不只是派发时刻的一条记账。花费的求和基数 MUST NOT 结构性地排除执行回合。

#### Scenario: 执行回合计入花费

- **WHEN** 一个 mission 派发后，其执行回合（归属该 mission 的回合）完成并上报用量
- **THEN** 该 mission 的已花费增加该回合的用量份额

#### Scenario: 花费不只在派发时记一次

- **WHEN** 一个 mission 运行了多个执行回合
- **THEN** 其已花费反映这些回合的累计，而不是停在派发值

### Requirement: 执行回合必须可归属到其 mission

归属 mission 的执行回合 SHALL 在用量事实中带上 mission 标识，使花费聚合能选中它们。该标识 SHALL 来自既有事实（如该回合的会话标识已编码 mission id），MUST NOT 引入与既有会话命名冲突的第二套编码。

#### Scenario: 回合带 mission 标识

- **WHEN** 一个在 mission 会话下运行的执行回合上报用量
- **THEN** 该用量事实携带可解析的 mission 标识

#### Scenario: 非 mission 回合不误归属

- **WHEN** 一个不属于任何 mission 的回合上报用量
- **THEN** 它不产生 mission 标识，不被计入任何 mission 花费

### Requirement: 成本闸拒绝必须基于真实花费

mission 的成本闸 SHALL 以包含执行回合的真实花费为判据拒绝超支派发；MUST NOT 仅凭派发记账判断。当真实花费达到或超过上限时 SHALL 拒绝新的派发。

#### Scenario: 顶到上限即拒

- **WHEN** 执行回合把某 mission 的已花费顶到其上限
- **THEN** 该 mission 的下一次派发被拒绝

#### Scenario: 未到上限放行

- **WHEN** 某 mission 的已花费低于上限
- **THEN** 派发照常进行

### Requirement: 花费超出上限时如实可见

当真实花费因执行并发等原因超出上限时，读面 SHALL 如实呈现超支事实，MUST NOT 把超出的部分静默夹成「恰好等于上限」。

#### Scenario: 超支不被掩盖

- **WHEN** 某 mission 的真实花费超过其上限
- **THEN** 读面呈现出超支（或已用大于等于上限并标注），而不是只显示「已用 = 上限」