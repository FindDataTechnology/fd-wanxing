# Proposal

## Why

运行时已经支持第二个 harness（dsh 与 acp-claude-code 两个适配器都在册，packs 部署 API
也已接受并校验 `harnesses:{agentId: name}`），但萬星的控制台在转发部署时把 `harnesses`
丢掉了，舰队卡也不显示实际 harness。结果是「多 harness 运行管理层」只剩运行时不剩产品：
部署者选不了、也看不出某个 agent 跑在哪个底座上。

同时，能力不能裸给：一个为 dsh 写的 pack 未必能在 Claude Code 的 ACP 上工作。选择权
必须有约束、有事实、有诚实标记。

## What Changes

- **包声明**：pack 的 serving 契约可声明支持的 harness 集合 `harnesses`；缺省只支持
  平台默认（dsh）。声明权归包作者。
- **部署者选择**：部署向导按 agent 提供 harness 选择，范围**仅限包声明集合**；缺省
  跟随包声明。跨 harness 切换 = 重新部署，不原地改。
- **ops 探针**：运维面可在声明集合之外选择任一 runner 已托管的 harness，用于验证
  可移植性；该部署在控制台明确标记「实验/未验证」，部署者不可见此入口。
- **诚实标记**：非默认 harness 的部署在首个成功回合前显示「尚未验证」，之后转为正常
  状态；部署成功 ≠ 该 pack 在该 harness 上真的能干活。
- **可观测**：舰队卡与部署详情以次级信息显示实际 harness，不混入健康主徽标。
- **Non-goals**：不做 pack 自动移植/适配；不做同一部署内按回合切换 harness；不改
  计费口径。

## Capabilities

### New Capabilities
- `harness-selection`: 包声明的 harness 能力面、部署选择与约束、ops 探针、可观测与
  「未验证」标记。

### Modified Capabilities

## Impact

- paas `facet` / `gateway/packs.js`：manifest serving 契约增 `harnesses`；部署校验
  override ∈ 声明集合（ops 例外）；descriptor 已能携带 harness。
- fd-wanxing `wanxing-facade/selfservice.js`：透传 `harnesses` 并加廉价形状守卫。
- fd-wanxing `wanxing-web`：向导 harness 选择、舰队卡/详情显示、「尚未验证」标记。
- 运行时无改动（两个 adapter 已存在）。
