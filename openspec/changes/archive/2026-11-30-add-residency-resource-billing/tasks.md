# Tasks

## 1. observer：先登记、先能收

- [x] 1.1 在 `EVENT_KINDS` 登记 `resident_sample`、`storage_sample`（发送方上线前先登记）。验证：`scripts/test-fleet-observer.mjs` 的发送方扫描通过；未知 kind 仍整批拒绝。
- [x] 1.2 新增 raw 存储与聚合：`residency_hourly(agent, hour, mem_mb_ms)` 长存、`storage_daily(agent, day, bytes)` 长存；raw 走 14 天保留。验证：迁移单测 + 聚合幂等重算。
- [x] 1.3 读取 API：按 agent 与时间窗返回内存 GB·小时与存储 GB·日；缺测段返回未知。验证：单测覆盖有数据/缺测两态。

## 2. runner：采集

- [x] 2.1 分钟采样器：遍历驻留 children，读 RSS，投 `resident_sample`；共享 pod 按成员均分并标 `shared/members`。验证：`node --check` + 代码复核分组/均分/读不到 RSS 跳过；真机样本随 4.1。
- [x] 2.2 日存储采样：对每个 agent 数据根 `du`，投 `storage_sample`；共享 pod 均分；失败跳过。验证：node --check + 代码复核；真机样本随首日（启动后 5 分钟/每 24h）。

## 3. facade：账单

- [x] 3.4 常驻 CPU SKU：`WANXING_PRICE_RESIDENT_CPU_HOUR`（默认 0.01）计入部署者账单；缺测返回 null。验证：账单单测（5 CPU·h × $0.01）。

- [x] 3.1 单价配置：`WANXING_PRICE_MEM_GB_HOUR`、`WANXING_PRICE_STORAGE_GB_MONTH`；服务端计算，前端不写死。验证：单测覆盖单价/用量/缺测。
- [x] 3.2 部署者账单端点与控制台面板：按 SKU 列用量与金额；未知段明示。验证：端点单测（计价/越权过滤）+ views 测试通过（面板编译与空态）。
- [x] 3.3 扣款闸：`WANXING_BILL_COLLECT` 默认 0；开启后每小时结算昨日账单，先写行后扣款、幂等键 `res:<id>:<day>`、失败留 pending 重试，绝不暂停服务。验证：store 幂等/ pending 单测；采集器代码复核；现网 gate=0 未扣款。

## 4. 上线与对账

- [x] 4.1 上线顺序：observer（登记+表）→ runner（开始发）→ facade（可见）。验证：三处 rollout green（platform-core sha-2c60589、observer/facade sha-326f345）；runner 板 children=0（全温区）时零样本，符合「无驻留进程不记内存」的设计；有子进程时按分钟发。
- [x] 4.2 对账（2026-11-30 实测）：按费率卡直接复算 observer 聚合。样本 mission-planner：内存 0.759023 GB·h × $0.003 = $0.002277；常驻 CPU 0.013775 h × $0.01 = $0.000138；存储 0.018805 GB·日 ÷30×$0.05 = $0.000031；合计 $0.002446。新部署的决策复盘助手也已有读数（0.071825 GB·h / 0.0015 CPU·h）。聚合总量：3 agents 有内存读数、31 agents 有存储读数。
- [x] 4.3 规模复核：计费只读 `residency_hourly`/`storage_daily`；采集替换点见 design D4（host/cgroup 归因仍写同表）。验证：design.md D4。

## Workflow follow-up

- 先默认只可见跑满一个月，再决定是否开 `WANXING_BILL_COLLECT=1`。
