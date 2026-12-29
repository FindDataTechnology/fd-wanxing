# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

源自根 `CONTEXT.md` 的领域词汇，不是新造的画像：

- **部署者（Deployer / 主人）**：把一个或多个 agent 部署成对外服务的组织或个人。四件事：部署、配置
  （节奏/预算/模型）、看账（谁在调、花了多少、赚了多少）、放行（允许清单/主人池/暂停）。今天 v1 的
  部署者用户是万星运营号本身（吃狗粮），产品级按外部租户做。控制台五个 tab 就是他们的工作面。
- **访客（Visitor）**：经登录身份（共享 IdP）使用对话车道的人类调用者。不持键、不直接结算，额度来自
  平台补贴或主人池。嵌入车道的浏览器访客另分两级：宿主递票的租户身份、以及**匿名访客**（短期签名凭据，
  无账户，per-agent vid 记账）。
- **调用者（Caller）**：持 sk- 调用键的程序。经 A2A 车道直连任一公开 agent，按分钟计费、caller-pays。
  **不是 web 用户**——但 web 上的「对接文档」「三种接法」是给他看的。
- **供给方（借用侧）**：不面向本仓 UI。千面 registry、packs 台账、sub2api 计费、agent-runner 是
  **借用契约**（HTTP + env 可重指），本仓不拥有它们的数据。

## Product Purpose

万星（Constellation）是寻数三大平台支柱之一（壹座 Base、千面 FACET、万星 Constellation），定位是 **Agent 云端平台**：让个人和组织把自己的 Agent 部署到云端、持续运行，并与人和其它 Agent 交互。对外一句话是「把 Agent 部署到云端，让它们持续运行并彼此交互」。

它存在的理由是可验证的一条：一个 agent 建好之后，要有人回答「它现在能被人调用吗 / 谁在调 / 收了多少 /
它坏了吗」。这四个问题在本仓有唯一答案——门面（admission + 结算）、观测面（事件主干 + rollup）、
web 门面（目录 / 详情 / 对话 / 控制台）。同时，万星规划承载大规模 Agent 的运行与交互、Agent 相关基础设施的部署与持续完善，以及模型训练与 Ability 强关联等方向；万星词元是万星内部的模型接入与计费子模块。

成功的样子：外部开发者从落地页到跑通第一条 `message/send` 不需要问人；部署者打开控制台一眼知道哪台
agent 在赚钱、哪台坏了；访客点进一张卡片就能和那个 agent 说上话。

## Positioning

**它是 Agent 云端运行与交互平台，不是市场面。** 公开目录列的是**当前已部署、对外服务的实例**，不是可安装的包；包的发现与分发在千面 FACET，Harness 与编排在壹座 Base。万星对访客诚实地说这件事（目录页自带范围说明）。

相邻的东西做不到它这条：一个 iframe 聊天框没有准入内核（补贴/主人池/自带键三级结算）；一个 API 网关
没有 agent 生命周期（暂停/驻留/健康/该跑没跑）；一个 agent 市场不承担对外服务的账。

## Capabilities and Constraints

- **两条车道，一个内核**：API 车道（A2A JSON-RPC 2.0，Bearer 调用键，caller-pays）与对话车道
  （访客登录，平台补贴→主人池→自带键瀑布）。加上嵌入车道（`#/embed/<slug>` widget + `copilot.js`
  loader，跨站 iframe）。三条路同走准入内核，账本以 `channel` 分列。
- **计费是边界事实**：按时长、分钟向上取整；失败回合不计费但仍记账；余额不足即时拒付。费率**不在本仓
  发明**——以计费面板（`token.finddatatech.cloud`）实际结算为准，页面上写"未公开刊列"也不许编数字。
- **状态只有一套词汇**：`status-facts.js` 的七种事实（已暂停/状态未知/持续失败/部分失败/该跑没跑/
  尚无调用/在役）+ 一条优先级链，每个 agent 每处渲染只出一枚主徽标。任何新界面都必须调它。
- **借用契约是纪律**：registry / packs / sub2api / runner 只经 HTTP + env 可重指访问，不做进程内耦合。
  守住它 L3（对外私有交付）才有得谈。
- **对外契约升版要谨慎**：`/api/wanxing/v1/agents`、`/ops/usage`、`/api/fleet/v1/board`、
  `/a2a/<slug>`、`/copilot.js` 都有外部消费者（千面供给脊柱、壹座 ops-console、柏讯工单链、识律控制台）。
  改形状要升契约修订号。
- **中文优先**：站点无 i18n，文案中文写；代码注释与规格中文；标识符英文。
- **对话内容不落库**：会话历史只在浏览器（localStorage），服务端不存内容——这是规格承诺，不是实现细节。

## Brand Commitments

- 平台体系：壹座 Base、千面 FACET、万星 Constellation 三支柱；万星侧以双字方章 + 宋体栈渲染
  （`SiteMark`），印章红 `#A6402F`，与兄弟线的记号成套。
- slug 是公开契约，永不改名；对外品牌名固定为「万星 Constellation」（简体「万星」，英文 Constellation；标识符保持 `constellation`）。
- 页脚固定承载：品牌区、联系（邮箱 + 手机）、平台体系阶梯、入口、使命句、ICP + 公安双备案。
- 与兄弟线的互指：万星页脚链到官网 `/zh/products/constellation/` 与 `/zh/domains/`；其他线经嵌入车道把万星 widget
  挂进自己的控制台。
