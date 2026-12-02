# Tasks

## 1. 契约增补（本变更范围）

- [x] 1.1 在 `wanxing-borrowed-contracts` 新增"共享工作区服务为第六条借用边界"requirement（HTTP + `WORKSPACE_SERVICE_URL`/`WORKSPACE_SERVICE_TOKEN` 编址、显式降级、禁直连）；验证：spec delta 有 3 个可测场景。
- [x] 1.2 新增"写入以认领为前提"requirement（冲突不覆盖、失联可夺）；验证：2 个场景。
- [x] 1.3 更新"变量编址清单"（spec + README 借用契约段）加入第六条边界；验证：清单里能查到该边界。

## 2. 后续接入（不在本变更）

- [~] 2.1 facade/runner 接入代码：读 env，经 HTTP 认领/续租/释放；缺则降级（另起 change）。—— 本变更范围外，另起 change 实施（见本节标题）
- [~] 2.2 受门控写入：认领不可得即拒绝并报告（另起 change，带红证）。—— 本变更范围外，另起 change 实施（见本节标题）
