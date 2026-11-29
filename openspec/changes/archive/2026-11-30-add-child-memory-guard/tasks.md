# Tasks

## 1. observer：先登记

- [x] 1.1 在 `EVENT_KINDS` 登记 `child_mem_exceeded`（发送方上线前）。验证：发送方扫描与未知 kind 整批拒绝测试通过。

## 2. runner：护栏

- [x] 2.1 `AGENT_RUNNER_CHILD_MEM_LIMIT_MB`（默认 1024，0=关）接入 config。验证：env 缺省/自定义/0 三态单测或代码复核。
- [x] 2.2 60s 采样轮内检查 RSS：空闲超限 → 停该 child + `reaped(mem-limit)` + `child_mem_exceeded`；在跑超限 → 仅事件 + draining。验证：node --check + 代码复核（idle 停/active 标记/其他 child 不动）。
- [x] 2.3 只处置超限 child，不触碰其他 child 与服务。验证：代码复核 + 现网 children 数变化观察。

## 3. 上线

- [x] 3.1 platform-core 滚新镜像（含护栏）；observer 登记随 wanxing 镜像。验证：platform sha-a9d9b58 / observer sha-5de4130 rollout green；serving pod 代码含 child_mem_exceeded，env=1024。
- [x] 3.2 观察首条 `child_mem_exceeded` / `reaped(mem-limit)`。验证（上线窗口）：child_mem_exceeded=0，runner children=0（全温区）——无超限是明确读数，不是没接线。

## Workflow follow-up

- 若出现误杀，调 `AGENT_RUNNER_CHILD_MEM_LIMIT_MB` 或改为 per-agent 预算。
