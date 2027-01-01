# Spec: sandbox-execution (delta)

## ADDED Requirements

### Requirement: 真实 ACP 回合承载于 gVisor 沙箱
万星托管的每一条 ACP 回合 SHALL 由已 claim 的 gVisor 沙箱承载，且该回合的隔离/出口/事件证据可由沙箱 id 回查。

#### Scenario: A3 — 真实 harness 回合的回合级证据
- **GIVEN** 万星 facade 部署的一个 agent 收到一次真实 ACP 回合（真 harness，不是探针也不是 fake agent）
- **WHEN** 回合执行完毕
- **THEN** 承载该回合的 pod 内 `/proc/version = Linux version 4.19.0-gvisor`；`GET /api/fleet/v1/sandboxes/:id/egress` 有该回合的 allow/deny 行；`GET /api/fleet/v1/sandboxes/:id/events` 有对应 seq；回合用的模型 key 只出现在平台侧出口网关，沙箱 env 里没有该 key
- **PROBE** `command-succeeds`: `node scripts/probe-sandbox-turn.mjs --scenario A3`

#### Scenario: A4 — 关闭沙箱面必须具名失败（负例自证）
- **GIVEN** 同一回合在关闭沙箱面（`WANXING_SANDBOX_ENABLED=0`）时重跑
- **WHEN** 观察结果
- **THEN** 回合被明确拒绝或失败并具名 `sandbox_plane_disabled`，不静默退回裸跑
- **PROBE** `command-succeeds`: `node scripts/probe-sandbox-turn.mjs --scenario A4`
