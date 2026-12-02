# Spec Delta

## ADDED Requirements

### Requirement: 未登录的集合视图先呈现公开套装

The collections view SHALL render the public collection list for an unauthenticated visitor, each entry showing name, description, entry count and updated time and linking to the existing bundle share page (`#/bundle/<id>`). The view SHALL keep the login affordance (to manage one's own collections) and at least one way out (catalog or docs). A signed-in deployer's management view SHALL remain unchanged.

#### Scenario: 匿名访客看到公开套装

- **WHEN** 未登录访客打开 `#/collections`，且存在公开集合
- **THEN** 页面列出这些集合的名称、描述、条目数与更新时间，并可点进 `#/bundle/<id>`

#### Scenario: 已登录管理面不变

- **WHEN** 已登录部署者打开 `#/collections`
- **THEN** 仍看到自己的集合管理面，公开列表不替代它

### Requirement: 公开套装的空态与错误态都明确

An empty public list SHALL render an explicit empty state, and a failed read SHALL render an error with a retry affordance. Neither may degrade to a blank page or to a bare login gate.

#### Scenario: 没有公开套装

- **WHEN** 未登录访客打开 `#/collections`，且没有公开集合
- **THEN** 页面显示「还没有公开套装」的空态，并保留登录 CTA 与回目录/文档入口

#### Scenario: 公开列表读取失败

- **WHEN** 公开列表接口失败
- **THEN** 页面显示带重试的错误行，说明这是读取失败而不是没有套装
