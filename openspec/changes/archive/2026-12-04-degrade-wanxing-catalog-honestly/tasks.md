# Tasks

## 1. 目录降级诚实

- [x] 1.1 `services/wanxing-facade/a2a.js` 的 `refreshEntrySnapshot()`（当前 `:412-444`）：列表读失败且逐 agent 兜底读也全失败时，不得把空集合写成 `ready=true`。硬陈旧窗内保留并服务 last-good 快照；超硬窗返回显式 source-unavailable（503），MUST NOT 返回 200 空表。验证：注入 registry 全失败 → `/api/wanxing/v1/agents` 返回 503 或非空 last-good，绝不 `{"agents":[]}` 200。
- [x] 1.2 目录循环（`:1167-1168` / `:1241`）：仅当源真正返回「零个公共 agent」时才允许空列表；源不可读时走上一条的显式降级。验证：源不可读与源返回空两种状态返回不同结果。
- [x] 1.3 A2A 错误码：registry 不可读且无缓存时，返回可重试的服务错误（如 503 `REGISTRY_UNAVAILABLE`），与「agent 不存在」的 404 `AGENT_NOT_FOUND` 区分。验证：冷缓存下注入 registry 失败，错误码不是 `AGENT_NOT_FOUND`。

## 2. 探针补判据

- [x] 2.1 `scripts/probe-serving-chain.py`：新增判据「平台内部 deployments 非空、但公开目录为空或全 unknown」= violation；不再把 `agents == 0` 一律判 NOT_ELECTRIFIED。验证：构造 deployments>0 + 目录空 → 探针退出码表 violation。
- [x] 2.2 在 `fd-infra-deploy/tools/chain-probes.json` 登记该判据为定时读者。验证：`check_chain_probes.py` 机检通过，读者在跑。

## 3. 验收

- [x] 3.1 单测红绿对照：先写「源失败→200 空表」的失败用例，再修到绿（返回 503/last-good）。
- [~] 3.2 真机：在可控故障窗口（或 mock）下验证公开目录不消失、A2A 错误码可区分；恢复后目录回到正常列表。留证据（响应片段 + 退出码）。**真机证据待集群内定时读者/手动 probe 复验**（本机仅有 mock/单测证据；reader 已登记在 fd-infra-deploy/tools/chain-probes.json）。

## Evidence

- Implementation: cce7278 (`refreshEntrySnapshot` refuses to publish an empty READY snapshot; `REGISTRY_UNAVAILABLE` vs `AGENT_NOT_FOUND`), follow-ups c336709 (hard-window re-read) and 44a9e9e (task 2.2 reader).
- Probe criterion: `scripts/probe-serving-chain.py` `_empty_catalog` — deployments>0 + empty/all-unknown catalog = VIOLATION (self-test cases at the file tail).
- Reader registered in `fd-infra-deploy/tools/chain-probes.json` (`fd-wanxing-serving-chain-probe`).
