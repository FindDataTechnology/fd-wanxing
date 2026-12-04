# Proposal

## Why

官网首页的「产品向导」副驾（`copilot.js` loader 加载的 embed widget）在**跨域**从 `finddatatech.cloud` 请求 `wanxing.finddatatech.cloud` 时，第二步 `POST /api/wanxing/v1/chat/:slug/visitor-token` **没有 CORS 响应头**，被浏览器拦截 → widget 拿不到匿名凭据 → **整个副驾渲染成空白壳**（真机首页中间那个 420×80 空 iframe 就是它）。

源码 + 真机取证（2026-12-05）：

- `copilot.js`（在 `wanxing.finddatatech.cloud/copilot.js`）：loader 先 `GET /api/wanxing/v1/lines/:line/copilot`（:301），拿到 line/agent 后 `POST base/visitor-token`（:265，`mode:"cors"`、`credentials:"omit"`）。
- `services/wanxing-facade/chat.js`：
  - `GET /lines/:line/copilot`（:509-536）**显式** `res.set("Access-Control-Allow-Origin", "*")`（:513）。
  - `POST /chat/:agentSlug/visitor-token`（:543 起）**读** Origin 做 origin-gating（:563-575 逻辑），但**从不设置 `Access-Control-Allow-Origin`**，也无 OPTIONS 预检处理。
- 真机：`curl -D - -X OPTIONS -H 'Origin: https://finddatatech.cloud' …/visitor-token` → 200 但**无任何 `access-control-*` 头**；浏览器里该请求 `responseStatus: 0`（CORS 拦截）；首页 embed iframe 内容仅 `bodyLen:1`（「✦」）。

后果：官网（及任何跨域嵌入方）的副驾**永远空白**——访客看不到「产品向导」气泡，更无法对话。这是官网「展示」的核心断点之一。同族的 `lines/copilot` 端点做得对（有 CORS），唯独真正发凭据的 `visitor-token` 漏了 CORS，导致第二步跨域失败。

## What Changes

给 `visitor-token` 端点补正确的 CORS，与同族 `lines/:line/copilot` 一致且更严格（它是发凭据的端点）：

1. **响应头**：`POST /chat/:agentSlug/visitor-token` 成功/拒绝响应都带 `Access-Control-Allow-Origin`，但**反射已校验的 Origin**（该端点本就 origin-gate，只回显它**接受**的嵌入 origin；不接受的不回 CORS 头、请求自然失败）。**绝不**用 `*` 配 `Allow-Credentials`（与本端点无 cookie 的设计一致，也不需要 credentials）。
2. **OPTIONS 预检**：为 `visitor-token`（及 embed 会用到的其它 POST，如 ask-answer、turn stream）提供 OPTIONS 处理，回 `Access-Control-Allow-Origin`（反射）、`Access-Control-Allow-Methods: POST, OPTIONS`、`Access-Control-Allow-Headers: content-type`、`Access-Control-Max-Age`。
3. **白名单一致性**：CORS 接受的 origin 必须与 origin-gate 的允许集**同源同数据**（`embedSecret`/嵌入 origin 白名单），不得 CORS 放行的比门允许的更宽。
4. **全 embed lane 排查**：embed widget 用到的**所有跨域端点**（visitor-token、turn surface、ask-answer、SSE stream）逐一确认有 CORS——只补 visitor-token 会让「能启动、不能对话」，等于假修。

## Impact

- 能力：`wanxing-facade` embed 车道（跨域副驾）、CORS 一致性。
- 文件：`services/wanxing-facade/chat.js`（visitor-token + 同族 embed 端点的 CORS/OPTIONS）、可能的 `a2a.js`/`routes.js`（turn/stream/ask 的跨域面）。
- 真源：不改凭据/门语义；只补 CORS 响应与预检。origin 白名单沿用现有 embed origin 配置。
- 风险：低—中——CORS 反射若过宽会放开跨域；必须只反射**已通过 origin-gate 的 origin**，非白名单 origin 不回 CORS。要回归：白名单 origin 的 POST 预检+实际请求都通过、widget 正常渲染；非白名单 origin 仍被拒（无 CORS 头）；`lines/copilot` 的 `*` 不变。
- 负例自证：`Origin: https://finddatatech.cloud`（白名单内）→ OPTIONS 200 带 `Allow-Origin: https://finddatatech.cloud`、POST 成功、副驾渲染出气泡；`Origin: https://evil.example` → 无 CORS 头、浏览器拦、widget 不渲染（且服务端 origin-gate 也拒）。
