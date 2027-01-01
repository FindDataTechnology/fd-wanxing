# 万星证据覆盖审计（自动生成）

- 生成时间：2027-01-01T12:50:14
- 蓝图：`docs/audit/sources/wanxing-blueprint-v43.yaml`
- 声明状态分布：`{"ready": 66}`
- 派生状态分布：`{"dangling": 65, "no_change": 1}`
- 接了可执行探针的 story：**0 / 66**
- 有 TTL 内 PASS 收据（verified）：**0**
- 悬空 change 引用：**66**

## 派生口径

| 状态 | 含义 |
|---|---|
| verified | 有判据、有可执行探针、有 TTL 内 PASS 收据 |
| probe_bound | 有判据、有可执行探针，但还没有未过期收据 |
| declared | 有判据、有 change，但没有任何可执行探针 |
| dangling | 登记的 change 在仓里找不到 |
| no_change | 没有登记承接的 change |
| no_criteria | 验收判据为空 |

## 明细

| story | 声明 | 派生 | 判据 | change（解析/登记） | 探针 | 最近 change 日期 |
|---|---|---|---|---|---|---|
| `us-wx-run-any-ai-workload` | ready | dangling | 2 | 0/2 | 0 | - |
| `us-wx-one-plane` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-lease-fair` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-managed-infra` | ready | dangling | 3 | 0/1 | 0 | - |
| `us-wx-deliverable` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-catalog-browse` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-metering-console` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-deploy-serve` | ready | dangling | 1 | 0/1 | 0 | - |
| `us-wx-playground-before-buy` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-retire-service` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-call-trace` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-listing-review` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-version-pin` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-sla-readout` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-billing-dispute` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-admission-budget` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-tenant-budget-alerts` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-caller-key-scope` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-managed-infra-ops` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-alert-webhooks` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-runtime-audit` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-managed-infra-remove` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-tenant-quota-console` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-runtime-health-alerts` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-tenant-quota-reset` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-tenant-audit` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-version-activate` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-alert-silences` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-managed-infra-sla-cost` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-alert-delivery-retry` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-canary-rollout` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-managed-infra-thresholds` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-rollout-auto-promote` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-caller-key-lifecycle` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-alert-dead-letter-batch-replay` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-workload-protection-limits` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-caller-key-rotation` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-alert-webhook-edit-rotate` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-workload-maintenance-window` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-caller-key-rotation-grace` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-alert-webhook-retry-policy` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-rollout-weight-adjust` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-alert-webhook-workload-filter` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-maintenance-alert-silence` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-sla-target-adjust` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-lease-admin-reclaim` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-audit-csv-export` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-key-policy-update` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-workload-bulk-lease-reclaim` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-invocation-csv-export` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-caller-key-bulk-revoke` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-lease-admin-extend` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-invocation-caller-insights` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-caller-key-expiring` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-lease-stale-detection` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-caller-error-rate-alert` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-alert-delivery-filter` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-alert-delivery-stats` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-alert-delivery-csv-export` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-tenant-runtime-overview` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-tenant-audit-csv-export` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-settlement-csv-export` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wx-fleet-scheduler-overview` | ready | no_change | 3 | 0/0 | 0 | - |
| `us-wanxing-orchestration-loop` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wanxing-acp-packet-parallel` | ready | dangling | 2 | 0/1 | 0 | - |
| `us-wanxing-evidence-self-iteration` | ready | dangling | 2 | 0/1 | 0 | - |

## 悬空 change 引用（去重）

- `domain-orchestration-wanxing`
- `verify-backfill-wanxing`
- `wanxing-ai-native-cloud-infra`
- `wanxing-call-trace-evidence`
- `wanxing-catalog-browse-evidence`
- `wanxing-deploy-serve-evidence`
- `wanxing-listing-review-evidence`
- `wanxing-metering-console-evidence`
- `wanxing-playground-before-buy-evidence`
- `wanxing-retire-service-evidence`
- `wanxing-sla-readout-evidence`
- `wanxing-version-pin-evidence`
