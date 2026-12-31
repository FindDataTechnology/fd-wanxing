---
lane: deep
stories: [US-SBX-004]
domain: acp-sandbox
flow_template: tide-env-gated
---

# Change: sandbox-turn-in-sandbox

## Why

万星的沙箱执行面已经真的在集群里跑起来（`sandbox-execution-plane` 13/13 归档、gVisor RuntimeClass 生效、热池接管 48–411ms、egress 白名单/审计/suspend-resume 全部 fd-prod 实测通过），但**「沙箱面能起 pod」不等于「一条 ACP 会话真的跑在沙箱里」**。当前实测基线：

- `observer.runtime_workloads` 91 条，`facade.wanxing_missions` 仅 5 行、最新 2026-10-12；万星从未承载过一次真实 ACP 回合。
- `sandbox-plane` 有 `/api/fleet/v1/sandboxes/:id/entry/*`（把 `x-sandbox-authorization` 单向上翻成 `authorization` 转发到 pod:8891），但没有调用方；paas 侧 `session-plane` 有租约状态机、grant 签名凭证（`facetg1.<payload>.<hmac>`）、模型出口网关、warm pool 与 `session-runner.js`，但 `execution-plane-decoupling` 的 5.3 manager 开关默认 off，生产 `agent-runner-serving` 仍是单 Pod 多会话路径。
- `paas` 仓里对 `WANXING_SANDBOX` 的引用数为 0，两端之间没有一次真实握手。

蓝图 `acp-sandbox.yaml` v2 已把「第三套实现」写入反目标：云端唯一落地后端 = 万星 `sandbox-plane`（pod 生命周期 / egress / 审计）+ paas `session-plane`（会话租约 / grant / 回合日志 / 模型出口）。本 change 打通这两段之间的接缝，让 `US-SBX-004` A3/A4 在真实集群上先红后绿。

## What Changes

1. **沙箱侧会话入口契约**：在 `sandbox-plane.js` / `observer.js` 明确 claim 返回的 `entry_path`、`x-sandbox-authorization` 透传语义与 `503 SANDBOX_PLANE_DISABLED` 关闭态，补一条端到端契约测试证明「关沙箱面时代理显式拒绝，不静默回落到宿主 runner」。
2. **平台侧召唤桥**：paas `session-plane` 增加 `wanxing-sandbox` 后端适配器——claim 万星沙箱 → 用 `entry_path` + grant 签名的 `x-sandbox-authorization` 调沙箱内的 `/bind` `/turn` → 回合事件写入 session log → 释放/归还沙箱。模型 key 只留在平台侧出口网关，不进沙箱 env。
3. **真实回合验收**：用真实 harness（不是 fake agent / 探针）在 fd-prod 跑一次 ACP 回合；从沙箱内取 `/proc/version`、egress 审计行、事件 seq 作为回合级证据，并在 `WANXING_SANDBOX_ENABLED=0` 下重跑得到具名 `sandbox_plane_disabled` 负例。
4. **链探针登记**：把 A3/A4 探针登记进 `fd-infra-deploy/tools/chain-probes.json`（闭环硬约束）。

## Stories

- `US-SBX-004` A3（真实回合在 gVisor pod 内、egress 审计、事件 seq、模型 key 不进沙箱）、A4（关闭沙箱面具名失败，负例自证）。

## Non-Goals

- 不新建第三套沙箱实现；`k8s-agent-sandbox` CRD 路线已退役（集群从未装 controller）。
- 不做计费/facade 门面（属 `us-wx-mission-roundtrip` / M3）。
- 不做 TLS MITM 凭证注入（v1.1 范围）。

## Impact

- `fd-wanxing`: `services/fleet-observer/sandbox-plane.js`, `services/fleet-observer/observer.js`, `scripts/test-sandbox-plane.mjs`
- `paas`: `agent-runner/session-plane/`（新适配器与测试）
- `fd-infra-deploy`: `tools/chain-probes.json`

## 验收口径

见 `acceptance.yaml`：A3/A4 由 `scripts/probe-sandbox-turn.mjs` 在 fd-prod 真集群上求值；本地单文件红绿对照不替代线上判据。
