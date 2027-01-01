# Tasks: sandbox-turn-in-sandbox

## 1. 沙箱侧入口契约（codeable）
- [x] 1.1 明确 claim 返回的 `entry_path` / `x-sandbox-authorization` / `503 SANDBOX_PLANE_DISABLED` 契约，补 `scripts/test-sandbox-plane.mjs` 反向用例：关沙箱面时入口代理显式 503，不回落宿主 runner。
- [x] 1.2 为 `/api/fleet/v1/sandboxes/:id/entry/*` 补一条带 `x-sandbox-authorization` 的转发测试：观察面 token 不透传、沙箱 runner 收到改写后的 `authorization`。

## 2. 平台侧召唤桥（codeable，paas 仓）
- [x] 2.1 在 `agent-runner/session-plane/` 增加 `wanxing-sandbox` 后端适配器：claim → `/bind` → `/turn` → 释放，凭证走 `x-sandbox-authorization`。
- [x] 2.2 会话事件落进 session log（hash-chained append-only），模型 key 只留在平台侧出口网关；补单文件红绿对照。

## 3. 真实回合验收（env-gated，fd-prod）
- [x] 3.1 写 `scripts/probe-sandbox-turn.mjs --scenario A3|A4`，对真集群上的沙箱 id 求值 `/proc/version`、egress 审计、事件 seq、沙箱 env 无模型 key。
- [x] 3.2 fd-prod 真 harness 回合跑 A3 绿；关沙箱面跑 A4 得 `sandbox_plane_disabled` 红对照。

## 4. 闭环登记与收口
- [x] 4.1 把 A3/A4 探针登记进 `fd-infra-deploy/tools/chain-probes.json` 并绑定定时读者。
- [x] 4.2 双侧登记 `US-SBX-004.links.changes` 与 `proposal.md: stories:`；跑 `check-product-blueprint` 门；归档 change。
