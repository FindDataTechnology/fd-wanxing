# Tasks: wanxing-mission-roundtrip

## 1. 四元组与 planning 不可变闸（codeable）
- [ ] 1.1 核对 `services/wanxing-facade/missions.js` + `store.js` 的四元组校验与 `draft→planning` 状态流转；补非法输入不落行、planning 后不可改写的单文件红绿对照测试。

## 2. 派发归因与成本硬闸（codeable + env-gated）
- [ ] 2.1 核对 mission-planner 派发路径带 `context_id=mission:<id>`；补派发边界超支具名拒绝的单文件测试（负例：超支仍被派发）。
- [ ] 2.2 fd-prod 真派发一次并核对归因与边界拒绝事件。

## 3. 回写与对账（codeable + env-gated）
- [ ] 3.1 `GET /api/wanxing/v1/missions/:id/writeback` 与结算明细可回溯到原始回合与 settlement 构成；补单文件测试。
- [ ] 3.2 fd-prod 真 mission 跑到 reported 并读回对账明细。

## 4. 基线先红后绿探针与登记
- [ ] 4.1 写 `scripts/probe-wanxing-mission-roundtrip.mjs --scenario A1|A2|A3|A4`，对真库求值并在 2026-12-31 基线（5 行 / 最新 2026-10-12）上先红。
- [ ] 4.2 真 mission 跑通后 A4 转绿；探针与定时读者登记进 `fd-infra-deploy/tools/chain-probes.json`。
- [ ] 4.3 双侧登记 `us-wx-mission-roundtrip.links.changes` 与 `proposal.md: stories:`；跑蓝图门并归档。
