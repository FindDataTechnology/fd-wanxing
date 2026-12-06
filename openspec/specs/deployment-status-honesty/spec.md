# deployment-status-honesty Specification

## Purpose
一个被 registry 禁用（`is_enabled:false`）的部署，在「我的部署」列表与 share 卡上 MUST 一致地表现为「不可对话/已禁用」。列表不能因为只看 `paused` 就把被禁用的 agent 显示成正常。

## Requirements

### Requirement: 部署列表必须暴露禁用状态

「我的部署」列表的每一行 SHALL 携带该部署是否被 registry 禁用（依据 `is_enabled === false`），与暂停状态并列。MUST NOT 只报告暂停而隐藏禁用。

#### Scenario: 被禁用的部署在列表标出

- **WHEN** 某部署的 registry 条目 `is_enabled === false`
- **THEN** 其列表行 `disabled` 为真
- **AND** 界面显示「已禁用」类标记

#### Scenario: 缺失字段不臆断

- **WHEN** registry 条目不携带 `is_enabled`
- **THEN** `disabled` 不判为真（按未知/未禁用处理），不臆断

### Requirement: 列表与 share 卡的可对话判断同源

同一部署在「我的部署」列表与 share 卡上的「是否可对话」结论 SHALL 一致——两者都 SHALL 消费 registry 的禁用状态。MUST NOT 出现列表说可用、share 卡说不可用（或反之）的分叉。

#### Scenario: 两处一致

- **WHEN** 某部署被 registry 禁用
- **THEN** 列表显示已禁用，share 卡显示不可对话
- **AND** 两者给出同一结论

#### Scenario: 分叉即缺陷

- **WHEN** 同一部署在列表与 share 卡上的可对话结论相反
- **THEN** 视为缺陷并加判据

### Requirement: 禁用与暂停分别可表达

列表 SHALL 能区分「暂停」（`metadata.paused`）与「禁用」（`is_enabled === false`）两种状态，MUST NOT 把两者压成同一个「不可用」标签——它们的成因与恢复动作不同。

#### Scenario: 两种状态不混淆

- **WHEN** 一个部署被禁用但未暂停
- **THEN** 列表能表达「已禁用」而非笼统的「已暂停/不可用」

#### Scenario: 暂停未必禁用

- **WHEN** 一个部署被暂停但 `is_enabled` 仍为真
- **THEN** 列表显示「暂停」，不显示「禁用」
