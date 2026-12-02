# Spec Delta

## ADDED Requirements

### Requirement: 公开套装可被无凭据列出

facade SHALL serve `GET /api/wanxing/v1/collections` without credential, returning only `visibility=public` collections as summaries `{id, name, description, entryCount, updatedAt}`, newest first, capped at 50. The response MUST NOT carry owner identity or any private collection, and MUST NOT resolve or inline entry contents (entry detail remains the share face's job). An unreachable collection store SHALL answer an explicit error, never an empty list masquerading as "no public collections".

#### Scenario: 匿名访客列出公开套装

- **WHEN** 无凭据访客请求 `GET /api/wanxing/v1/collections`，库中存在 1 个公开集合与若干私有集合
- **THEN** 响应只包含那 1 个公开集合的摘要，且没有 `ownerEmail` / `owner_email` 字段

#### Scenario: 私有集合不出现在列表

- **WHEN** 库中只有私有集合
- **THEN** 列表返回空数组（真实空），不返回任何私有集合的痕迹

#### Scenario: 存储不可达时明确报错

- **WHEN** 集合存储读取失败
- **THEN** 接口返回错误状态与错误体，而不是 200 + 空列表
