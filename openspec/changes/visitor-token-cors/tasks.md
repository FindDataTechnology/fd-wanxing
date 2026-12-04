# Tasks

## 1. 编目 embed 车道跨域端点

- [ ] 1.1 列出 `copilot.js` / `EmbedView` 会跨域打的所有端点（visitor-token、turn surface POST、ask-answer、SSE stream，可能还有 history/own-key）。逐个标注：现有没有 CORS。
- [ ] 1.2 与 `GET /lines/:line/copilot`（已有 `*`）对照，确认哪些缺。

## 2. visitor-token CORS + 预检

- [ ] 2.1 `POST /chat/:agentSlug/visitor-token`：响应（成功/拒绝都）反射**已校验通过 origin-gate 的 Origin** 到 `Access-Control-Allow-Origin`；非白名单 origin 不设。
- [ ] 2.2 为 `visitor-token` 及 embed 用到的所有 POST 加 `OPTIONS` 处理：反射 Origin + `Allow-Methods: POST, OPTIONS` + `Allow-Headers: content-type` + `Max-Age`。
- [ ] 2.3 不得在无 credentials 设计下用 `*`+`Allow-Credentials` 组合；不需要 credentials 的端点可考虑 `*`（若原 origin-gate 不依赖 cookie），但发凭据的端点优先**反射白名单 origin**。

## 3. 与 origin-gate 同源

- [ ] 3.1 CORS 允许的 origin 集合 == origin-gate（`embedSecret` / embed origin 白名单）允许集；审查「CORS 放行但不校验」或「校验但不放 CORS」的不一致。

## 4. 验收与负例

- [ ] 4.1 真机：`curl -X OPTIONS -H 'Origin: https://finddatatech.cloud' …/visitor-token` → 200 带 `Access-Control-Allow-Origin: https://finddatatech.cloud`；POST 同 origin → 成功。
- [ ] 4.2 真机 ego：官网首页副驾 iframe **渲染出「产品向导」气泡并展开可对话**（不再是空白壳 / bodyLen 1）。
- [ ] 4.3 负例：`Origin: https://evil.example` → 无 `Access-Control-Allow-Origin`（浏览器拦），且服务端 origin-gate 拒。
- [ ] 4.4 全 embed lane：启动后发一轮对话、触发一个 ask，均跨域成功（不只启动）；`lines/copilot` 的 `*` 保持不变。
- [ ] 4.5 回归：非 embed 的 same-origin 调用、其它 facade 端点行为不变。
