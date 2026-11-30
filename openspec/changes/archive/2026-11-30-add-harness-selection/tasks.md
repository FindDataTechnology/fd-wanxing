# Tasks

## 1. paas / facet：声明与校验

- [x] 1.1 serving 契约接受 `harnesses: string[]`（manifest schema + 校验）；缺省视为仅平台默认。验证：合法/非法清单测。
- [x] 1.2 部署校验：override ∈ 该 agent 声明集合（缺声明的包拒绝任何非默认 override）；未知 agent/非法名/未 hosted 均结构化 400。验证：gate 测试改判 NOT_DECLARED，并新增 declared-but-unhosted 与 declared-and-hosted 两例（9/9）。
- [x] 1.3 ops 例外：facade 的 ops 通道可带 `x-wanxing-ops: 1` 头（仅随内部凭据可信），仅此路径放行越界；普通身份不可伪造。验证：普通身份越界被拒；ops 放行。
- [x] 1.4 descriptor 携带最终 harness（已有字段），部署详情只读面返回声明集合。验证：部署后 descriptor 读回。

## 2. fd-wanxing facade：透传与守卫

- [x] 2.1 `selfservice.deployPackCore` 透传 `harnesses`，加廉价形状守卫（对象、值为非空字符串、key 在选中 agents 内）。验证：形状错误 400；合法透传。
- [x] 2.2 运维通道：ops 通道带 `x-wanxing-ops: 1`，部署者调用不带。验证：两身份用例。
- [x] 2.3 部署详情/列表富化：返回每个部署的 harness 与「首个成功回合是否已发生」的判定所需字段。验证：单测。

## 3. web：选择与显示

- [x] 3.1 向导按 agent 提供 harness 选择：选项来自包声明集合；缺省「跟随包声明」；不发该字段即旧行为；跨 harness 提示需重新部署。验证：视图用例 + 干跑载荷。
- [x] 3.2 ops 实验通道：新增 `/console/ops/packs/:id/deploy`（需 ops 凭据 + acting 部署者邮箱），仅在运维面/API 可达，部署者面不出现；部署后的舰队卡带「尚未验证」。验证：selfservice 用例（deployer 无 ops 头 / ops 带 x-wanxing-ops）。
- [x] 3.3 舰队卡/详情显示实际 harness；非默认 harness 在首个成功回合前显示「尚未验证」。验证：三态（默认/非默认未验证/已验证）渲染用例。

## 4. 上线与真实探针

- [x] 4.1 发布 facet 与 wanxing 三镜像。验证：facet 部署 sha-0199cbe 内含 HARNESS_NOT_DECLARED/maxHarnesses；wanxing facade/web/observer sha-0b17230；console chunk 含「运行底座/跟随包声明/尚未验证」；均 rollout green。
- [x] 4.2 ops 用真实 pack 在 ACP 上部署 + 真回合（2026-11-30 实测，决策复盘套件）：ops 通道部署 200，descriptor harness=acp-claude-code，runner 监听就位；直投 A2A 回合返回 **ACP Internal error: Failed to authenticate. API Error: 403 "This group does not allow /v1/messages dispatch"**。结论：ACP 链路（适配器/部署/代理）已通，失败点是**自动键所在 group 3 不允许 /v1/messages 车道**。已切回 dsh。
- [x] 4.3 已知限制（2026-11-30 复核并修正归因）：(a) ACP 需 key group 允许 `/v1/messages`——已用 group 20 并按 harness 选组；(b) 带技能 pack 的冷启动 504 根因不是 raw.githubusercontent，而是 85 个技能的 `skill_md_url` 指向已消失的 Gitee 镜像——已把这些正文内联进 registry 并重启，带技能 pack 实测通过；(c) 剩余边界：技能条目带辅助文件（files）的 pack 仍不能部署（registry 单文档注册 vs 市场刻意拒绝降级孪生），属 pack-marketplace future change，非 harness。详见 docs/acceptance-harness-acp-2026-11-30.md。

## Workflow follow-up

- 首个成功回合后复核「未验证」标记是否按时消失；跨 harness 切换只走重新部署。
