# Tasks: ci-verify

## 1. 实现（us-wxr-ci-verify）

- [x] 1.1 `.github/workflows/tests.yml`：`Backend suites` 补 `WANXING_PG_URI`
- [x] 1.2 `.github/workflows/tests.yml`：新增稀疏克隆兄弟仓 `paas/agent-runner` 的步骤
- [x] 1.3 本地按 CI 同样的环境变量/路径复跑两条此前被 skip 的用例

## 2. 验证（2026-12-31 实测）

- [x] 2.1 `WANXING_PG_URI=postgresql://…/agent_runner_test node --test scripts/test-wanxing-pg.mjs` → 3/3 pass、0 skip
- [x] 2.2 `node --test --test-name-pattern "every kind the agent-runner emits" scripts/test-fleet-observer.mjs` → 1/1 pass、0 skip
- [x] 2.3 `gh run list` 复核改动前 run 52814192067 日志：`ok 687`（迁移真跑）+ `# skipped 4`（本条依据）

## 3. 备注

- 稀疏克隆放在 `<workspace>/../paas` 是因为测试按 `../../paas/agent-runner` 相对脚本位置解析，不是随意选路径。
