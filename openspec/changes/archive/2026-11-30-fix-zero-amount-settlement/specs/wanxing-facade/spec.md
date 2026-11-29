# Spec Delta

## ADDED Requirements

### Requirement: Zero-amount turns settle locally on every lane

任何车道的回合在计费金额（分钟数 × 实效费率，四舍五入到账本精度）为零或更小时，
系统 SHALL 仅在本地把该用量行标记为已结算，MUST NOT 调用计费面做零额扣减或入账。
该规则 SHALL 覆盖 API 车道的余额路径以及对话/嵌入车道的 subsidy 与 host 两个结算方。
非零金额回合的结算归属与失败重试语义 SHALL 保持不变。

#### Scenario: 免费对话回合不再卡在 pending

- **WHEN** 一笔对话回合以 subsidy 结算、费率使金额为 0
- **THEN** 该用量行在本地被标记为 settled，不产生任何计费面调用，公开「结算中」读数不再包含它

#### Scenario: 主人池零额同样落地

- **WHEN** 一笔对话回合以 host（主人池）结算且金额为 0
- **THEN** 该行本地落定，不向计费面发起零额请求

#### Scenario: 正额结算不受影响

- **WHEN** 一笔回合的金额大于 0
- **THEN** 仍按原车道（余额 / host / subsidy）执行扣减，失败与重试语义不变
