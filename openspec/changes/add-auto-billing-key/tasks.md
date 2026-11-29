# Tasks

## 1. 词元（sub2api）：受控铸键端点

- [x] 1.1 新增 `POST /api/v1/admin/users/:id/api-keys`（admin 中间件；body: name + 可选 group_id/expires_in_days），复用 APIKeyService.Create 并返回明文 key。验证：`go build` 通过；现网无凭据 401、admin 凭据 200 并铸出 key（probe 实测）。
- [x] 1.2 路由注册进 admin users 组。验证：现网探测走 401 而非 404。

## 2. paas（packs deploy）：自动铸键

- [x] 2.1 `lib/sub2api-admin.createUserApiKey({userId,name,groupId})`，把 `data.key` 取出并校验 `sk-` 形状。验证：build + 单测路径。
- [x] 2.2 部署时对无键的选中 agent 铸键（名 `wanxing:<pack>:<agent>`，group=`CIYUAN_MINT_GROUP_ID` 默认 3），映射为 pk_ ref 与明文值；失败回落 `BILLING_KEY_REQUIRED`。验证：gate 测试新增 auto-mint 成功一例（10/10）。

## 3. 萬星（facade/web）：零粘贴

- [x] 3.1 部署/套装接口 billingKey 可选；缺省不转发 billingKeys；提供时仍校验 sk-。验证：selfservice/collections 用例改判。
- [x] 3.2 向导默认「自动配置（推荐）」，自有键模式才显示粘贴框与一键一 agent 提示。验证：现网 console chunk 含两模式文案。

## 4. 上线

- [x] 4.1 sub2api 滚 sha-71cfd8e（namespace sub2api）rollout green；platform/facet 含 createUserApiKey；wanxing 三镜像 sha-f895320。验证：pod 内代码在位、现网 chunk 文案在位。
- [ ] 4.2 真实部署一笔（无粘贴）走通并核对键绑定与首回合。**阻塞**：需要一个可部署的 pack 与真实部署者。

## 5. 后续（本 change 不做）

- [x] 5.1a 回收面（后端）：sub2api `DELETE /api/v1/admin/api-keys/:id`（admin，跳过 owner）；packs 部署失败/无法全量绑键时补偿删除已铸键。验证：现网删除探针 key 391 成功；facet pod 内含 deleteUserApiKey（2+1）。
- [ ] 5.1b 轮换/清理 UI：列出某部署者的 auto 键并按前缀清理孤儿（`wanxing:<pack>:<agent>`）。验证：一个可执行入口 + 干跑清单。
- [ ] 5.2 铸键端点专用 scope（当前依赖 admin 凭据的整体权限）。
