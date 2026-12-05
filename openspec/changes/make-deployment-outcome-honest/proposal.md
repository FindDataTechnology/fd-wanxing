# Proposal

## Why

部署向导最后一步是绿色的「已部署 v{version}」，share 卡是绿色的「可对话」。这两块绿在下面四种情况下**都是假的**：

**一、share 卡的「可对话」不检查 agent 是否被禁用。**
`selfservice.js:129` 的 `chatVerdict` 只看 `visibility`、`paused`、补贴与额度：

```js
if (!entry) return { chatable: false, … };
if (entry.visibility === "private") return { chatable: false, … };
if (entry.paused === true) return { chatable: false, … };
if (subsidyOpen()) return { chatable: true, … };
```

而 `agentState`（`a2a.js:867`）**已经返回了 `disabled: entry?.is_enabled === false`**（注释里写死了 2026-11-24 的事故：探针 agent 被禁用后 share 卡仍是 `chatable:true`）。`selfservice.js:615` 的调用只传 `{slug, visibility: state.visibility, paused: state.paused}`，把 `disabled` 丢了。而对话车道本身（`a2a.js`）会因禁用而 403 `AGENT_DISABLED`。于是：卡片说能聊，点进去 403。

更糟的是这不是罕见路径：`deployToRegistry` 自己记着「新部署首次 toggle 探测早于 runner 监听，注册扫描把 agent disable 掉」（`lib/agent-serving.js:566-575`），然后部署诱发 ladder 再补 toggle。部署刚完成的窗口里，share 卡最可能显示绿而实际被禁用。

**二、「≤5 分钟生效」这个事实被丢掉。**
paas 部署响应带 `effectiveWithinSecs: 300`（`lib/agent-serving.js:66`、`:1041`），但门面 `selfservice.js` 组装响应时没有把它透传（只回 `deployed[] / version`），前端拿不到，于是没有 pending 态——向导只说"已部署"，不说"最多 5 分钟内生效"，用户点进去可能立刻失败。

**三、部署失败的结构化原因被压成一行文本。**
paas 返回很细：`FLEET_AT_CAPACITY`+水位、`HARNESS_NOT_HOSTED`+hosted 列表、`HARNESS_NOT_DECLARED`、`BILLING_KEY_REQUIRED`+`panelUrl`、`INSUFFICIENT_BALANCE`+`panelUrl`。前端 `DeployWizard.jsx` 一律 `d.error?.message || d.error` 显示成一行琥珀文本，`code`/`panelUrl`/`hosted` 全丢；用户看到"余额不足"却不知道去哪个面板充值。

**四、「部署成功但从未有回合」与「部署成功且在跑」同貌。**
`deploy` 200 只等于"registry 写了一行"；`effectiveWithinSecs` 被丢；share 卡不看 enabled。三者叠加，读面对"到底生效没有"没有可判的答案。

这不是体验优化。`chatVerdict` 在 agent 已禁用时输出绿色「可对话」是**可复现的假绿**，直接违反「绿的是真的」这条贯穿全仓的纪律。

## What Changes

- **share 卡必须消费 `disabled`**：`chatVerdict` 增加"registry 已禁用 → 不可对话（附原因）"；调用处把 `state.disabled` 传进去。禁用与暂停是两个不同的操作人动作，文案分开。
- **部署响应透传生效窗口**：门面把 `effectiveWithinSecs` 带回前端；向导结果步显示"已部署，≤N 分钟生效"，并在窗口内标 pending（不是绿色"在役"）。
- **部署失败保留结构化原因**：前端按 `code` 渲染，`panelUrl` 变成可点链接，`hosted` 列表单独列出；未知 code 回落原 message。
- **补一个"部署尝试"留痕**：部署请求的结果（成功/失败 + code）能被一条读面列出，使"部署过但没成"可查，而不是只活在那一刻的 HTTP 响应里。

## Capabilities

### New Capabilities

- `deployment-outcome-truth`：部署结果从后端响应到前端呈现的诚实契约——成功≠生效、禁用≠暂停、失败原因为结构化数据而非一行文本、部署尝试可追溯。

### Modified Capabilities

无本变更窗口内的 delta（`harness-selection` 的 `harnessVerified` 与本变更相邻但不同：那是"验证过没有"，这是"现在能不能用"；如需在 tasks 里按需补）。

## Impact

- `fd-wanxing/services/wanxing-facade/selfservice.js`：`chatVerdict` 加 disabled；响应透传 `effectiveWithinSecs`。
- `fd-wanxing/services/wanxing-facade/a2a.js`：`agentState` 已返回 `disabled`（不用改，确认透传）。
- `fd-wanxing/wanxing-web/src/views/console/DeployWizard.jsx`：结构化错误渲染 + pending 结果步。
- `fd-wanxing/wanxing-web/src/views/console/*`：share 卡消费 disabled 与生效窗口。
- `fd-wanxing/services/wanxing-facade/store.js`：部署尝试留痕表（可选，若做）。
- paas 侧无需改（响应已带 `effectiveWithinSecs` 与结构化 code）。

**Non-goals**：不修首次 toggle 探测竞态本身（那是 `deployToRegistry` 的既有 ladder，属另一议题）；不改禁用/暂停语义；不做部署重试。
