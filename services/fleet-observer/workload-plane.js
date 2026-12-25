// ── Runtime plane (AI 运行面 v1) ─────────────────────────────────────────────
//
// 把「任何 AI 能力一次声明即上线运行 / 一个平面看清并管住所有线上运行 /
// 租约与配额公平 / 公有云与私有化同形交付」做成同一套可运行的契约面：
//
//   - workload 声明：`{id, kind, display_name, owner, entry_url, requirements?,
//     tenant?, sla_target?, unit_price_usd?}`；声明校验失败（缺必填/缺凭据）
//     返回 400 + 逐项明细，不落库（无半上线状态）。
//   - 稳定入口：`/api/fleet/v1/workloads/:id/entry[/subpath]` 始终指向该 id；
//     重发声明可重指向 entry_url，调用方无需改地址。入口调用自动获取租约、
//     记录一次 invocation，结束时释放租约。
//   - 生命周期：online | paused | retired；pause/resume/retire 改变状态并写
//     审计事件；无读数的 SLA availability / 成本保持 null（不编造 100%）。
//   - 租约：lease_id + heartbeat + 过期回收。每次执行（入口调用或显式
//     acquire）都有一条租约；过期租约由 sweeper 标 expired 并回收，active
//     泄漏恒为 0。
//   - 租户配额：每租户 max_concurrent_leases / max_calls_per_minute；超限返回
//     429（限流），其他租户不受影响。
//   - 交付形态：deployment mode（public-cloud|private）+ capabilities；被该
//     部署禁用的能力返回 501 CAPABILITY_NOT_AVAILABLE（「此部署不具备」），
//     不假装成功；同一契约下的响应形状与状态字段一致。

import { ulid } from "./ulid.js";

export const RUNTIME_CONTRACT = "wanxing-runtime.v1";

export const WORKLOAD_KINDS = [
  "agent-service",
  "model-endpoint",
  "mcp-tool",
  "sandbox",
  "data-job",
  "other",
];

export const WORKLOAD_STATUSES = ["online", "paused", "retired"];
export const HEALTH_STATUSES = ["healthy", "unhealthy", "unreachable", "unknown", "no_data"];
export const LEASE_STATUSES = ["active", "released", "expired"];
export const INVOCATION_OUTCOMES = ["ok", "failed", "pending", "rejected"];

// Named capabilities a deployment may lack. Disabled ones answer 501 with an
// explicit CAPABILITY_NOT_AVAILABLE — never a fake success.
export const WORKLOAD_CAPABILITIES = [
  "workloads",
  "lifecycle_actions",
  "leases",
  "tenant_quotas",
  "entry_proxy",
];
export const WORKLOAD_ACTIONS = ["pause", "resume", "retire"];

const ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const TENANT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const CRED_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ALLOWED_TOP_FIELDS = new Set([
  "id", "kind", "display_name", "owner", "tenant", "entry_url",
  "requirements", "sla_target", "unit_price_usd",
]);
const ALLOWED_REQ_FIELDS = new Set(["health_url", "replicas", "concurrency", "timeout_ms", "credentials"]);
const SLA_WINDOW_MS = 24 * 3600_000;

function isHttpUrl(value) {
  if (typeof value !== "string" || value.trim() === "") return false;
  try {
    const u = new URL(value);
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
  } catch {
    return false;
  }
}

function isHealthUrl(value) {
  if (typeof value !== "string") return false;
  const s = value.trim();
  if (s.startsWith("/") && !s.startsWith("//")) return true;
  return isHttpUrl(s);
}

function intInRange(v, min, max) {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}

/**
 * Validate a workload declaration. Pure; returns normalized value with explicit
 * default runtime requirements. Credential presence is checked against the
 * injected env/resolver so a missing secret is a 400 (and nothing is stored),
 * never a half-online row.
 */
export function validateWorkloadDeclaration(input, { env = process.env, credentialResolver = null } = {}) {
  const errors = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["declaration must be an object"] };
  }
  for (const k of Object.keys(input)) {
    if (!ALLOWED_TOP_FIELDS.has(k)) errors.push(`unsupported field "${k}"`);
  }

  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!ID_RE.test(id)) errors.push("id must match ^[a-z0-9][a-z0-9._-]{1,63}$");

  const kind = typeof input.kind === "string" ? input.kind.trim() : "";
  if (!WORKLOAD_KINDS.includes(kind)) errors.push(`kind must be one of: ${WORKLOAD_KINDS.join(", ")}`);

  const displayName = typeof input.display_name === "string" ? input.display_name.trim() : "";
  if (!displayName || displayName.length > 200) errors.push("display_name must be a non-empty string (<=200)");

  const owner = typeof input.owner === "string" ? input.owner.trim() : "";
  if (!owner || owner.length > 200) errors.push("owner must be a non-empty string (<=200)");

  let tenant = owner;
  if (input.tenant !== undefined && input.tenant !== null) {
    if (typeof input.tenant !== "string" || !TENANT_RE.test(input.tenant.trim())) {
      errors.push("tenant must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$");
    } else {
      tenant = input.tenant.trim();
    }
  }

  const entryUrl = typeof input.entry_url === "string" ? input.entry_url.trim() : "";
  if (!isHttpUrl(entryUrl)) errors.push("entry_url must be an http(s) URL without embedded credentials");

  const requirements = {
    health_url: null,
    replicas: 1,
    concurrency: 16,
    timeout_ms: 15000,
    credentials: [],
  };
  if (input.requirements !== undefined) {
    const req = input.requirements;
    if (!req || typeof req !== "object" || Array.isArray(req)) {
      errors.push("requirements must be an object");
    } else {
      for (const k of Object.keys(req)) {
        if (!ALLOWED_REQ_FIELDS.has(k)) errors.push(`unsupported requirements field "${k}"`);
      }
      if (req.health_url !== undefined && req.health_url !== null && req.health_url !== "") {
        if (!isHealthUrl(req.health_url)) errors.push("requirements.health_url must be an http(s) URL or an absolute path starting with /");
        else requirements.health_url = typeof req.health_url === "string" ? req.health_url.trim() : null;
      }
      if (req.replicas !== undefined) {
        if (!intInRange(req.replicas, 1, 10000)) errors.push("requirements.replicas must be an integer in 1..10000");
        else requirements.replicas = req.replicas;
      }
      if (req.concurrency !== undefined) {
        if (!intInRange(req.concurrency, 1, 100000)) errors.push("requirements.concurrency must be an integer in 1..100000");
        else requirements.concurrency = req.concurrency;
      }
      if (req.timeout_ms !== undefined) {
        if (!intInRange(req.timeout_ms, 100, 120000)) errors.push("requirements.timeout_ms must be an integer in 100..120000");
        else requirements.timeout_ms = req.timeout_ms;
      }
      if (req.credentials !== undefined) {
        if (!Array.isArray(req.credentials)) {
          errors.push("requirements.credentials must be an array of credential (env) names");
        } else {
          const missing = [];
          const names = [];
          for (const c of req.credentials) {
            if (typeof c !== "string" || !CRED_RE.test(c)) {
              errors.push(`requirements.credentials entry "${String(c).slice(0, 40)}" must be an identifier`);
              continue;
            }
            if (!names.includes(c)) names.push(c);
            const present = credentialResolver
              ? Boolean(credentialResolver(c))
              : Boolean(env && typeof env[c] === "string" && env[c].trim() !== "");
            if (!present && !missing.includes(c)) missing.push(c);
          }
          if (missing.length) errors.push(`missing credentials: ${missing.join(", ")}`);
          requirements.credentials = names;
        }
      }
    }
  }

  let slaTarget = null;
  if (input.sla_target !== undefined && input.sla_target !== null) {
    if (typeof input.sla_target !== "number" || !Number.isFinite(input.sla_target) || input.sla_target <= 0 || input.sla_target > 1) {
      errors.push("sla_target must be a number in (0, 1]");
    } else {
      slaTarget = input.sla_target;
    }
  }

  let unitPrice = null;
  if (input.unit_price_usd !== undefined && input.unit_price_usd !== null) {
    if (typeof input.unit_price_usd !== "number" || !Number.isFinite(input.unit_price_usd) || input.unit_price_usd < 0) {
      errors.push("unit_price_usd must be a number >= 0");
    } else {
      unitPrice = input.unit_price_usd;
    }
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      id, kind, display_name: displayName, owner, tenant,
      entry_url: entryUrl, requirements,
      sla_target: slaTarget, unit_price_usd: unitPrice,
    },
  };
}

function normalizeDisabled(value) {
  const arr = Array.isArray(value)
    ? value
    : String(value ?? "").split(/[,\s]+/);
  return new Set(
    arr
      .map((s) => String(s).trim().toLowerCase().replace(/-/g, "_"))
      .filter(Boolean),
  );
}

function errorBody(code, message, extra = {}) {
  return { error: { code, message, ...extra } };
}

const round6 = (n) => Number(Number(n).toFixed(6));

// Time-window query values accept epoch milliseconds or ISO-8601 timestamps.
// Anything else is a 400 INVALID_QUERY rather than a silently ignored filter.
function parseTimeMs(value) {
  if (value === undefined || value === null || value === "") return null;
  const s = String(value).trim();
  const n = Number(s);
  if (Number.isFinite(n)) return Math.trunc(n);
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : NaN;
}
const round4 = (n) => Number(Number(n).toFixed(4));

export function createWorkloadPlane({
  store,
  fetchImpl = null,
  now = Date.now,
  env = process.env,
  credentialResolver = null,
  deploymentMode = "public-cloud",
  disabledCapabilities = [],
  defaultMaxConcurrentLeases = 8,
  defaultMaxCallsPerMinute = 240,
  leaseTtlMs = 15000,
  leaseMinTtlMs = 1000,
  leaseMaxTtlMs = 300000,
  healthTimeoutMs = 2500,
  log = () => {},
} = {}) {
  const doFetch = fetchImpl ?? globalThis.fetch;
  const disabled = normalizeDisabled(disabledCapabilities);
  const defaults = {
    max_concurrent_leases: Math.max(1, Number(defaultMaxConcurrentLeases) || 8),
    max_calls_per_minute: Math.max(1, Number(defaultMaxCallsPerMinute) || 240),
  };
  const ttlDefault = Math.max(1000, Number(leaseTtlMs) || 15000);
  const ttlMin = Math.max(100, Number(leaseMinTtlMs) || 1000);
  const ttlMax = Math.max(ttlMin, Number(leaseMaxTtlMs) || 300000);
  const healthTimeout = Math.max(100, Number(healthTimeoutMs) || 2500);

  function capabilityEnabled(name) {
    return !disabled.has(String(name).toLowerCase().replace(/-/g, "_"));
  }

  function capabilities() {
    return Object.fromEntries(WORKLOAD_CAPABILITIES.map((c) => [c, capabilityEnabled(c)]));
  }

  function contract() {
    return {
      contract: RUNTIME_CONTRACT,
      deployment: {
        mode: deploymentMode,
        capabilities: capabilities(),
      },
      fields: {
        workload: [
          "id", "display_name", "kind", "owner", "tenant", "entry", "requirements",
          "status", "health", "last_call_at", "usage", "cost", "sla_window", "quota",
          "sla_target", "unit_price_usd", "created_at", "updated_at", "status_changed_at",
        ],
        lease: ["lease_id", "workload_id", "tenant", "holder", "status", "created_at", "heartbeat_at", "expires_at", "released_at", "reclaimed_at"],
        invocation: ["id", "workload_id", "tenant", "caller", "holder", "lease_id", "method", "path", "http_status", "outcome", "error_code", "started_at", "ended_at", "duration_ms", "cost"],
      },
      status: {
        workload: WORKLOAD_STATUSES,
        health: HEALTH_STATUSES,
        lease: LEASE_STATUSES,
        invocation: INVOCATION_OUTCOMES,
        actions: WORKLOAD_ACTIONS,
      },
      error_codes: [
        "AUTH_REQUIRED", "INVALID_DECLARATION", "INVALID_QUERY", "WORKLOAD_NOT_FOUND", "WORKLOAD_RETIRED", "WORKLOAD_PAUSED",
        "TENANT_QUOTA_EXCEEDED", "TENANT_RATE_LIMITED", "LEASE_NOT_ACTIVE",
        "CAPABILITY_NOT_AVAILABLE", "UPSTREAM_TIMEOUT", "UPSTREAM_UNREACHABLE",
      ],
      generated_at: now(),
    };
  }

  function effectiveQuota(tenant) {
    const row = store.runtimeTenantQuotaGet(tenant);
    if (row) return { ...row, source: "configured" };
    return {
      tenant,
      max_concurrent_leases: defaults.max_concurrent_leases,
      max_calls_per_minute: defaults.max_calls_per_minute,
      updated_at: null,
      updated_by: "",
      source: "default",
    };
  }

  function eventView(e) {
    return { id: e.id, workload_id: e.workload_id, action: e.action, actor: e.actor ?? "", reason: e.reason ?? null, at: e.at };
  }

  // Build the unified read fields for a workload. Unknown readings stay null
  // (never 0, never a fabricated 100%).
  function viewOf(row, { events = false } = {}) {
    const t = now();
    store.runtimeLeaseSweepExpired(t);
    const totals = store.runtimeInvocationTotals().get(row.id) || {
      calls_total: 0, calls_ok: 0, calls_failed: 0, calls_pending: 0, calls_rejected: 0, last_call_at: null,
    };
    const win = store.runtimeInvocationWindow(t - SLA_WINDOW_MS).get(row.id) || { ok: 0, failed: 0 };
    const winCalls = win.ok + win.failed;
    const quota = effectiveQuota(row.tenant);
    const activeLeases = store.runtimeLeaseCountActiveByWorkload(row.id, t);
    const callsLastMinute = store.runtimeLeaseCountRecentByTenant(row.tenant, t - 60_000);
    const priced = row.unit_price_usd != null;
    const costUsd = priced && totals.calls_total > 0 ? round6(totals.calls_total * row.unit_price_usd) : null;
    const view = {
      id: row.id,
      display_name: row.display_name,
      kind: row.kind,
      owner: row.owner,
      tenant: row.tenant,
      entry: {
        stable_path: `/api/fleet/v1/workloads/${encodeURIComponent(row.id)}/entry`,
        upstream_url: row.entry_url,
      },
      requirements: row.requirements,
      status: row.status,
      status_changed_at: row.status_changed_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
      health: {
        status: row.health_status,
        reason: row.health_reason,
        probed_at: row.health_probed_at,
      },
      last_call_at: totals.last_call_at,
      usage: {
        calls_total: totals.calls_total,
        calls_ok: totals.calls_ok,
        calls_failed: totals.calls_failed,
        calls_pending: totals.calls_pending,
        calls_rejected: totals.calls_rejected ?? 0,
      },
      cost: {
        currency: "USD",
        usd: costUsd,
        unit_price_usd: row.unit_price_usd,
        priced,
        basis: "calls",
      },
      sla_window: {
        window_hours: 24,
        calls: winCalls,
        ok: win.ok,
        failed: win.failed,
        availability: winCalls > 0 ? round4(win.ok / winCalls) : null,
        target: row.sla_target,
      },
      quota: {
        max_concurrent_leases: quota.max_concurrent_leases,
        max_calls_per_minute: quota.max_calls_per_minute,
        quota_source: quota.source,
        active_leases: activeLeases,
        calls_last_minute: callsLastMinute,
      },
      sla_target: row.sla_target,
      unit_price_usd: row.unit_price_usd,
    };
    if (events) view.events = store.runtimeWorkloadEvents(row.id).map(eventView);
    return view;
  }

  function summarize(views) {
    const health = Object.fromEntries(HEALTH_STATUSES.map((s) => [s, 0]));
    const out = {
      total: views.length,
      online: 0, paused: 0, retired: 0,
      health,
      calls_total: 0, calls_ok: 0, calls_failed: 0, calls_rejected: 0,
    };
    for (const v of views) {
      if (out[v.status] !== undefined) out[v.status] += 1;
      health[v.health.status] = (health[v.health.status] ?? 0) + 1;
      out.calls_total += v.usage.calls_total;
      out.calls_ok += v.usage.calls_ok;
      out.calls_failed += v.usage.calls_failed;
      out.calls_rejected += v.usage.calls_rejected ?? 0;
    }
    return out;
  }

  function snapshot() {
    const t = now();
    store.runtimeLeaseSweepExpired(t);
    const views = store.runtimeWorkloadList().map((r) => viewOf(r));
    const counts = store.runtimeLeaseCounts(t);
    const quotas = store.runtimeTenantQuotaList();
    return {
      generated_at: t,
      contract: RUNTIME_CONTRACT,
      deployment: { mode: deploymentMode, capabilities: capabilities() },
      summary: summarize(views),
      leases: counts,
      quotas,
      workloads: views,
    };
  }

  function get(id, { events = true } = {}) {
    const row = store.runtimeWorkloadGet(id);
    if (!row) return null;
    return viewOf(row, { events });
  }

  function declare(input, { actor = "service" } = {}) {
    const parsed = validateWorkloadDeclaration(input, { env, credentialResolver });
    if (!parsed.ok) {
      return { ok: false, status: 400, error: errorBody("INVALID_DECLARATION", "workload declaration rejected", { details: parsed.errors }) };
    }
    const decl = parsed.value;
    const existing = store.runtimeWorkloadGet(decl.id);
    if (existing?.status === "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "a retired workload cannot be re-declared; declare a new id") };
    }
    const t = now();
    const { created, row } = store.runtimeWorkloadUpsert(decl, t);
    const repointed = Boolean(existing) && (
      existing.entry_url !== decl.entry_url
      || (existing.requirements?.health_url ?? null) !== (decl.requirements?.health_url ?? null)
    );
    if (repointed) store.runtimeWorkloadSetHealth(decl.id, null, "no_data", "repointed");
    const action = created ? "declared" : repointed ? "repointed" : "updated";
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`,
      workload_id: decl.id,
      action,
      actor: String(actor || "service").slice(0, 200),
      reason: created ? "declared online" : repointed ? "entry repointed; callers keep the same id" : "declaration updated",
      at: t,
    });
    const fresh = store.runtimeWorkloadGet(decl.id) ?? row;
    return { ok: true, status: created ? 201 : 200, created, workload: viewOf(fresh, { events: true }) };
  }

  function act(id, action, { actor = "service", reason = null } = {}) {
    if (!WORKLOAD_ACTIONS.includes(action)) {
      return { ok: false, status: 400, error: errorBody("INVALID_ACTION", `action must be one of: ${WORKLOAD_ACTIONS.join(", ")}`) };
    }
    const row = store.runtimeWorkloadGet(id);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${id}`) };
    const target = action === "pause" ? "paused" : action === "resume" ? "online" : "retired";
    if (row.status === "retired" && target !== "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "retired workload cannot be changed") };
    }
    if (row.status === target) {
      return { ok: true, status: 200, changed: false, workload: viewOf(row, { events: true }) };
    }
    const t = now();
    const updated = store.runtimeWorkloadSetStatus(id, target, t);
    if (target === "retired") store.runtimeLeaseExpireByWorkload(id, t);
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`,
      workload_id: id,
      action,
      actor: String(actor || "service").slice(0, 200),
      reason: reason == null ? null : String(reason).slice(0, 500),
      at: t,
    });
    return { ok: true, status: 200, changed: true, workload: viewOf(updated, { events: true }) };
  }

  function getQuota(tenant) {
    return effectiveQuota(tenant);
  }

  function setQuota(tenant, input, { actor = "service" } = {}) {
    const errors = [];
    if (typeof tenant !== "string" || !TENANT_RE.test(tenant.trim())) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUOTA", "tenant must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$") };
    }
    const t = tenant.trim();
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUOTA", "quota body must be an object") };
    }
    for (const k of Object.keys(input)) {
      if (k !== "max_concurrent_leases" && k !== "max_calls_per_minute") errors.push(`unsupported field "${k}"`);
    }
    if (!intInRange(input.max_concurrent_leases, 1, 100000)) errors.push("max_concurrent_leases must be an integer in 1..100000");
    if (!intInRange(input.max_calls_per_minute, 1, 1000000)) errors.push("max_calls_per_minute must be an integer in 1..1000000");
    if (errors.length) return { ok: false, status: 400, error: errorBody("INVALID_QUOTA", "invalid tenant quota", { details: errors }) };
    const row = store.runtimeTenantQuotaSet({
      tenant: t,
      max_concurrent_leases: input.max_concurrent_leases,
      max_calls_per_minute: input.max_calls_per_minute,
      updated_by: String(actor || "service").slice(0, 200),
    }, now());
    return { ok: true, status: 200, quota: { ...row, source: "configured" } };
  }

  function sweepLeases() {
    return store.runtimeLeaseSweepExpired(now());
  }

  function clampTtl(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return ttlDefault;
    return Math.min(ttlMax, Math.max(ttlMin, Math.round(n)));
  }

  // Core lease acquisition. Callers: explicit `POST /leases` and the stable
  // entry proxy (every execution holds a lease). Quota enforcement is skipped
  // when this deployment lacks the tenant_quotas capability.
  function acquireLease(input, { actor = "service" } = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_LEASE_REQUEST", "lease body must be an object") };
    }
    const workloadId = typeof input.workload_id === "string" ? input.workload_id.trim() : "";
    if (!workloadId) return { ok: false, status: 400, error: errorBody("INVALID_LEASE_REQUEST", "workload_id is required") };
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (row.status === "retired") return { ok: false, status: 410, error: errorBody("WORKLOAD_RETIRED", "workload is retired") };
    if (row.status === "paused") return { ok: false, status: 503, error: errorBody("WORKLOAD_PAUSED", "workload is paused") };

    let tenant = row.tenant;
    if (input.tenant !== undefined && input.tenant !== null && input.tenant !== "") {
      if (typeof input.tenant !== "string" || !TENANT_RE.test(input.tenant.trim())) {
        return { ok: false, status: 400, error: errorBody("INVALID_LEASE_REQUEST", "tenant must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$") };
      }
      tenant = input.tenant.trim();
    }
    const holder = typeof input.holder === "string" ? input.holder.trim().slice(0, 200) : "";
    const ttl = clampTtl(input.ttl_ms);
    const t = now();
    store.runtimeLeaseSweepExpired(t);

    if (capabilityEnabled("tenant_quotas")) {
      const q = effectiveQuota(tenant);
      const active = store.runtimeLeaseCountActive(tenant, t);
      if (active >= q.max_concurrent_leases) {
        return {
          ok: false, status: 429,
          headers: { "Retry-After": "1" },
          error: errorBody("TENANT_QUOTA_EXCEEDED", "tenant concurrency quota exceeded", {
            tenant, active, limit: q.max_concurrent_leases, retry_after_ms: 1000,
          }),
        };
      }
      const rpm = store.runtimeLeaseCountRecentByTenant(tenant, t - 60_000);
      if (rpm >= q.max_calls_per_minute) {
        return {
          ok: false, status: 429,
          headers: { "Retry-After": "1" },
          error: errorBody("TENANT_RATE_LIMITED", "tenant per-minute quota exceeded", {
            tenant, used_last_minute: rpm, limit: q.max_calls_per_minute, retry_after_ms: 1000,
          }),
        };
      }
    }

    const leaseId = `ls_${ulid()}`;
    const lease = store.runtimeLeaseAdd({
      lease_id: leaseId,
      workload_id: workloadId,
      tenant,
      holder,
      created_at: t,
      heartbeat_at: t,
      expires_at: t + ttl,
    });
    return { ok: true, status: 201, lease, ttl_ms: ttl };
  }

  function heartbeatLease(leaseId, input = {}) {
    const t = now();
    store.runtimeLeaseSweepExpired(t);
    const row = store.runtimeLeaseGet(leaseId);
    if (!row) return { ok: false, status: 404, error: errorBody("LEASE_NOT_FOUND", `unknown lease: ${leaseId}`) };
    if (row.status !== "active") {
      return { ok: false, status: 409, error: errorBody("LEASE_NOT_ACTIVE", `lease is ${row.status}`, { lease: row }) };
    }
    const previousTtl = Math.max(ttlMin, row.expires_at - row.heartbeat_at);
    const ttl = input && input.ttl_ms !== undefined ? clampTtl(input.ttl_ms) : previousTtl;
    const updated = store.runtimeLeaseHeartbeat(leaseId, t, t + ttl);
    return { ok: true, status: 200, lease: updated, ttl_ms: ttl };
  }

  function releaseLease(leaseId) {
    const t = now();
    store.runtimeLeaseSweepExpired(t);
    const row = store.runtimeLeaseGet(leaseId);
    if (!row) return { ok: false, status: 404, error: errorBody("LEASE_NOT_FOUND", `unknown lease: ${leaseId}`) };
    if (row.status !== "active") {
      return { ok: false, status: 409, error: errorBody("LEASE_NOT_ACTIVE", `lease is ${row.status}`, { lease: row }) };
    }
    const updated = store.runtimeLeaseRelease(leaseId, t);
    return { ok: true, status: 200, lease: updated };
  }

  function listLeases(query = {}) {
    const t = now();
    store.runtimeLeaseSweepExpired(t);
    const status = query.status ? String(query.status) : null;
    if (status && status !== "all" && !LEASE_STATUSES.includes(status)) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUERY", `status must be one of: ${LEASE_STATUSES.join(", ")}, all`) };
    }
    const leases = store.runtimeLeaseList({
      status,
      workloadId: query.workload_id ? String(query.workload_id) : null,
      tenant: query.tenant ? String(query.tenant) : null,
      limit: query.limit,
    });
    const counts = store.runtimeLeaseCounts(t);
    return {
      ok: true, status: 200,
      body: { generated_at: t, contract: RUNTIME_CONTRACT, summary: counts, leases },
    };
  }

  // Invocation trace: every entry call recorded with who / when / status /
  // latency / priced cost. Unknown pricing stays null (never $0, never guessed).
  function listInvocations(workloadId, query = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    const outcomeRaw = query.outcome ? String(query.outcome) : null;
    if (outcomeRaw && outcomeRaw !== "all" && !INVOCATION_OUTCOMES.includes(outcomeRaw)) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUERY", `outcome must be one of: ${INVOCATION_OUTCOMES.join(", ")}, all`) };
    }
    const outcome = outcomeRaw && outcomeRaw !== "all" ? outcomeRaw : null;
    const tenant = query.tenant ? String(query.tenant) : null;
    const since = parseTimeMs(query.since);
    const until = parseTimeMs(query.until);
    if (Number.isNaN(since) || Number.isNaN(until)) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUERY", "since/until must be epoch milliseconds or an ISO-8601 timestamp") };
    }
    if (since != null && until != null && since > until) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUERY", "since must be <= until") };
    }
    const limitRaw = Number(query.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 500) : 50;
    const priced = row.unit_price_usd != null;
    const invocations = store.runtimeInvocationList(workloadId, { limit, outcome, tenant, since, until }).map((inv) => ({
      ...inv,
      cost: {
        currency: "USD",
        usd: priced && inv.outcome !== "pending" && inv.outcome !== "rejected" ? round6(row.unit_price_usd) : null,
        unit_price_usd: row.unit_price_usd,
        priced,
        basis: "calls",
      },
    }));
    const counts = store.runtimeInvocationSummary(workloadId, { outcome, tenant, since, until });
    const summary = { shown: invocations.length, limit, ...counts };
    const totals = store.runtimeInvocationTotals().get(row.id) || {
      calls_total: 0, calls_ok: 0, calls_failed: 0, calls_pending: 0, calls_rejected: 0, last_call_at: null,
    };
    const filtered = Boolean(outcome || tenant || since != null || until != null);
    const accepted = counts.ok + counts.failed + counts.pending;
    const usageCostUsd = priced && totals.calls_total > 0 ? round6(totals.calls_total * row.unit_price_usd) : null;
    const traceCostUsd = priced && accepted > 0 ? round6(accepted * row.unit_price_usd) : null;
    return {
      ok: true, status: 200,
      body: {
        generated_at: now(),
        contract: RUNTIME_CONTRACT,
        workload_id: row.id,
        filters: { outcome, tenant, since, until },
        pricing: { currency: "USD", unit_price_usd: row.unit_price_usd, priced, basis: "calls" },
        summary,
        reconciliation: {
          scope: filtered ? "filtered" : "all",
          usage_calls_total: totals.calls_total,
          usage_cost_usd: usageCostUsd,
          trace_accepted_calls: accepted,
          trace_rejected_calls: counts.rejected,
          trace_cost_usd: traceCostUsd,
          matches_usage: filtered ? null : (accepted === totals.calls_total && traceCostUsd === usageCostUsd),
        },
        invocations,
      },
    };
  }

  // ── Stable entry invocation ───────────────────────────────────────────────
  function upstreamUrlFor(row, subpath, originalUrl) {
    const base = new URL(row.entry_url);
    const sub = String(subpath ?? "");
    if (sub) {
      const basePath = base.pathname.replace(/\/+$/, "");
      base.pathname = `${basePath}/${sub.replace(/^\/+/, "")}`;
    }
    try {
      base.search = new URL(originalUrl, "http://local").search;
    } catch { /* keep base query */ }
    return base;
  }

  function resolveHealthUrl(row) {
    const declared = row.requirements?.health_url;
    if (!declared) return null;
    if (declared.startsWith("/")) {
      try { return new URL(declared, row.entry_url).toString(); } catch { return null; }
    }
    return declared;
  }

  // Record a gateway-level rejection (auth/state/quota/capability) so no entry
  // attempt is silently dropped. Rejected rows carry no lease, are never
  // included in usage.calls_total, and never carry a billed cost.
  function recordRejected({ workloadId, tenant, caller, method, path, httpStatus, errorCode }) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return null;
    const t = now();
    const invocationId = `inv_${ulid()}`;
    store.runtimeInvocationReject({
      id: invocationId,
      workload_id: workloadId,
      tenant: String(tenant || row.tenant || "unknown").slice(0, 100),
      caller: String(caller || "").slice(0, 200),
      method: String(method || "ENTRY").slice(0, 16),
      path: String(path || "").slice(0, 500),
      http_status: httpStatus ?? null,
      error_code: errorCode ? String(errorCode).slice(0, 80) : null,
      started_at: t,
      ended_at: t,
    });
    return invocationId;
  }

  function recordEntryRejection(req, { httpStatus, errorCode }) {
    const workloadId = req?.params?.id;
    if (!workloadId) return null;
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return null;
    const headerTenant = typeof req.headers?.["x-wanxing-tenant"] === "string" ? req.headers["x-wanxing-tenant"].trim().slice(0, 100) : "";
    const headerHolder = typeof req.headers?.["x-wanxing-holder"] === "string" ? req.headers["x-wanxing-holder"].trim().slice(0, 200) : "";
    const caller = headerHolder || (errorCode === "AUTH_REQUIRED" ? "unauthenticated" : "entry-invocation");
    const tenant = headerTenant || (errorCode === "AUTH_REQUIRED" ? "unauthenticated" : row.tenant);
    return recordRejected({
      workloadId, tenant, caller, method: req.method, path: req.originalUrl, httpStatus, errorCode,
    });
  }

  function beginInvocation({ workloadId, tenant, holder, method = "ENTRY", path = "" }) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    const reject = (httpStatus, errorCode) => {
      recordRejected({ workloadId, tenant: tenant || row.tenant, caller: holder || "entry-invocation", method, path, httpStatus, errorCode });
    };
    if (row.status === "retired") {
      reject(410, "WORKLOAD_RETIRED");
      return { ok: false, status: 410, error: errorBody("WORKLOAD_RETIRED", "workload is retired") };
    }
    if (row.status === "paused") {
      reject(503, "WORKLOAD_PAUSED");
      return { ok: false, status: 503, error: errorBody("WORKLOAD_PAUSED", "workload is paused") };
    }
    const timeoutMs = Math.max(1000, Math.min(120000, Number(row.requirements?.timeout_ms) || 15000));
    const leaseRes = acquireLease({
      workload_id: workloadId,
      tenant,
      holder: holder || "entry-invocation",
      ttl_ms: Math.max(timeoutMs + 5000, 15000),
    });
    if (!leaseRes.ok) {
      reject(leaseRes.status, leaseRes.error?.error?.code || "ENTRY_REJECTED");
      return leaseRes;
    }
    const t = now();
    const invocationId = `inv_${ulid()}`;
    store.runtimeInvocationStart({
      id: invocationId, workload_id: workloadId, tenant: leaseRes.lease.tenant, lease_id: leaseRes.lease.lease_id,
      caller: holder || "entry-invocation",
      method: String(method || "ENTRY").slice(0, 16), path: String(path || "").slice(0, 500), started_at: t,
    });
    return { ok: true, workload: row, lease: leaseRes.lease, invocationId, startedAt: t };
  }

  function finishInvocation({ invocationId, leaseId, httpStatus, outcome, errorCode, startedAt }) {
    const t = now();
    store.runtimeInvocationFinish(invocationId, {
      endedAt: t,
      durationMs: Math.max(0, t - Number(startedAt || t)),
      httpStatus: httpStatus ?? null,
      outcome,
      errorCode: errorCode ?? null,
    });
    if (leaseId) {
      store.runtimeLeaseSweepExpired(t);
      store.runtimeLeaseRelease(leaseId, t);
    }
    return t;
  }

  // Express handler for the stable entry. Buffers the upstream response (JSON
  // capabilities in scope) and records exactly one invocation + lease.
  async function handleEntry(req, res, workloadId) {
    if (!capabilityEnabled("entry_proxy")) {
      recordEntryRejection(req, { httpStatus: 501, errorCode: "CAPABILITY_NOT_AVAILABLE" });
      return res.status(501).json(errorBody("CAPABILITY_NOT_AVAILABLE", "此部署不具备 entry_proxy 能力", { capability: "entry_proxy" }));
    }
    const headerTenant = typeof req.headers["x-wanxing-tenant"] === "string" ? req.headers["x-wanxing-tenant"] : undefined;
    const headerHolder = typeof req.headers["x-wanxing-holder"] === "string" ? req.headers["x-wanxing-holder"] : undefined;
    const begun = beginInvocation({
      workloadId, tenant: headerTenant, holder: headerHolder,
      method: req.method, path: req.originalUrl,
    });
    if (!begun.ok) {
      if (begun.headers) for (const [k, v] of Object.entries(begun.headers)) res.set(k, v);
      return res.status(begun.status).json(begun.error);
    }
    const { workload, lease, invocationId, startedAt } = begun;
    let target;
    try {
      target = upstreamUrlFor(workload, req.params?.[0], req.originalUrl);
    } catch (e) {
      finishInvocation({ invocationId, leaseId: lease.lease_id, httpStatus: null, outcome: "failed", errorCode: "UPSTREAM_UNREACHABLE", startedAt });
      return res.status(502).json(errorBody("UPSTREAM_UNREACHABLE", `bad upstream url: ${e?.message ?? e}`));
    }
    const timeoutMs = Math.max(100, Math.min(120000, Number(workload.requirements?.timeout_ms) || 15000));
    const headers = { accept: req.headers.accept || "application/json" };
    if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
    headers["x-wanxing-workload"] = workload.id;
    headers["x-wanxing-lease-id"] = lease.lease_id;
    headers["x-wanxing-tenant"] = lease.tenant;

    let body;
    if (req.method !== "GET" && req.method !== "HEAD" && req.body !== undefined) {
      if (Buffer.isBuffer(req.body)) body = req.body;
      else if (typeof req.body === "string") body = req.body;
      else body = JSON.stringify(req.body);
    }
    // Record method/path after the proxy target was resolved.
    try {
      const up = await doFetch(target.toString(), {
        method: req.method,
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const buf = Buffer.from(await up.arrayBuffer());
      const okStatus = up.status >= 200 && up.status < 400;
      finishInvocation({
        invocationId, leaseId: lease.lease_id,
        httpStatus: up.status,
        outcome: okStatus ? "ok" : "failed",
        errorCode: okStatus ? null : `http_${up.status}`,
        startedAt,
      });
      res.status(up.status);
      const ct = up.headers.get("content-type");
      if (ct) res.type(ct);
      res.set("X-Wanxing-Workload", workload.id);
      res.set("X-Wanxing-Lease-Id", lease.lease_id);
      res.set("X-Wanxing-Invocation-Id", invocationId);
      if (req.method === "HEAD") return res.end();
      return res.send(buf);
    } catch (e) {
      const isTimeout = e?.name === "TimeoutError" || e?.name === "AbortError";
      const code = isTimeout ? "UPSTREAM_TIMEOUT" : "UPSTREAM_UNREACHABLE";
      finishInvocation({
        invocationId, leaseId: lease.lease_id,
        httpStatus: isTimeout ? 504 : 502,
        outcome: "failed",
        errorCode: code,
        startedAt,
      });
      if (isTimeout) return res.status(504).json(errorBody(code, "upstream timed out before the declared timeout_ms"));
      return res.status(502).json(errorBody(code, String(e?.message ?? e).slice(0, 300)));
    }
  }

  async function probeWorkload(id) {
    const row = store.runtimeWorkloadGet(id);
    if (!row) return null;
    const url = resolveHealthUrl(row);
    if (!url) {
      store.runtimeWorkloadSetHealth(id, now(), "no_data", "health_endpoint_not_declared");
      return viewOf(store.runtimeWorkloadGet(id), { events: true });
    }
    let status = "unknown";
    let reason = null;
    try {
      const r = await doFetch(url, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(Math.min(healthTimeout, Number(row.requirements?.timeout_ms) || healthTimeout)),
      });
      if (!r.ok) {
        status = "unreachable";
        reason = `http_${r.status}`;
      } else {
        let data;
        let parsed = true;
        try { data = await r.json(); } catch { parsed = false; }
        if (!parsed) {
          status = "unreachable";
          reason = "invalid_json";
        } else if (data && data.ok === true) {
          status = "healthy";
          reason = null;
        } else if (data && data.ok === false) {
          status = "unhealthy";
          reason = typeof data.reason === "string" && data.reason ? data.reason : "health reported ok=false";
        } else {
          status = "unknown";
          reason = 'health response has no boolean "ok"';
        }
      }
    } catch (e) {
      status = "unreachable";
      const msg = String(e?.message ?? e ?? "fetch_failed");
      reason = msg.length > 200 ? `${msg.slice(0, 200)}…` : msg;
    }
    store.runtimeWorkloadSetHealth(id, now(), status, reason);
    return viewOf(store.runtimeWorkloadGet(id), { events: true });
  }

  async function refreshHealthAll() {
    const rows = store.runtimeWorkloadList().filter((r) => r.status !== "retired");
    const out = [];
    for (const row of rows) {
      try {
        out.push(await probeWorkload(row.id));
      } catch (e) {
        log(`workload health probe failed for ${row.id}: ${e?.message ?? e}`);
      }
    }
    return out;
  }

  function activeLeaseCount() {
    const t = now();
    store.runtimeLeaseSweepExpired(t);
    return store.runtimeLeaseCounts(t);
  }

  return {
    capabilityEnabled,
    capabilities,
    contract,
    snapshot,
    get,
    declare,
    act,
    getQuota,
    setQuota,
    sweepLeases,
    acquireLease,
    heartbeatLease,
    releaseLease,
    listLeases,
    listInvocations,
    recordEntryRejection,
    beginInvocation,
    finishInvocation,
    handleEntry,
    probeWorkload,
    refreshHealthAll,
    activeLeaseCount,
    // exposed for tests/contract checks
    _internals: { effectiveQuota, defaults, ttlDefault, ttlMin, ttlMax },
  };
}