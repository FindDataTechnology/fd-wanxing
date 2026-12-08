# wanxing lane 验收总账（2026-12-08）

分支：`integrate/wanxing-readers`（自 `main` 切出）
远端：`origin`（GitHub，已 push 3 个提交）；`gitee` 404，见“未解项”。

| 提交 | 内容 |
|---|---|
| `54e2f2c` | `feat(deploy): bound credential preflight before facet forward` |
| `4bcc338` | `feat(fleet): capacity readers over turns, rollups and API` |
| `3857bc5` | `docs(evidence): tick 29/30 tasks and declare capacity in the public contract` |

## 1. 总览

| Change | 勾选 | 测试 | 真实取证 |
|---|---|---|---|
| `deploy-credential-preflight` | **14 / 15**（1 BLOCKED） | 10/10 | 真实组元数据 + 真实 ACP descriptor：400 拒绝；开关关闭：200 放行 |
| `fleet-capacity-readers` | **15 / 15** | 6/6 + 旧套件 36/36 | 真实生产 2h：turns=30, avg=15658ms；报告 exit 0/1/2 |
| 全仓 | — | `562 pass / 0 fail` | — |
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
ℹ tests 562
ℹ pass 562
ℹ fail 0
ℹ duration_ms 26304.059083
```

```text
node --test scripts/test-deploy-credential-preflight.mjs
ℹ tests 10 / pass 10 / fail 0

node --test scripts/test-fleet-capacity-readers.mjs
ℹ tests 6 / pass 6 / fail 0
```

## 3. deploy-credential-preflight 真实取证（摘要）

来源：真实 sub2api admin `/api/v1/admin/groups`；测试 key 只记为前缀 `sk-eb0b0` + sha256 前 12 位 `4af88b38dd37`；本地 facet 为 stub，故不产生部署/铸键。

```json
[
  {
    "case": "deny-lane-group-1",
    "status": 400,
    "code": "PREFLIGHT_LANE_MISMATCH",
    "lane": { "group_id": 1, "name": "legacy-claude", "allow_messages_dispatch": false },
    "facet_called": 0,
    "minted_keys": []
  },
  {
    "case": "switch-off-same-descriptor",
    "status": 200,
    "facet_called": 1
  },
  {
    "case": "allow-lane-group-2",
    "status": 200,
    "preflight": { "verdict": "pass" },
    "lane": { "group_id": 2, "name": "dev-sandbox", "allow_messages_dispatch": true },
    "facet_called": 1
  }
]
```

- 拒绝证据同时验证：`facet_called=0`、`minted_keys=[]`、响应无 `sk-`。
- 反向自证成立：同一 descriptor、同一 group 1，`WANXING_DEPLOY_PREFLIGHT=0` 时 200 转发。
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

1. **A4.2 真实合法车道部署 + 首回合可服务**：BLOCKED。真实部署会写生产记录并铸键，超出本 lane 授权；现有证据是合法车道预检 200 + 本地 stub facet 转发。解除条件：提供 dev/staging facade+facet，或明确授权一次生产 ACP 部署并提供首个 `turn_ended`。
2. **gitee remote**：`git@gitee.com:FindDataTechnology/fd-wanxing.git` 及 4 个候选名均 `Auth error: 404 not found`；`origin` 已 push。解除条件：在 gitee 建仓，或给出正确的 gitee remote URL。
3. **真实 rollup 新列**：生产 `rollup_agent_hour` 尚无 `avg_turn_ms/cold_wakes/...`，`rollup_harness_hour` 也不存在；真实 2h 数据走 stats 窗口快照。rollup 默认路径已由本地单测（含旧库升级）覆盖，需部署后才能做“真实 rollup”复跑。

## 6. 勾选分布

- A：`1.1-1.4` 4/4；`2.1-2.4` 4/4；`3.1-3.3` 3/3；`4.1,4.3` 2/2；`4.2` 0/1（BLOCKED）；`5.1` 1/1。合计 **14/15**。
- B：`1.1-1.3` 3/3；`2.1-2.3` 3/3；`3.1-3.2` 2/2；`4.1-4.3` 3/3；`5.1-5.3` 3/3；`6.1` 1/1。合计 **15/15**。
