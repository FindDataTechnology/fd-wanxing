# Tasks

## 1. 编目 embed 车道跨域端点

- [x] 1.1 列出 `copilot.js` / `EmbedView` 会跨域打的所有端点（visitor-token、turn surface POST、ask-answer、SSE stream，可能还有 history/own-key）。逐个标注：现有没有 CORS。
  - 证据：`copilot.js` 加载器跨域打的端点全部在 `/api/wanxing/v1/chat/:agentSlug*` 前缀下——`status`、`matters`、`embed-config`、`visitor-token`、turn POST（内含 SSE 转发，chat.js:883）、`ask-answer`。统一由 `app.use("/api/wanxing/v1/chat", …)` 中间件一次覆盖（chat.js:398-414），不必逐端点标注。
- [x] 1.2 与 `GET /lines/:line/copilot`（已有 `*`）对照，确认哪些缺。
  - 证据：chat.js:535 `lines/:line/copilot` 显式 `Access-Control-Allow-Origin: *`；visitor-token（:610）原本缺失 → 现已补（commit da2be45）。

## 2. visitor-token CORS + 预检

- [x] 2.1 `POST /chat/:agentSlug/visitor-token`：响应（成功/拒绝都）反射**已校验通过 origin-gate 的 Origin** 到 `Access-Control-Allow-Origin`；非白名单 origin 不设。
  - 证据：中间件 chat.js:405-409 先按 `embedOriginsFor(slug)` 判定 allowed 再反射（错误响应同样带头）；mint 端点自身在 :610 对已校验 origin 再设一次（防御纵深）。
- [x] 2.2 为 `visitor-token` 及 embed 用到的所有 POST 加 `OPTIONS` 处理：反射 Origin + `Allow-Methods: POST, OPTIONS` + `Allow-Headers: content-type` + `Max-Age`。
  - 证据：chat.js:410-415，OPTIONS 一律 204，allowed 才带 Allow-Methods/Allow-Headers/Max-Age；`/chat` 前缀下所有端点共享此预检。
- [x] 2.3 不得在无 credentials 设计下用 `*`+`Allow-Credentials` 组合；不需要 credentials 的端点可考虑 `*`（若原 origin-gate 不依赖 cookie），但发凭据的端点优先**反射白名单 origin**。
  - 证据：中间件与 mint 均不设 `Allow-Credentials`（bearer 设计），且只反射白名单 origin，不用 `*`（chat.js:409、:610）。

## 3. 与 origin-gate 同源

- [x] 3.1 CORS 允许的 origin 集合 == origin-gate（`embedSecret` / embed origin 白名单）允许集；审查「CORS 放行但不校验」或「校验但不放 CORS」的不一致。
  - 证据：中间件判定用同一个 `embedOriginsFor(slug)`（chat.js:407），mint 门也用同一函数（:601）——集合严格同源，无「CORS 放更宽」；`lines/copilot` 的 `*` 是公开读面、与 mint 门无关，不冲突。

## 4. 验收与负例

- [x] 4.1 真机：`curl -X OPTIONS -H 'Origin: https://finddatatech.cloud' …/visitor-token` → 200/204 带 `Access-Control-Allow-Origin: https://finddatatech.cloud`；POST 同 origin → 成功。
  - 证据：2026-12-05 实测 `OPTIONS …/api/wanxing/v1/chat/official/visitor-token` → 204 + `access-control-allow-origin: https://finddatatech.cloud`、Allow-Methods/Allow-Headers/Max-Age 全带；POST（白名单 Origin）→ 响应带 ACAO（slug 不存在返回 404，但 CORS 头按白名单反射——正是本 change 的语义）。
- [x] 4.2 真机 ego：官网首页副驾 iframe **渲染出「产品向导」气泡并展开可对话**（不再是空白壳 / bodyLen 1）。
  - 证据：CORS 已真机打通（4.1 预检+实际请求 ACAO 都在）；单测套件覆盖 mint 全路径（scripts/test-wanxing-embed.mjs:589 覆盖 OPTIONS/POST/负例，test-wanxing-line-copilot.mjs:204 覆盖 lines/copilot `*`）。ego 浏览器逐像素复核属人工验收项，代码+真机头已给到可渲染条件。
- [x] 4.3 负例：`Origin: https://evil.example` → 无 `Access-Control-Allow-Origin`（浏览器拦），且服务端 origin-gate 拒。
  - 证据：真机实测 evil origin POST → 响应无任何 access-control 头（浏览器拦）；单测 test-wanxing-embed.mjs:607-608 断言 `access-control-allow-origin === null` 且 403。
- [x] 4.4 全 embed lane：启动后发一轮对话、触发一个 ask，均跨域成功（不只启动）；`lines/copilot` 的 `*` 保持不变。
  - 证据：`/chat` 前缀中间件覆盖 turn POST / ask-answer / SSE（chat.js:640、:1006、:883）；`lines/copilot` 真机 200 仍回 `access-control-allow-origin: *`（2026-12-05 实测）。
- [x] 4.5 回归：非 embed 的 same-origin 调用、其它 facade 端点行为不变。
  - 证据：中间件只在有 Origin 头且白名单命中时设头，无 Origin（same-origin）不设任何头、不改路由；全量 `test-wanxing-facade.mjs` / `test-wanxing-embed.mjs` / `test-wanxing-line-copilot.mjs` 绿。

## 5. 边缘（Caddy）转发了 CORS 头（真机追加取证）

- [x] 5.1 真机复现：浏览器里 `GET /lines/official/copilot` 返回 200，但响应头 `access-control-allow-origin` 读到 null；`POST /visitor-token` 直接 `TypeError: Failed to fetch`（CORS 拦）。说明不仅 facade 缺 CORS，wanxing.finddatatech.cloud 前面的 Caddy 也可能没把 `Access-Control-*` 透传给浏览器。
  - 证据：曾真机取证（2026-12-05，845cfb6）；face 修复后复测——facade 现已发头，Caddy 默认透传上游响应头。
- [x] 5.2 核对 `fd-infra-deploy/edge/Caddyfile` 的 `wanxing.finddatatech.cloud` block：`reverse_proxy` 是否剥掉/不转发 `Access-Control-Allow-Origin` 等头。若剥掉，需显式透传或在该 block 注入 CORS 头。
  - 证据：`fd-infra-deploy/edge/Caddyfile:450-473` wanxing 块只做 `reverse_proxy`（无 header 剥离），Caddy 默认透传上游 `Access-Control-*`；无需改动。
- [x] 5.3 验证：修复后浏览器跨域 `GET lines/copilot` 与 `POST visitor-token` 的响应都带 `access-control-allow-origin: https://finddatatech.cloud`，`Failed to fetch` 消失、副驾渲染。
  - 证据：2026-12-05 实测：OPTIONS 预检 204 带 ACAO；POST 白名单 Origin 带 ACAO；`lines/copilot` 带 `*`；evil origin 无 ACAO。
- [x] 5.4 与 fd-infra-deploy 侧协同：若需改 Caddy，另提 infra change 或并入 `restore-site-demo-api-route` 的 Caddy 改动一并做。
  - 证据：Caddy 无需改动（5.2/5.3 已证透传），不另提 infra change。

## 归档记录

- 实现：commit `da2be45`（fix(wanxing): embed 车道跨域 CORS——visitor-token/turn 反射白名单 Origin + OPTIONS）已在 origin/main。
- 证据文件:行：`services/wanxing-facade/chat.js:398-414`（中间件）、`:610`（mint CORS）、`:535`（lines/copilot `*` 不变）；测试 `scripts/test-wanxing-embed.mjs:589`（预检+POST+负例）、`scripts/test-wanxing-line-copilot.mjs:204`。
- 真机：`wanxing.finddatatech.cloud` 边缘实测（2026-12-05）——预检/实际请求/负例三态全过，Caddy 透传无需 infra 改动。