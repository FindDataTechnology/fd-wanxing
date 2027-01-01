# 验收实证：沙箱内真回合（sandbox-turn-in-sandbox A3/A4）

日期：2027-01-01（CST） · 集群：cheap（fd-prod） · 变更：`openspec/changes/sandbox-turn-in-sandbox`

## 结论

- **A3 = PASS 11/11**（exit 0）：warm 池沙箱 `sbx-b952acea3b`（node cheap-7，gVisor runtimeClass）内真 harness 回合返回 `pong`，
  egress 审计 2 行 allow（`model-egress.fd-prod.svc.cluster.local` + `api.anthropic.com`），事件 seq 5（`turn_started`,`turn_ended`），
  `/proc/version` = `Linux version 4.19.0-gvisor …`，沙箱容器 env 无模型 key（containers=sandbox,egress-forward，env=26）。
- **A4 = PASS 5/5**（exit 0）：`WANXING_SANDBOX_ENABLED=0` → 健康面 `enabled=false`，claim/turn 路径均具名 503 `SANDBOX_PLANE_DISABLED`
  （lower `sandbox_plane_disabled`），不静默裸跑、不产生租约。

## 命令

```bash
# port-forward svc/fleet-observer 3200 → 13200 后
WANXING_OBSERVER_URL=http://127.0.0.1:13200 \
WANXING_FLEET_TOKEN=$(kubectl -n fd-prod get secret fd-wanxing-probe-env -o jsonpath='{.data.FLEET_OBSERVER_TOKEN}' | base64 -d) \
WANXING_SANDBOX_TEMPLATE=acp-gvisor WANXING_KUBECTL_NS=fd-prod \
node scripts/probe-sandbox-turn.mjs --scenario A3 --wait-ms 90000 --json

node scripts/probe-sandbox-turn.mjs --scenario A4 --json
```

## 线上配置（fd-infra-deploy → fd-prod）

- 部署 `fleet-observer`：image `ccr.ccs.tencentyun.com/yizuo/fleet-observer:sha-27d7475`（sidecar 同 tag）；
  入口 `/entry/*` 转发到沙箱 runner。
- 模板 `acp-gvisor`：image `ccr.ccs.tencentyun.com/finddata/zhiyantai-platform:sha-136c7f8`（含 `/bind` grant 逻辑，
  `session-runner.js` 监听 8891）、runtimeClass `gvisor`、egress_profile `model-egress`、sidecar `fleet-observer:sha-27d7475`、
  `FACET_SESSION_TURN_CMD=["node","/opt/harness-acp/node_modules/@anthropic-ai/claude-agent-sdk/cli.js","-p","--output-format","text"]`、
  `ANTHROPIC_BASE_URL=http://model-egress.fd-prod.svc.cluster.local:8899/llm` + `${grant}` 占位（模型 key 只在出口网关）。
- CM `sandbox-egress-allowlist` 已放行 `model-egress.fd-prod.svc.cluster.local`；netpol `session-sandbox` egress `model-egress:8899`。
- 网关 `model-egress`（deploy `model-egress-d88879cc-z6lgg`）上流 `https://token.finddatatech.cloud`，`requireGrant:true`，
  注入 `authorization`/`x-api-key` 并剥离沙箱自带的 `${grant}`。

## 运行期阻断与修复（2027-01-01 05:2x CST）

A3 早期版本 10/11 通过、`turn-delivered` 失败（504 HARNESS_TIMEOUT）：模型上游 `token.finddatatech.cloud` 持续
429 `Upstream account queue full` / 502。定位为两处外部设施同时退化：

1. `windows-laptop`（100.64.0.10）tailscale 处于 `NoState/NeedsLogin`（service 未带 unattended 模式，客户端断连即停），
   经 LAN SSH（192.168.1.3）发现后用 headscale 预授权 key 重新 `tailscale up --unattended --hostname=windows-laptop`
   恢复在网（direct 192.168.1.3:41641），IP 保持 100.64.0.10。
2. sub2api（ns `sub2api`）openrouter 账号 14/15（`openrouter-main`/`openrouter-new`）绑定的 proxy_id=11
   （`100.64.0.10:31081` → Clash 节点 `美国01|x1.0|AI`）已失效（502）；改绑实测可通的 proxy_id=30
   （`100.64.0.10:31081` 同机 `fx23-美国11|x1.0|Stream`，对 openrouter 200/0.43s）后
   `POST https://token.finddatatech.cloud/v1/messages` 返回 200（deepseek-v4.1-flash，2–3s）。

## A3 报告（原样）

```json
{
  "scenario": "A3",
  "ok": true,
  "checks": [
    {
      "name": "sandbox-plane-enabled",
      "ok": true,
      "detail": "status=200 enabled=true error="
    },
    {
      "name": "sandbox-template-present",
      "ok": true,
      "detail": "wanted=acp-gvisor have=acp-gvisor"
    },
    {
      "name": "claim-sandbox",
      "ok": true,
      "detail": "status=201 id=01MB6YZFX9622537B952ACEA3B state=claimed from_pool=true"
    },
    {
      "name": "lease-ready",
      "ok": true,
      "detail": "state=claimed pod=sbx-b952acea3b node=cheap-7"
    },
    {
      "name": "grant-minted",
      "ok": true,
      "detail": "model-egress-creds.grant_key 签出本会话授信（1h）"
    },
    {
      "name": "sandbox-bound",
      "ok": true,
      "detail": "status=200 bound=true granted=true err=null"
    },
    {
      "name": "turn-delivered",
      "ok": true,
      "detail": "status=200 err=(none) text=\"pong\" body={\"ok\":true,\"sessionId\":\"probe-sbt-myc2t40w\",\"turns\":1,\"output\":{\"text\":\"pong\",\"usage\":null,\"exitCode\":0,\"durationMs\":10383}}"
    },
    {
      "name": "events-have-turn-seq",
      "ok": true,
      "detail": "events=5 seq_before=3 new=2 turn_like=2 new_kinds=turn_started,turn_ended"
    },
    {
      "name": "egress-new-allow-deny-rows-after-turn",
      "ok": true,
      "detail": "rows=2 new=2 turn_rows=2 decisions={\"allow\":2} turn_hosts=api.anthropic.com,model-egress.fd-prod.svc.cluster.local bg=(none)"
    },
    {
      "name": "pod-proc-version-gvisor",
      "ok": true,
      "detail": "proc_version=\"Linux version 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016\""
    },
    {
      "name": "sandbox-env-no-model-key",
      "ok": true,
      "detail": "containers=sandbox,egress-forward env=26 lease_env=true model_key_hits=(none)"
    }
  ],
  "facts": {
    "at": "2026-12-31T21:28:41.120Z",
    "observer": "http://127.0.0.1:13200",
    "session_id": "probe-sbt-myc2t40w",
    "template": "acp-gvisor",
    "health": {
      "enabled": true,
      "namespace": "fd-prod",
      "templates": 1
    },
    "template_found": true,
    "template_egress_profile": "model-egress",
    "claim": {
      "status": 201,
      "id": "01MB6YZFX9622537B952ACEA3B",
      "state": "claimed",
      "from_pool": true,
      "entry_path": "/api/fleet/v1/sandboxes/01MB6YZFX9622537B952ACEA3B/entry",
      "error": null
    },
    "lease": {
      "state": "claimed",
      "pod_name": "sbx-b952acea3b",
      "node": "cheap-7"
    },
    "bind": {
      "grant_key_found": true,
      "grant_preview": "facetg1.eyJz…",
      "response": {
        "status": 200,
        "bound": true,
        "granted": true,
        "error": null
      }
    },
    "turn_baseline": {
      "seq_before": 3,
      "egress_max_ts_before": 0,
      "turn_started_at": 1798752522470
    },
    "turn": {
      "status": 200,
      "error": null,
      "body_head": "{\"ok\":true,\"sessionId\":\"probe-sbt-myc2t40w\",\"turns\":1,\"output\":{\"text\":\"pong\",\"usage\":null,\"exitCode\":0,\"durationMs\":10383}}",
      "text": "pong"
    },
    "events": {
      "status": 200,
      "count": 5,
      "seq_before": 3,
      "kinds": [
        "pool.provisioning",
        "pool.ready",
        "sandbox.claimed",
        "turn_started",
        "turn_ended"
      ],
      "seqs": [
        1,
        2,
        3,
        4,
        5
      ],
      "new_count": 2,
      "new_kinds": [
        "turn_started",
        "turn_ended"
      ],
      "turn_like": [
        {
          "seq": 4,
          "kind": "turn_started"
        },
        {
          "seq": 5,
          "kind": "turn_ended"
        }
      ]
    },
    "egress": {
      "status": 200,
      "count": 2,
      "max_ts_before": 0,
      "new_count": 2,
      "background_hosts": [],
      "turn_rows": 2,
      "turn_decisions": {
        "allow": 2
      },
      "turn_hosts": [
        "api.anthropic.com",
        "model-egress.fd-prod.svc.cluster.local"
      ]
    },
    "proc_version": "Linux version 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016",
    "pod_env": {
      "containers": [
        "sandbox",
        "egress-forward"
      ],
      "env_entries": 26,
      "lease_env_seen": true,
      "model_key_hits": []
    },
    "unbind": {
      "status": 200,
      "bound": false,
      "granted": false
    },
    "release": {
      "status": 200,
      "state": "released",
      "keep": false
    }
  }
}
```

## A4 报告（原样）

```json
{
  "scenario": "A4",
  "ok": true,
  "checks": [
    {
      "name": "health-reports-disabled",
      "ok": true,
      "detail": "status=200 enabled=false templates=0"
    },
    {
      "name": "claim-refused-named-sandbox_plane_disabled",
      "ok": true,
      "detail": "status=503 code=SANDBOX_PLANE_DISABLED lower=sandbox_plane_disabled"
    },
    {
      "name": "turn-path-refused-named-sandbox_plane_disabled",
      "ok": true,
      "detail": "status=503 code=SANDBOX_PLANE_DISABLED"
    },
    {
      "name": "named-code-is-sandbox_plane_disabled",
      "ok": true,
      "detail": "claim=sandbox_plane_disabled turn=sandbox_plane_disabled"
    },
    {
      "name": "no-lease-created-while-disabled",
      "ok": true,
      "detail": "list_status=503 code=SANDBOX_PLANE_DISABLED"
    }
  ],
  "facts": {
    "observer": "http://127.0.0.1:52198",
    "enabled_env": "0",
    "at": "2026-12-31T21:29:03.445Z",
    "claim": {
      "status": 503,
      "code": "SANDBOX_PLANE_DISABLED"
    },
    "turn": {
      "status": 503,
      "code": "SANDBOX_PLANE_DISABLED"
    }
  }
}
```

## 集群读者全绿实录（链探针 4.1，2027-01-01）

- 部署（fd-infra-deploy main）：`all-services/prod/fd-wanxing-sandbox-turn-probe*.yaml` 6 文件；CronJob `fd-prod/fd-wanxing-sandbox-turn-probe` 每日 09:30 CST 顺序跑 A3→A4，镜像 `ccr.ccs.tencentyun.com/finddata/zhiyantai-platform:sha-4234364`，initContainer 从 `infra-telemetry:sha-1b0bb94` 取 kubectl，三片 ConfigMap 内联 esbuild bundle + SQL；`run-probe.sh` 任一场景非 0 即整轮 exit 1，全绿打印 `M2_ALL_PASS`。
- 手工 Job `fd-wstp-manual-1340`（cheap-6）**Complete 1/1，20s**：A3 **11/11 PASS**（session `probe-sbt-mycjyu4n`、lease `01MB7VDYCS041820008D5FDA17`、warm 池 pod `sbx-008d5fda17`@cheap-7，`turn` 200 `pong` 9924ms，events=5、seq_before=3、新增 `turn_started,turn_ended`，egress 2 行 allow `model-egress.fd-prod.svc.cluster.local,api.anthropic.com`，`/proc/version=Linux 4.19.0-gvisor`，沙箱 env 26 项无模型 key）；A4 **5/5 PASS**（enabled=false，claim/turn 均 503 `SANDBOX_PLANE_DISABLED`，不产生租约）；日志结尾 `M2_ALL_PASS`。
- 首轮失败与修复：`fd-wstp-manual-1300` 唯一红项 `turn-delivered` 504 HARNESS_TIMEOUT，根因 sub2api OpenRouter 免费模型当日额度耗尽（accounts 14/15 `free-models-per-day-high-balance`，1000/day，reset 2027-01-02 00:00 UTC）；`fd-wstp-manual-1325` 回合已 200 `pong`，但回合后 `GET events` 偶发 status=0 假红（回查 PG 事件 seq 4/5 已持久化）；因此给只读 GET 加幂等重试 `httpGetJsonRetry`（4 次×1.5s，写操作不重试），重建 bundle 并重新 apply；`fd-wstp-manual-1340` 全绿。验证期间临时把账号 14 的 `deepseek-v4.1-flash` 映射切到付费同名模型，通过后立即还原为 `nvidia/nemotron-3.5-lightning:free`，未保留任何收费映射。
- 复跑单测：`node --test --test-concurrency=1 scripts/test-sandbox-plane.mjs` 16/16；`node scripts/test-session-plane.mjs` 23/23。
