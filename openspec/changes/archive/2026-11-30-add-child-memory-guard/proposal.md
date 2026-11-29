# Proposal

## Why

一个失控的 child 可以在被温区淘汰之前把整个 runner pod 的内存顶到 OOM——一炸就是整台
机器、同 pod 的几十个 agent 一起躺。现有机制只有「整机 3328MB 预算 + 淘汰最闲」，
它是**调度**，不是**防炸**：最闲的那个不一定是吃内存的那个。

## What Changes

- runner 每分钟检查每个驻留 child 的 RSS；超过硬顶（`AGENT_RUNNER_CHILD_MEM_LIMIT_MB`，
  默认 1024，0=关闭）时：
  - **空闲** child：立即停掉（退温区，下次触达热起），发 `reaped`(reason=mem-limit)
    与 `child_mem_exceeded` 事件；
  - **有回合在跑** child：不中途杀（不毁调用者的回合），只记一条 `child_mem_exceeded`
    并标 `draining`，下一轮它空闲时再停。
- observer 先登记 `child_mem_exceeded` 再允许发送。
- **Non-goals**：不做 per-agent 核数/内存配额（产品决定，等真实客户与宿主级复用）；
  不中途杀在跑回合；不改计费。

## Capabilities

### New Capabilities
- `child-memory-guard`: 单 child 内存硬顶的检测、处置与可观测事件。

### Modified Capabilities

## Impact

- paas `agent-runner`：60s tick 内新增护栏；一个 env 旋钮。
- fd-wanxing `fleet-observer`：EVENT_KINDS 增 `child_mem_exceeded`（仅登记）。
- 无计费/账本变化。
