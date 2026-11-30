# Proposal

## Why

萬星部署此前强制部署者去计费面板手铸 `sk-` 并粘贴。平台其实已经有服务端铸键能力
（壹座连接词元时用邮箱+密码登录后调 `/api/v1/keys`），但部署链路没有复用它，导致
「已连接词元的用户还要手贴一把键」。这与「和词元深度集成」的产品预期相反。

## What Changes

- **词元侧**：新增受控的服务端铸键端点
  `POST /api/v1/admin/users/:id/api-keys`（admin 凭据，复用 `APIKeyService.Create`）。
- **平台侧（packs deploy）**：选中的 agent 没有携带计费键时，用 admin 凭据替部署者
  铸一把（名称 `wanxing:<pack>:<agent>`，group 取 `CIYUAN_MINT_GROUP_ID`，默认 3），
  直接绑定；失败才回落到原来的 paste 要求。
- **萬星侧**：部署/套装接口的 `billingKey` 改为可选；缺省不转发 → 自动铸键。
  向导新增「自动配置（推荐）/ 使用自有键（BYOK）」，一 agent 一键的提示只在自有键模式出现。
- **Non-goals**：不改调用者计费口径；不替未连接词元的用户创建账号；不做密钥轮换 UI。

## Capabilities

### New Capabilities
- `auto-billing-key`: 无粘贴部署时的服务端铸键、每 agent 一键、BYOK 覆盖与失败回落。

### Modified Capabilities

## Impact

- sub2api：admin 铸键端点（Go handler + route）。
- paas：`lib/sub2api-admin.createUserApiKey`、`gateway/packs` 自动铸键分支。
- fd-wanxing：facade 可选 billingKey、向导模式切换。
