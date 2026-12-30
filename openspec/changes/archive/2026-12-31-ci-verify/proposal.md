---
lane: fix
stories:
  - us-wxr-ci-verify
---

# Change: ci-verify

## Why

fd-wanxing 的 CI 长期「绿」，但日志里有 `# skipped 4`：`scripts/test-wanxing-pg.mjs` 的三套 PostgreSQL 往返因为 workflow 只设了 `WANXING_PG_TEST_ADMIN_URI`、没设 `WANXING_PG_URI` 而被整体 skip；`scripts/test-fleet-observer.mjs` 的「runner 事件类型契约」因为没检出兄弟仓 `paas/agent-runner` 也 skip。跳过不是通过——「没检查」被当成了检查通过，三套存储迁移与跨仓契约实际没有在流水线上被验证。

## What Changes

- `.github/workflows/tests.yml`：
  - `Backend suites` 步骤补 `WANXING_PG_URI: postgresql://wanxing:wanxing@127.0.0.1:5432/postgres`，使 PG 往返真跑。
  - 新增步骤「Fetch sibling paas/agent-runner (borrowed-boundary contract)」：从公开仓 `https://github.com/FindDataTechnology/platform.git` 稀疏克隆到 `<workspace>/../paas` 并 `sparse-checkout set agent-runner`（测试按 `../../paas/agent-runner` 解析）。
- 不改测试断言、不加 skip 分支：缺环境本应红，本次改的是供货而不是放宽判据。

## 判据口径（2026-12-31 实测）

- `WANXING_PG_URI=… node --test scripts/test-wanxing-pg.mjs` → 3/3 pass、0 skip
- `node --test --test-name-pattern "every kind the agent-runner emits" scripts/test-fleet-observer.mjs` → 1/1 pass、0 skip
- 改动前的真实 CI run（`bae0663` / run 52814192067）：迁移用例 `ok 687` 真跑，但 `# skipped 4` 即上面两条的依据

## 已知遗留

- 兄弟仓按 `targetRevision` 取 `main` 而非锁定 commit：契约扫描因此可能提前看到 runner 的新事件类型。为保证「跨仓契约在看到时真能跑通」，这里接受跟随 main；如出现主仓未跟进导致的红，按「契约先于消费方」的正常顺序修消费方。
