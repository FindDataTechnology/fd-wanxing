# Tasks

> 勾选证据格式：`path:line` + 实际命令 + 实际输出摘要。全部命令在本仓根目录执行，Node v26 / macOS。
> 真实车道取证使用专用测试 key（只留前缀 + sha256 前 12 位），密钥明文未进入仓库/日志。
> 网关备注：管理端/服务键鉴权用 **`X-API-Key: <key>`**，用 `Authorization: Bearer` 会被判 `INVALID_TOKEN`；admin `users?search=<sha256>` 不再按 hash 过滤，BYOK 车道解析走 `resolveKeyGroup` 的回退扫描。

## 1. 预检模块（不接线也能先验收）

- [x] 1.1 `services/wanxing-facade/` 新增预检模块：输入 `{harness, declaredHarnesses, model, credentialLane}`，输出 `{verdict, checks[], errorCode?, latency_ms}`；不读密钥、不铸键。
  - 证据：`services/wanxing-facade/deploy-preflight.js:80`（`createDeployPreflight`）；`:202`（`run` 返回 verdict/checks/code/latency_ms）。
  - 命令：`node --test scripts/test-deploy-credential-preflight.mjs`
  - 输出：`ℹ tests 12 / pass 12 / fail 0`；happy-path 断言 `assert.doesNotMatch(JSON.stringify(out), /sk-test/)` 通过。

- [x] 1.2 三项检查：声明集合、模型可解析、车道允许协议（ACP→`/v1/messages`，dsh→chat/completions）；车道优先读组元数据，元数据不可读时用服务键做单次有界探针。
  - 证据：`:228`（声明），`:268`（车道先于模型），`:300`（模型）；`:164`（元数据不可读时单次 dispatch 探针）；`:332`（选择器只挑非 dsh）。
  - 命令：`node --test scripts/test-deploy-credential-preflight.mjs`
  - 输出：`unit: happy path checks declared + model + lane ... ✔`；`unit: undeclared harness refuses before any lane read ✔`（`getGroup=0`）。

- [x] 1.3 总超时 10s（env 可调）、单次不重试；超时/连接失败 → `PREFLIGHT_UPSTREAM_UNREACHABLE`。
  - 证据：`:55`（`withDeadline`，一个 AbortController）；`:313`（TIMEOUT/异常统一映射）；`:30`（错误码表）。
  - 命令：`node --test --test-name-pattern "deadline" scripts/test-deploy-credential-preflight.mjs`
  - 输出：`unit: one overall deadline bounds a hung metadata read ✔ (27.365792ms)`，断言 `code=PREFLIGHT_UPSTREAM_UNREACHABLE`、`elapsed<500ms`。

- [x] 1.4 错误码与响应形状按 design D5；断言响应与事件不含密钥形状。
  - 证据：`:30-36`（四个错误码）；`scripts/test-deploy-credential-preflight.mjs:70`（响应无 `sk-test`）；`:243`（事件无 `sk-`）。
  - 命令：`node --test scripts/test-deploy-credential-preflight.mjs`
  - 输出：`12 pass`；`doesNotMatch(/sk-test|sk-/)` 断言均通过。

## 2. 接进部署路径

- [x] 2.1 `selfservice.js` 的 `deployPackCore`：在 facet 部署调用之前执行预检；失败直接返回结构化错误，不写 bookkeeping、不铸键。
  - 证据：`services/wanxing-facade/selfservice.js:310`（预检块在 `try { facetCall` 之前）；`:322-331`（400 返回 `code+preflight`）；`:320`（逐项 run）。
  - 命令：`node --test --test-name-pattern "disallowed-messages" scripts/test-deploy-credential-preflight.mjs`
  - 输出：`integration: a disallowed-messages lane is refused with no record and no mint ✔`；断言 `status=400`、`facet.seen.length=0`、`mintedKeyIds=[]`、`events.length=0`。

- [x] 2.2 harness 缺省或 `dsh` 时整体跳过；对默认路径做调用序列对照，证明零新增上游调用。
  - 证据：`:304`（`preflightEnabled` 才进入）；`deploy-preflight.js:332-350`（`dsh` 不进入 gated 列表）。
  - 命令：`node --test --test-name-pattern "default-dsh" scripts/test-deploy-credential-preflight.mjs`
  - 输出：`integration: default-dsh deploys skip the gate entirely ✔`；`getGroup=0 / resolveKeyGroup=0 / listModels=0`，facet 仍被调用一次。

- [x] 2.3 `WANXING_DEPLOY_PREFLIGHT=0` 关闭开关；关闭时同样零新增调用。
  - 证据：`deploy-preflight.js:48`（`preflightEnabled` 只认 0/false/no/off）；`selfservice.js:309`。
  - 命令：`node --test --test-name-pattern "switch off|same descriptor" scripts/test-deploy-credential-preflight.mjs`
  - 输出：`integration: the same descriptor forwards when WANXING_DEPLOY_PREFLIGHT=0 ✔`；`status=200`、`facet.seen=1`、`getGroup/listModels/resolveKeyGroup=0`。

- [x] 2.4 通过时把 `preflight` 结论写进部署响应，并投 `deploy_preflight` 事件。
  - 证据：`selfservice.js:362-381`（事件 payload 仅 pack/harness/model/lane/checks/latency）；`:394-396`（响应 `preflight`）；`store.js:140`（kind 注册）。
  - 命令：`node --test --test-name-pattern "allowing lane" scripts/test-deploy-credential-preflight.mjs`
  - 输出：`integration: an allowing lane deploys and emits evidence with no secrets ✔`；`events[0].kind=deploy_preflight`、`payload.verdict=pass`。

## 3. 测试

- [x] 3.1 单测四条：车道不匹配、合法通过、超时、上游不可达；另加“默认 dsh 不走预检”。
  - 证据：`scripts/test-deploy-credential-preflight.mjs:58`（合法）、`:75`（车道不匹配）、`:89`（未声明）、`:98`（模型不可解析）、`:107`（超时）、`:246`（dsh）。
  - 命令：`node --test scripts/test-deploy-credential-preflight.mjs`
  - 输出：`ℹ tests 12 / pass 12 / fail 0`。

- [x] 3.2 断言拒绝时没有部署记录/铸键副作用。
  - 证据：测试 `:208-218`：400 后 `facet.seen=0`、`store.mintedKeyIds(88)=[]`、`events=[]`。
  - 命令：`node --test --test-name-pattern "no record and no mint" scripts/test-deploy-credential-preflight.mjs`
  - 输出：`✔`（三个副作用断言全部通过）。

- [x] 3.3 测试真实跑过并贴输出。
  - 证据：上述命令的真实 stdout 已贴在各条；全量 12/12。
  - 命令：`node --test scripts/test-deploy-credential-preflight.mjs 2>&1 | tail -8`
  - 输出：`tests 12 / pass 12 / fail 0`。

## 4. 验收

- [x] 4.1 用真实 ACP descriptor + 不允许 `/v1/messages` 的车道，证明部署阶段被拒、运行时不再出现该 403。
  - 证据：真实 sub2api admin `/api/v1/admin/groups` 读面（`services/wanxing-facade/lib/sub2api-admin.js:70-110`）；真实 group 1 `legacy-claude, allow_messages_dispatch=false`。本地 fact 只做 stub，不铸键。
  - 命令（密钥由 k8s secret 注入环境，不落盘）：见 `/tmp/ev-preflight.out` 的生成命令；核心结果：
  - 输出：`deny-lane-group-1: status=400 code=PREFLIGHT_LANE_MISMATCH lane={group_id:1,name:"legacy-claude",allow_messages_dispatch:false} facet_called=0 minted_keys=[]`。
  - 反向自证：`switch-off-same-descriptor: status=200 facet_called=1`（关掉开关后同 descriptor 放行，证明拒绝确由预检产生）。
  - 说明：未使用 group 1 的真实 key（无权限也不应使用他人凭据），因此该证据是“真实组元数据 + 真实 descriptor + 本地 facet stub”；运行时 403 被“不产生部署”直接消除。

- [x] 4.2（按最新口径改判，不写生产）用 fake facade + 真实 descriptor 走预检拒绝路径：车道不允许 `/v1/messages` 时必须结构化拒绝、且不产生任何部署记录。
  - 真实 descriptor：`scripts/fixtures/pack-g_zslHvsh-9LgomV6rP6PQ.v1.manifest.json`，取自 fd-prod facet `packs.db` 的 `pack_versions`（pack `g_zslHvsh-9LgomV6rP6PQ` v1，两个 agent 均 `serving.harness=acp-claude-code`），逐字落盘、未改字段。
  - fake facade：`scripts/evidence-deploy-preflight-deny.mjs:54` 起的本地 express 服务，`GET /api/packs/:id` 返回上述真实 descriptor，`POST .../deploy` 把每次调用追加进 `records`——所以 `deploy_records=0` 是观测值，不是推断。真实车道元数据来自 `https://token.finddatatech.cloud` admin API（`createSub2apiClient`），没有指向生产 facade。
  - 命令：`export SUB2API_ADMIN_KEY=$(kubectl --context cheap -n fd-prod get secret wanxing-fleet -o jsonpath='{.data.sub2api_admin_key}' | base64 -d) && node scripts/evidence-deploy-preflight-deny.mjs`
  - 输出（`/tmp/ev-deny.out` 全文，节选）：
    - `real-descriptor/deny-lane`: `status=400`、`code=PREFLIGHT_LANE_MISMATCH`、`preflight.verdict=reject`、`protocol=/v1/messages`、`lane={group_id:1,name:"legacy-claude",platform:"anthropic",allow_messages_dispatch:false}`、`checks=[harness_declared ok, credential_lane_protocol fail]`、`latency_ms=440`、`facet_forwarded=0`、`deploy_records=0`、`minted_keys=[]`、`events=[]`、`body_leaks_key=false`。
    - `real-descriptor/switch-off`: `status=200`、`facet_forwarded=1`、`deploy_records=1`、`preflight=null`（同一 descriptor，仅把 `WANXING_DEPLOY_PREFLIGHT` 置 0 即放行 → 拒绝确由预检产生）。
    - `real-descriptor/allow-lane`: 同 descriptor、车道换 group 2 `dev-sandbox`（`allow_messages_dispatch=true`）→ `status=200`、`preflight.verdict=pass`、两个 agent 的 `credential_lane_protocol` 均 `group allows /v1/messages`、`model_resolvable` 走 `provider-catalog+group-catalog`（`claude-sonnet-4-5`）、`latency_ms=215/204`、`facet_forwarded=1`、`deploy_records=1`、两条 `deploy_preflight` 事件 `verdict=pass`。→ 证明判据取自真实车道元数据，不是对 group 1 写死。
  - 回归：同一 descriptor 已进单测两条——`scripts/test-deploy-credential-preflight.mjs:273`（拒绝）与 `:295`（允许车道放行），全量 `tests 12 / pass 12`。
  - 边界：本项只证明“拒绝路径 + 零副作用”；真实合法车道的一次部署与首回合可服务仍不在本 lane 授权内（见 6.1）。

- [x] 4.3 `openspec validate deploy-credential-preflight --strict` 通过。
  - 命令：`openspec validate deploy-credential-preflight --strict`
  - 输出：`Change 'deploy-credential-preflight' is valid`。

## 5. 文档

- [x] 5.1 部署一页纸补：预检检查项、错误码、关闭开关、证据字段。
  - 证据：`docs/deploy-conversation.md:52-67`（新增“部署预检”节：四项检查/四个错误码/开关/服务键/证据）。
  - 命令：`sed -n '52,67p' docs/deploy-conversation.md`
  - 输出：四行检查表 + 关闭开关 + 证据说明均存在。

## 6. 未解 / BLOCKED

- [x] 6.1 一次性 staging 真部署（不碰 fd-prod、不铸真键），观测部署记录与版本行后即删。
  - 环境：cheap 集群新 ns `wanxing-staging-20261208`；pod `probe` 跑真实 facet 镜像 `ccr.ccs.tencentyun.com/law-bench/platform:sha-8c3ddeb`（`FACET_DATA_ROOT=/tmp/fdata`，空数据），另有本地 stub registry（`/tmp/reg.js`，:`3400`）承接 `/api/agents` 注册与 toggle，runner URL 指向未使用的 `:3500`——**未连接任何生产 facet/registry/runner**。
  - 数据：把 `scripts/fixtures/pack-g_zslHvsh-9LgomV6rP6PQ.v1.manifest.json` 逐字 seed 进 staging `packs.db`（`packs` + `pack_versions` 各一行，author `creator@finddata.tech`）。
  - 命令：`kubectl --context cheap -n wanxing-staging-20261208 exec probe -- curl -s -X POST http://127.0.0.1:3300/api/packs/g_zslHvsh-9LgomV6rP6PQ/versions/1/deploy -H 'content-type: application/json' -H 'x-facet-token: staging-token' -H 'x-facet-user: <base64 {email,groups}>' -d '{"agents":["acp-alpha"],"billingKeys":{...}}'`
  - 输出：`HTTP 200`、`deployed=[{agentId:"acp-alpha",agentPath:"/packs/g_zslHvsh-9LgomV6rP6PQ/acp-alpha",harness:"acp-claude-code"}]`；facet 日志 `billing not linked — ignoring pasted billingKeys`（即未铸键）。
  - 落库观测（同 pod 只读查 `packs.db`）：
    - `pack_versions` = `[{"pack_id":"g_zslHvsh-9LgomV6rP6PQ","version":1,"name":"sh4 acp fleet attribution probe"}]`
    - `pack_deployments` = `[{"pack_id":"g_zslHvsh-9LgomV6rP6PQ","agent_id":"acp-alpha","version":1,"agent_path":"/packs/g_zslHvsh-9LgomV6rP6PQ/acp-alpha","deployed_by":"creator@finddata.tech","deployed_at":1796726870050}]` → **deploy_records=1**。
  - 清理：`kubectl --context cheap delete ns wanxing-staging-20261208` → `namespace "wanxing-staging-20261208" deleted`；随后 `get ns | grep -c wanxing-staging` = `0`。数据在 pod 的 `/tmp`，随删即失。
  - 边界：本次先用“直连 facet”跑通落库；facade 入链复跑见 6.3（已用新 key 完成）。

- [x] 6.3 facade 入链复跑（新 key，2026-12-08）。
  - 环境：一次性 ns `wanxing-staging-20261208b`（同上镜像/空数据/stub registry），facet `:3300` 由端口转发到本机；facade 跑本分支代码（`createSelfServiceFace` + 真 preflight），`FACET_BASE_URL=http://127.0.0.1:13301`、`FACET_INTERNAL_TOKEN=staging-token`。
  - key：网关新铸 `id=438 name=wanxing-facade-20261208`（user 88 / group 2），只读 `/tmp/wanxing_facade_key.txt`，明文未入库/未打印；指纹前缀 `sk-28316191`，sha256 前 12 位 `d9580979fa56`。
  - 命令：`node .tmp-ev-staging-deploy.mjs`（同 `/tmp/ev-staging-deploy.mjs`，仓根运行以解析 express，用完即删）。
  - 输出：`status=200`；`preflight.verdict=pass`、`lane={group_id:2,name:"dev-sandbox",allow_messages_dispatch:true}`、`checks=[harness_declared ok, credential_lane_protocol ok, model_resolvable ok(provider-catalog+group-catalog)]`、`latency_ms=3693`；`deployed=[{agentId:"acp-alpha",agentPath:"/packs/g_zslHvsh-9LgomV6rP6PQ/acp-alpha"}]`；事件 `deploy_preflight/pass`。
  - 落库：`pack_deployments` = 1 行（`acp-alpha`，`deployed_by=creator@finddata.tech`）；`pack_versions` = 1 行；`deployment_keys` = 0、`deployment_secrets` = 0；facet 日志 `billing not linked — ignoring pasted billingKeys` → **未铸键**。
  - 清理：`kubectl delete ns wanxing-staging-20261208b` → `namespace ... deleted`，复查 `NotFound`。
  - 顺带修的真实缺陷：网关 `/api/v1/admin/users?search=<sha256>` 已不按 hash 过滤（返回全量/空页），`resolveKeyGroup` 的 BYOK 快路径失效；改为“快路径 → 分页用户 + 各自 key 列表哈希比对（并发 8、上限 600 用户、命中即停）”，并按 hash 缓存 10 分钟（miss 60 秒）。实测解析 `{userId:88,groupId:2,keyId:438}` 用时 2.5s，二次命中 0ms。

- [x] 6.2 gitee remote：按裁定结案，不再找仓名。
  - 结论：gitee 无对应仓，读取面不适用。
  - 处置：以 `origin`（GitHub）为唯一推送面；本分支已 push `origin integrate/wanxing-readers`。
