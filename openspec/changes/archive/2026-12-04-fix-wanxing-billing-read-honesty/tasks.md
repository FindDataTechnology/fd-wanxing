# Tasks

## 1. 账单含工作区行

- [x] 1.1 `console.js` resource-bill 过滤谓词：`!allowed || allowed.has(a.agent) || (viewerEmail && String(a.deployer||'').toLowerCase() === viewerEmail)`；孤儿 workspace 行（无 deployer）仍只给 ops。验证：部署者看到自己的 workspace 存储行，GB·月与扣款一致。
- [x] 1.2 补 identity 视角（allowed 非 null）含 workspace 行的断言，含孤儿/他人行隐藏负例。

## 2. 对账失败诚实

- [x] 2.1 `my/statement` 的 `findUserByEmail` 异常 → `502 billing account lookup failed`；仅 `account === null` 返回 planless 零用量。
- [x] 2.2 `StatsView`：非 ok 读取失败显示「对账读取失败」+重试按钮；无账户仍显示「暂无套餐」。

## 3. 验收

- [x] 3.1 红绿对照：workspace 行对部署者不可见（修前 `actual ['/packs/P/agent'] expected [... 'workspace:ws-1']`）；查询异常返回假零（修前 200，修后 502）。
- [x] 3.2 沙箱 app-harness 证据；**未做真机 UI 运行**（本机 8GB 禁 build）。
