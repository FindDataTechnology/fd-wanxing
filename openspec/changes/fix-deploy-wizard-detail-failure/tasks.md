# Tasks

## 1. detail 失败诚实

- [ ] 1.1 `selfservice.js` 的 `directoryDetail`：不把 catch 折成 `{agents:[]}`；返回 `detailUnavailable:true`（或该请求 503）。`/my/packs` 与 `/catalog/packs` 的行带该标记，不因详情失败被剔除出可部署列表。
- [ ] 1.2 `DeployWizard.jsx:351-352`：`detailUnavailable` 时渲染「读取失败，重试」而非「无契约」；重试可用；全失败时给错误+重试而非「暂无可部署」。
- [ ] 1.3 真实无契约（详情可取、agents 为空）仍显示「无契约」。

## 2. 验收

- [ ] 2.1 红绿对照：注入 facet detail 5xx → 行仍可部署/显示读取失败（修前显示无契约并消失）。
- [ ] 2.2 真机/沙箱：detail 抖动时作者包不消失、给出重试；真实无契约仍如实。附证据。
