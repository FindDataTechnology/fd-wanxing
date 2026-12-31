---
lane: deep
stories: [us-wx-mission-roundtrip]
domain: wanxing
flow_template: tide-env-gated
---

# Change: wanxing-mission-roundtrip

## Why

萬星已经有 91 个 runtime workload、完整 observer 运行面、facade 控制台、mission 四元组与 writeback 接口，但**「萬星承载云端职责」还没有一条真实业务负载跑完的证明**：

- `facade.wanxing_missions` 基线只有 5 行、最新一行停在 **2026-10-12**（reported 2 / draft 1 / failed 1 / aborted 1），两个多月没有新 mission 走到 `reported`。
- mission-planner（`MISSION_PLANNER_SLUG`）的派发归因 `context_id=mission:<id>` 与派发边界成本硬闸没有一条端到端对账证据；结算明细无法回溯到原始回合。
- 内部狗粮口径（用户 2026-12-31 裁决）：先让内部真实运行跑通一条 mission 并可对账，不做外部租户计费/配额新特性。

蓝图 `wanxing.yaml` v41 新增 `us-wx-mission-roundtrip`（A1–A4），A4 直接锚到上述基线，保证判据在真实数据上先红后绿。

## What Changes

1. **四元组与 planning 不可变闸**：`services/wanxing-facade/missions.js` + `store.js` 保证合法四元组落 `draft→planning`，非法输入结构化拒绝不落行，进入 planning 后除 abort 外不可改写（A1）。
2. **派发归因与成本硬闸**：planner 派发回合带 `context_id=mission:<id>`；累计消耗达到 `costCapMinutes` 时在派发边界具名拒绝，不靠事后告警（A2，含超支仍被派发的负例）。
3. **回写与对账**：report 回写后状态到 `reported`，控制台详情与结算明细能回溯到该 mission 的原始回合与 settlement 构成（A3，含「只有完成状态、无法对账」负例）。
4. **真实 mission 探针**：`scripts/probe-wanxing-mission-roundtrip.mjs` 对 fd-prod 真库求值 A1–A4，基线 5 行 / 最新 2026-10-12 下先红，跑通一条真 mission 后转绿（A4）。
5. **链探针登记**：探针与定时读者登记进 `fd-infra-deploy/tools/chain-probes.json`。

## Stories

- `us-wx-mission-roundtrip` A1–A4。

## Non-Goals

- 不做外部租户计费、配额、多租户隔离新特性（内部狗粮口径）。
- 不改 `sandbox-plane` / `session-plane` 的接缝（属 M2 `sandbox-turn-in-sandbox`）。
- 不碰 `www.finddatatech.cloud` 522 故障（独立运维车道）。

## Impact

- `fd-wanxing`: `services/wanxing-facade/missions.js`, `services/wanxing-facade/store.js`, `scripts/probe-wanxing-mission-roundtrip.mjs`, `scripts/test-wanxing-pg.mjs`
- `fd-infra-deploy`: `tools/chain-probes.json`

## 验收口径

见 `acceptance.yaml`：A1–A4 由 `scripts/probe-wanxing-mission-roundtrip.mjs` 对 fd-prod 真库求值。
