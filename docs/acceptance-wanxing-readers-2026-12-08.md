# wanxing lane 验收总账（2026-12-08）

分支：`integrate/wanxing-readers`（自 `main` 切出）
远端：`origin`（GitHub，已 push 6 个提交）；`gitee` 404，见“未解项”。

| 提交 | 内容 |
|---|---|
| `54e2f2c` | `feat(deploy): bound credential preflight before facet forward` |
| `4bcc338` | `feat(fleet): capacity readers over turns, rollups and API` |
| `3857bc5` | `docs(evidence): tick 29/30 tasks and declare capacity in the public contract` |
| `ddedfc2` | `docs(acceptance): wanxing readers acceptance ledger` |
| `238fa98` | `feat(evidence): refuse a real ACP descriptor on a denying lane via a fake facade` |
| `e5b0d02` | `test(deploy): prove the gate reads real lane metadata, not one group id` |

## 1. 总览

| Change | 勾选 | 测试 | 真实取证 |
|---|---|---|---|
| `deploy-credential-preflight` | **15 / 15**（另 1 项 BLOCKED 单列） | 12/12 | 真实 ACP descriptor + fake facade：拒绝车道 400/deploy_records=0；允许车道 200/deploy_records=1；开关关闭 200 |
| `fleet-capacity-readers` | **15 / 15** | 6/6 + 旧套件 36/36 | 真实生产 2h：turns=30, avg=15658ms；报告 exit 0/1/2 |
| 全仓 | — | `564 pass / 0 fail` | — |
| OpenSpec | 两 change `--strict` valid | — | — |

## 2. 验收命令与数字

```text
openspec validate deploy-credential-preflight --strict
Change 'deploy-credential-preflight' is valid

openspec validate fleet-capacity-readers --strict
Change 'fleet-capacity-readers' is valid
```

```text
NODE_ENV=test node --test --test-concurrency=1 scripts/test-*.mjs
ℹ tests 564
ℹ pass 564
ℹ fail 0
ℹ duration_ms 22482.0535
```

```text
node --test scripts/test-deploy-credential-preflight.mjs
ℹ tests 12 / pass 12 / fail 0

node --test scripts/test-fleet-capacity-readers.mjs
ℹ tests 6 / pass 6 / fail 0
```

## 3. deploy-credential-preflight 真实取证（摘要）

来源：真实 sub2api admin `/api/v1/admin/groups`；descriptor 为 fd-prod facet `pack_versions` 的 pack `g_zslHvsh-9LgomV6rP6PQ` v1（逐字落盘到 `scripts/fixtures/`）；facade 是 `scripts/evidence-deploy-preflight-deny.mjs` 里的 fake facade（部署记录只存在该进程内存，`deploy_records` 由它观测）。测试 key 只记为前缀 `sk-eb0b0` + sha256 前 12 位 `4af88b38dd37`。

```json
[
  {
    "case": "real-descriptor/deny-lane",
    "status": 400,
    "code": "PREFLIGHT_LANE_MISMATCH",
    "preflight": {
      "verdict": "reject",
      "protocol": "/v1/messages",
      "lane": { "group_id": 1, "name": "legacy-claude", "platform": "anthropic", "allow_messages_dispatch": false },
      "checks": ["harness_declared ok", "credential_lane_protocol fail"],
      "latency_ms": 440
    },
    "facet_forwarded": 0,
    "deploy_records": 0,
    "minted_keys": [],
    "events": [],
    "body_leaks_key": false
  },
  {
    "case": "real-descriptor/switch-off",
    "status": 200,
    "preflight": null,
    "facet_forwarded": 1,
    "deploy_records": 1
  },
  {
    "case": "real-descriptor/allow-lane",
    "status": 200,
    "preflight": { "verdict": "pass" },
    "lane": { "group_id": 2, "name": "dev-sandbox", "platform": "composite", "allow_messages_dispatch": true },
    "checks": ["harness_declared ok", "credential_lane_protocol ok", "model_resolvable ok (provider-catalog+group-catalog)"],
    "facet_forwarded": 1,
    "deploy_records": 1,
    "events": ["deploy_preflight pass", "deploy_preflight pass"]
  }
]
```

- 拒绝证据同时验证：`facet_forwarded=0`、`deploy_records=0`、`minted_keys=[]`、`events=[]`、`body_leaks_key=false`。
- 反向自证成立：同一 descriptor、同一 group 1，`WANXING_DEPLOY_PREFLIGHT=0` 时 200 转发。
- 第二车道形态：同 descriptor 换 group 2（允许 dispatch）即 `verdict=pass` 且 `deploy_records=1` → 判据来自真实车道元数据，不是对 group 1 写死。
- 未用 group 1 的真实 key（他人凭据，未授权），所以没有 gateway 的 403 响应体；lane 真相来自真实组元数据。

## 4. fleet-capacity-readers 真实取证（摘要）

生产 observer stats.db 只读窗口查询（最后 2h）：

```json
{"window_seconds":7200,"turns":30,"avg_turn_ms":15658,"errors":0,
 "by_harness":[{"harness":"acp-claude-code","turns":24,"avg_ms":10150},
               {"harness":"dsh","turns":6,"avg_ms":37691}]}
```

报告：

```text
--input 2h.json                         → exit 0, processes_needed 1
--input 2h.json --sessions 1 --warn 0    → exit 1, processes_over_warn true
--input 1m.json (turns=0)                → exit 2, "no turns in the window"
```

生产旧 stats.db 没有 `lease_id` 列，因此真实数据中 `lease_coverage=null`（unknown，不是 0）；该列会在本分支部署后的首次启动原地补齐。

## 5. 未解项 / BLOCKED

1. **staging 真部署**（tasks 6.1）：已完成。一次性 ns `wanxing-staging-20261208`（cheap 集群，真实 facet 镜像 `platform:sha-8c3ddeb` + 空数据 + 本地 stub registry），seed 同一真实 descriptor 后 `POST .../versions/1/deploy` 得 200，`pack_deployments` 1 行（`acp-alpha`，`deployed_by=creator@finddata.tech`），`pack_versions` 1 行；无 billing 链接、未铸键；取证后 `delete ns` 返回 `namespace "wanxing-staging-20261208" deleted`。
2. **facade 进 staging 链路复跑**（tasks 6.3）：已完成。一次性 ns `wanxing-staging-20261208b`；facade 跑本分支代码、真 preflight，`FACET_BASE_URL=http://127.0.0.1:13301`（端口转发到 ns 内 facet）；新 key（id 438 / group 2，指纹 `sk-28316191…` / `d9580979fa56`）→ `status=200`、`preflight.verdict=pass`（lane dev-sandbox）、`deployed=[acp-alpha]`、事件 `deploy_preflight/pass`；`pack_deployments=1`、`pack_versions=1`、`deployment_keys=0`、`deployment_secrets=0`（未铸键）；`delete ns` → `namespace ... deleted`，复查 `NotFound`。
3. **网关鉴权坑**：管理端/服务键用 `X-API-Key: <key>`，`Bearer` 会 `INVALID_TOKEN`；admin `users?search=<sha256>` 已不按 hash 过滤，`resolveKeyGroup` 增加回退扫描（并发 8 / 上限 600 用户 / hash 缓存 10 分钟）。
4. ~~gitee remote~~：已按裁定结案——gitee 无对应仓，读取面不适用；以 `origin` 为唯一推送面。
5. **真实 rollup 新列**：生产 `rollup_agent_hour` 尚无 `avg_turn_ms/cold_wakes/...`，`rollup_harness_hour` 也不存在；真实 2h 数据走 stats 窗口快照。rollup 默认路径已由本地单测（含旧库升级）覆盖，需部署后才能做“真实 rollup”复跑。

## 6. 勾选分布

- A：`1.1-1.4` 4/4；`2.1-2.4` 4/4；`3.1-3.3` 3/3；`4.1-4.3` 3/3；`5.1` 1/1。合计 **15/15**；`6.1` staging 真部署已完成，`6.2` gitee 已结案（无对应仓），`6.3` facade 入链复跑已完成（2026-12-08）。
- B：`1.1-1.3` 3/3；`2.1-2.3` 3/3；`3.1-3.2` 2/2；`4.1-4.3` 3/3；`5.1-5.3` 3/3；`6.1` 1/1。合计 **15/15**。
