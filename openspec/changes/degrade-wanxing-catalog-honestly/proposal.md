# Proposal

## Why

`wanxing-facade` spec 要求缓存快照在源不可达时服务 last-good，硬陈旧窗（5 分钟）后显式降级为 source-unavailable，而不是无限期 stale；`wanxing-borrowed-contracts` 也要求 503 而非空列表冒充「没有可部署的包」。但实际的失败路径不是这样：

- 当名字/可见性腿（mcp-registry）读失败时，`services/wanxing-facade/a2a.js:412-444` 的 `refreshEntrySnapshot()` 把逐 agent 兜底读 `filter(Boolean)` 成空集合后当作成功写进 `entrySnapshot.byPath` 并 `ready=true`；`54` 行后的目录循环对 `!entry` 直接 `continue`，最终 `:1241` 返回 `{"agents":[]}` **HTTP 200**。
- 真机（2026-12-04 19:16 UTC，registry 故障窗口）：`https://wanxing.finddatatech.cloud/api/wanxing/v1/agents` 返回 `{"agents":[]}` 200、无 503；同一刻平台内部 `/api/packs/internal/deployments` 有大量真实行，facet 同步返回 32 条全 `unknown/undeployed`。一次几分钟的 registry 抖动就让整个公开分身目录对所有访客消失，且下游脊柱据此发布更强的错误结论（undeployed）。registry 恢复后同端点 27 条、含 `serving`，证明是降级形态问题而非目录逻辑。
- 同一根因的第二个出口：registry 不可达且无缓存时，A2A 路由把「registry 不可读」当「agent 不存在」返回 404 `AGENT_NOT_FOUND`，冷缓存/重启后外部调用方会把抖动读成不存在。

## What Changes

- **目录降级诚实**：`refreshEntrySnapshot()` 在「列表读 + 逐 agent 兜底读」全部失败时，不得把空集合写成 `ready`；硬窗内服务 last-good，超硬窗返回显式 source-unavailable（503），绝不 200 空表。
- **A2A 区分两类失败**：「registry 不可读」（可重试的服务错误）与「agent 确实不存在」（404）。
- **探针补判据**：serving probe 增加「部署账本非空但公开目录为空/全 unknown」= violation（不能用「0 agent」判成「从未部署」）；登记为定时读者。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。实现既有 `wanxing-facade`（snapshot 降级）与 `wanxing-borrowed-contracts`（503 不空表）需求，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/wanxing-facade/a2a.js`：`refreshEntrySnapshot`、目录返回、A2A 错误码。
- `scripts/probe-serving-chain.py`：新增账本非空 vs 目录为空的判据。
- `fd-infra-deploy/tools/chain-probes.json`：登记该判据为定时读者（跨仓，随实现一并提）。

**Non-goals**：不改谦面脊柱投影（paas 侧另立 change）；不把 registry 故障本身当产品缺陷。
