// ── fleet-observer bootstrap ─────────────────────────────────────────────────
// Env-shaped entry; tests build the app via createObserver directly.

import path from "node:path";
import { createObserver } from "./observer.js";
import { resolve, resolveBase } from "../wanxing-facade/env.js";

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

const dataRoot = process.env.FLEET_DATA_ROOT || path.resolve("data");
const observer = createObserver({
  dataRoot,
  ingestToken: resolve("observer", "ingest", process.env).token ?? "",
  registryUrl: resolveBase("observer", "registry", process.env).value ?? "",
  registryToken: resolve("observer", "registry", process.env).token ?? "",
  pollIntervalMs: num(process.env.FLEET_POLL_SECS, 30) * 1000,
  rollupIntervalMs: num(process.env.FLEET_ROLLUP_SECS, 60) * 1000,
  retentionMs: num(process.env.FLEET_RETENTION_DAYS, 14) * 24 * 3600_000,
  managedInfraIntervalMs: num(process.env.FLEET_MANAGED_INFRA_PROBE_SECS, 300) * 1000,
  // Facet /api/health 在事件循环长任务期间会短暂 >5s；单次 5s 超时会把它误判为
  // unreachable（wanxing eval managed_infra 翻红）。等待上限与 workload 探测对齐
  // 到 15s，仍保留有界超时；不改变“读不到就是不可达”的语义。
  managedInfraProbeTimeoutMs: num(process.env.FLEET_MANAGED_INFRA_TIMEOUT_MS, 15000),
  // Runtime plane (AI 运行面 v1): deployment mode/capabilities + lease/quota
  // knobs. Defaults keep public-cloud with every capability on; a private
  // deployment can disable a capability explicitly (501, never fake success).
  deploymentMode: process.env.WANXING_DEPLOYMENT_MODE || "public-cloud",
  disabledCapabilities: process.env.WANXING_DISABLED_CAPABILITIES || process.env.FLEET_DISABLED_CAPABILITIES || "",
  defaultTenantMaxConcurrent: num(process.env.FLEET_TENANT_MAX_CONCURRENT, 8),
  defaultTenantMaxCallsPerMinute: num(process.env.FLEET_TENANT_MAX_RPM, 240),
  leaseDefaultTtlMs: num(process.env.FLEET_LEASE_TTL_MS, 15000),
  leaseSweepIntervalMs: num(process.env.FLEET_LEASE_SWEEP_SECS, 5) * 1000,
  workloadHealthIntervalMs: num(process.env.FLEET_WORKLOAD_HEALTH_SECS, 60) * 1000,
  workloadHealthTimeoutMs: num(process.env.FLEET_WORKLOAD_HEALTH_TIMEOUT_MS, 10000),
  log: (m) => console.log(`[fleet-observer] ${m}`),
  // Stats plane (add-stats-plane-v1): collector token env-provision (hash at
  // boot), sub2api read-only pull credentials.
  collectorToken: resolve("observer", "stats", process.env).token ?? "",
  // The deployment manifest names the pair …_BASE_URL / …_TOKEN (matching
  // wanxing-facade's SUB2API_BASE_URL); BASE_URL is canonical, bare BASE is
  // the historical alias.
  sub2api: resolve("observer", "sub2api", process.env).value && resolve("observer", "sub2api", process.env).token
    ? { baseUrl: resolve("observer", "sub2api", process.env).value, token: resolve("observer", "sub2api", process.env).token }
    : null,
});

const port = num(process.env.FLEET_PORT, 3200);
observer.start();
observer.app.listen(port, "0.0.0.0", () => {
  console.log(`[fleet-observer] listening on 0.0.0.0:${port} data=${dataRoot} registry=${observer.bookkeeper ? "on" : "off"}`);
});
