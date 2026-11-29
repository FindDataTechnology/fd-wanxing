# Design

## Context

runner 已有 60s 的常驻采样器（读 RSS），也有 `#evictIdleChild()` 的淘汰路径与
`reaped` 事件。温区退温后 child 会被回收，下一次触达按需热起——所以「停掉一个 child」
是安全、可恢复的动作，不是丢状态。

## Goals / Non-Goals

**Goals**：一个吃内存的 idle child 不会拖垮整台 pod；事件可观测。
**Non-Goals**：per-agent 配额/档位；中途杀在跑回合；跨 runner 调度。

## Decisions

### D1 硬顶默认 1024MB，可关

`AGENT_RUNNER_CHILD_MEM_LIMIT_MB`（默认 1024，0=关闭）。整机预算 3328MB、最多 8 个
child；单 child 过 1GB 已属异常，留足正常重型 agent 的空间。

### D2 只在空闲时停；在跑的只告警

杀在跑回合会让调用者收不到结果、却已产生模型成本。v1 对 `activeTurns>0` 只发
`child_mem_exceeded` 并标 `draining`，等它空闲（下一轮或回合结束）再停。
OOM 风险仍在，但不会主动毁单；这是「护栏」不是「硬配额」的边界。

### D3 复用 60s 采样，不新增定时器

护栏在常驻采样器同一轮里执行，读一次 RSS 两用（计费 + 护栏），避免双倍
`/proc` 读取。停止动作走与容量淘汰相同的路径（从 children 移除 + `stop()`）。

### D4 事件先登记后发送

`child_mem_exceeded` 在 observer 的 `EVENT_KINDS` 先登记；否则整批 ingest 被拒
（`minted` 事故的教训）。同时复用既有 `reaped`(reason=mem-limit) 作为处置事实。

## Risks / Trade-offs

- [默认 1GB 误杀合法重型 agent] → 可配；先观察事件再调。若某 agent 常态接近上限，
  应改成 per-agent 预算而不是一刀切。
- [活跃回合不吃护栏] → 已知边界；真正防 OOM 需要 cgroup 硬限，属宿主级改造。

## Migration Plan

1. observer 登记 kind。2. runner 上线护栏（默认开）。3. 观察 `child_mem_exceeded` 事件。
回滚：env 置 0。
