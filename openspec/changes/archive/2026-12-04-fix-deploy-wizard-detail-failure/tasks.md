# Tasks

## 1. detail 失败诚实

- [x] 1.1 `selfservice.js` 的 `directoryDetail`：读失败/非 2xx 返回 `detailUnavailable:true`（成功才缓存，重试是真重试）；`/my/packs` 与 `/catalog/packs` 的行带该标记，不再被当作「无契约」。
- [x] 1.2 `DeployWizard.jsx`：`detailUnavailable` 行渲染「读取失败」+重试（mine→loadMyPacks，dir→loadDirectory）；目录不再因详情失败静默剔除；全失败给错误+重试而非「暂无可部署」。
- [x] 1.3 真实无契约（详情可取、agents 为空）仍显示「无契约」（测试负例）。

## 2. 验收

- [x] 2.1 红绿对照：注入 facet detail 5xx → 行带 `detailUnavailable` 且重试恢复；旧代码无该标记（行显示「无契约」并消失）。
- [x] 2.2 沙箱 app-harness 证据；**未做真机 UI 运行**（本机 8GB 禁 build）。
