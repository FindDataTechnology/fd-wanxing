# Proposal

## Why

萬星的本机用量采集器 `stats-collector`（launchd `com.finddata.stats-collector`，跑在用户机器上）把 Claude Code 等 harness 的会话文件解析成用量行，投给 fleet-observer 的 `/ingest/local`。它的健康状态今天在**三层都看不见**：

**一、投递失败不反映在退出码上（launchd 判绿）。**

`services/stats-collector/collector.mjs:34-75` 的 `runOnce` 在投递失败时返回 `{ delivered: false }`，但：

- `--once` 分支（`:86-88`）：`const out = await runOnce(...); console.log(JSON.stringify(out)); return;`——**退出码 0**。
- `--interval` 常驻分支（`:99-104`）：循环里 `catch (e) { console.error(...) }` 后继续，投递失败只打一行日志。

而本机最好的一道哨 `fd-infra-deploy/tools/check_launchd_agents.py` 的核心判据是 `last exit code`（`:221-261` `exit_code_verdict`）与 `state = running`（KeepAlive）。两者在投递失败时**都不变**：进程正常退出（码 0）、或常驻进程仍在 running。于是「采集器持续投递失败」= **launchd 判绿**。

**二、采集器「没数据」与「死了」在服务端不可分。**

`runOnce` 只在有 events 时才发请求（`:53` `if (events.length)`）。所以：

- 安静机器（没跑 agent）→ 零请求；
- **被误卸/崩溃/退避中的采集器** → 也是零请求。

而 observer 的 `/ingest/local`（`observer.js:371-410`）只落 usage 行，`events.length === 0` 还会被 `400` 拒（`:379`）——**没有任何心跳、没有「collector 最后活跃」记录**。observer 的存活读面 `runnerLiveness`（`observer.js:250`）只覆盖 **runner** 心跳，不覆盖 local 采集器。

三层叠加的结论：**一个持续投递失败的采集器，launchd 绿、服务端无信号**。用户以为用量在采，实际一行都没到——而 `add-stats-plane-v1` 的事故记录里「launchd 被误卸」正是靠**人工复验**才发现的，不是任何读面发现的。

### 为什么现在更要紧

`observe-harness-dimension`（在途）要让萬星按 harness 看用量。采集器是 `local:<harness>` 维度的唯一数据源——它静默失效意味着整条本地用量维度静默清零，而读面与「该 harness 没跑过」同形。

## What Changes

- **投递失败必须反映在退出码上**：`--once` 分支在 `delivered === false` 时 SHALL 以非零码退出，使 launchd 的 `last exit code` 判据能看见。
- **采集器必须发可信的存活信号**：采集器 SHALL 周期性上报一次「我在」（即便无新数据）；服务端 SHALL 记录「该 collector 最后活跃时刻」，使「没数据」与「没运行」可区分。允许空批心跳（放宽 `/ingest/local` 对空数组的处理，或新增一个轻量 beat 端点）。
- **服务端存活读面**：observer SHALL 暴露每个 local 采集器（按 token/identity）的最后活跃时刻与相对龄期，三态（ok / stale / lost）——与既有 runner 存活读面同款，不合并成「absent」。
- **判据**：一条——投递失败时采集器非零退出；一条——无新数据时仍发心跳、服务端记录最后活跃；一条——服务端能分辨「采集器失联」与「没跑新 agent」。

## Capabilities

### New Capabilities

- `local-collector-liveness`：本机采集器的投递结果必须可判（失败→非零退出；存活→周期性心跳），服务端能区分「采集器失联」与「无新数据」。

### Modified Capabilities

无（本仓自有；`fleet-observability` 相关 delta 随实现提交，见 tasks 4.1）。

## Impact

- `fd-wanxing/services/stats-collector/collector.mjs`：`--once` 失败非零退出；发心跳（空数据也发）。
- `fd-wanxing/services/fleet-observer/observer.js`：`/ingest/local` 接受空批心跳并记 collector `last_seen`；或新增 `/beat`；存活读面。
- `fd-wanxing/services/fleet-observer/store.js`：collector 最后活跃存储与查询。
- `fd-infra-deploy/tools/check_launchd_agents.py`：确认 `stats-collector` 的退出码判据会因新的非零退出而生效（无需改，但要在验收里确认它真的报红）。

**Non-goals**：不改采集器的解析逻辑；不改 runner 存活读面；不在本变更里做「自动重装 launchd」（那是运维动作）。只让「投递失败 / 采集器死了」变成可判的可见事实。