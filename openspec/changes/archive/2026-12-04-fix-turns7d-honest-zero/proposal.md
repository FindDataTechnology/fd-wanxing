# Proposal

## Why

`contract/wanxing-public-api.v1.json:195` 明写 `turns7d` 是「Honest zero」。实际：

- `a2a.js:684` `turnsCache = createSnapshotCache({ fallback: new Map() })`，`snapshot-cache.js:45` 首次 load 失败即返回空 Map。
- `/agents` 端点 `const turns7d = turns.get(dep.slug) ?? 0`（`:1180`）——台账读失败与「真 0」不可区分。
- `statusFor({turns7d:0, hardStale:false})` 返回 **"idle"**（`core.js:52-57`），于是「读不到活跃度」被断言成「确认空闲」。
- `/status` 端点同理 `turns?.get(dep.slug) ?? 0`（`:1101`）。
- 注意 `/agents` 只对 `listDeployments`/snapshot 失败回 503，对 uses 台账失败不回退（`:1172`）。
- 对照：`/status` 端点的 `turns7d:{value:null,stale:true}` 是真机验证过的诚实降级——说明正确形态存在，只是 `/agents` 逐条没沿用。

真机：萬星 503 时 `/agents` 仍返回 200 但全条目 `turns7d:0, status:"idle"`（而非 `unknown`），导致 `featured-review` 门（要求 `turns7d>0`）和 `orderByActivity` 排序被全 0 误判。

## What Changes

1. `turns7dMap` cache 失败时不返回空 Map，而是抛错让 `/agents` 走 `sourceUnavailable`（503），或保留 last-good 并标记 `stale=true`。
2. `/agents` 逐条 `turns7d`：缓存不可用时不写字段（或写 `null` + `stale:true`），**不造 0**。
3. `statusFor`：对「台账不可读」返回 `unknown` 而非 `idle`（参考 `/status` 的 `stale:true` 逻辑）。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。实现 `wanxing-public-api` 的「Honest zero」与 `fleet-observability` 的诚实降级要求，`.openspec.yaml` 设 `skip_specs: true`。

## Impact

- `services/wanxing-facade/a2a.js`（`turns7dMap` cache、agents 端点用法）。
- `services/wanxing-facade/core.js`（`statusFor` 增加台账不可读判支）。
- 影响人群：萬星目录排序、featured 门、访客看到的活跃度。
