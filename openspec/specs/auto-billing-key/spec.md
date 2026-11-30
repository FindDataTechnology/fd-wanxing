# auto-billing-key Specification

## Purpose
无粘贴的部署计费键：平台在部署时替部署者向词元铸一把该 agent 专属的调用键并直接绑定，
失败时显性回落到手工粘贴；自带键仍是显式覆盖。

## Requirements

### Requirement: A deploy without a pasted key mints one per selected agent

部署请求未提供某 serving agent 的计费键时，平台 SHALL 使用其 admin 凭据向词元为该 agent
铸一把新键（名称标识 pack 与 agent、绑定配置的默认 group），并把它作为该 agent 的部署键
直接绑定。铸键 SHALL NOT 需要部署者的密码或登录会话。

#### Scenario: 自动铸键并绑定

- **WHEN** 部署者部署一个 serving agent 且未提供计费键
- **THEN** 平台铸出一把该 agent 专属的键并完成绑定，部署成功

#### Scenario: 每个 agent 一把键

- **WHEN** 一次部署包含多个 serving agent 且都未提供计费键
- **THEN** 每个 agent 得到各自独立的键，模型成本可按 agent 归属

### Requirement: Mint failure falls back visibly, never silently

自动铸键失败时，平台 SHALL 继续沿用原有「serving agent 必须有键」的校验并以结构化错误
拒绝部署，错误文案 SHALL 点名自动铸键不可用；MUST NOT 以无键状态完成部署或让回合落到
共享键。

#### Scenario: 词元铸键不可用

- **WHEN** 铸键调用失败或 admin 铸键能力未配置
- **THEN** 部署被拒绝并提示可手工粘贴或检查铸键配置，不产生半绑定部署

### Requirement: A provided key overrides auto-minting and keeps its checks

部署请求提供计费键时 SHALL 跳过自动铸键，并继续执行既有的形状、存活与归属校验；
同一把粘贴键仍 MUST NOT 服务同一包的两个 agent。

#### Scenario: BYOK 覆盖

- **WHEN** 部署者粘贴一把自有 sk- 键
- **THEN** 部署使用该键，不触发自动铸键，形状/存活/归属校验照常

### Requirement: The console defaults to auto and offers BYOK explicitly

部署向导 SHALL 默认选择自动配置并在该模式下不要求输入计费键；选择自有键时才展示粘贴框
与一键一 agent 提示。

#### Scenario: 默认零粘贴

- **WHEN** 部署者进入计费步骤且不改模式
- **THEN** 无需粘贴即可提交部署
