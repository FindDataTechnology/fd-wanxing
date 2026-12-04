# Tasks

## 1. rateCaliber 的 0 情形

- [x] 1.1 `wanxing-web/src/components/StatusStrip.jsx:61-68`：`per_min_usd === 0` 时不再返回 `{text: null}`；改为 `text: "0（分钟费全免）"`（或返回 `null` 让上游走「暂不可用」，二选一但须全仓一致）。与 `tokenCaliber` 0 情形口径对齐。
- [x] 1.2 单测：`rateCaliber({per_min_usd:0})` → text 非 null（或有明确 0 文案）；`{per_min_usd:0.05}` → `$0.05 / 分钟`；`{stale:true}` → null。

## 2. DocsView 判空按 text

- [x] 2.1 `DocsView.jsx:34`：`rate ?` → `rate?.text ?`，确保 truthy-object-with-null-text 退回「费率读数暂不可用，见计费面板」。
- [x] 2.2 核对 `DocsView.jsx:115/119` 同判据一致（已用 `rate?.text` 的保持，未用的改）。

## 3. 验收

- [~] 3.1 真机 ego 截图 —— 本批未发版，未跑真机；零/正/stale 三态已由单测与源码判据覆盖，发版后补截图。
- [x] 3.2 负例：构造 `per_min_usd:0` → 无空括号；`0.05` → `$0.05 / 分钟`；stale → 暂不可用。
- [x] 3.3 回归：`tokenCaliber`/`cpuCaliber` 展示不变；计费面板（console）读数不受影响。

## Evidence (2026-12-04)

- 代码：fd-wanxing `wanxing-web/src/components/StatusStrip.jsx`（0 → `"0（分钟费全免）"`）、`wanxing-web/src/views/DocsView.jsx`（`rate ?` → `rate?.text ?`，另一处「当前费率」同改）。
- 红：旧实现下 `rateCaliber(0)` 返回 text:null、DocsView 用 `rate ?`；`views.test.jsx` 两条新判据红（空括号路径）。
- 绿：`wanxing-web` 全套 158 pass。负例：0 → 非空「0（分钟费全免）」；0.05 → `$0.05 / 分钟`；stale → null（上游显「费率读数暂不可用」）。
- 同仓一致：`IntroView` 已按 `rate.text` 判空，无需改动；`tokenCaliber`/`cpuCaliber` 行为未动。
