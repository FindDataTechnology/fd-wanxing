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

- [x] 4.1 sub2api 滚 sha-91bd9c2（含 delete）；facet dbce227 含 create/deleteUserApiKey；wanxing 三镜像 sha-f895320。验证：pod 内代码在位、现网 chunk 文案在位。
- [x] 4.2 真实部署一笔（无粘贴）走通并核对键绑定与首回合。**2026-11-30 真机验收完成（platform-test 身份，柏讯决策复盘套件）**：
  - 部署 200；词元铸出 `wanxing:wqpd5rPCFl3qIHg6oLDamg:pack-wire-decision-review-analyst`（key id=392），descriptor 的 billing_key_ref 指向它。
  - 部署者隔离：platform-test 的新键与 aloadtree 的既有键是两行（PK 含 deployer），互不继承。
  - 首回合经对话车道真实返回（额度 10→8 分钟），证明自动键可跑模型。
  - 沿途实修四个问题：①facet 内部凭据漂移（改同源 secret）；②runner 32 端口槽耗尽（span→64 + 台账行）；③fleet base_url 指向旧主机（cheap-4→cheap-5）；④计费键继承未按部署者隔离（按 deployer 过滤）。

## 5. 后续（本 change 不做）

- [x] 5.1a 回收面（后端）：sub2api `DELETE /api/v1/admin/api-keys/:id`（admin，跳过 owner）；packs 部署失败/无法全量绑键时补偿删除已铸键。验证：现网删除探针 key 391 成功；facet pod 内含 deleteUserApiKey（2+1）。
- [x] 5.1b 轮换/清理 UI：OpsView「自动铸键 · 生命周期」按邮箱列出 key（标「自动」）并可删除；facade `/console/ops/keys` GET/DELETE（ops-only）。验证：单测（列表/标记/删除/身份拒绝）+ 418/418。
- [x] 5.2 铸键专用 scope 已激活：sub2api 新增 `users.api_keys` 权限；已创建仅含该权限的受限管理密钥（adm_sc_…，存 `fd-prod/sub2api-mint`），facet/platform 以 `SUB2API_MINT_KEY` 注入，ACP 用 `SUB2API_MINT_GROUP_ID_ACP=20`。验证：受限 key 铸键 200 / 删键 200 / 动余额 403 / 读用户 403；自动铸键已按 harness 选组落账（group 20）。
- [x] 5.4 fleet 台账漂移护栏：改为部署仓 `AGENT_RUNNER_ROWS` env 声明、facet/platform 启动 upsert（非法 JSON 只 warn）。验证：facet 现网镜像含该解析（4 处），台账三行 base_url/span 与声明一致（serving=100.64.0.9 span64）。
- [x] 5.3 端口容量：serving runner 32 槽用尽，已 span→64（runner env + facet 台账行同步）。按 2026-10-31 注释，直接抬 span 会让「无 override 的老条目」规划空间不可信（registry 504）；需先给全部条目回填 port_override（以实际在绑端口为准），再抬 span，或新增第二台 serving runner（不同 fleet id + 不同节点）。验证：一笔新部署成功落位（见 4.2）。
