# Tasks

## 1. turns7d cache 失败诚实降级

- [x] 1.1 `a2a.js` 的 `turns7dMap`（`snapshot-cache.js` 实例）：`fallback: new Map()` 改为无 fallback，`get()` 抛错让上层捕获。验证：台账读失败时 `turns7dMap.get()` 抛异常，不再返回空 Map。
- [x] 1.2 `/agents` 端点（约 `:1180`）：捕获 `turns7dMap.get()` 抛错，条目不写 `turns7d` 字段（或写 `turns7d: null, stale: true`），绝不 `?? 0`。验证：台账不可达时返回的条目无 `turns7d` 或 `turns7d:null`，不出现 `0`。

## 2. statusFor 台账不可读返回 unknown

- [x] 2.1 `core.js` 的 `statusFor`：增加第三参数/对象字段 `turns7dUnavailable: boolean`，为真时返回 `"unknown"` 而非 `"idle"`。验证：传入 `{turns7d:0, turns7dUnavailable:true}` 返回 `"unknown"`；普通 `{turns7d:0}` 仍返回 `"idle"`。
- [x] 2.2 `/agents` 端点构造条目时：若 `turns7dMap` 抛错，给 `statusFor` 传 `turns7dUnavailable:true`。验证：台账不可达时条目 `status:"unknown"` 而非 `"idle"`。

## 3. 验收

- [x] 3.1 单测红绿对照：先写「台账缓存失败时 agents 端返回全 0/idle」的失败用例，再修到绿（无 turns7d、status unknown）。
- [~] 3.2 真机（本轮禁止 build，出片后执行）（當前萬星 503 是最佳触发态）：`GET https://wanxing.finddatatech.cloud/api/wanxing/v1/agents` 返回的条目无 `turns7d` 或 `turns7d:null`，`status` 为 `"unknown"`；featured 门不再被全 0 误判。附证据（响应片段）。

## Evidence

- Implementation: fe3067e (rebased implementation commit) (`snapshot-cache.js`, `a2a.js`, `core.js`).
- Red→green: `scripts/test-catalog-status.mjs` — ledger failure published `turns7d:0/status:idle` before, `turns7d:null/status:unknown` after.
- 3.2 real-machine check is deferred to the release window (no build this round); the live 503 window can be re-observed after rollout.
