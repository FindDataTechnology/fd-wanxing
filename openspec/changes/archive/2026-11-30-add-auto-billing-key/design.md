# Design

## Context

见 proposal「Why」。约束：
- 词元用户态铸键（`POST /api/v1/keys`）需要用户登录会话；连接流程有意不保留会话。
- 部署必须为每个 serving agent 绑定一把键（成本归因 + 计费门）。
- 现有 paste 流有「一键一 agent」去重与所有权/存活校验。

## Goals / Non-Goals

**Goals**：零粘贴部署；每 agent 一键；失败可回落；BYOK 仍是显式覆盖。
**Non-Goals**：替用户建号；密钥轮换/回收 UI；改调用者计费。

## Decisions

### D1 服务端铸键走 admin 端点，权限收紧在 admin 凭据

新增 `POST /api/v1/admin/users/:id/api-keys`，admin 中间件已保证只有平台内部持有
admin key 的单元能调用；请求体只允许 `name`、可选 `group_id`/`expires_in_days`，
不接受任意策略字段。返回含明文 key 一次（与用户态创建一致）。

### D2 每 agent 一键，名称即归属

名 `wanxing:<packId>:<agentId>`，group 取 `CIYUAN_MINT_GROUP_ID`（默认 3，与既有
部署键同组）。这样模型成本仍可按 agent 归属，不落回「共用一把 key」。

### D3 自动铸键失败要显性回落，不静默降级

packs 侧逐 agent 尝试；失败只记 warn，然后走原有 `BILLING_KEY_REQUIRED`，错误文案
点名「自动铸键不可用」。绝不出现「部署成功但没键、回合落到共享池」的静默态。

### D4 前端默认自动，BYOK 是显式选择

向导默认「自动配置」；手动模式才显示粘贴框与「一键一 agent」提示。接口层
`billingKey` 可选：不传=自动；传了仍校验 `sk-` 形状。

### D5 不去重自动键，paste 去重保留

自动铸出的键天然唯一；既有「同一把 paste 键不能服务两个 agent」的规则不变。

## Risks / Trade-offs

- [admin key 泄漏即可替任意用户铸键] → 端点仅服务内部；admin key 已是平台最高凭据，
  不再扩大爆炸半径；后续可加专用 scope。
- [键会累积，无回收 UI] → 部署重试可能留下孤儿键；列为后续（与轮换一起做）。
- [group 默认值不适用某租户] → `CIYUAN_MINT_GROUP_ID` 可配，失败可回落 paste。

## Migration Plan

1. sub2api 上线 admin 端点（旧调用方无感）。
2. paas 上线自动铸键（无键时启用）。
3. 萬星 facade/向导上线（默认自动）。
回滚：向导切回自有键；或移除 packs 分支即回到 paste 流程。
