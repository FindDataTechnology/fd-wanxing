---
lane: feat
---

# Change: sandbox-execution-plane

## Why

万星之所以必须存在，是因为 agent 需要"被跑起来"的地方：隔离、可暂停、可唤醒、可审计、可限额。现状不是这样：

- 生产 `agent-runner-c` 跑的是**平台镜像**（`zhiyantai-platform:sha-4234364`），单 pod 内多会话（`/data` 下多个 `packs-*` 目录），会话之间只靠目录分隔，**没有内核隔离**：一个会话的越权就是整个 pod 的越权。
- 凭证是 pod 级 env 明文（`AGENT_RUNNER_FLEET_BRIDGE_TOKEN`、`AGENT_RUNNER_MEMORY_TOKEN`），任何会话都能读。
- 出口是集群默认的"想连谁就连谁"。2026-12-31 之前 `egress-proxy` 是 `busybox nc -l ... -e /bin/cat` 的**占位**：没有白名单、没有注入、没有审计、没有认证 —— 有 NetworkPolicy 指向它，但它什么都不判。
- 会话状态只有 pod 内部：pod 一删上下文即失；事件只能从 stdout 捞，`wake(sessionId)` 无从谈起。

业界（`kubernetes-sigs/agent-sandbox`、e2b runtime、OpenSandbox、OpenKruise agents、Anthropic Managed Agents / srt）在 2026 年已经收敛出同一组语义：**模板 / 热池 / 认领（claim）/ 稳定身份 / 一会话一隔离单元 / 默认拒网 / 凭证不进沙箱**。万星不需要第二套调度系统，需要的是把这些语义挂到已有的 workload 平面上。

## What Changes

- 新增 `services/fleet-observer/sandbox-plane.js`：沙箱执行面的内核。
  - 表：`sandbox_templates` / `sandbox_leases` / `sandbox_events` / `sandbox_egress_audit`（PG 权威 DDL 追加进 `scripts/sql/fleet-observer.sql`，SQLite 侧幂等自建）。
  - 生命周期：`provisioning → claimed → suspended → resumed → released/failed`；`claim` 先吃 warm pool（`from_pool=true`）再冷启；`suspend` 只删 pod 留 PVC，`resume` 挂回同一 PVC 并 `wake_count+1`。
  - Pod 模板：`runtimeClassName=gvisor`、`automountServiceAccountToken=false`、每 lease 一个 PVC 挂 `/data`、`chown-home` init（与平台侧 runner 一致）、TCP 就绪探针（平台 runner 的 `/healthz` 要凭证，探针只问端口）。
  - 控制器循环（`tick`，默认 3s）：pod 状态抄回 lease、warm pool 保温（受 `poolMaxTotal` 与**磁盘**约束）、TTL 到期转 `suspend`、空闲超期 `release`。
  - 配额：租户并发沙箱上限 → `429 sandbox_quota_exceeded`（显式拒绝，不是排队到超时）。
  - 会话事件：append-only + 按 `seq` 切片重放（`GET .../events?since=`），harness `emitEvent/getEvents` 的落点。
- 新增 `services/sandbox-egress/server.js`：**真** egress 代理。
  - `Proxy-Authorization: Bearer <lease_id>` 认证（lease 必须存在且 `claimed/ready`），一个沙箱偷不到另一个沙箱的出口；observer 不可达时 fail-closed。
  - 按模板 `egress_profile` 的 host/port 白名单判定（精确 + `*.suffix` 通配），CONNECT 用 `host:port`、明文 HTTP 用 Host；默认拒。
  - 白名单条目可携带 `headers`：明文 HTTP 由代理注入凭证，沙箱里看不到 token（TLS 场景显式 `mitm_not_implemented`，不假装支持）。
  - 审计批量回传 observer（allow/deny/error + bytes），配置读失败保留上一份策略（fail-closed）。
- observer HTTP 面新增：模板注册/读取、`POST/GET /sandboxes`、`GET /sandboxes/:id`、`suspend` / `resume` / `DELETE`、`GET|POST /sandboxes/:id/events`、`GET /sandboxes/:id/egress`、`POST /sandboxes/egress-audit`、以及稳定入口 `ALL /sandboxes/:id/entry/*` → `pod:8891`（调用方只认 sandbox id，pod 换了路径不变；`x-sandbox-authorization` 单向上翻成 `authorization`，观察面凭证不透传）。
- 未启用时 `/api/fleet/v1/sandboxes*` 一律 `503 SANDBOX_PLANE_DISABLED`（显式缺能力，绝不静默成"没有沙箱"）；`/sandboxes/health` 无凭证可读，只报 enabled/namespace/templates 计数。
- 部署面（fd-infra-deploy）：`sandbox-plane.yaml` 新增 ServiceAccount/Role（pods + PVC get/list/create/delete，secrets get）、warm 用 ConfigMap `sandbox-egress-allowlist`、`egress-proxy` 从 busybox 占位换成同一个 `fleet-observer` 镜像的另一入口、`session-sandbox` NetworkPolicy 进代码（并把 observer 加入 ingress 来源，否则稳定入口被自己的策略挡住）；observer Deployment 挂 SA 并打开 `WANXING_SANDBOX_ENABLED` + 模板声明。

## 判据口径（本地实测）

- `node --test --test-concurrency=1 scripts/test-sandbox-plane.mjs` → 8/8（含真连 egress 代理的 407/403/200+注入/审计回传）
- 全量 `scripts/test-*.mjs` → 705 pass / 0 fail / 13 skip（含 env-table 的反向检查：新代码的凭证必须走 env 表）
- 线上：claim 冷启与 warm 接管时延、gVisor 生效（pod 内 `/proc/version = 4.19.0-gvisor`）、egress 拒绝/放行、suspend/resume 工作区留存、release 清理，全部在 fd-prod 实测（见上线复核）

## 非目标（本轮明确不做）

- 沙箱内 harness（ACP）的**会话级凭证下发**属 paas 车道：万星提供 `x-sandbox-authorization` 通道与事件 API，平台侧 mint 会话 token 由 paas 改造接入。
- TLS MITM 凭证注入（`inject_mode=mitm`）：接口已留，实现留给 v1.1；v1 只做明文 HTTP 注入 + 白名单放行。
- runner 镜像与平台镜像解绑（薄镜像）属 paas 打包车道。

## 上线复核（2026-12-31，fd-prod 实测）

- 镜像：fleet-observer / egress-proxy 均 `sha-7f38933`（observer pod `fleet-observer-57b69858d6-mnh27`），清单在 fd-infra-deploy `all-services/prod/wanxing-observer.yaml`、`sandbox-plane.yaml`。
- gVisor 生效：沙箱 pod 内 `cat /proc/version` → `Linux version 4.19.0-gvisor`。
- egress 放行：`curl https://mcp.finddatatech.cloud/` → `http=302`（域名钉 127.0.0.1 → egress-forward 边车按 SNI 取目的 → CONNECT 带租约凭证过 egress-proxy）。`api.openai.com` 在该集群出网不可达（连接超时，属网络环境，不是策略问题），审计记 error/deny。
- egress 拒绝：`curl https://example.com/` → 连接失败（exit 7，未钉域名解析公网 IP 后被 NetworkPolicy 丢）；手工对 127.0.0.1:443 发 SNI=example.com → 边车日志 `egress deny example.com:443: proxy 403`，审计落库 `decision=deny reason="not in profile model-egress"`。
- 审计回读：`GET /api/fleet/v1/sandboxes/:id/egress` 返回 8 行（allow 带 bytes_out；deny 1 行）；`GET /sandboxes` 的 `egress.decisions` 汇总 allow/deny。
- 事件切片：`GET /:id/events?since=0` 返回 seq 1,2,3 与 `next_since`；`since=3` 返回 0 条。
- suspend→resume：suspend 200（185ms）→ pod 删除、PVC 保留；resume 200（489ms）→ 约 12s 内 2/2 Ready，`/data/.persist-test` marker 不变（同一 PVC）；resume 后 pod 仍带 hostAliases 与 egress-forward 边车。
- release：pod 与 PVC 均被删（`sbx-ws-*` NotFound）。
- 时延：warm 接管 `from_pool=true` 48–411ms（多次实测 48/105/116/391ms）；冷启（镜像已缓存节点）7.1s；劣化节点 cheap-4（containerd `crictl pull` 单镜像检查 ~40s）冷启必拖过 180s provision_timeout → 新增 `WANXING_SANDBOX_NODE_EXCLUDE=cheap-4`（pod nodeAffinity NotIn），已生效（新 warm pod 落 cheap-5）。
- 期间修复：冷启带 `wait_ms` 时 `waitForReady` 裸调用 ReferenceError → POST /sandboxes 500；改为 `api.waitForReady` 并补回归用例（test-sandbox-plane 共 14 例全绿）。
- 已知限制：sandbox 内 `platform.fd-prod.svc.cluster.local:3100` 被 NetworkPolicy 挡，runner 日志 `fleet-bridge missing: probe failed`（非致命，fleet 桥本版不用）；TLS MITM 凭证注入留 v1.1；沙箱内会话级凭证下发属 paas 车道。
