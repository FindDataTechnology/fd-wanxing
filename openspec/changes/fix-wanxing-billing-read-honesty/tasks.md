# Tasks

## 1. 账单含工作区行

- [ ] 1.1 `console.js:250` 过滤谓词：改为 `allowed.has(a.agent) || String(a.deployer||'').toLowerCase() === email`；孤儿 workspace 行（无 deployer）仍只给 ops。验证：部署者看到自己的 workspace 存储行，账单 GB·月与扣款一致。
- [ ] 1.2 补一条 identity 视角（allowed 非 null）含 workspace 行的断言；现有测试只覆盖 ops 无过滤视图。

## 2. 对账失败诚实

- [ ] 2.1 `console.js:809-812`：catch 返回 `502 billing plane unreachable`；仅 `account === null` 返回 planless 零用量。验证：sub2api 抖动时显示错误而非「无套餐 0」。
- [ ] 2.2 UI 区分「无账户」与「读取失败」，后者给重试。

## 3. 验收

- [ ] 3.1 红绿对照：workspace 行对部署者不可见、查询异常返回假零——先红后绿。
- [ ] 3.2 真机/沙箱：部署者账单含 workspace 行且与扣款一致；计费面抖动显示 502。附证据。
