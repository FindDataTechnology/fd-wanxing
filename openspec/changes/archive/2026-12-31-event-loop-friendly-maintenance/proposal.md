---
lane: fix
---

# Change: event-loop-friendly-maintenance

## Why

生产 `fleet-observer`（namespace `fd-prod`，cheap-5，SQLite on PVC `/data`）自 2026-12-22 起崩溃循环、事件写入停在 2026-12-22T10:34，直到 2026-12-31 上线 `sha-7a75984` 后仍在 60–75 秒内被 liveness 杀掉。

现场证据（2026-12-31 实测）：

- 旧 pod `fleet-observer-67fc696755-b8tb2` 3h57m 内重启 20 次，事件为 `Liveness probe failed: .../healthz context deadline exceeded`；新 pod `6d7d6cdff9-8jl6l` 启动 74 秒后同样被 liveness 杀。
- 在 pod 内对 `/data/fleet-events.db` 实测：`store.retain(now, 14d)` 单条 `DELETE FROM events WHERE ts < ?` 要删 135,764 行，耗时 **3.3s**（rollupHour 单小时仅 0–2ms）；而 `maintenancePass` 每 60s 由 `setInterval` 同步触发，第一步跑完 rollup 后就在 retention 上把事件循环堵死。
- liveness `/healthz` timeout 3s、period 10s、failureThreshold 3 → 阻塞 >3s 即连续失败 → 容器被杀 → 事务回滚（DELETE 白做）→ 重启 → 60s 后同一幕重演：**保留清理永远跑不完，进程永远活不过一轮**。

`metrics-scrape-cache` 只让重复抓取不再读穿，不解决这条同步长阻塞。

## What Changes

- `services/fleet-observer/store.js`：`retain(nowMs, retentionMs, { limit })` 支持有界分批删除（`limit>0` 时 `DELETE ... WHERE rowid IN (SELECT rowid FROM events WHERE ts < ? LIMIT ?)`）；不传 `limit` 行为与原来完全一致。
- `services/fleet-observer/observer.js`：
  - `createObserver` 新增选项 `retentionBatchRows`（默认 2000）。
  - `maintenancePass` 改为 async：各阶段之间 `await yieldToEventLoop()`（`setImmediate`），retention 循环按 `retentionBatchRows` 分批删除，每批之间让出事件循环；重入保护（`maintenanceRunning`）防止慢 pass 叠跑；`setInterval` 的回调捕获 promise 拒绝。
- 测试（`scripts/test-fleet-observer.mjs`）：新增用例证明大批积压被分成有界批次、且批次之间事件循环真的转了一圈（第一批里排的 `setImmediate` 在第二批发出前已执行）；已有时序类用例改为 `await obs.maintenancePass()`。

## 判据口径（2026-12-31 实测）

- `node --test --test-concurrency=1 scripts/test-fleet-observer.mjs` → `tests 37 / pass 37 / fail 0 / skipped 0`（含新增用例）
- `WANXING_PG_URI=... node --test --test-concurrency=1 scripts/test-deploy-probes.mjs scripts/test-wanxing-stats-pg-degrade.mjs` → `tests 18 / pass 18 / fail 0 / skipped 0`

## 已知遗留

- rollup 的 catch-up 循环（最多 `retentionMs/1h = 336` 轮）与 `statsStore.rollupDay/pruneDetail` 仍是同步调用，本次只按实测数据（每轮 0–2ms，整轮 ≤1s）留作已知项；数据量再长一个量级时同样需要分批让出。
- 上线后需在 prod 复核：新 pod 不再被 liveness 杀、`/healthz` 与 `/metrics` 在 maintenance pass 期间保持响应、`/data/fleet-events.db` 旧积压被清掉且 ingest 恢复。

## 上线复核（2026-12-31，prod `fd-prod`）

- `fd-wanxing@24a621a` → `images` run 52855357788 绿、cheap9 中继到 ccr → `fd-infra-deploy@98e906fb` 把 `fleet-observer`/`wanxing-facade` 滚到 `sha-24a621a`，ArgoCD `all-services-prod` 两个 Deployment/Service 均为 Synced+Healthy。
- 新 pod `fleet-observer-cd98468bc-h4h2l`：启动 23:12:25Z，到 23:22Z 连续 0 重启、Ready=true（旧 `sha-7a75984` pod 每 60–75s 被 liveness 杀一次，3h57m 重启 20 次）；login 后唯一两次 `Unhealthy` 在 23:15:15–18Z（一次约 4.4s 的瞬时阻塞），此后未再出现。
- 事实校正：prod observer 的**事件库后端是 PG**（env `WANXING_PG_URI`，pg-sync 同步驱动，每次 PG 往返都阻塞主线程），`/data/fleet-events.db`（181MB、236,798 行）是切 PG 前遗留的旧 SQLite 文件、已无写入（最后写入 2026-12-22）。因此上面 3.3s 的 `retain` 实测来自旧 SQLite 文件，不是线上读写路径；线上 `retain` 本轮只删了 10–17 行。pg-sync 会把 `rowid` 改写为 `ctid`，分批删除在 PG 上同样成立。
- 仍然成立的部分：`maintenancePass` 在 pg-sync 下每个查询都同步阻塞主线程，拆成 async + 阶段间/批间让出后，event loop 每轮都能处理探针；是否完全归因于本次改动仍需在后续迭代里加事件循环延迟观测来证实（本轮只有「0 重启 + 探针无连续失败」的观测证据）。

### 本轮另发现的 infra 风险（不在本 change 范围）

- cheap-5 上 `node-debugger-privileged/image-gc-cheap5`（每 5 分钟、`THRESHOLD` 默认 65%、`crictl rmi --prune`）会把「刚拉下来、还没有容器引用」的新镜像当垃圾删掉：本次 rollout 新镜像在 06:55 拉齐后被 07:00 的 GC 删掉（日志 `Deleted: ccr.ccs.tencentyun.com/yizuo/fleet-observer:sha-24a621a`），kubelet 重新拉取耗时 16m43s。为让本次上线完成，临时 `suspend=true` 了该 CronJob，pod 就绪后已恢复（`suspend=false`）。
