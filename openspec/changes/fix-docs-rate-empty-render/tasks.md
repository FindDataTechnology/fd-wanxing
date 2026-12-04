# Tasks

## 1. rateCaliber 的 0 情形

- [ ] 1.1 `wanxing-web/src/components/StatusStrip.jsx:61-68`：`per_min_usd === 0` 时不再返回 `{text: null}`；改为 `text: "0（分钟费全免）"`（或返回 `null` 让上游走「暂不可用」，二选一但须全仓一致）。与 `tokenCaliber` 0 情形口径对齐。
- [ ] 1.2 单测：`rateCaliber({per_min_usd:0})` → text 非 null（或有明确 0 文案）；`{per_min_usd:0.05}` → `$0.05 / 分钟`；`{stale:true}` → null。

## 2. DocsView 判空按 text

- [ ] 2.1 `DocsView.jsx:34`：`rate ?` → `rate?.text ?`，确保 truthy-object-with-null-text 退回「费率读数暂不可用，见计费面板」。
- [ ] 2.2 核对 `DocsView.jsx:115/119` 同判据一致（已用 `rate?.text` 的保持，未用的改）。

## 3. 验收

- [ ] 3.1 真机 ego：`#/docs` 「当前生效费率」处不再是空括号——要么显示金额/「0 全免」，要么显示「暂不可用」。前后截图。
- [ ] 3.2 负例：构造 `per_min_usd:0` → 无空括号；`0.05` → `$0.05 / 分钟`；stale → 暂不可用。
- [ ] 3.3 回归：`tokenCaliber`/`cpuCaliber` 展示不变；计费面板（console）读数不受影响。