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

## 5. 边缘（Caddy）转发了 CORS 头（真机追加取证）

- [ ] 5.1 真机复现：浏览器里 `GET /lines/official/copilot` 返回 200，但响应头 **`access-control-allow-origin` 读到 null**；`POST /visitor-token` 直接 `TypeError: Failed to fetch`（CORS 拦）。说明**不仅** facade 缺 CORS，**wanxing.finddatatech.cloud 前面的 Caddy 也可能没把 `Access-Control-*` 透传给浏览器**（反代默认不保证透传）。
- [ ] 5.2 核对 `fd-infra-deploy/edge/Caddyfile` 的 `wanxing.finddatatech.cloud` block：`reverse_proxy` 是否剥掉/不转发 `Access-Control-Allow-Origin` 等头。若剥掉，需显式透传或在该 block 注入 CORS 头。
- [ ] 5.3 验证：修复后浏览器跨域 `GET lines/copilot` 与 `POST visitor-token` 的响应都带 `access-control-allow-origin: https://finddatatech.cloud`，`Failed to fetch` 消失、副驾渲染。
- [ ] 5.4 与 fd-infra-deploy 侧协同：若需改 Caddy，另提 infra change 或并入 `restore-site-demo-api-route` 的 Caddy 改动一并做。
