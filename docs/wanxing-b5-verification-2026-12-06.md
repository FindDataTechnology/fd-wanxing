# B5 · fd-wanxing 5 条 change 上线验收（B5-wanxing-verify @ da19c11）

日期 2026-12-06 · 分支 `takeover/B5-wanxing-verify`（不推 main）· base `origin/main=da19c11`

## 线上状态（2026-12-06 只读实测）

| 面 | 实测 | 结论 |
|---|---|---|
| paas `ERROR_KINDS`（`kubectl --context cheap -n fd-prod exec deploy/platform -c platform -- node -e ...`） | `has cold_start: false`（8 值，无 cold_start） | **A17 补丁未出片**：main 已含 e57751f22，线上镜像 sha-0845c89 未含 |
| wanxing-facade 镜像 | `sha-bcd4921`（2026-11-30 `bcd4921`，是 da19c11 的祖先） | **L4 5 条 change 未出片**：prod 停在 da19c11 之前 6 天 |
| CI `tests.yml` @ da19c11（run 47632123893） | success | key-suites 全绿 |

## 5 条 change 验收表

| change | 能本地验证的判据 | 状态 | 待上线后才能勾 |
|---|---|---|---|
| surface-disabled-in-deployment-list | console.js:401,411,425 列表行带 `disabled = e?.is_enabled === false`；test-wanxing-console:168-173 `registry-disabled → disabled:true`、:105 缺失 `is_enabled`→false | 已实现（CI 绿），代码级负例成立 | 4.3 上线 ego（prod 旧镜像，禁用 agent 不显示「已禁用」） |
| make-deployment-outcome-honest | selfservice.js:132 chatVerdict 先 disabled 后 paused；:332 `effectiveWithinSecs`；store.js:468,963 `wanxing_deploy_attempts`；test-wanxing-selfservice 3.3b/3.3c | 已实现（CI 绿） | 5.2 上线 ego |
| classify-turn-failure-causes | observer.js:42-58 权威集含 cold_start + `toAuthoritativeErrorKind` 映射（llm_failed→model_upstream 等）；causeByAgent 已传（:204-210）；**test-fleet-health.mjs 存在但未进 CI** | fd-wanxing 侧已实现；**paas 侧（A17）已实现未出片** | 2.1/2.2（paas A17 出片）+ 6.2 上线 ego |
| collector-delivery-failure-visibility | collector.mjs:106 `--once` 投递失败 `process.exit(1)`；:64-70 空批仍 POST 心跳；observer.js:448-451 记 last_seen；**test-stats-plane.mjs 存在但未进 CI** | 已实现；**CI 覆盖缺失（见下）** | 5.3/5.4 上线真机 |
| observe-harness-dimension | observer.js:416 `harness: String(e.payload?.harness ?? "unknown")`；stats-store.js:137-160 rollup_day 加 harness（迁移填 unknown）；by-harness 端点（:498）；hasOkTurnSince harness 参数（store.js:952-960）；**test-stats-plane.mjs 存在但未进 CI**；前端 views.test.jsx CI 覆盖 | fd-wanxing 侧已实现；paas 1.1 待 A17 出片 | 1.1（paas A17 出片）+ 7.2 上线真机 |

## 真缺（要下一轮修）

**新测试套件未进 CI**：`scripts/test-fleet-health.mjs` 与 `scripts/test-stats-plane.mjs` 不在 `.github/workflows/tests.yml`（该 workflow 只跑 facade/clusters/console/selfservice/collections 五套 + wanxing-web）。故 classify / collector / harness 三条 change 的后端断言**从未被 CI 验证**（工作树-only 存在）。tasks 5.1/6.1/7.1 写的「全量交 CI」对这些套件不成立。修法：tests.yml 加这两个文件（node --test）。此缺陷不推翻代码实现，但「全量交 CI」的勾选证据不成立。

## 负例只读验证（3 条，代码级成立，运行级被未出片阻塞）

1. **禁用 agent 不进列表当正常行**：`disabled = e?.is_enabled === false`（console.js:401,411），缺失 is_enabled → false 不臆断（test:105）；禁用条目 → disabled:true（test:168-173）。与 share 卡 chatVerdict（selfservice.js:132）同源。✅ 代码成立；运行级需 prod 出片。
2. **冷启动归类 cold_start**：`AUTHORITATIVE_ERROR_KINDS` 含 cold_start（observer.js:44），`toAuthoritativeErrorKind` pass-through（:54-57），causeByAgent 已映射（:204-210）。⚠️ 但 paas 权威枚举（prod ERROR_KINDS）**未含 cold_start**（实测 false），A17 出片前 health.cause 的 cold_start 不在权威集内——代码注释自承认「pending paas 补丁」，出片顺序必须先 paas 再 wanxing（或同批）。
3. **拒收 token 投递失败可见**：`--once` 未 delivered → `process.exit(1)`（collector.mjs:106），launchd 判红；空批仍 POST → observer 记 last_seen（collector.mjs:70 + observer.js:448-451），心跳不静默。✅ 代码成立；运行级需 prod + 机器配拒绝 token。

## 判定

- 5 条 change 的**代码实现已落地**（da19c11），其中 surface-disabled / make-deployment-outcome 两套 **CI 真绿**（run 47632123893）。
- 其余三套代码实现成立但**后端断言未进 CI**，且有 **paas 侧 A17 依赖未出片**。
- 全部「上线验收」任务（4.3 / 5.2 / 5.3 / 5.4 / 6.2 / 7.2）**保持未勾**，因 prod 镜像落后 da19c11 6 天，未出片前任何在线验收都是假数据。