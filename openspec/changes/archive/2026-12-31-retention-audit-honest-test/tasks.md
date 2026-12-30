# Tasks: retention-audit-honest-test

## 1. 实现

- [x] 1.1 `services/wanxing-facade/callbacks.js`：`exposeAudit` 选项（与 `NODE_ENV=test` 取或）挂 `auditForTest`
- [x] 1.2 `scripts/test-wanxing-facade.mjs`：`retention 2.2` 自持父目录、显式 `exposeAudit: true`、把句柄存在性写成断言、去掉 `?.`

## 2. 验证（2026-12-31 实测）

- [x] 2.1 修前复现：`AssertionError: one file per day / + []`（审计零写入）
- [x] 2.2 修后 `node --test --test-concurrency=1 scripts/test-wanxing-facade.mjs` → 142/142 pass、0 skip

## 3. 备注

- 两次掩盖叠加的教训：先修「父目录被上层 hook 删掉」，才暴露出「句柄根本没暴露、断言是空的」。
