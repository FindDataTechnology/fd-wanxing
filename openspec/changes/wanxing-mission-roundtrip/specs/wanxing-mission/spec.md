# Spec: wanxing-mission (delta)

## ADDED Requirements

### Requirement: 一条真实 mission 从四元组跑到 reported 并可结算对账
萬星 facade SHALL 让一条合法 mission 从四元组创建、planner 派发、成本边界硬闸、到 reported 与 settlement 对账走通，且判据在 2026-12-31 基线（5 行、最新 2026-10-12）上先红后绿。

#### Scenario: A1 — 合法四元组落库与 planning 不可变
- **GIVEN** owner 在控制台提交合法四元组（goal / model / window start<end / costCapMinutes≥1）
- **WHEN** 创建并把 mission 推进到 planning
- **THEN** mission 落库且状态为 draft→planning，非法输入被结构化拒绝且不落行；进入 planning 后四元组不可改写（只允许 abort）
- **PROBE** `command-succeeds`: `node scripts/probe-wanxing-mission-roundtrip.mjs --scenario A1`

#### Scenario: A2 — 派发归因与派发边界成本硬闸
- **GIVEN** 一条 planning 中的 mission 与已部署的 mission-planner（MISSION_PLANNER_SLUG）
- **WHEN** planner 派发执行回合
- **THEN** 派发回合带 `context_id=mission:<id>` 归因；累计消耗达到 costCapMinutes 时在派发边界被拒绝（具名超支错误），不做事后告警充数；负例=超支仍被派发
- **PROBE** `command-succeeds`: `node scripts/probe-wanxing-mission-roundtrip.mjs --scenario A2`

#### Scenario: A3 — reported 与结算明细对账
- **GIVEN** 一条跑完的 mission
- **WHEN** owner 读控制台 mission 详情与结算明细
- **THEN** 状态到 reported 并可见 planner 产物；费用可回溯到该 mission 的原始回合与 settlement 构成；负例=只有「完成」状态、无法对账到回合
- **PROBE** `command-succeeds`: `node scripts/probe-wanxing-mission-roundtrip.mjs --scenario A3`

#### Scenario: A4 — 基线先红后绿
- **GIVEN** 2026-12-31 基线（facade.wanxing_missions 5 行、最新 2026-10-12）
- **WHEN** 按上面 A1–A3 跑一条真实 mission
- **THEN** 表中新增一行并走到 reported——这条判据在基线数据上先红后绿，且新行能按 A3 对账
- **PROBE** `command-succeeds`: `node scripts/probe-wanxing-mission-roundtrip.mjs --scenario A4`
