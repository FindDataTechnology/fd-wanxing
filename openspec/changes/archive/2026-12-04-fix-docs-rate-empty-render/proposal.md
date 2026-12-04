# Proposal

## Why

公开的 A2A 对接文档（`#/docs`，外部调用方读它决定怎么付费调用）在「当前生效费率」处渲染出一个**空的括号**——调用方看不到自己按什么单价付费，而这恰恰是计费透明最该清楚的地方。

真机取证（2026-12-04，ego-browser，`wanxing.finddatatech.cloud/#/docs`）：

- 正文渲染：`…按分钟计费、分钟向上取整（当前生效费率 ）。` ——`当前生效费率` 后是**空白**，没有金额、也没有「暂不可用」。

代码取证（`wanxing-web`）：

- `DocsView.jsx:34`：`{rate ? <>（当前生效费率 <span data-testid="billing-rate">{rate.text}</span>）</> : "（费率读数暂不可用，见计费面板）"}`——意图是「有费率就显示金额，没有就诚实说暂不可用」。
- 但 `StatusStrip.jsx:61-68` 的 `rateCaliber()` 在 `per_min_usd === 0` 时返回 **`{ perMinUsd: 0, text: null }`**——这是一个**真值对象**。于是 `rate ?` 取真分支，`{rate.text}` 是 `null` → 渲染出空 `（当前生效费率 ）`，**永远不会走到 else 的「暂不可用」诚实文案**。
- 同理 `tokenCaliber` 在 0 时返回 `{ text: "已含在分钟价内" }`（这个是对的），但 `rate` 的 0 情形漏了文字。

后果：调用方读到「当前生效费率 」空白，不知道该付多少、也看不出是「免费 0」还是「读不到」——与 [[judge-domain-must-not-narrow-beneath-its-name]] / 本仓 [[degrade-wanxing-catalog-honestly]] 同族的「空/零/不可得混淆」，且这里连「不可得」的诚实分支都被一个 truthy-but-empty 值短路了。

## What Changes

1. **`rateCaliber` 的 0 情形给诚实文本**：`perMinUsd === 0` 时返回 `text: "0（分钟费全免）"` 或等价（明确「0」而非 null），或返回 `null` 让上游走「暂不可用」分支——二选一，**不得**返回 truthy-with-null-text。与 `tokenCaliber` 的 0 情形（「已含在分钟价内」）口径一致。
2. **`DocsView` 渲染判空按 text 而非对象**：`rate?.text ? … : …`（用 `rate?.text` 而非 `rate` 做真值判断），确保任何「对象存在但 text 为空」都退到诚实分支。
3. **同类排查**：`DocsView.jsx:115/119` 其它用 `rate?.text ? …` 的分支已按 text 判，但与 :34 不一致——统一为按 `text` 判，避免再次 truthy-object 短路。

## Impact

- 能力：`wanxing-web` 文档面（A2A 对接一页纸）、计费读数呈现。
- 文件：`wanxing-web/src/components/StatusStrip.jsx`（`rateCaliber` 0 情形）、`wanxing-web/src/views/DocsView.jsx:34`（按 `rate?.text` 判空）。
- 真源：不改计费后端；只改前端读数呈现。`per_min_usd` 的真实来源不变。
- 风险：低——纯展示。要回归：费率 >0 显示 `$X / 分钟`；费率 =0 显示明确「0/全免」或「暂不可用」（二者择一并一致）；读数 stale/缺失仍显「暂不可用」。
- 负例自证：构造 `per_min_usd: 0` → 页面显示「0（分钟费全免）」或「暂不可用」，**不**出现空 `（当前生效费率 ）`；构造 `per_min_usd: 0.05` → 显示 `$0.05 / 分钟`；构造 stale → 「暂不可用」。
