---
lane: deep
stories: [us-wx-local-cloud-migration]
domain: wanxing
flow_template: tide-env-gated
---

# Change: wanxing-migration-rehearsal

## Why

万星对外最硬的一句是「同一个东西，本地能跑、云端也能跑」。但到 2027-01-01 为止，这条链上没有任何可复现证据：

- 本机 `~/.facet/packs` 在册只有 `facet-steward-team` 一个 pack，云端公开目录 28 个 agent（含柏讯金融 pack 4 个）——**两端没有同源 pack**，「同一个 pack 两处跑」这件事连前置条件都不成立；
- 全线的端到端探针只有一条（部署→调用→计量→结算 chain probe），没有任何探针证明「本地产物与云端产物一致、账能对上」；
- 证据覆盖审计（`docs/audit/wanxing-evidence-coverage-2027-01-01.md`）显示：蓝图 66 条 story 全部声明 `ready`，但 **0 条绑定可执行探针**，66 处 change 引用在仓里解析不到。

没有这条证据，产品叙事就只能停在「架构上支持」，无法交给对外侧使用。

## What Changes

1. **同源前置（A1）**：把目标 pack（默认柏讯金融 `pack-wire`）装到本机，使本地在册 pack 与云端已部署 pack 出现同一个身份；探针按 pack 前缀比对两端。
2. **云侧在役（A2）**：从万星公开目录确认目标 pack 的实例在册、状态可读；公开面不可用（如 502）时如实红，不拿缓存冒充。
3. **本地真回合（A3）**：通过 `LOCAL_TURN_CMD` 在本机跑一次真回合，产出可核对 JSON；未提供入口时 skip，不伪造。
4. **云侧真回合（A4）**：用调用键经 `/a2a/<slug>` 打一次真回合；账对照（usage/settlement 回溯到该回合）仍由 `wanxing-mission-roundtrip` A3 承担，本 change 不重复实现。
5. **证据包**：演练结束后落 `docs/audit/migration-rehearsal-<date>.md`，含两端产物 hash、差异清单与逐条归因、账对照（±10% 判据）。

## Stories

- `us-wx-local-cloud-migration`：同一份声明，本地与云端各跑一次并可对照。
- 蓝图登记：本 change 立时该 story 尚未写入 `paas-tide/product-blueprints/wanxing.yaml`，需在 v44 补登（本期只做内部证据，不动对外口径）。

## Non-Goals

- 不在万星里实现"本地运行时"：本地一端就是 facet/壹座，万星只做纳管（ADR-0005 借用契约纪律）。
- 不做对外进度页、公开口径、宣传素材（属对外宣传侧）。
- 不改 `/api/wanxing/v1/*` 与 `/api/fleet/v1/*` 的契约形状。

## Impact

- `fd-wanxing`: `scripts/probe-wanxing-migration-rehearsal.mjs`、`docs/audit/migration-rehearsal-*.md`
- 本机环境：`~/.facet/packs`（装目标 pack）

## 验收口径

见 `acceptance.yaml`：A1–A4 由 `scripts/probe-wanxing-migration-rehearsal.mjs` 逐场景求值；A1/A2 可无凭据跑，A3/A4 需 `--execute` 与对应输入。
