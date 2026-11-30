# Design

## Context

- `gateway/packs.js` 已接受 `harnesses:{agentId:name}`，校验名字形状与「目标 runner 是否
  hosted」；`lib/agent-serving.js` 把 override 写进 descriptor；runner 按
  `entry.metadata.harness` 选 adapter（`dsh` / `acp-claude-code`）。
- 断点：`fd-wanxing/services/wanxing-facade/selfservice.js` 的 `fwdBody` 只白名单
  models/budgets/rhythms，`harnesses` 被丢；控制台没有入口，舰队卡不显示。
- ACP 与 dsh 的能力面不同（技能、工具白名单、persona、凭据模型车道），跨 harness
  的 pack 未必可运行——所以「部署成功」不能等于「可服务」。

## Goals / Non-Goals

**Goals**：选择权有约束（包声明）、有事实（显示实际 harness）、有诚实标记（未验证）。
**Non-Goals**：自动移植、同部署内切换、改计费、改运行时 adapter。

## Decisions

### D1 声明权归包作者：`serving.harnesses`

pack manifest 的 serving 契约新增可选 `harnesses: string[]`，缺省 `["dsh"]`（平台默认）。
部署 override 必须落在声明集合内；这样选择权在了解自己 pack 的作者手里，而不是在
控制台前随手点的人手里。

### D2 部署者在集合内选，缺省跟随声明

向导按 agent 提供选择；不发该字段 = 跟随包声明（与今天的行为一致）。跨 harness 切换
走重新部署，与模型/节奏同一语义，不原地热改。

### D3 ops 可越界探针，但必须显性标实验

运维面允许在声明集合外选择任一 runner 已托管的 harness（用于回答「这个 pack 能不能
跑在 ACP 上」）。该部署在舰队卡与详情带「实验·未验证」标记；部署者面不出现此入口。
理由：越界选择的后果是「可能跑不起来」，这必须有事实产出，不能对客户开放。

### D4 「部署成功 ≠ 可服务」：未验证标记

非默认 harness 的部署，在**首个成功回合**之前显示「尚未验证」。判定用 facade 自己的
用量台账：该 slug 在部署之后存在 `outcome=ok` 的回合即转正常；否则保持未验证。
不新增计数器，也不让控制台去猜。

### D5 显示不抢主徽标

harness 是部署配置事实，不是健康事实。舰队卡把它放在次级信息（slug/模型同级），
与七事实主徽标分开；主徽标仍只出七种之一。

### D6 失败语义照抄现有部署门

未声明、未 hosted、未知 agent → facet 结构化 400，原样透传。控制台不做第二套校验，
只做廉价形状守卫（必须是 `{agentId: string}` 对象）。

## Risks / Trade-offs

- [包作者声明过宽，部署到不兼容 harness] → 未验证标记 + ops 先探针；后续可加
  「按 harness 的最小冒烟回合」作为发布门。
- [ACP 的凭据/模型车道与 dsh 不同，首次部署失败] → 失败在部署阶段可见；ops 探针先撞。
- [旧 pack 没声明] → 缺省 dsh，行为与今天逐字节一致。
- [未验证标记依赖部署时间] → 取 bookkeeping 的部署时间；缺失时退化为「该 slug 是否
  有过成功回合」，并在文档写明这个降级。

## Migration Plan

1. facet 先接受 `harnesses` 声明（无声明=旧行为）。
2. facade 透传 + 形状守卫。
3. 向导与舰队卡上线（默认不改变任何现有部署）。
4. ops 用一个真实 pack 在 ACP 上部署 + 真回合，产出可移植性事实。
回滚：不发 `harnesses` 即回到 dsh。
