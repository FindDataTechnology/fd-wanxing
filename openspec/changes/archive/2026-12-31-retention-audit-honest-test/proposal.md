---
lane: fix
---

# Change: retention-audit-honest-test

## Why

`scripts/test-wanxing-facade.mjs` 的 `retention 2.2`（审计按天轮转 + 旧文件清理）一直没真跑：它用 `disp.auditForTest?.(…)`（可选调用）写审计行，而 `auditForTest` 只在 `NODE_ENV=test` 下才由 `createCallbackDispatcher` 返回；node --test 默认不设该变量，于是**一次审计都没写**，随后断言「按天分文件」在空目录上必然失败——而这条失败先前被更早的 `mkdtemp` ENOENT（用例落在文件级 `test.after` 删掉共享 tmp 根之后）掩盖成另一条红，谁都没看到真正的空断言。

## What Changes

- `services/wanxing-facade/callbacks.js`：`createCallbackDispatcher` 新增 `exposeAudit`（默认 false），与 `NODE_ENV=test` 取或后决定是否挂 `auditForTest`；注释说明这是测试句柄、不是产品面。
- `scripts/test-wanxing-facade.mjs`：
  - `retention 2.2` 自持 `audit-` 与 `audit-db-` 两个父目录（走 `tmpdir()`），不再依赖已被 `test.after` 清掉的共享 `tmp`；
  - 显式传 `exposeAudit: true`，并把 `assert.equal(typeof disp.auditForTest, "function")` 变成断言的一部分，删掉 `?.` 可选调用——句柄缺失必须红，不许静默跳过。

## 判据口径（2026-12-31 实测）

- 修前：`✖ retention 2.2 … AssertionError: one file per day / + []`（审计文件一个都没有）
- 修后：`node --test --test-concurrency=1 scripts/test-wanxing-facade.mjs` → `tests 142 / pass 142 / fail 0 / skipped 0`
- 另两条此前红过的用例（`3.1 split-chunk error/usage`）在本次全量里一并绿

## 已知遗留

- `auditForTest` 仍是测试专用句柄（`exposeAudit` 或 `NODE_ENV=test`）；这是为让「时间驱动的轮转」可测而保留的内部面，未改成注入时钟的产品接口。
