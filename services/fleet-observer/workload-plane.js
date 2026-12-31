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

import { createHash, randomBytes } from "node:crypto";
import { ulid } from "./ulid.js";
import { ALERT_WEBHOOK_EVENTS, ALERT_WEBHOOK_DEFAULT_EVENTS, ALERT_DELIVERY_STATES, WORKLOAD_HEALTH_ALERT_STATUSES } from "./alert-webhooks.js";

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
export const ROLLOUT_STATUSES = ["active", "promoted", "aborted"];
export const ROLLOUT_WEIGHT_MIN = 1;
export const ROLLOUT_WEIGHT_MAX = 99;
export const LEASE_STATUSES = ["active", "released", "expired", "reclaimed"];
export const INVOCATION_OUTCOMES = ["ok", "failed", "pending", "rejected"];

// Named capabilities a deployment may lack. Disabled ones answer 501 with an
// explicit CAPABILITY_NOT_AVAILABLE — never a fake success.
export const WORKLOAD_CAPABILITIES = [
  "workloads",
  "lifecycle_actions",
  "leases",
  "tenant_quotas",
  "entry_proxy",
  "listing_review",
  "playground",
  "admission_budgets",
  "alert_webhooks",
];
export const WORKLOAD_ACTIONS = ["pause", "resume", "retire"];
// Runtime plane v10: tenant-level configuration audit actions (separate from
// workload lifecycle events; tenant quota/budget are not workload-scoped).
export const TENANT_AUDIT_ACTIONS = ["quota_set", "quota_reset", "tenant_budget_set", "tenant_budget_clear"];
export const VERSION_STATUSES = ["active", "retired"];
export const CALLER_KINDS = ["platform", "workload-key", "anonymous", "invalid-key"];
export const LISTING_STATUSES = ["unlisted", "pending", "approved", "rejected"];
export const PLAYGROUND_METHODS = ["GET", "POST"];
export const ADMISSION_MODES = ["open", "allowlist"];
export const BUDGET_PERIODS = ["daily", "monthly"];
export const BUDGET_MAX_LIMIT_USD = 1_000_000_000;
export const BUDGET_ALERT_LEVELS = ["none", "ok", "warning", "exceeded", "unknown"];
export const DEFAULT_ALERT_PERCENT = 80;
export const KEY_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
export const KEY_SCOPE_MAX_PREFIXES = 20;
// Runtime plane v15: planned maintenance windows per workload.
export const MAINTENANCE_STATES = ["upcoming", "active", "ended", "cancelled"];
export const MAINTENANCE_MIN_DURATION_SECS = 60;
export const MAINTENANCE_MAX_DURATION_SECS = 604800;
export const KEY_ROTATE_GRACE_MIN_SECS = 1;
export const KEY_ROTATE_GRACE_MAX_SECS = 86400;
// Runtime plane v20: preventive ops insights. Read-only/derived — no schema
// change. Alert thresholds are fixed and documented in the runtime contract so
// the alert payload can always be reproduced from the raw workload state.
export const CALLER_ERROR_ALERT_WINDOW_HOURS = 1;
export const CALLER_ERROR_ALERT_MIN_CALLS = 5;
export const CALLER_ERROR_ALERT_THRESHOLD = 0.5;
export const CALLER_ERROR_ALERT_KINDS = ["workload-key", "platform"];
export const CALLER_ERROR_ALERT_LIMIT = 20;
export const KEY_EXPIRING_DEFAULT_HOURS = 168;
export const KEY_EXPIRING_MIN_HOURS = 1;
export const KEY_EXPIRING_MAX_HOURS = 720;
export const CALLER_KEY_EXPIRING_ALERT_HOURS = 168;
export const LEASE_STALE_DEFAULT_SECS = 90;
export const LEASE_STALE_MIN_SECS = 10;
export const LEASE_STALE_MAX_SECS = 3600;
// Runtime plane v22: tenant overview and export ceilings.
export const TENANT_OVERVIEW_DEFAULT_HOURS = 24;
export const TENANT_OVERVIEW_MIN_HOURS = 1;
export const TENANT_OVERVIEW_MAX_HOURS = 720;
export const TENANT_AUDIT_EXPORT_LIMIT_DEFAULT = 1000;
export const TENANT_AUDIT_EXPORT_LIMIT_MAX = 5000;
export const SETTLEMENT_EXPORT_LIMIT_DEFAULT = 1000;
export const SETTLEMENT_EXPORT_LIMIT_MAX = 5000;
export const TENANT_OVERVIEW_HEALTH_KEYS = ["healthy", "unhealthy", "unreachable", "unknown", "no_data"];
const BUDGET_EPSILON = 1e-9;

const ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const TENANT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const LABEL_RE = /^[^\u0000-\u001f]{1,100}$/;
const KEY_PREFIX = "wxk_";
const sha256Hex = (s) => createHash("sha256").update(String(s)).digest("hex");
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
// Runtime plane v17/v18: one CSV cell encoder for audit and invocation exports.
function csvCellText(value) {
  let text = value == null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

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

// Budget periods are UTC calendar windows so a budget resets at a stable,
// documented instant regardless of the operator's local timezone.
function periodWindow(period, t) {
  const d = new Date(Number(t));
  if (period === "daily") {
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    return { start, end: start + 86_400_000 };
  }
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return { start, end };
}

// Runtime plane v8: caller-key permission scopes. Absent/empty permissions
// mean "unrestricted" (legacy keys unchanged). A configured scope narrows the
// key to an explicit method allowlist and/or path-prefix allowlist on entry.
function normalizeKeyPermissions(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["permissions must be an object"] };
  }
  const errors = [];
  for (const k of Object.keys(raw)) {
    if (k !== "methods" && k !== "path_prefixes") errors.push(`permissions.${k} is not supported`);
  }
  const out = {};
  if (raw.methods !== undefined && raw.methods !== null) {
    if (!Array.isArray(raw.methods) || raw.methods.length === 0) {
      errors.push("permissions.methods must be a non-empty array");
    } else {
      const methods = [];
      for (const rawMethod of raw.methods) {
        if (typeof rawMethod !== "string") {
          errors.push("permissions.methods entries must be strings");
          continue;
        }
        const m = rawMethod.trim().toUpperCase();
        if (!KEY_METHODS.includes(m)) errors.push(`permissions.methods entry "${String(rawMethod).slice(0, 20)}" is not a supported HTTP method`);
        else if (!methods.includes(m)) methods.push(m);
      }
      if (methods.length && !errors.some((e) => e.startsWith("permissions.methods entry"))) out.methods = methods;
    }
  }
  if (raw.path_prefixes !== undefined && raw.path_prefixes !== null) {
    if (!Array.isArray(raw.path_prefixes) || raw.path_prefixes.length === 0) {
      errors.push("permissions.path_prefixes must be a non-empty array");
    } else if (raw.path_prefixes.length > KEY_SCOPE_MAX_PREFIXES) {
      errors.push(`permissions.path_prefixes supports at most ${KEY_SCOPE_MAX_PREFIXES} prefixes`);
    } else {
      const prefixes = [];
      for (const rawPrefix of raw.path_prefixes) {
        if (typeof rawPrefix !== "string") {
          errors.push("permissions.path_prefixes entries must be strings");
          continue;
        }
        let pref = rawPrefix.trim();
        if (!pref.startsWith("/") || pref.startsWith("//") || pref.length > 200 || /[\s?#]/.test(pref) || pref.split("/").includes("..")) {
          errors.push(`permissions.path_prefixes entry "${String(rawPrefix).slice(0, 40)}" must be an absolute path prefix (no query, fragment, whitespace or ..)`);
          continue;
        }
        if (pref.length > 1) pref = pref.replace(/\/+$/, "");
        if (!pref) pref = "/";
        if (!prefixes.includes(pref)) prefixes.push(pref);
      }
      if (prefixes.length) out.path_prefixes = prefixes;
    }
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: out };
}

function permissionView(perms) {
  const p = perms && typeof perms === "object" && !Array.isArray(perms) ? perms : {};
  const methods = Array.isArray(p.methods) && p.methods.length ? p.methods.map(String) : null;
  const prefixes = Array.isArray(p.path_prefixes) && p.path_prefixes.length ? p.path_prefixes.map(String) : null;
  return { restricted: Boolean(methods || prefixes), methods, path_prefixes: prefixes };
}

function entryPathOf(req) {
  const sub = req?.params?.[0];
  if (typeof sub === "string") return `/${sub.replace(/^\/+/, "")}`;
  return "/";
}

function keyScopeDenied(credential, req) {
  if (credential?.kind !== "workload-key") return null;
  const perms = permissionView(credential.permissions);
  if (!perms.restricted) return null;
  const method = String(req?.method || "GET").toUpperCase();
  const path = entryPathOf(req);
  const methodOk = !perms.methods || perms.methods.includes(method);
  const pathOk = !perms.path_prefixes || perms.path_prefixes.some(
    (pre) => pre === "/" || path === pre || path.startsWith(`${pre}/`),
  );
  if (methodOk && pathOk) return null;
  return {
    ok: false, status: 403,
    error: errorBody("KEY_SCOPE_DENIED", "caller key permissions do not allow this request", {
      method, path, allowed_methods: perms.methods, allowed_path_prefixes: perms.path_prefixes,
    }),
  };
}

// v8 budget alert level: none (not configured) / unknown (configured but
// unpriced, so spend cannot be computed) / exceeded / warning / ok.
function budgetAlertView({ configured, enforceable, spentUsd, limitUsd, alertPercent, exceeded }) {
  if (!configured) return { level: "none", threshold_percent: null, percent_used: null };
  const threshold = alertPercent == null ? DEFAULT_ALERT_PERCENT : Number(alertPercent);
  if (!enforceable || spentUsd == null || !(limitUsd > 0)) {
    return { level: "unknown", threshold_percent: threshold, percent_used: null };
  }
  const percentUsed = round4((spentUsd / limitUsd) * 100);
  const level = exceeded ? "exceeded" : (percentUsed >= threshold ? "warning" : "ok");
  return { level, threshold_percent: threshold, percent_used: percentUsed };
}

export const DEFAULT_MIGRATION_ADVICE = "该服务已下架，请迁移到目录中的替代服务，或联系服务提供方获取迁移方案。";

function listingOf(row) {
  const pricing = {
    currency: "USD",
    unit_price_usd: row.unit_price_usd,
    priced: row.unit_price_usd != null,
    basis: "calls",
  };
  return {
    status: row.listing_status || "unlisted",
    listed: (row.listing_status || "unlisted") === "approved" && row.status === "online",
    description: row.listing_description ?? null,
    category: row.listing_category ?? null,
    calling_method: row.listing_calling_method ?? null,
    pricing,
    playground: {
      enabled: row.listing_playground_enabled !== 0 && row.listing_playground_enabled !== false,
      path: row.listing_playground_path || "/",
      method: row.listing_playground_method || "GET",
    },
    submitted_at: row.listing_submitted_at ?? null,
    reviewed_at: row.listing_reviewed_at ?? null,
    reviewed_by: row.listing_reviewed_by || "",
    rejection_reason: row.listing_rejection_reason ?? null,
  };
}

function retirementErrorFor(row, extra = {}) {
  const advice = row?.retire_migration || DEFAULT_MIGRATION_ADVICE;
  const reason = row?.retire_reason ?? null;
  const retiredAt = row?.retired_at ?? null;
  return errorBody("WORKLOAD_RETIRED", `workload is retired（服务已下架）；迁移建议：${advice}`, {
    migration_advice: advice,
    migration: { advice, reason, retired_at: retiredAt },
    ...extra,
  });
}

function validatePlaygroundPath(value) {
  if (typeof value !== "string") return false;
  const s = value.trim();
  if (!s || !s.startsWith("/") || s.startsWith("//") || s.length > 500) return false;
  if (/[\u0000-\u001f\u007f\s]/.test(s)) return false;
  try {
    const u = new URL(s, "http://local");
    return u.origin === "http://local";
  } catch {
    return false;
  }
}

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
          "sla_target", "unit_price_usd", "active_version", "rollout", "listing", "retirement",
          "admission", "budget", "limits", "maintenance",
          "created_at", "updated_at", "status_changed_at",
        ],
        version: ["workload_id", "version", "entry_url", "requirements", "status", "active", "pinned_keys", "created_at", "created_by", "retired_at"],
        rollout: [
          "id", "workload_id", "stable_version", "candidate_version", "weight_percent", "status", "active",
          "reason", "started_at", "started_by", "ended_at", "ended_by", "end_reason", "auto_aborted",
          "auto_promoted", "auto_promote", "candidate_health", "candidate_sla_window", "routing",
        ],
        key: ["key_id", "workload_id", "label", "key_prefix", "tenant", "pinned_version", "permissions", "created_at", "created_by", "revoked_at", "expires_at", "expired", "rate_limit_per_minute", "rotated_from", "active"],
        maintenance: ["id", "workload_id", "starts_at", "ends_at", "reason", "state", "active", "created_at", "created_by", "cancelled_at", "cancelled_by", "retry_after_secs"],
        lease: ["lease_id", "workload_id", "tenant", "holder", "status", "created_at", "heartbeat_at", "expires_at", "released_at", "reclaimed_at"],
        invocation: ["id", "workload_id", "tenant", "caller", "caller_kind", "key_id", "version", "holder", "lease_id", "method", "path", "http_status", "outcome", "error_code", "started_at", "ended_at", "duration_ms", "cost"],
        audit_event: ["id", "workload_id", "action", "actor", "reason", "at"],
        tenant_audit_event: ["id", "tenant", "action", "actor", "reason", "at"],
        alert_webhook: ["id", "label", "url", "events", "workload_ids", "cooldown_secs", "enabled", "created_at", "created_by", "updated_at", "updated_by", "last_attempt_at", "last_status", "last_error", "secret_rotated_at", "max_attempts", "retry_base_secs"],
        alert_delivery: [
          "id", "webhook_id", "event", "alert_key", "level", "status", "state", "http_status", "error",
          "attempted_at", "duration_ms", "payload", "job_id", "attempt_number", "max_attempts",
          "retry_state", "next_attempt_at", "dead_lettered_at", "replay_of",
        ],
        alert_silence: ["id", "event", "target", "reason", "created_at", "created_by", "expires_at", "cancelled_at", "cancelled_by", "state", "active"],
      },
      alerts: {
        events: [...ALERT_WEBHOOK_EVENTS],
        default_events: [...ALERT_WEBHOOK_DEFAULT_EVENTS],
        test_event: "test",
        signature_header: "x-wanxing-signature",
        signature_scheme: "sha256=<hex hmac-sha256 of the exact raw request body>",
        headers: ["x-wanxing-signature", "x-wanxing-timestamp", "x-wanxing-event", "x-wanxing-delivery", "x-wanxing-attempt"],
        cooldown_key: "per webhook + alert_key + level; escalation has a new key and is not suppressed",
        retry: {
          max_attempts: 4,
          base_backoff_ms: 60000,
          backoff: "exponential (base * 2^(attempt-1), capped at 3600000ms)",
          per_webhook: {
            fields: ["max_attempts", "retry_base_secs"],
            max_attempts_range: [1, 10],
            retry_base_secs_range: [1, 3600],
            defaults: { max_attempts: 4, retry_base_secs: 60 },
            semantics: "each webhook carries its own retry policy; backoff = min(3600000ms, retry_base_secs*1000 * 2^(attempt-1)); editing max_attempts updates scheduled retries for the webhook immediately; replays use the webhook's current max_attempts",
          },
          states: ["delivered", "retrying", "dead_letter"],
          dead_letter: "failed attempts at max_attempts become dead_letter and are kept for replay",
          replay_endpoint: "POST /api/fleet/v1/alert-deliveries/:id/replay",
          replay_semantics: "dead_letter/failed deliveries only; delivered or still-retrying deliveries are rejected 409; replay creates a new job with replay_of and re-signs the payload",
          batch_replay_endpoint: "POST /api/fleet/v1/alert-webhooks/:id/replay-dead-letters",
          batch_replay_semantics: "replays up to limit (1..100, default 20) unreplayed dead letters for the webhook, oldest first; dead letters that already spawned a replay job (replay_of) are skipped so repeated calls never duplicate sends",
        },
        management: {
          update_endpoint: "PATCH /api/fleet/v1/alert-webhooks/:id",
          update_fields: ["label", "url", "events", "workload_ids", "cooldown_secs", "max_attempts", "retry_base_secs", "enabled"],
          rotate_secret_endpoint: "POST /api/fleet/v1/alert-webhooks/:id/rotate-secret",
          rotate_secret_semantics: "generates a new whsec_ secret, records secret_rotated_at, returns it once; old secret is invalid immediately for retries, replays and tests",
          disabled_semantics: "fresh alerts skip disabled webhooks; due retries of a disabled webhook stay scheduled instead of dead-lettering and resume after re-enable; removed webhooks dead-letter pending retries",
        },
        silences: {
          endpoint: "/api/fleet/v1/alert-silences",
          default_duration_secs: 3600,
          min_duration_secs: 60,
          max_duration_secs: 604800,
          matching: "active silence (uncancelled, expires_at > now) skips matching alerts at dispatch time; event omitted = all events; target omitted = all targets, otherwise exact match against alert_key, any alert_key colon segment, or alert payload id/tenant/scope; test deliveries bypass silences; expired/cancelled rows are kept",
        },
        workload_filter: {
          field: "workload_ids",
          max_items: 50,
          id_rule: "^[a-z0-9][a-z0-9._-]{1,63}$",
          semantics: "optional sorted unique array of workload ids; omitted/null/[] on create or PATCH clears the filter (= all workloads); when non-empty, fresh alerts are delivered only when the alert carries a workload id in the list (workload_health, sla_breach, caller_error_rate, lease_stale, caller_key_expiring and workload-scoped budget alerts); tenant-budget and managed-infra alerts carry no workload id and are filtered out (counted as workload_filtered in the dispatch summary); test sends, retries and replays ignore the filter",
        },
        maintenance_silence: {
          events: ["workload_health", "sla_breach", "caller_error_rate", "lease_stale", "caller_key_expiring"],
          semantics: "while a workload has an active maintenance window (starts_at <= now < ends_at), its fresh workload_health, sla_breach, caller_error_rate, lease_stale and caller_key_expiring alert events are suppressed without consuming cooldown, delivery or audit; the dispatch summary reports the skipped count as maintenance_silenced; other workloads, manual silences, tests, retries and replays are unaffected",
        },
        caller_error_rate: {
          event: "caller_error_rate",
          window_hours: CALLER_ERROR_ALERT_WINDOW_HOURS,
          min_calls: CALLER_ERROR_ALERT_MIN_CALLS,
          threshold: CALLER_ERROR_ALERT_THRESHOLD,
          caller_kinds: [...CALLER_ERROR_ALERT_KINDS],
          limit: CALLER_ERROR_ALERT_LIMIT,
          semantics: "per online workload, caller groups (caller+caller_kind+key_id) with caller_kind in workload-key|platform, total >= 5 invocations in the trailing 1h, and (failed+rejected)/total >= 0.5 produce a warning; alert_key is caller_error_rate:<workload_id>:<caller_kind>:<key_id|caller>; payload carries scope=caller_error_rate, caller/caller_kind/key_id, total/ok/failed/pending/rejected, error_rate, top_error_code/top_error_count, window_hours/window_start/window_end, min_calls/threshold; anonymous and invalid-key rejections are excluded",
        },
        lease_stale: {
          event: "lease_stale",
          threshold_secs: LEASE_STALE_DEFAULT_SECS,
          semantics: "per online workload, every active lease with heartbeat_age_ms > 90000 while expires_at > now produces a warning; alert_key is lease_stale:<workload_id>:<lease_id>; payload carries scope=lease_stale, lease_id, holder, lease_tenant, heartbeat_at, heartbeat_age_ms, expires_at, expires_in_ms, threshold_secs",
        },
        caller_key_expiring: {
          event: "caller_key_expiring",
          alert_window_hours: CALLER_KEY_EXPIRING_ALERT_HOURS,
          semantics: "per online workload, every active (not revoked, not expired) caller key with expires_at in (now, now+168h] produces a warning; alert_key is caller_key_expiring:<workload_id>:<key_id>:<expires_at>; payload carries scope=caller_key_expiring, key_id, label, key_tenant, expires_at, hours_remaining, alert_window_hours; secrets are never included",
        },
        dispatch_summary: "{generated_at, evaluated, attempted, delivered, failed, skipped, silenced, maintenance_silenced, workload_filtered, retried, retry_delivered, retry_failed, dead_lettered}; evaluated = fresh signals after maintenance + manual silence filtering; silenced = manual alert silences; maintenance_silenced = workload quality signals dropped by active maintenance windows; workload_filtered = per-webhook fresh skips caused by workload_ids",
        delivery_observability: {
          list_endpoint: "GET /api/fleet/v1/alert-deliveries",
          stats_endpoint: "GET /api/fleet/v1/alert-deliveries/stats",
          console_stats_endpoint: "GET /api/wanxing/v1/console/alert-deliveries/stats",
          export_endpoint: "GET /api/fleet/v1/alert-deliveries/export",
          console_export_endpoint: "GET /api/wanxing/v1/console/alert-deliveries/export",
          filters: { webhook_id_max: 100, events: [...ALERT_WEBHOOK_EVENTS, "test"], states: [...ALERT_DELIVERY_STATES], time: "epoch milliseconds or ISO-8601; since <= until" },
          limit_default: 50,
          limit_max: 500,
          stats_window_hours_range: [1, 720],
          stats_window_hours_default: 24,
          stats_top_limit: 20,
          export_limit_default: 1000,
          export_limit_max: 5000,
          export_columns: ["id", "webhook_id", "event", "alert_key", "level", "state", "status", "http_status", "error", "attempted_at", "duration_ms", "attempt_number", "max_attempts", "retry_state", "next_attempt_at", "dead_lettered_at", "replay_of", "job_id"],
          export_headers: ["X-Wanxing-Alert-Deliveries-Total", "X-Wanxing-Alert-Deliveries-Shown", "X-Wanxing-Alert-Deliveries-Limit"],
          semantics: "delivery list filters by webhook_id/event/state/since/until (state is derived by deliveryView and applied before limit); stats aggregates [now-window_hours, now] with summary.delivery_rate=(delivered/total) rounded to 4 decimals (0 when empty), by_event and by_webhook sorted total desc then key asc top 20 with pre-truncation totals, removed webhooks label null; export reuses list filters/validation with UTF-8 BOM, RFC4180 quoting, spreadsheet formula protection and ISO-8601 timestamps; invalid filters/window => 400 INVALID_QUERY",
        },
      },
      rollout: {
        read_endpoint: "GET /api/fleet/v1/workloads/:id/rollout",
        start_endpoint: "POST /api/fleet/v1/workloads/:id/rollout",
        weight_endpoint: "POST /api/fleet/v1/workloads/:id/rollout/weight",
        console_weight_endpoint: "POST /api/wanxing/v1/console/workloads/:id/rollout/weight",
        promote_endpoint: "POST /api/fleet/v1/workloads/:id/rollout/promote",
        abort_endpoint: "POST /api/fleet/v1/workloads/:id/rollout/abort",
        weight_percent: [1, 99],
        weight_adjust: "POST /rollout/weight accepts only weight_percent (required integer 1..99) and optional single-line reason (<=500 chars); applies to the active rollout immediately (no new rollout row, no restart of timers or health); same weight returns 200 changed=false without audit; a change is audited as rollout_weight_changed with actor console (via console gate) or service; 400 INVALID_ROLLOUT with details on bad input, 409 ROLLOUT_NOT_ACTIVE when no rollout is active, 409 WORKLOAD_RETIRED for retired workloads",
        routing: "unpinned entry calls without x-wanxing-version are split by deterministic sha256(workload_id:tenant:holder) bucket < weight_percent to candidate; responses carry X-Wanxing-Version and X-Wanxing-Rollout",
        auto_abort: "candidate health unhealthy/unreachable on probe, or candidate-only 24h SLA below workload sla_target with at least one accepted call; audited actor=system",
        auto_promote: "optional policy at start: auto_promote_after_secs 30..86400 and auto_promote_min_calls 0..100000 (default 1; requires after_secs); after due_at and after abort checks pass, promotes only when candidate health is healthy, candidate 24h calls >= required (>=1 when sla_target declared), and availability >= sla_target when declared; actor=system, auto_promoted=true, audited rollout_promoted",
        audit_actions: ["rollout_started", "rollout_weight_changed", "rollout_promoted", "rollout_aborted"],
      },
      caller_keys: {
        expiry: "optional expires_at is an epoch-ms timestamp in the future at issue; expired keys are rejected 401 CALLER_KEY_EXPIRED, reported expired=true and no longer block version retirement or pinned-version guards",
        rate_limit: "optional rate_limit_per_minute is an integer 1..100000; accepted (non-rejected) calls in the trailing 60s count; excess calls are rejected 429 KEY_RATE_LIMITED with Retry-After",
        rotation_endpoint: "POST /api/fleet/v1/workloads/:id/keys/:keyId/rotate",
        rotation_semantics: "creates a new key inheriting label/tenant/pinned_version/permissions plus expires_at/rate_limit_per_minute unless overridden (null clears); rotated_from records the source key; revoke_old defaults true and revokes the source key; revoked source keys are 409 KEY_NOT_ROTATABLE; an expired source key requires an explicit future expires_at or null; optional grace_period_secs (integer 1..86400) keeps the source key valid without revoking it by setting its expires_at to min(existing source expires_at, now + grace_period_secs*1000), after which it fails 401 CALLER_KEY_EXPIRED; grace_period_secs is mutually exclusive with revoke_old=true and requires a source key that is not already expired",
        update_endpoint: "PATCH /api/fleet/v1/workloads/:id/keys/:keyId",
        console_update_endpoint: "POST /api/wanxing/v1/console/workloads/:id/keys/:keyId/update",
        update_fields: ["label", "permissions", "rate_limit_per_minute", "expires_at"],
        update_semantics: "online update of a key's non-secret policy (at least one field); permissions=null/{} clears scope, rate_limit_per_minute=null clears the limit, expires_at must be a future epoch-ms or null to clear; secret/tenant/pinned_version are immutable; unknown key 404 KEY_NOT_FOUND, retired workload 409 WORKLOAD_RETIRED, revoked or expired key 409 KEY_NOT_ACTIVE, bad input 400 INVALID_KEY_REQUEST + details; unchanged returns 200 changed=false without audit; a change is audited as key_updated and takes effect immediately for entry auth, scope, rate limit and expiry",
        bulk_revoke_endpoint: "POST /api/fleet/v1/workloads/:id/keys/revoke-all",
        console_bulk_revoke_endpoint: "POST /api/wanxing/v1/console/workloads/:id/keys/revoke-all",
        bulk_revoke_fields: ["reason", "keep_key_id"],
        bulk_revoke_semantics: "revokes every active (not revoked, not expired) key of one workload except optional keep_key_id; body accepts only optional single-line reason <=200 and optional keep_key_id (key id or null); bad input 400 INVALID_KEY_REQUEST + details; unknown workload 404 WORKLOAD_NOT_FOUND, retired workload 409 WORKLOAD_RETIRED; keep_key_id of another workload/unknown 404 KEY_NOT_FOUND, inactive keep key 409 KEY_NOT_ACTIVE; each revoked key gets revoked_at and its own key_revoked workload audit event tagged [bulk] (actor console via console gate, else service); response {workload_id, changed, revoked_count, key_ids, keys, kept_key_id}; zero active keys returns changed=false without audit",
        expiring_endpoint: "GET /api/fleet/v1/workloads/:id/keys/expiring",
        console_expiring_endpoint: "GET /api/wanxing/v1/console/workloads/:id/keys/expiring",
        expiring_within_hours_range: [KEY_EXPIRING_MIN_HOURS, KEY_EXPIRING_MAX_HOURS],
        expiring_within_hours_default: KEY_EXPIRING_DEFAULT_HOURS,
        expiring_alert_hours: CALLER_KEY_EXPIRING_ALERT_HOURS,
        expiring_semantics: "lists active (not revoked, not expired) caller keys whose expires_at is in (now, now + within_hours*3600s]; within_hours is an integer 1..720, default 168, malformed or out of range -> 400 INVALID_QUERY; unknown workload 404 WORKLOAD_NOT_FOUND; response {generated_at, workload_id, within_hours, window:{since,until}, count, keys} sorted by expires_at asc then key_id asc, each key including hours_remaining rounded to 2 decimals; caller_key_expiring webhook alerts fire for online workloads when a key enters the default 168h window",
      },
      workload_limits: {
        endpoint: "PUT /api/fleet/v1/workloads/:id/limits",
        fields: ["max_concurrent_leases", "max_calls_per_minute"],
        ranges: { max_concurrent_leases: "1..100000 or null", max_calls_per_minute: "1..1000000 or null" },
        semantics: "optional per-workload capacity ceilings stored on the workload (null clears); PUT replaces both fields (omitted = null); enforced before tenant quotas: concurrency excess is 429 WORKLOAD_QUOTA_EXCEEDED, trailing-60s call excess is 429 WORKLOAD_RATE_LIMITED, both with Retry-After: 1; rejected entry calls are recorded without a lease or charge",
      },
      workload_maintenance: {
        list_endpoint: "GET /api/fleet/v1/workloads/:id/maintenance",
        schedule_endpoint: "POST /api/fleet/v1/workloads/:id/maintenance",
        cancel_endpoint: "POST /api/fleet/v1/workloads/:id/maintenance/:maintenanceId/cancel",
        fields: ["starts_at", "duration_secs", "ends_at", "reason"],
        min_duration_secs: MAINTENANCE_MIN_DURATION_SECS,
        max_duration_secs: MAINTENANCE_MAX_DURATION_SECS,
        states: MAINTENANCE_STATES,
        semantics: "starts_at defaults to now (optional epoch-ms, not in the past); provide exactly one of duration_secs (60..604800) or ends_at (epoch-ms, duration within 60..604800s); un-cancelled overlapping windows are rejected 409 MAINTENANCE_OVERLAP; while active (starts_at <= now < ends_at) stable entry and POST /leases return 503 WORKLOAD_MAINTENANCE + Retry-After without creating a lease, invocation or charge (entry refusals still record a rejected trace); the window expires automatically at ends_at with no scheduler; upcoming/active windows can be cancelled (idempotent; ended/cancelled rows are kept for audit); actor console maps to the console identity",
      },
      workload_sla_target: {
        endpoint: "POST /api/fleet/v1/workloads/:id/sla-target",
        console_endpoint: "POST /api/wanxing/v1/console/workloads/:id/sla-target",
        fields: ["sla_target", "reason"],
        rules: "sla_target is required and must be a number in (0, 1] or null (clears the SLA target); optional single-line reason <=500 chars; unsupported fields are rejected 400; unchanged input returns 200 changed=false without audit; a change is audited as sla_target_updated and takes effect immediately for alertSignals sla_breach, rollout auto-abort and auto-promote; retired workloads are rejected 409 WORKLOAD_RETIRED",
      },
      lease_control: {
        list_endpoint: "GET /api/fleet/v1/leases",
        reclaim_endpoint: "POST /api/fleet/v1/leases/:id/reclaim",
        console_reclaim_endpoint: "POST /api/wanxing/v1/console/leases/:id/reclaim",
        statuses: LEASE_STATUSES,
        reclaim_semantics: "administratively reclaims an active lease without waiting for expiry: status becomes reclaimed, reclaimed_at and released_at are set, active concurrency/quota is released immediately, and a lease_reclaimed workload audit event records the lease, holder, tenant and optional single-line reason (<=200 chars); non-active leases return 409 LEASE_NOT_ACTIVE, unknown leases 404 LEASE_NOT_FOUND; charges already accrued are untouched; counts summary includes reclaimed and total counts active+released+expired+reclaimed",
        bulk_reclaim_endpoint: "POST /api/fleet/v1/workloads/:id/leases/reclaim",
        console_bulk_reclaim_endpoint: "POST /api/wanxing/v1/console/workloads/:id/leases/reclaim",
        bulk_reclaim_semantics: "reclaims every active lease of one workload in a single call (no pagination cap); body accepts only optional single-line reason (<=200 chars), bad input 400 INVALID_LEASE_RECLAIM + details, unknown workload 404 WORKLOAD_NOT_FOUND; each reclaimed lease gets reclaimed_at/released_at and its own lease_reclaimed workload audit event tagged [bulk] (actor console via console gate, else service); returns {workload_id, changed, reclaimed_count, lease_ids, leases, workload}; zero active leases returns changed=false without audit; already-accrued charges untouched",
        extend_endpoint: "POST /api/fleet/v1/leases/:id/extend",
        console_extend_endpoint: "POST /api/wanxing/v1/console/leases/:id/extend",
        extend_ttl_range_ms: [ttlMin, ttlMax],
        extend_semantics: "administratively extends an active lease without shortening it: ttl_ms is required integer within the lease TTL range and reason optional single-line <=200; body accepts only these fields, bad input 400 INVALID_LEASE_EXTEND + details, unknown lease 404 LEASE_NOT_FOUND, non-active lease 409 LEASE_NOT_ACTIVE; new expires_at = max(current expires_at, now + ttl_ms); unchanged returns 200 changed=false without audit; a change writes a lease_extended workload audit event (lease, holder, tenant, old/new expires_at, note; actor console via console gate, else service) and returns {lease, changed, previous_expires_at}",
        stale_endpoint: "GET /api/fleet/v1/leases/stale",
        console_stale_endpoint: "GET /api/wanxing/v1/console/leases/stale",
        stale_threshold_range_secs: [LEASE_STALE_MIN_SECS, LEASE_STALE_MAX_SECS],
        stale_default_threshold_secs: LEASE_STALE_DEFAULT_SECS,
        stale_alert_threshold_secs: LEASE_STALE_DEFAULT_SECS,
        stale_semantics: "read-only stale lease detector; sweeps expired leases first, then returns active leases whose heartbeat_at is older than threshold_secs (integer 10..3600, default 90) while expires_at is still in the future; optional workload_id filter; unknown threshold -> 400 INVALID_QUERY; response {generated_at, threshold_secs, filters:{workload_id}, summary:{active_total, stale, threshold_secs}, leases:[lease + heartbeat_age_ms, expires_in_ms, stale:true]} sorted by heartbeat_at asc then lease_id asc; lease_stale webhook alerts fire for online workloads with the default 90s threshold",
      },
      audit_export: {
        endpoint: "GET /api/fleet/v1/audit/export",
        console_endpoint: "GET /api/wanxing/v1/console/audit/export",
        query: ["workload_id", "action", "since", "until", "limit"],
        limit_default: 1000,
        limit_max: 5000,
        content_type: "text/csv; charset=utf-8",
        columns: ["id", "at", "workload_id", "action", "actor", "reason"],
        semantics: "same workload_id/action/since/until filters as GET /api/fleet/v1/audit; returns UTF-8 CSV with BOM and RFC 4180 quoting, at as ISO-8601; cells beginning with = + - @ or tab are prefixed with an apostrophe against spreadsheet formula injection; headers X-Wanxing-Audit-Total and X-Wanxing-Audit-Shown report counts; malformed since/until or since > until is 400 INVALID_QUERY",
      },
      invocation_export: {
        endpoint: "GET /api/fleet/v1/workloads/:id/invocations/export",
        console_endpoint: "GET /api/wanxing/v1/console/workloads/:id/invocations/export",
        query: ["outcome", "tenant", "caller", "key_id", "since", "until", "limit"],
        limit_default: 1000,
        limit_max: 5000,
        content_type: "text/csv; charset=utf-8",
        columns: ["id", "started_at", "ended_at", "outcome", "http_status", "error_code", "tenant", "caller", "caller_kind", "key_id", "version", "holder", "method", "path", "duration_ms", "cost_usd", "dispute_status"],
        semantics: "same outcome/tenant/caller/key_id/since/until filters and validation as GET /api/fleet/v1/workloads/:id/invocations; returns UTF-8 CSV with BOM and RFC 4180 quoting, timestamps as ISO-8601, cost_usd from unit_price_usd for accepted calls (blank for pending/rejected or unpriced), cells beginning with = + - @ or tab prefixed with an apostrophe; headers X-Wanxing-Invocations-Total and X-Wanxing-Invocations-Shown report counts and X-Wanxing-Invocations-Limit reports the effective limit; unknown workload 404 WORKLOAD_NOT_FOUND, malformed filter 400 INVALID_QUERY",
      },
      invocation_stats: {
        endpoint: "GET /api/fleet/v1/workloads/:id/invocations/stats",
        console_endpoint: "GET /api/wanxing/v1/console/workloads/:id/invocations/stats",
        query: ["window_hours", "tenant"],
        window_hours_default: 24,
        window_hours_min: 1,
        window_hours_max: 168,
        caller_limit: 20,
        error_limit: 20,
        fields: ["workload_id", "generated_at", "window_hours", "window", "filters", "summary", "by_caller_total", "by_caller", "by_error_total", "by_error"],
        semantics: "aggregates a workload's invocation trace over [now - window_hours*3600s, now] (optional tenant filter): summary counts total/ok/failed/pending/rejected; by_caller groups by caller+caller_kind+key_id with counts, last_call_at, top_error_code/top_error_count, sorted by total desc then caller/caller_kind/key_id asc, top 20; by_error groups non-empty error_code counts sorted by count desc then error_code asc, top 20; malformed window_hours or tenant >100 chars -> 400 INVALID_QUERY, unknown workload 404 WORKLOAD_NOT_FOUND; list and export accept caller (<=200 chars) and key_id (<=100 chars) exact-match filters alongside outcome/tenant/since/until",
      },
      tenant_overview: {
        endpoint: "GET /api/fleet/v1/tenants/:tenant/overview",
        console_endpoint: "GET /api/wanxing/v1/console/tenants/:tenant/overview",
        window_hours_default: TENANT_OVERVIEW_DEFAULT_HOURS,
        window_hours_min: TENANT_OVERVIEW_MIN_HOURS,
        window_hours_max: TENANT_OVERVIEW_MAX_HOURS,
        fields: ["contract", "generated_at", "tenant", "known", "window_hours", "window", "quota", "budget", "workloads", "health", "leases", "calls"],
        workload_statuses: [...WORKLOAD_STATUSES],
        health_statuses: [...TENANT_OVERVIEW_HEALTH_KEYS],
        semantics: "read-only tenant-level overview across workloads: quota is the effective tenant quota (source configured|default), budget is tenantBudgetView (configured=false when none, includes current-period calls/spend/by_workload), workloads counts by status, health counts non-retired workloads, leases.active counts active unexpired tenant leases after sweeping expired rows, calls summarizes tenant invocation traces in [now-window_hours*3600s, now] with accepted=total-rejected and availability=round4(ok/(ok+failed)) or null when no finished calls; invalid tenant or window_hours (integer 1..720) -> 400 INVALID_QUERY; unknown tenant returns zeroed counts and defaults honestly",
      },
      tenant_audit_export: {
        endpoint: "GET /api/fleet/v1/tenant-audit/export",
        console_endpoint: "GET /api/wanxing/v1/console/tenant-audit/export",
        query: ["tenant", "action", "since", "until", "limit"],
        limit_default: TENANT_AUDIT_EXPORT_LIMIT_DEFAULT,
        limit_max: TENANT_AUDIT_EXPORT_LIMIT_MAX,
        content_type: "text/csv; charset=utf-8",
        columns: ["id", "at", "tenant", "action", "actor", "reason"],
        semantics: "same tenant/action/since/until filters and time validation as GET /api/fleet/v1/tenant-audit; limit defaults to 1000 and clamps to 5000; returns UTF-8 CSV with BOM and RFC 4180 quoting, at as ISO-8601, cells beginning with = + - @ or tab prefixed with an apostrophe; filename wanxing-tenant-audit-<ms>.csv; headers X-Wanxing-Tenant-Audit-Total/Shown/Limit; malformed since/until or since > until is 400 INVALID_QUERY",
      },
      settlement_export: {
        endpoint: "GET /api/fleet/v1/workloads/:id/settlements/:settlementId/export",
        console_endpoint: "GET /api/wanxing/v1/console/workloads/:id/settlements/:settlementId/export",
        query: ["limit"],
        limit_default: SETTLEMENT_EXPORT_LIMIT_DEFAULT,
        limit_max: SETTLEMENT_EXPORT_LIMIT_MAX,
        content_type: "text/csv; charset=utf-8",
        columns: ["settlement_id", "invocation_id", "workload_id", "tenant", "started_at", "ended_at", "outcome", "http_status", "error_code", "caller", "caller_kind", "key_id", "version", "holder", "method", "path", "duration_ms", "cost_usd", "dispute_status"],
        semantics: "exports one settlement snapshot's immutable line items as UTF-8 CSV with BOM and RFC 4180 quoting, timestamps as ISO-8601, cost_usd rounded to 6 decimals and dispute_status from the live invocation dispute; limit defaults to 1000 and clamps to 5000; filename wanxing-settlement-<settlementId>-<ms>.csv; headers X-Wanxing-Settlement-Items-Total/Shown/Limit; unknown workload 404 WORKLOAD_NOT_FOUND, unknown settlement 404 SETTLEMENT_NOT_FOUND",
      },
      status: {
        workload: WORKLOAD_STATUSES,
        health: HEALTH_STATUSES,
        lease: LEASE_STATUSES,
        invocation: INVOCATION_OUTCOMES,
        version: VERSION_STATUSES,
        rollout: ROLLOUT_STATUSES,
        alert_delivery: ["delivered", "retrying", "dead_letter", "superseded"],
        alert_delivery_attempt: ["delivered", "failed"],
        listing: LISTING_STATUSES,
        caller_kind: CALLER_KINDS,
        actions: WORKLOAD_ACTIONS,
        tenant_actions: TENANT_AUDIT_ACTIONS,
        admission_mode: ADMISSION_MODES,
        budget_period: BUDGET_PERIODS,
        budget_alert_level: BUDGET_ALERT_LEVELS,
        key_methods: KEY_METHODS,
        maintenance: MAINTENANCE_STATES,
      },
      error_codes: [
        "AUTH_REQUIRED", "INVALID_CALLER_KEY", "CALLER_KEY_EXPIRED", "KEY_RATE_LIMITED", "INVALID_DECLARATION", "INVALID_QUERY", "WORKLOAD_NOT_FOUND", "WORKLOAD_RETIRED", "WORKLOAD_PAUSED",
        "TENANT_QUOTA_EXCEEDED", "TENANT_RATE_LIMITED", "LEASE_NOT_ACTIVE", "LEASE_NOT_FOUND", "INVALID_LEASE_RECLAIM", "INVALID_LEASE_EXTEND",
        "INVALID_SLA_TARGET",
        "WORKLOAD_QUOTA_EXCEEDED", "WORKLOAD_RATE_LIMITED", "INVALID_WORKLOAD_LIMITS", "KEY_NOT_ROTATABLE",
        "WORKLOAD_MAINTENANCE", "INVALID_MAINTENANCE", "MAINTENANCE_OVERLAP", "MAINTENANCE_NOT_FOUND",
        "CAPABILITY_NOT_AVAILABLE", "UPSTREAM_TIMEOUT", "UPSTREAM_UNREACHABLE",
        "INVALID_VERSION", "VERSION_NOT_FOUND", "VERSION_RETIRED", "VERSION_IN_USE", "VERSION_ACTIVE",
        "VERSION_PINNED", "VERSION_ALREADY_PUBLISHED", "VERSION_IN_ROLLOUT",
        "INVALID_ROLLOUT", "ROLLOUT_ACTIVE", "ROLLOUT_NOT_ACTIVE", "ROLLOUT_SAME_VERSION",
        "INVALID_KEY_REQUEST", "KEY_NOT_FOUND", "KEY_NOT_ACTIVE",
        "INVALID_LISTING_REQUEST", "INVALID_LISTING_REVIEW", "INVALID_LISTING_STATE",
        "CATALOG_WORKLOAD_NOT_FOUND", "INVALID_RETIREMENT",
        "INVALID_PLAYGROUND_REQUEST", "PLAYGROUND_NOT_OPEN", "PLAYGROUND_CREDENTIAL_MISSING",
        "CALLER_NOT_ALLOWED", "INVALID_ADMISSION", "INVALID_BUDGET", "WORKLOAD_BUDGET_EXCEEDED",
        "TENANT_BUDGET_EXCEEDED", "KEY_SCOPE_DENIED",
        "INVALID_ALERT_WEBHOOK", "ALERT_WEBHOOK_NOT_FOUND", "INVALID_ALERT_SILENCE", "ALERT_SILENCE_NOT_FOUND",
        "ALERT_DELIVERY_NOT_FOUND", "ALERT_DELIVERY_NOT_REPLAYABLE", "ALERT_DELIVERY_RETRY_PENDING", "INVALID_REPLAY_REQUEST",
        "MANAGED_INFRA_NOT_FOUND",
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

  // ── Admission allowlist + spend budget guard (Runtime Plane v7) ───────────
  // "谁能被调 / 花多少" are enforced inside the runtime plane itself, not left
  // to a caller-side gateway. Defaults stay honest: no policy row = open, no
  // budget row = no cap. Budget spend counts accepted (non-rejected) calls in
  // the current UTC calendar window at the current unit price; rejected calls
  // never consume budget.
  function admissionView(workloadId, policy = undefined) {
    const p = policy === undefined ? store.runtimeAdmissionPolicyGet(workloadId) : policy;
    return {
      workload_id: workloadId,
      mode: p?.mode ?? "open",
      allowed_tenants: p?.allowed_tenants ?? [],
      updated_at: p?.updated_at ?? null,
      updated_by: p?.updated_by ?? "",
      source: p ? "configured" : "default",
    };
  }

  function budgetView(row, t = now(), budgetRow = undefined) {
    const b = budgetRow === undefined ? store.runtimeWorkloadBudgetGet(row.id) : budgetRow;
    const priced = typeof row.unit_price_usd === "number" && Number.isFinite(row.unit_price_usd) && row.unit_price_usd > 0;
    if (!b) {
      return {
        workload_id: row.id,
        configured: false,
        enforceable: false,
        period: null,
        limit_usd: null,
        unit_price_usd: row.unit_price_usd ?? null,
        priced,
        calls_in_period: null,
        spent_usd: null,
        remaining_usd: null,
        remaining_calls: null,
        period_start: null,
        period_end: null,
        resets_at: null,
        exceeded: false,
        alert_percent: null,
        alert: { level: "none", threshold_percent: null, percent_used: null },
        updated_at: null,
        updated_by: "",
        source: "none",
      };
    }
    const w = periodWindow(b.period, t);
    const calls = store.runtimeInvocationCountAccepted(row.id, w.start, w.end);
    const spent = priced ? round6(calls * row.unit_price_usd) : null;
    const nextCost = priced ? round6(spent + row.unit_price_usd) : null;
    const exceeded = priced ? nextCost > b.limit_usd + BUDGET_EPSILON : false;
    return {
      workload_id: row.id,
      configured: true,
      enforceable: priced,
      period: b.period,
      limit_usd: b.limit_usd,
      unit_price_usd: row.unit_price_usd ?? null,
      priced,
      calls_in_period: calls,
      spent_usd: spent,
      remaining_usd: spent == null ? null : round6(Math.max(0, b.limit_usd - spent)),
      remaining_calls: priced ? Math.max(0, Math.floor((b.limit_usd - spent + BUDGET_EPSILON) / row.unit_price_usd)) : null,
      period_start: w.start,
      period_end: w.end,
      resets_at: w.end,
      exceeded,
      alert_percent: b.alert_percent ?? DEFAULT_ALERT_PERCENT,
      alert: budgetAlertView({
        configured: true, enforceable: priced, spentUsd: spent, limitUsd: b.limit_usd,
        alertPercent: b.alert_percent, exceeded,
      }),
      updated_at: b.updated_at,
      updated_by: b.updated_by ?? "",
      source: "configured",
    };
  }

  function admissionDenied(row, tenant) {
    if (!capabilityEnabled("admission_budgets")) return null;
    const p = admissionView(row.id);
    if (p.mode !== "allowlist" || p.allowed_tenants.includes(tenant)) return null;
    return {
      ok: false, status: 403,
      error: errorBody("CALLER_NOT_ALLOWED", `tenant is not in the workload admission allowlist`, {
        workload_id: row.id, tenant, mode: "allowlist",
      }),
    };
  }

  function budgetDenied(row, t) {
    if (!capabilityEnabled("admission_budgets")) return null;
    const b = budgetView(row, t);
    if (!b.configured || !b.enforceable || !b.exceeded) return null;
    const retryAfterSec = Math.max(1, Math.ceil((b.resets_at - t) / 1000));
    return {
      ok: false, status: 429,
      headers: { "Retry-After": String(retryAfterSec) },
      error: errorBody("WORKLOAD_BUDGET_EXCEEDED", `workload spend budget exceeded for the current ${b.period} period`, {
        workload_id: row.id,
        period: b.period,
        limit_usd: b.limit_usd,
        spent_usd: b.spent_usd,
        unit_price_usd: b.unit_price_usd,
        calls_in_period: b.calls_in_period,
        period_start: b.period_start,
        period_end: b.period_end,
        resets_at: b.resets_at,
        retry_after_sec: retryAfterSec,
      }),
    };
  }

  function eventView(e) {
    return { id: e.id, workload_id: e.workload_id, action: e.action, actor: e.actor ?? "", reason: e.reason ?? null, at: e.at };
  }

  // SLA readout for a workload window. Availability and latency stay null when
  // no accepted calls finished in the window — never a fabricated 100% or 0ms.
  function slaWindowOf(row, t, windowHours = 24, windowsMap = undefined) {
    const windowMs = windowHours * 3600_000;
    const win = (windowsMap === undefined ? store.runtimeInvocationWindow(t - windowMs) : windowsMap).get(row.id) || {
      ok: 0, failed: 0, latency: { samples: 0, p50_ms: null, p95_ms: null, max_ms: null },
    };
    const calls = win.ok + win.failed;
    return {
      window_hours: windowHours,
      window_start: t - windowMs,
      window_end: t,
      calls,
      ok: win.ok,
      failed: win.failed,
      availability: calls > 0 ? round4(win.ok / calls) : null,
      latency_ms: win.latency ?? { samples: 0, p50_ms: null, p95_ms: null, max_ms: null },
      target: row.sla_target,
    };
  }

  // Build the unified read fields for a workload. Unknown readings stay null
  // (never 0, never a fabricated 100%).
  function workloadLimitsView(row) {
    return {
      max_concurrent_leases: row?.max_concurrent_leases == null ? null : Number(row.max_concurrent_leases),
      max_calls_per_minute: row?.max_calls_per_minute == null ? null : Number(row.max_calls_per_minute),
    };
  }

  // Runtime plane v15: maintenance window state is derived from now vs
  // starts_at/ends_at (plus cancellation); no background job flips state.
  function maintenanceStateOf(m, t) {
    if (m.cancelled_at != null) return "cancelled";
    if (Number(m.starts_at) <= t && Number(m.ends_at) > t) return "active";
    if (Number(m.starts_at) > t) return "upcoming";
    return "ended";
  }

  function maintenanceView(m, t = now()) {
    if (!m) return null;
    const state = maintenanceStateOf(m, t);
    const startsAt = Number(m.starts_at);
    const endsAt = Number(m.ends_at);
    return {
      id: m.id,
      workload_id: m.workload_id,
      starts_at: startsAt,
      ends_at: endsAt,
      reason: m.reason ?? "",
      state,
      active: state === "active",
      created_at: Number(m.created_at),
      created_by: m.created_by ?? "",
      cancelled_at: m.cancelled_at == null ? null : Number(m.cancelled_at),
      cancelled_by: m.cancelled_by ?? "",
      retry_after_secs: state === "active" ? Math.max(1, Math.ceil((endsAt - t) / 1000)) : null,
    };
  }

  function maintenanceSummaryFor(workloadId, t, activeRow = undefined, upcomingRow = undefined) {
    const active = activeRow === undefined ? store.runtimeWorkloadMaintenanceActive(workloadId, t) : activeRow;
    const upcoming = upcomingRow === undefined ? store.runtimeWorkloadMaintenanceUpcoming(workloadId, t) : upcomingRow;
    return {
      active: maintenanceView(active, t),
      upcoming: maintenanceView(upcoming, t),
    };
  }

  // Bulk selector mirroring runtimeWorkloadMaintenanceActive (latest start
  // wins) and runtimeWorkloadMaintenanceUpcoming (earliest start wins).
  function maintenanceMaps(rows, t) {
    const active = new Map(), upcoming = new Map();
    for (const m of rows) {
      if (m.cancelled_at != null) continue;
      const s = Number(m.starts_at), e = Number(m.ends_at);
      if (s <= t && e > t) {
        const prev = active.get(m.workload_id);
        if (!prev || s > Number(prev.starts_at) || (s === Number(prev.starts_at) && String(m.id) > String(prev.id))) active.set(m.workload_id, m);
      } else if (s > t && e > t) {
        const prev = upcoming.get(m.workload_id);
        if (!prev || s < Number(prev.starts_at) || (s === Number(prev.starts_at) && String(m.id) < String(prev.id))) upcoming.set(m.workload_id, m);
      }
    }
    return { active, upcoming };
  }

  function viewOf(row, { events = false, ctx = null } = {}) {
    const t = now();
    if (!ctx) store.runtimeLeaseSweepExpired(t);
    const totals = (ctx ? ctx.totals.get(row.id) : store.runtimeInvocationTotals().get(row.id)) || {
      calls_total: 0, calls_ok: 0, calls_failed: 0, calls_pending: 0, calls_rejected: 0, last_call_at: null,
    };
    const slaWindow = slaWindowOf(row, t, 24, ctx ? ctx.sla24 : undefined);
    const quota = ctx ? ctx.quota(row.tenant) : effectiveQuota(row.tenant);
    const activeLeases = ctx ? (ctx.activeLeases.get(row.id) || 0) : store.runtimeLeaseCountActiveByWorkload(row.id, t);
    const callsLastMinute = ctx ? (ctx.recentByTenant.get(row.tenant) || 0) : store.runtimeLeaseCountRecentByTenant(row.tenant, t - 60_000);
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
      active_version: row.active_version || "v1",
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
      sla_window: slaWindow,
      quota: {
        max_concurrent_leases: quota.max_concurrent_leases,
        max_calls_per_minute: quota.max_calls_per_minute,
        quota_source: quota.source,
        active_leases: activeLeases,
        calls_last_minute: callsLastMinute,
      },
      sla_target: row.sla_target,
      unit_price_usd: row.unit_price_usd,
      rollout: (() => {
        const ar = ctx ? (ctx.rollout.get(row.id) || null) : store.runtimeWorkloadRolloutActive(row.id);
        return ar ? rolloutView(row, ar, t) : null;
      })(),
      admission: admissionView(row.id, ctx ? (ctx.admission.get(row.id) ?? null) : undefined),
      budget: budgetView(row, t, ctx ? (ctx.budget.get(row.id) ?? null) : undefined),
      limits: workloadLimitsView(row),
      maintenance: ctx
        ? maintenanceSummaryFor(row.id, t, ctx.maintenance.active.get(row.id) || null, ctx.maintenance.upcoming.get(row.id) || null)
        : maintenanceSummaryFor(row.id, t),
      listing: listingOf(row),
      retirement: (() => {
        const activeKeys = row.status === "retired"
          ? store.runtimeWorkloadKeysList(row.id).filter((k) => !k.revoked_at)
          : [];
        return {
          retired_at: row.retired_at ?? null,
          reason: row.retire_reason ?? null,
          migration_advice: row.retire_migration ?? null,
          notice: row.status === "retired" ? (row.retire_migration || DEFAULT_MIGRATION_ADVICE) : null,
          subscribers_notified: activeKeys.map((k) => ({
            key_id: k.key_id, label: k.label, key_prefix: k.key_prefix, tenant: k.tenant,
            pinned_version: k.pinned_version ?? null,
          })),
        };
      })(),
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
      admission_allowlist: 0, budgets_configured: 0, budgets_exceeded: 0,
      maintenance_active: 0, maintenance_upcoming: 0,
    };
    for (const v of views) {
      if (out[v.status] !== undefined) out[v.status] += 1;
      health[v.health.status] = (health[v.health.status] ?? 0) + 1;
      out.calls_total += v.usage.calls_total;
      out.calls_ok += v.usage.calls_ok;
      out.calls_failed += v.usage.calls_failed;
      out.calls_rejected += v.usage.calls_rejected ?? 0;
      if (v.status !== "retired") {
        if (v.admission?.mode === "allowlist") out.admission_allowlist += 1;
        if (v.budget?.configured) out.budgets_configured += 1;
        if (v.budget?.exceeded) out.budgets_exceeded += 1;
        if (v.maintenance?.active) out.maintenance_active += 1;
        if (v.maintenance?.upcoming) out.maintenance_upcoming += 1;
      }
    }
    return out;
  }

  function snapshot() {
    const t = now();
    store.runtimeLeaseSweepExpired(t);
    const rows = store.runtimeWorkloadList();
    // Shared per-snapshot aggregates (workload-snapshot-batch): viewOf used to
    // re-read invocation totals/window, tenant quota, lease counts, admission
    // policy, budget, rollout and maintenance once PER workload — 91 workloads
    // became hundreds of synchronous pg-sync round-trips (~4.6s of event loop
    // block on every board refresh). Compute each aggregate once and pass it
    // down; the per-workload output shape stays identical.
    const quotaCache = new Map();
    const configuredQuotas = new Map(store.runtimeTenantQuotaList().map((q) => [q.tenant, { ...q, source: "configured" }]));
    const ctx = {
      totals: store.runtimeInvocationTotals(),
      sla24: store.runtimeInvocationWindow(t - 24 * 3600_000),
      quota: (tenant) => {
        if (!quotaCache.has(tenant)) {
          quotaCache.set(tenant, configuredQuotas.get(tenant) ?? {
            tenant,
            max_concurrent_leases: defaults.max_concurrent_leases,
            max_calls_per_minute: defaults.max_calls_per_minute,
            updated_at: null,
            updated_by: "",
            source: "default",
          });
        }
        return quotaCache.get(tenant);
      },
      activeLeases: store.runtimeLeaseActiveByWorkloadMap(t),
      recentByTenant: store.runtimeLeaseRecentByTenantMap(t - 60_000),
      admission: new Map(store.runtimeAdmissionPolicyList().map((p) => [p.workload_id, p])),
      budget: new Map(store.runtimeWorkloadBudgetList().map((b) => [b.workload_id, b])),
      rollout: store.runtimeWorkloadRolloutActiveMap(),
      maintenance: maintenanceMaps(store.runtimeWorkloadMaintenanceActiveAll(), t),
    };
    const views = rows.map((r) => viewOf(r, { ctx }));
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

  // ── Versions & caller credentials (Runtime Plane v4) ─────────────────────
  // A workload can publish immutable versions. The workload row always mirrors
  // the active version for legacy callers; a caller key locked to a version
  // resolves that version row directly, so publishing v2 never moves pinned
  // traffic off v1, and retiring v1 while active keys still pin it is refused.
  function keyView(k) {
    const t = now();
    const expiresAt = k.expires_at == null ? null : Number(k.expires_at);
    const expired = expiresAt != null && expiresAt <= t;
    return {
      key_id: k.key_id,
      workload_id: k.workload_id,
      label: k.label,
      key_prefix: k.key_prefix,
      tenant: k.tenant,
      pinned_version: k.pinned_version ?? null,
      permissions: permissionView(k.permissions),
      created_at: k.created_at,
      created_by: k.created_by ?? "",
      revoked_at: k.revoked_at ?? null,
      expires_at: expiresAt,
      expired,
      rate_limit_per_minute: k.rate_limit_per_minute == null ? null : Number(k.rate_limit_per_minute),
      rotated_from: k.rotated_from ?? null,
      active: k.revoked_at == null && !expired,
    };
  }

  // Runtime plane v13: expired keys are dead credentials; they never block
  // retiring or re-pointing a version they were once pinned to.
  function activeKeysPinned(workloadId, version) {
    const t = now();
    return store.runtimeWorkloadKeysPinned(workloadId, version)
      .filter((k) => k.expires_at == null || Number(k.expires_at) > t);
  }

  function keyRateLimitCheck(keyId, limitPerMinute, t = now()) {
    const windowMs = 60_000;
    const win = store.runtimeInvocationKeyWindow(keyId, t - windowMs);
    const used = Number(win.count) || 0;
    const limit = Number(limitPerMinute);
    if (used < limit) return { ok: true, used, limit };
    const oldest = win.oldest == null ? t : Number(win.oldest);
    const retryAfterSecs = Math.max(1, Math.ceil((oldest + windowMs - t) / 1000));
    return { ok: false, used, limit, retryAfterSecs };
  }

  function ensureBaselineVersion(row, nowMs, actor = "system") {
    const existing = store.runtimeWorkloadVersionList(row.id);
    if (existing.length) return existing;
    store.runtimeWorkloadVersionAdd({
      workload_id: row.id,
      version: row.active_version || "v1",
      entry_url: row.entry_url,
      requirements: row.requirements,
      status: "active",
      created_at: row.created_at,
      created_by: actor || "system",
      retired_at: null,
    });
    return store.runtimeWorkloadVersionList(row.id);
  }

  function activeVersionOf(row) {
    return row.active_version || "v1";
  }

  // ── Runtime plane v12: canary rollout helpers ────────────────────────────
  // Deterministic tenant/holder bucket in [0, 100): the same tenant+holder
  // always maps to the same version for the life of a rollout.
  function rolloutBucket(workloadId, tenant, holder) {
    const digest = createHash("sha256").update(`${workloadId}:${tenant || ""}:${holder || ""}`).digest();
    return (digest.readUInt32BE(0) / 0x100000000) * 100;
  }

  function candidateSlaWindow(row, candidateVersion, t) {
    const windowMs = 24 * 3600_000;
    const win = store.runtimeInvocationWindowByVersion(t - windowMs).get(`${row.id}\u0000${candidateVersion}`) || {
      ok: 0, failed: 0, calls: 0, availability: null,
      latency: { samples: 0, p50_ms: null, p95_ms: null, max_ms: null },
    };
    return {
      window_hours: 24,
      window_start: t - windowMs,
      window_end: t,
      calls: Number(win.calls ?? (win.ok + win.failed)) || 0,
      ok: Number(win.ok) || 0,
      failed: Number(win.failed) || 0,
      availability: win.availability ?? null,
      latency_ms: win.latency ?? { samples: 0, p50_ms: null, p95_ms: null, max_ms: null },
      target: row.sla_target,
    };
  }

  function rolloutView(row, r, t = now()) {
    if (!r) return null;
    return {
      id: r.id,
      workload_id: r.workload_id,
      stable_version: r.stable_version,
      candidate_version: r.candidate_version,
      weight_percent: Number(r.weight_percent),
      status: r.status,
      active: r.status === "active",
      reason: r.reason ?? "",
      started_at: Number(r.started_at),
      started_by: r.started_by ?? "",
      ended_at: r.ended_at == null ? null : Number(r.ended_at),
      ended_by: r.ended_by ?? null,
      end_reason: r.end_reason ?? null,
      auto_aborted: Boolean(r.auto_aborted),
      auto_promoted: Boolean(r.auto_promoted),
      auto_promote: r.auto_promote_after_secs == null ? null : {
        after_secs: Number(r.auto_promote_after_secs),
        min_calls: Number(r.auto_promote_min_calls ?? 1),
        due_at: Number(r.started_at) + Number(r.auto_promote_after_secs) * 1000,
      },
      candidate_health: {
        status: r.candidate_health_status || "no_data",
        reason: r.candidate_health_reason ?? null,
        probed_at: r.candidate_health_probed_at == null ? null : Number(r.candidate_health_probed_at),
      },
      candidate_sla_window: candidateSlaWindow(row, r.candidate_version, t),
      routing: "deterministic hash of workload id + tenant + holder; pinned keys and explicit x-wanxing-version bypass canary",
    };
  }

  function listRollout(workloadId) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    const t = now();
    const active = store.runtimeWorkloadRolloutActive(workloadId);
    const rows = store.runtimeWorkloadRolloutList(workloadId, 20);
    return {
      ok: true, status: 200,
      body: {
        generated_at: t,
        workload_id: workloadId,
        active_version: activeVersionOf(row),
        active_rollout: active ? rolloutView(row, active, t) : null,
        rollouts: rows.map((r) => rolloutView(row, r, t)),
      },
    };
  }

  function startRollout(workloadId, input, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (row.status === "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "a retired workload cannot start a rollout") };
    }
    if (row.status !== "online") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_PAUSED", `workload is ${row.status}; resume it before starting a rollout`) };
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_ROLLOUT", "rollout body must be an object") };
    }
    const errors = [];
    for (const k of Object.keys(input)) {
      if (!["candidate_version", "weight_percent", "reason", "auto_promote_after_secs", "auto_promote_min_calls"].includes(k)) errors.push(`unsupported field "${k}"`);
    }
    const candidate = typeof input.candidate_version === "string" ? input.candidate_version.trim() : "";
    if (!VERSION_RE.test(candidate)) errors.push("candidate_version must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$");
    const weightRaw = input.weight_percent;
    const weight = typeof weightRaw === "boolean" || weightRaw === null || weightRaw === "" || weightRaw === undefined ? NaN : Number(weightRaw);
    if (!Number.isInteger(weight) || weight < ROLLOUT_WEIGHT_MIN || weight > ROLLOUT_WEIGHT_MAX) {
      errors.push(`weight_percent must be an integer ${ROLLOUT_WEIGHT_MIN}..${ROLLOUT_WEIGHT_MAX}`);
    }
    let autoAfterSecs = null;
    if (input.auto_promote_after_secs !== undefined && input.auto_promote_after_secs !== null) {
      const raw = input.auto_promote_after_secs;
      const n = typeof raw === "boolean" || raw === "" ? NaN : Number(raw);
      if (!Number.isInteger(n) || n < 30 || n > 86400) {
        errors.push("auto_promote_after_secs must be an integer 30..86400");
      } else {
        autoAfterSecs = n;
      }
    }
    let autoMinCalls = 1;
    if (input.auto_promote_min_calls !== undefined && input.auto_promote_min_calls !== null) {
      if (autoAfterSecs == null) errors.push("auto_promote_min_calls requires auto_promote_after_secs");
      const raw = input.auto_promote_min_calls;
      const n = typeof raw === "boolean" || raw === "" ? NaN : Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 100000) {
        errors.push("auto_promote_min_calls must be an integer 0..100000");
      } else {
        autoMinCalls = n;
      }
    }
    let reason = "";
    if (input.reason !== undefined && input.reason !== null) {
      if (typeof input.reason !== "string" || input.reason.length > 500 || /[\u0000-\u001f]/.test(input.reason)) {
        errors.push("reason must be a single-line string (<=500)");
      } else {
        reason = input.reason.trim();
      }
    }
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_ROLLOUT", "rollout request rejected", { details: errors }) };
    }
    const t = now();
    const actorStr = String(actor || "service").slice(0, 200);
    ensureBaselineVersion(row, t);
    const stable = activeVersionOf(row);
    const ver = store.runtimeWorkloadVersionGet(workloadId, candidate);
    if (!ver) return { ok: false, status: 404, error: errorBody("VERSION_NOT_FOUND", `unknown version: ${candidate}`, { version: candidate }) };
    if (ver.status === "retired" || ver.retired_at != null) {
      return { ok: false, status: 409, error: errorBody("VERSION_RETIRED", `version ${candidate} is retired; publish a new version tag`, { version: candidate }) };
    }
    if (candidate === stable) {
      return { ok: false, status: 409, error: errorBody("ROLLOUT_SAME_VERSION", `candidate version ${candidate} is already the active stable version`, { version: candidate }) };
    }
    const active = store.runtimeWorkloadRolloutActive(workloadId);
    if (active) {
      return { ok: false, status: 409, error: errorBody("ROLLOUT_ACTIVE", `workload already has an active rollout ${active.id}; promote or abort it first`, { rollout_id: active.id }) };
    }
    const rollout = store.runtimeWorkloadRolloutAdd({
      id: `wxro_${ulid()}`,
      workload_id: workloadId,
      stable_version: stable,
      candidate_version: candidate,
      weight_percent: weight,
      status: "active",
      reason,
      started_at: t,
      started_by: actorStr,
      ended_at: null,
      ended_by: null,
      end_reason: null,
      auto_aborted: false,
      auto_promoted: false,
      auto_promote_after_secs: autoAfterSecs,
      auto_promote_min_calls: autoMinCalls,
      candidate_health_status: "no_data",
      candidate_health_reason: null,
      candidate_health_probed_at: null,
    });
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "rollout_started", actor: actorStr,
      reason: `started rollout ${rollout.id}: candidate ${candidate} at ${weight}% against stable ${stable}${autoAfterSecs != null ? `; auto-promote after ${autoAfterSecs}s with >=${autoMinCalls} candidate calls` : ""}${reason ? ` — ${reason}` : ""}`,
      at: t,
    });
    const fresh = store.runtimeWorkloadGet(workloadId);
    return {
      ok: true, status: 201, changed: true,
      rollout: rolloutView(fresh, rollout, t),
      workload: viewOf(fresh, { events: true }),
    };
  }

  // Runtime plane v16: online weight adjust for an active canary rollout. The
  // routing read uses active.weight_percent directly, so the new split takes
  // effect on the next unpinned entry call; timers/health/candidate stay put.
  function adjustRolloutWeight(workloadId, input, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (row.status === "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "a retired workload cannot adjust a rollout") };
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_ROLLOUT", "rollout weight body must be an object") };
    }
    const errors = [];
    for (const k of Object.keys(input)) {
      if (!["weight_percent", "reason"].includes(k)) errors.push(`unsupported field "${k}"`);
    }
    const weightRaw = input.weight_percent;
    const weight = typeof weightRaw === "boolean" || weightRaw === null || weightRaw === "" || weightRaw === undefined ? NaN : Number(weightRaw);
    if (!Number.isInteger(weight) || weight < ROLLOUT_WEIGHT_MIN || weight > ROLLOUT_WEIGHT_MAX) {
      errors.push(`weight_percent must be an integer ${ROLLOUT_WEIGHT_MIN}..${ROLLOUT_WEIGHT_MAX}`);
    }
    let reason = "";
    if (input.reason !== undefined && input.reason !== null) {
      if (typeof input.reason !== "string" || input.reason.length > 500 || /[\u0000-\u001f]/.test(input.reason)) {
        errors.push("reason must be a single-line string (<=500)");
      } else {
        reason = input.reason.trim();
      }
    }
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_ROLLOUT", "rollout weight request rejected", { details: errors }) };
    }
    const active = store.runtimeWorkloadRolloutActive(workloadId);
    if (!active) return { ok: false, status: 409, error: errorBody("ROLLOUT_NOT_ACTIVE", "workload has no active rollout to adjust") };
    const t = now();
    const prevWeight = Number(active.weight_percent);
    if (prevWeight === weight) {
      return {
        ok: true, status: 200, changed: false,
        rollout: rolloutView(row, active, t),
        workload: viewOf(row, { events: true }),
      };
    }
    const actorStr = String(actor || "service").slice(0, 200);
    const updated = store.runtimeWorkloadRolloutSetWeight(active.id, { weightPercent: weight });
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "rollout_weight_changed", actor: actorStr,
      reason: `changed rollout ${active.id} weight ${prevWeight}% -> ${weight}% (candidate ${active.candidate_version}, stable ${active.stable_version})${reason ? ` — ${reason}` : ""}`,
      at: t,
    });
    return {
      ok: true, status: 200, changed: true,
      rollout: rolloutView(row, updated || { ...active, weight_percent: weight }, t),
      workload: viewOf(row, { events: true }),
    };
  }

  function promoteRollout(workloadId, { actor = "service", reason = null, auto = false } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (row.status === "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "a retired workload cannot promote a rollout") };
    }
    const active = store.runtimeWorkloadRolloutActive(workloadId);
    if (!active) return { ok: false, status: 409, error: errorBody("ROLLOUT_NOT_ACTIVE", "workload has no active rollout to promote") };
    const ver = store.runtimeWorkloadVersionGet(workloadId, active.candidate_version);
    if (!ver) return { ok: false, status: 404, error: errorBody("VERSION_NOT_FOUND", `unknown version: ${active.candidate_version}`, { version: active.candidate_version }) };
    if (ver.status === "retired" || ver.retired_at != null) {
      return { ok: false, status: 409, error: errorBody("VERSION_RETIRED", `candidate version ${active.candidate_version} is retired`, { version: active.candidate_version }) };
    }
    const t = now();
    const actorStr = auto ? "system" : String(actor || "service").slice(0, 200);
    const cleanReason = reason == null ? null : String(reason).trim().slice(0, 500) || null;
    const updated = store.runtimeWorkloadSetActiveVersion(workloadId, {
      version: active.candidate_version,
      entryUrl: ver.entry_url,
      requirements: ver.requirements,
      nowMs: t,
    });
    const ended = store.runtimeWorkloadRolloutEnd(active.id, {
      status: "promoted", endedAt: t, endedBy: actorStr,
      endReason: cleanReason || `promoted candidate ${active.candidate_version}`,
      autoAborted: false,
      autoPromoted: Boolean(auto),
    });
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "rollout_promoted", actor: actorStr,
      reason: `${auto ? "auto-promoted" : "promoted"} version ${active.candidate_version} from rollout ${active.id} (stable was ${active.stable_version}, weight ${active.weight_percent}%)${cleanReason ? ` — ${cleanReason}` : ""}`,
      at: t,
    });
    return {
      ok: true, status: 200, changed: true,
      previous_version: active.stable_version,
      active_version: active.candidate_version,
      rollout: rolloutView(updated, ended, t),
      workload: viewOf(updated, { events: true }),
    };
  }

  function abortRollout(workloadId, { actor = "service", reason = null, auto = false } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    const active = store.runtimeWorkloadRolloutActive(workloadId);
    if (!active) return { ok: false, status: 409, error: errorBody("ROLLOUT_NOT_ACTIVE", "workload has no active rollout to abort") };
    const t = now();
    const actorStr = auto ? "system" : String(actor || "service").slice(0, 200);
    const cleanReason = reason == null ? null : String(reason).trim().slice(0, 500) || null;
    const endReason = cleanReason || (auto ? "auto-aborted" : "aborted by operator");
    const ended = store.runtimeWorkloadRolloutEnd(active.id, {
      status: "aborted", endedAt: t, endedBy: actorStr, endReason, autoAborted: Boolean(auto),
    });
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "rollout_aborted", actor: actorStr,
      reason: `${auto ? "auto-aborted" : "aborted"} rollout ${active.id}: ${endReason} (candidate ${active.candidate_version} remains behind stable ${active.stable_version})`,
      at: t,
    });
    return {
      ok: true, status: 200, changed: true,
      rollout: rolloutView(row, ended, t),
      workload: viewOf(row, { events: true }),
    };
  }

  // v12 auto-rollback + v13 auto-promote: evaluate candidate health and
  // candidate-specific 24h SLA against the workload's declared sla_target.
  // Abort conditions always win. Auto-promote only fires after due_at when
  // health is explicitly healthy and enough accepted candidate calls exist
  // (and SLA meets target when declared); no threshold / no calls => never
  // promoted or aborted on SLA by inference.
  function evaluateRollout(workloadId, { source = "system" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { aborted: false, promoted: false, reason: null, rollout: null };
    const active = store.runtimeWorkloadRolloutActive(workloadId);
    if (!active) return { aborted: false, promoted: false, reason: null, rollout: null };
    const t = now();
    let abortReason = null;
    if (row.status === "retired") {
      abortReason = "workload retired";
    } else {
      const ver = store.runtimeWorkloadVersionGet(workloadId, active.candidate_version);
      if (!ver || ver.status === "retired" || ver.retired_at != null) {
        abortReason = `candidate version ${active.candidate_version} is no longer available`;
      } else if (WORKLOAD_HEALTH_ALERT_STATUSES.includes(active.candidate_health_status)) {
        abortReason = `candidate health ${active.candidate_health_status}${active.candidate_health_reason ? `: ${active.candidate_health_reason}` : ""}`;
      } else if (typeof row.sla_target === "number" && Number.isFinite(row.sla_target)) {
        const sla = candidateSlaWindow(row, active.candidate_version, t);
        if (sla.calls > 0 && sla.availability != null && sla.availability < row.sla_target) {
          abortReason = `candidate 24h SLA ${sla.availability} below target ${row.sla_target} (${sla.ok}/${sla.calls} ok)`;
        }
      }
    }
    if (abortReason) {
      const res = abortRollout(workloadId, { actor: "system", reason: `auto (${source}): ${abortReason}`, auto: true });
      if (!res.ok) return { aborted: false, promoted: false, reason: null, rollout: null };
      log(`workload rollout auto-aborted for ${workloadId}: ${abortReason}`);
      return { aborted: true, promoted: false, reason: abortReason, rollout: res.rollout };
    }
    if (active.auto_promote_after_secs != null) {
      const afterSecs = Number(active.auto_promote_after_secs);
      const minCalls = Math.max(0, Number(active.auto_promote_min_calls ?? 1) || 0);
      const dueAt = Number(active.started_at) + afterSecs * 1000;
      if (t >= dueAt) {
        let waitReason = null;
        const sla = candidateSlaWindow(row, active.candidate_version, t);
        const hasSlaTarget = typeof row.sla_target === "number" && Number.isFinite(row.sla_target);
        const requiredCalls = hasSlaTarget ? Math.max(1, minCalls) : minCalls;
        if (active.candidate_health_status !== "healthy") {
          waitReason = `candidate health ${active.candidate_health_status || "no_data"} is not healthy`;
        } else if (sla.calls < requiredCalls) {
          waitReason = `candidate calls ${sla.calls} < required ${requiredCalls}`;
        } else if (hasSlaTarget && (sla.availability == null || sla.availability < row.sla_target)) {
          waitReason = `candidate 24h SLA ${sla.availability} below target ${row.sla_target} (${sla.ok}/${sla.calls} ok)`;
        }
        if (waitReason) {
          return { aborted: false, promoted: false, reason: waitReason, rollout: rolloutView(row, active, t) };
        }
        const autoReason = `auto (${source}): candidate ${active.candidate_version} healthy, ${sla.calls} calls after ${afterSecs}s${hasSlaTarget ? `, availability ${sla.availability} >= target ${row.sla_target}` : ""}`;
        const res = promoteRollout(workloadId, { actor: "system", reason: autoReason, auto: true });
        if (!res.ok) {
          return { aborted: false, promoted: false, reason: res.error?.error?.message || "promote_failed", rollout: rolloutView(row, active, t) };
        }
        log(`workload rollout auto-promoted for ${workloadId}: ${autoReason}`);
        return { aborted: false, promoted: true, reason: autoReason, rollout: res.rollout };
      }
    }
    return { aborted: false, promoted: false, reason: null, rollout: rolloutView(row, active, t) };
  }

  function maybeEvaluateRollout(workloadId, source) {
    try {
      return evaluateRollout(workloadId, { source });
    } catch (e) {
      log(`workload rollout evaluation failed for ${workloadId}: ${e?.message ?? e}`);
      return null;
    }
  }

  function versionView(row, ver, pinnedCount = 0) {
    return {
      workload_id: row.id,
      version: ver.version,
      entry_url: ver.entry_url,
      requirements: ver.requirements,
      status: ver.status,
      active: ver.version === activeVersionOf(row),
      pinned_keys: pinnedCount,
      created_at: ver.created_at,
      created_by: ver.created_by ?? "",
      retired_at: ver.retired_at ?? null,
    };
  }

  function listVersions(workloadId) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    const active = activeVersionOf(row);
    let rows = store.runtimeWorkloadVersionList(workloadId);
    if (!rows.some((v) => v.version === active)) {
      rows = [{
        workload_id: workloadId, version: active, entry_url: row.entry_url,
        requirements: row.requirements, status: "active", created_at: row.created_at,
        created_by: "system", retired_at: null,
      }, ...rows];
    }
    const pins = store.runtimeWorkloadKeysList(workloadId);
    const pinCounts = new Map();
    for (const k of pins) {
      if (k.revoked_at == null && k.pinned_version) {
        pinCounts.set(k.pinned_version, (pinCounts.get(k.pinned_version) ?? 0) + 1);
      }
    }
    const activeRollout = store.runtimeWorkloadRolloutActive(workloadId);
    return {
      ok: true, status: 200,
      body: {
        workload_id: workloadId,
        active_version: active,
        rollout: activeRollout ? rolloutView(row, activeRollout, now()) : null,
        versions: rows.map((v) => versionView(row, v, pinCounts.get(v.version) ?? 0)),
      },
    };
  }

  function resolveVersionSpec(row, requestedVersion) {
    const active = activeVersionOf(row);
    const raw = requestedVersion == null ? "" : String(requestedVersion).trim();
    if (!raw) {
      return { ok: true, version: active, entry_url: row.entry_url, requirements: row.requirements };
    }
    if (!VERSION_RE.test(raw)) {
      return { ok: false, status: 400, error: errorBody("INVALID_VERSION", "version must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$", { version: raw }) };
    }
    if (raw === active) {
      return { ok: true, version: active, entry_url: row.entry_url, requirements: row.requirements };
    }
    const ver = store.runtimeWorkloadVersionGet(row.id, raw);
    if (!ver) return { ok: false, status: 404, error: errorBody("VERSION_NOT_FOUND", `unknown version: ${raw}`, { version: raw }) };
    if (ver.status === "retired" || ver.retired_at != null) {
      return { ok: false, status: 410, error: errorBody("VERSION_RETIRED", `version ${raw} is retired`, { version: raw }) };
    }
    return { ok: true, version: ver.version, entry_url: ver.entry_url, requirements: ver.requirements };
  }

  function publishVersion(workloadId, input, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (row.status === "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "a retired workload cannot publish versions") };
    }
    const blockingRollout = store.runtimeWorkloadRolloutActive(workloadId);
    if (blockingRollout) {
      return {
        ok: false, status: 409,
        error: errorBody("ROLLOUT_ACTIVE", `workload has an active rollout ${blockingRollout.id}; promote or abort it before publishing versions`, { rollout_id: blockingRollout.id }),
      };
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_VERSION", "version body must be an object") };
    }
    const errors = [];
    for (const k of Object.keys(input)) {
      if (k !== "version" && k !== "entry_url") errors.push(`unsupported field "${k}"`);
    }
    const version = typeof input.version === "string" ? input.version.trim() : "";
    if (!VERSION_RE.test(version)) errors.push("version must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$");
    const entryUrl = typeof input.entry_url === "string" ? input.entry_url.trim() : "";
    if (!isHttpUrl(entryUrl)) errors.push("entry_url must be an http(s) URL without embedded credentials");
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_VERSION", "version declaration rejected", { details: errors }) };
    }
    const t = now();
    const actorStr = String(actor || "service").slice(0, 200);
    ensureBaselineVersion(row, t);
    const existing = store.runtimeWorkloadVersionGet(workloadId, version);
    if (existing) {
      if (existing.status === "retired" || existing.retired_at != null) {
        return { ok: false, status: 409, error: errorBody("VERSION_RETIRED", `version ${version} is retired; publish a new version tag`) };
      }
      const sameSpec = existing.entry_url === entryUrl
        && JSON.stringify(existing.requirements) === JSON.stringify(row.requirements);
      if (!sameSpec) {
        return { ok: false, status: 409, error: errorBody("VERSION_ALREADY_PUBLISHED", `version ${version} is immutable once published; publish a new version`, { version }) };
      }
      if (existing.version === activeVersionOf(row)) {
        const fresh = store.runtimeWorkloadGet(workloadId);
        const pins = activeKeysPinned(workloadId, version).length;
        return { ok: true, status: 200, changed: false, active_version: activeVersionOf(fresh), version: versionView(fresh, existing, pins), workload: viewOf(fresh, { events: true }) };
      }
      const updated = store.runtimeWorkloadSetActiveVersion(workloadId, {
        version, entryUrl: existing.entry_url, requirements: existing.requirements, nowMs: t,
      });
      store.runtimeWorkloadEventAdd({
        id: `evt_${ulid()}`, workload_id: workloadId, action: "version_published", actor: actorStr,
        reason: `re-activated version ${version}`, at: t,
      });
      const pins = activeKeysPinned(workloadId, version).length;
      return { ok: true, status: 200, changed: true, active_version: version, version: versionView(updated, store.runtimeWorkloadVersionGet(workloadId, version), pins), workload: viewOf(updated, { events: true }) };
    }
    const added = store.runtimeWorkloadVersionAdd({
      workload_id: workloadId, version, entry_url: entryUrl, requirements: row.requirements,
      status: "active", created_at: t, created_by: actorStr, retired_at: null,
    });
    const updated = store.runtimeWorkloadSetActiveVersion(workloadId, {
      version, entryUrl, requirements: row.requirements, nowMs: t,
    });
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "version_published", actor: actorStr,
      reason: `published version ${version} as active`, at: t,
    });
    return { ok: true, status: 201, changed: true, active_version: version, version: versionView(updated, added, 0), workload: viewOf(updated, { events: true }) };
  }

  function retireVersion(workloadId, version, { actor = "service", reason = null } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (row.status === "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "a retired workload cannot change versions") };
    }
    const v = String(version ?? "").trim();
    if (!VERSION_RE.test(v)) {
      return { ok: false, status: 400, error: errorBody("INVALID_VERSION", "version must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$") };
    }
    const t = now();
    ensureBaselineVersion(row, t);
    const ver = store.runtimeWorkloadVersionGet(workloadId, v);
    if (!ver) return { ok: false, status: 404, error: errorBody("VERSION_NOT_FOUND", `unknown version: ${v}`, { version: v }) };
    if (ver.status === "retired" || ver.retired_at != null) {
      return { ok: true, status: 200, changed: false, version: versionView(row, ver, 0), workload: viewOf(row, { events: true }) };
    }
    if (v === activeVersionOf(row)) {
      return { ok: false, status: 409, error: errorBody("VERSION_ACTIVE", `version ${v} is the active version; publish another version before retiring it`, { version: v }) };
    }
    const activeRollout = store.runtimeWorkloadRolloutActive(workloadId);
    if (activeRollout && activeRollout.candidate_version === v) {
      return {
        ok: false, status: 409,
        error: errorBody("VERSION_IN_ROLLOUT", `version ${v} is the active rollout candidate; promote or abort the rollout before retiring it`, {
          version: v, rollout_id: activeRollout.id,
        }),
      };
    }
    const pinned = activeKeysPinned(workloadId, v);
    if (pinned.length) {
      return {
        ok: false, status: 409,
        error: errorBody("VERSION_IN_USE", `version ${v} is still pinned by active caller keys; notify them or revoke/rotate those keys first`, {
          version: v,
          pinned_by: pinned.map((k) => ({ key_id: k.key_id, label: k.label, key_prefix: k.key_prefix })),
        }),
      };
    }
    const retired = store.runtimeWorkloadVersionSetRetired(workloadId, v, t);
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "version_retired",
      actor: String(actor || "service").slice(0, 200),
      reason: reason == null ? `retired version ${v}` : String(reason).slice(0, 500), at: t,
    });
    const fresh = store.runtimeWorkloadGet(workloadId);
    return { ok: true, status: 200, changed: true, version: versionView(fresh, retired, 0), workload: viewOf(fresh, { events: true }) };
  }

  // Runtime plane v11: explicit activate / rollback without re-posting the
  // entry_url. Non-retired versions only; a retired version must be republished
  // under a new tag. Idempotent when the version is already active.
  function activateVersion(workloadId, versionRaw, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (row.status === "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "a retired workload cannot change versions") };
    }
    const v = String(versionRaw ?? "").trim();
    if (!VERSION_RE.test(v)) {
      return { ok: false, status: 400, error: errorBody("INVALID_VERSION", "version must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$") };
    }
    const t = now();
    const actorStr = String(actor || "service").slice(0, 200);
    ensureBaselineVersion(row, t);
    const activeNow = activeVersionOf(row);
    const ver = store.runtimeWorkloadVersionGet(workloadId, v);
    if (!ver) return { ok: false, status: 404, error: errorBody("VERSION_NOT_FOUND", `unknown version: ${v}`, { version: v }) };
    if (ver.status === "retired" || ver.retired_at != null) {
      return { ok: false, status: 409, error: errorBody("VERSION_RETIRED", `version ${v} is retired; publish a new version tag to roll back`, { version: v }) };
    }
    const pins = activeKeysPinned(workloadId, v).length;
    if (v === activeNow) {
      return {
        ok: true, status: 200, changed: false,
        previous_version: activeNow, active_version: activeNow,
        version: versionView(row, ver, pins), workload: viewOf(row, { events: true }),
      };
    }
    const blockingRollout = store.runtimeWorkloadRolloutActive(workloadId);
    if (blockingRollout) {
      return {
        ok: false, status: 409,
        error: errorBody("ROLLOUT_ACTIVE", `workload has an active rollout ${blockingRollout.id}; promote or abort it before activating another version`, { rollout_id: blockingRollout.id }),
      };
    }
    const updated = store.runtimeWorkloadSetActiveVersion(workloadId, {
      version: v, entryUrl: ver.entry_url, requirements: ver.requirements, nowMs: t,
    });
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "version_activated", actor: actorStr,
      reason: `activated version ${v} (previous ${activeNow})`, at: t,
    });
    return {
      ok: true, status: 200, changed: true,
      previous_version: activeNow, active_version: v,
      version: versionView(updated, store.runtimeWorkloadVersionGet(workloadId, v), pins),
      workload: viewOf(updated, { events: true }),
    };
  }

  function listKeys(workloadId) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    return {
      ok: true, status: 200,
      body: { workload_id: workloadId, keys: store.runtimeWorkloadKeysList(workloadId).map(keyView) },
    };
  }

  // Runtime plane v20: active caller credentials approaching expiry. Read-only
  // projection over keyView (never returns secrets), sorted by expires_at asc.
  function listExpiringKeys(workloadId, query = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    let withinHours = KEY_EXPIRING_DEFAULT_HOURS;
    const raw = query?.within_hours;
    if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
      const v = String(raw).trim();
      if (!/^\d+$/.test(v) || Number(v) < KEY_EXPIRING_MIN_HOURS || Number(v) > KEY_EXPIRING_MAX_HOURS) {
        return { ok: false, status: 400, error: errorBody("INVALID_QUERY", `within_hours must be an integer ${KEY_EXPIRING_MIN_HOURS}..${KEY_EXPIRING_MAX_HOURS}`) };
      }
      withinHours = Number(v);
    }
    const t = now();
    const until = t + withinHours * 3600_000;
    const keys = store.runtimeWorkloadKeysList(workloadId)
      .map(keyView)
      .filter((k) => k.active && k.expires_at != null && k.expires_at > t && k.expires_at <= until)
      .map((k) => ({ ...k, hours_remaining: Math.round(((k.expires_at - t) / 3600_000) * 100) / 100 }))
      .sort((a, b) => a.expires_at - b.expires_at || String(a.key_id).localeCompare(String(b.key_id)));
    return {
      ok: true, status: 200,
      body: {
        generated_at: t,
        workload_id: workloadId,
        within_hours: withinHours,
        window: { since: t, until },
        count: keys.length,
        keys,
      },
    };
  }

  function createKey(workloadId, input, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (row.status === "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "a retired workload cannot issue caller keys") };
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_KEY_REQUEST", "key body must be an object") };
    }
    const errors = [];
    for (const k of Object.keys(input)) {
      if (!["label", "tenant", "pinned_version", "permissions", "expires_at", "rate_limit_per_minute"].includes(k)) errors.push(`unsupported field "${k}"`);
    }
    const t = now();
    const label = typeof input.label === "string" ? input.label.trim() : "";
    if (!label || !LABEL_RE.test(label)) errors.push("label must be a non-empty string (<=100 chars, no control characters)");
    let tenant = row.tenant;
    if (input.tenant !== undefined && input.tenant !== null && input.tenant !== "") {
      if (typeof input.tenant !== "string" || !TENANT_RE.test(input.tenant.trim())) {
        errors.push("tenant must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$");
      } else {
        tenant = input.tenant.trim();
      }
    }
    let pinnedVersion = null;
    if (input.pinned_version !== undefined && input.pinned_version !== null && input.pinned_version !== "") {
      if (typeof input.pinned_version !== "string" || !VERSION_RE.test(input.pinned_version.trim())) {
        errors.push("pinned_version must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$");
      } else {
        pinnedVersion = input.pinned_version.trim();
      }
    }
    let permissions = {};
    if (input.permissions !== undefined) {
      const parsed = normalizeKeyPermissions(input.permissions);
      if (!parsed.ok) errors.push(...parsed.errors);
      else permissions = parsed.value;
    }
    let expiresAt = null;
    if (input.expires_at !== undefined && input.expires_at !== null) {
      const raw = input.expires_at;
      const n = typeof raw === "boolean" || raw === "" ? NaN : Number(raw);
      if (!Number.isInteger(n) || n <= t) errors.push("expires_at must be an integer epoch-ms timestamp in the future");
      else if (n > 4102444800000) errors.push("expires_at is too far in the future");
      else expiresAt = n;
    }
    let rateLimit = null;
    if (input.rate_limit_per_minute !== undefined && input.rate_limit_per_minute !== null) {
      const raw = input.rate_limit_per_minute;
      const n = typeof raw === "boolean" || raw === "" ? NaN : Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 100000) errors.push("rate_limit_per_minute must be an integer 1..100000");
      else rateLimit = n;
    }
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_KEY_REQUEST", "invalid caller key request", { details: errors }) };
    }
    if (pinnedVersion) {
      const verRes = resolveVersionSpec(row, pinnedVersion);
      if (!verRes.ok) return { ok: false, status: verRes.status, error: verRes.error };
    }
    const secret = `${KEY_PREFIX}${randomBytes(24).toString("base64url")}`;
    const key = store.runtimeWorkloadKeyAdd({
      key_id: `wkey_${ulid()}`,
      workload_id: workloadId,
      label,
      key_prefix: secret.slice(0, 16),
      key_hash: sha256Hex(secret),
      tenant,
      pinned_version: pinnedVersion,
      permissions,
      expires_at: expiresAt,
      rate_limit_per_minute: rateLimit,
      created_at: t,
      created_by: String(actor || "service").slice(0, 200),
    });
    const pv = permissionView(permissions);
    const scopeNote = pv.restricted
      ? ` scoped ${pv.methods ? pv.methods.join(",") : "ANY"} ${pv.path_prefixes ? pv.path_prefixes.join(",") : "/*"}`
      : "";
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "key_created",
      actor: String(actor || "service").slice(0, 200),
      reason: `issued caller key ${label} (${key.key_prefix})${pinnedVersion ? ` pinned ${pinnedVersion}` : ""}${scopeNote}${expiresAt != null ? ` expires_at ${new Date(expiresAt).toISOString()}` : ""}${rateLimit != null ? ` rate_limit ${rateLimit}/min` : ""}`, at: t,
    });
    return { ok: true, status: 201, key: { ...keyView(key), key: secret } };
  }

  function revokeKey(workloadId, keyId, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    const existing = store.runtimeWorkloadKeyGet(keyId);
    if (!existing || existing.workload_id !== workloadId) {
      return { ok: false, status: 404, error: errorBody("KEY_NOT_FOUND", `unknown caller key: ${keyId}`) };
    }
    if (existing.revoked_at != null) {
      return { ok: true, status: 200, changed: false, key: keyView(existing) };
    }
    const t = now();
    const revoked = store.runtimeWorkloadKeyRevoke(workloadId, keyId, t);
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "key_revoked",
      actor: String(actor || "service").slice(0, 200),
      reason: `revoked caller key ${existing.label} (${existing.key_prefix})`, at: t,
    });
    return { ok: true, status: 200, changed: true, key: keyView(revoked) };
  }

  // Runtime plane v18: online update of a caller key's non-secret policy.
  // The secret, tenant and pinned_version stay immutable (rotate/reissue to
  // change those); revoked or expired keys are dead and cannot be revived.
  function updateKey(workloadId, keyId, input, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    const existing = store.runtimeWorkloadKeyGet(keyId);
    if (!existing || existing.workload_id !== workloadId) {
      return { ok: false, status: 404, error: errorBody("KEY_NOT_FOUND", `unknown caller key: ${keyId}`) };
    }
    if (row.status === "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "a retired workload cannot update caller keys") };
    }
    const t = now();
    const existingExpired = existing.expires_at != null && Number(existing.expires_at) <= t;
    if (existing.revoked_at != null || existingExpired) {
      return {
        ok: false, status: 409,
        error: errorBody("KEY_NOT_ACTIVE", "only an active caller key can be updated", {
          key_id: keyId, workload_id: workloadId, status: existing.revoked_at != null ? "revoked" : "expired",
        }),
      };
    }
    if (input == null) input = {};
    if (typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_KEY_REQUEST", "key update body must be an object") };
    }
    const errors = [];
    const allowed = ["label", "permissions", "rate_limit_per_minute", "expires_at"];
    for (const k of Object.keys(input)) if (!allowed.includes(k)) errors.push(`unsupported field "${k}"`);
    if (!Object.keys(input).some((k) => allowed.includes(k))) errors.push("at least one of label, permissions, rate_limit_per_minute, expires_at is required");
    const existingPerm = normalizeKeyPermissions(existing.permissions ?? {}).value;
    let label = existing.label;
    if (input.label !== undefined) {
      const next = typeof input.label === "string" ? input.label.trim() : "";
      if (!next || !LABEL_RE.test(next)) errors.push("label must be a non-empty string (<=100 chars, no control characters)");
      else label = next;
    }
    let permissions = existingPerm;
    if (input.permissions !== undefined) {
      const parsed = normalizeKeyPermissions(input.permissions);
      if (!parsed.ok) errors.push(...parsed.errors);
      else permissions = parsed.value;
    }
    let rateLimit = existing.rate_limit_per_minute == null ? null : Number(existing.rate_limit_per_minute);
    if (input.rate_limit_per_minute !== undefined) {
      if (input.rate_limit_per_minute === null) rateLimit = null;
      else {
        const raw = input.rate_limit_per_minute;
        const n = typeof raw === "boolean" || raw === "" ? NaN : Number(raw);
        if (!Number.isInteger(n) || n < 1 || n > 100000) errors.push("rate_limit_per_minute must be an integer 1..100000 or null");
        else rateLimit = n;
      }
    }
    let expiresAt = existing.expires_at == null ? null : Number(existing.expires_at);
    if (input.expires_at !== undefined) {
      if (input.expires_at === null) expiresAt = null;
      else {
        const raw = input.expires_at;
        const n = typeof raw === "boolean" || raw === "" ? NaN : Number(raw);
        if (!Number.isInteger(n) || n <= t) errors.push("expires_at must be an integer epoch-ms timestamp in the future");
        else if (n > 4102444800000) errors.push("expires_at is too far in the future");
        else expiresAt = n;
      }
    }
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_KEY_REQUEST", "invalid caller key update request", { details: errors }) };
    }
    const oldPermJson = JSON.stringify(existingPerm);
    const newPermJson = JSON.stringify(permissions);
    const oldRate = existing.rate_limit_per_minute == null ? null : Number(existing.rate_limit_per_minute);
    const oldExpires = existing.expires_at == null ? null : Number(existing.expires_at);
    const unchanged = label === existing.label && newPermJson === oldPermJson && rateLimit === oldRate && expiresAt === oldExpires;
    if (unchanged) return { ok: true, status: 200, changed: false, key: keyView(existing) };
    const updated = store.runtimeWorkloadKeyUpdate(workloadId, keyId, {
      label, permissions, expires_at: expiresAt, rate_limit_per_minute: rateLimit,
    });
    const changes = [];
    if (label !== existing.label) changes.push(`label ${existing.label} -> ${label}`);
    if (newPermJson !== oldPermJson) {
      const oldPv = permissionView(existingPerm);
      const newPv = permissionView(permissions);
      const scopeText = (pv) => pv.restricted
        ? `${pv.methods ? pv.methods.join(",") : "ANY"} ${pv.path_prefixes ? pv.path_prefixes.join(",") : "/*"}`
        : "unrestricted";
      changes.push(`scope ${scopeText(oldPv)} -> ${scopeText(newPv)}`);
    }
    if (rateLimit !== oldRate) changes.push(`rate_limit ${oldRate == null ? "unlimited" : `${oldRate}/min`} -> ${rateLimit == null ? "unlimited" : `${rateLimit}/min`}`);
    if (expiresAt !== oldExpires) changes.push(`expires_at ${oldExpires == null ? "never" : new Date(oldExpires).toISOString()} -> ${expiresAt == null ? "never" : new Date(expiresAt).toISOString()}`);
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "key_updated",
      actor: String(actor || "service").slice(0, 200),
      reason: `updated caller key ${updated.label} (${updated.key_prefix}): ${changes.join("; ")}`.slice(0, 1000),
      at: t,
    });
    return { ok: true, status: 200, changed: true, key: keyView(updated) };
  }

  // Runtime plane v19: bulk revoke every active caller key of one workload
  // in a single operator action, optionally keeping one active key. Each
  // revoked key gets its own key_revoked audit event tagged [bulk].
  function bulkRevokeKeys(workloadId, input = {}, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (input == null) input = {};
    if (typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_KEY_REQUEST", "bulk key revoke body must be an object", { details: ["body must be an object"] }) };
    }
    const errors = [];
    for (const k of Object.keys(input)) if (!["reason", "keep_key_id"].includes(k)) errors.push(`unsupported field "${k}"`);
    let note = "";
    if (input.reason !== undefined && input.reason !== null) {
      if (typeof input.reason !== "string") {
        errors.push("reason must be a single-line string (<=200 chars)");
      } else {
        const trimmed = input.reason.trim();
        if (/[\r\n]/.test(trimmed)) errors.push("reason must be a single-line string");
        else if (trimmed.length > 200) errors.push("reason must be <=200 chars");
        else note = trimmed;
      }
    }
    let keepKeyId = null;
    if (input.keep_key_id !== undefined && input.keep_key_id !== null && input.keep_key_id !== "") {
      if (typeof input.keep_key_id !== "string" || !input.keep_key_id.trim() || input.keep_key_id.trim().length > 100) {
        errors.push("keep_key_id must be a non-empty string (<=100 chars) or null");
      } else {
        keepKeyId = input.keep_key_id.trim();
      }
    }
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_KEY_REQUEST", "invalid bulk key revoke request", { details: errors }) };
    }
    if (row.status === "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "a retired workload cannot revoke caller keys") };
    }
    const t = now();
    if (keepKeyId) {
      const keep = store.runtimeWorkloadKeyGet(keepKeyId);
      if (!keep || keep.workload_id !== workloadId) {
        return { ok: false, status: 404, error: errorBody("KEY_NOT_FOUND", `unknown caller key: ${keepKeyId}`) };
      }
      const expired = keep.expires_at != null && Number(keep.expires_at) <= t;
      if (keep.revoked_at != null || expired) {
        return {
          ok: false, status: 409,
          error: errorBody("KEY_NOT_ACTIVE", "keep_key_id must reference an active caller key", {
            key_id: keepKeyId, workload_id: workloadId, status: keep.revoked_at != null ? "revoked" : "expired",
          }),
        };
      }
    }
    const actorStr = String(actor || "service").slice(0, 200);
    const active = store.runtimeWorkloadKeysList(workloadId)
      .filter((k) => k.revoked_at == null && (k.expires_at == null || Number(k.expires_at) > t) && k.key_id !== keepKeyId)
      .sort((a, b) => Number(a.created_at) - Number(b.created_at) || String(a.key_id).localeCompare(String(b.key_id)));
    const revokedKeys = [];
    for (const k of active) {
      const updated = store.runtimeWorkloadKeyRevoke(workloadId, k.key_id, t);
      if (!updated || updated.revoked_at == null) continue;
      revokedKeys.push(keyView(updated));
      store.runtimeWorkloadEventAdd({
        id: `evt_${ulid()}`, workload_id: workloadId, action: "key_revoked",
        actor: actorStr,
        reason: `revoked caller key ${k.label} (${k.key_prefix})${note ? ` — ${note}` : ""} [bulk]`,
        at: t,
      });
    }
    return {
      ok: true, status: 200,
      changed: revokedKeys.length > 0,
      workload_id: workloadId,
      revoked_count: revokedKeys.length,
      key_ids: revokedKeys.map((k) => k.key_id),
      keys: revokedKeys,
      kept_key_id: keepKeyId,
    };
  }

  // Runtime plane v14: rotate a caller key by issuing a successor with the
  // same scope (optionally overriding expiry/rate) and by default revoking
  // the source key. The new raw secret is shown once; only its hash is stored.
  function rotateKey(workloadId, keyId, input = {}, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (row.status === "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "a retired workload cannot rotate caller keys") };
    }
    const source = store.runtimeWorkloadKeyGet(keyId);
    if (!source || source.workload_id !== workloadId) {
      return { ok: false, status: 404, error: errorBody("KEY_NOT_FOUND", `unknown caller key: ${keyId}`) };
    }
    if (source.revoked_at != null) {
      return { ok: false, status: 409, error: errorBody("KEY_NOT_ROTATABLE", "a revoked caller key cannot be rotated", { key_id: keyId, workload_id: workloadId }) };
    }
    if (input === null || input === undefined) input = {};
    if (typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_KEY_REQUEST", "key rotation body must be an object") };
    }
    const errors = [];
    for (const k of Object.keys(input)) {
      if (!["revoke_old", "expires_at", "rate_limit_per_minute", "grace_period_secs"].includes(k)) errors.push(`unsupported field "${k}"`);
    }
    let revokeOld = true;
    if (input.revoke_old !== undefined) {
      if (typeof input.revoke_old !== "boolean") errors.push("revoke_old must be a boolean");
      else revokeOld = input.revoke_old;
    }
    let graceSecs = null;
    let graceProvided = false;
    if (input.grace_period_secs !== undefined) {
      graceProvided = true;
      const raw = input.grace_period_secs;
      const n = typeof raw === "boolean" || raw === "" ? NaN : Number(raw);
      if (!Number.isInteger(n) || n < KEY_ROTATE_GRACE_MIN_SECS || n > KEY_ROTATE_GRACE_MAX_SECS) {
        errors.push(`grace_period_secs must be an integer ${KEY_ROTATE_GRACE_MIN_SECS}..${KEY_ROTATE_GRACE_MAX_SECS}`);
      } else {
        graceSecs = n;
      }
    }
    if (graceProvided && input.revoke_old === true) {
      errors.push("grace_period_secs cannot be combined with revoke_old=true");
    }
    const t = now();
    let expiresAt = source.expires_at == null ? null : Number(source.expires_at);
    if (input.expires_at !== undefined) {
      if (input.expires_at === null) expiresAt = null;
      else {
        const raw = input.expires_at;
        const n = typeof raw === "boolean" || raw === "" ? NaN : Number(raw);
        if (!Number.isInteger(n) || n <= t) errors.push("expires_at must be an integer epoch-ms timestamp in the future");
        else if (n > 4102444800000) errors.push("expires_at is too far in the future");
        else expiresAt = n;
      }
    } else if (expiresAt != null && expiresAt <= t) {
      errors.push("expires_at must be in the future (inherited source key has expired; provide a new expires_at or null)");
    }
    const sourceExpired = source.expires_at != null && Number(source.expires_at) <= t;
    if (graceSecs != null && sourceExpired) {
      errors.push("grace_period_secs requires a source key that is not already expired");
    }
    let rateLimit = source.rate_limit_per_minute == null ? null : Number(source.rate_limit_per_minute);
    if (input.rate_limit_per_minute !== undefined) {
      if (input.rate_limit_per_minute === null) rateLimit = null;
      else {
        const raw = input.rate_limit_per_minute;
        const n = typeof raw === "boolean" || raw === "" ? NaN : Number(raw);
        if (!Number.isInteger(n) || n < 1 || n > 100000) errors.push("rate_limit_per_minute must be an integer 1..100000 or null");
        else rateLimit = n;
      }
    }
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_KEY_REQUEST", "invalid caller key rotation request", { details: errors }) };
    }
    // Grace rotation never revokes the source key; its expiry is shortened instead.
    if (graceSecs != null) revokeOld = false;
    if (source.pinned_version) {
      const verRes = resolveVersionSpec(row, source.pinned_version);
      if (!verRes.ok) return { ok: false, status: verRes.status, error: verRes.error };
    }
    const secret = `${KEY_PREFIX}${randomBytes(24).toString("base64url")}`;
    const created = store.runtimeWorkloadKeyAdd({
      key_id: `wkey_${ulid()}`,
      workload_id: workloadId,
      label: source.label,
      key_prefix: secret.slice(0, 16),
      key_hash: sha256Hex(secret),
      tenant: source.tenant,
      pinned_version: source.pinned_version ?? null,
      permissions: source.permissions ?? {},
      expires_at: expiresAt,
      rate_limit_per_minute: rateLimit,
      rotated_from: source.key_id,
      created_at: t,
      created_by: String(actor || "service").slice(0, 200),
    });
    // v15 grace period: keep the source key usable until min(source expiry,
    // now + grace). After that existing expiry checks reject it with 401
    // CALLER_KEY_EXPIRED — no scheduler or extra column needed.
    let previous = source;
    let graceExpiresAt = null;
    if (graceSecs != null) {
      const graceCap = t + graceSecs * 1000;
      graceExpiresAt = source.expires_at != null ? Math.min(Number(source.expires_at), graceCap) : graceCap;
      previous = store.runtimeWorkloadKeySetExpiresAt(workloadId, source.key_id, graceExpiresAt);
    }
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "key_created",
      actor: String(actor || "service").slice(0, 200),
      reason: `rotated caller key ${source.label} (${source.key_prefix}) to ${created.key_prefix}; rotated from ${source.key_id}${expiresAt != null ? ` expires_at ${new Date(expiresAt).toISOString()}` : ""}${rateLimit != null ? ` rate_limit ${rateLimit}/min` : ""}${graceSecs != null ? `; old key grace ${graceSecs}s expires_at ${new Date(graceExpiresAt).toISOString()}` : ""}`,
      at: t,
    });
    if (revokeOld) {
      previous = store.runtimeWorkloadKeyRevoke(workloadId, source.key_id, t);
      store.runtimeWorkloadEventAdd({
        id: `evt_${ulid()}`, workload_id: workloadId, action: "key_revoked",
        actor: String(actor || "service").slice(0, 200),
        reason: `revoked caller key ${source.label} (${source.key_prefix}) — rotated to ${created.key_id}`, at: t,
      });
    }
    return {
      ok: true, status: 201, rotated_from: source.key_id, revoked_old: revokeOld,
      grace_period_secs: graceSecs, grace_expires_at: graceExpiresAt,
      key: { ...keyView(created), key: secret },
      previous_key: keyView(previous),
    };
  }

  // Runtime plane v14: optional per-workload capacity ceilings. PUT replaces
  // both fields (omitted field = null/cleared); invalid input is rejected
  // without touching the row; unchanged input is a no-op with no audit event.
  function setWorkloadLimits(workloadId, input, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (row.status === "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "a retired workload cannot change capacity limits") };
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_WORKLOAD_LIMITS", "limits body must be an object", { details: ["body must be an object"] }) };
    }
    const errors = [];
    const keys = Object.keys(input);
    const allowed = ["max_concurrent_leases", "max_calls_per_minute"];
    if (!keys.length) errors.push("at least one of max_concurrent_leases or max_calls_per_minute is required");
    for (const k of keys) if (!allowed.includes(k)) errors.push(`unsupported field "${k}"`);
    const parsed = { maxConcurrentLeases: null, maxCallsPerMinute: null };
    const parseLimit = (field, raw, max) => {
      if (raw === null) return null;
      const n = typeof raw === "boolean" || raw === "" ? NaN : Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > max) {
        errors.push(`${field} must be an integer 1..${max} or null`);
        return null;
      }
      return n;
    };
    if (Object.prototype.hasOwnProperty.call(input, "max_concurrent_leases")) {
      parsed.maxConcurrentLeases = parseLimit("max_concurrent_leases", input.max_concurrent_leases, 100000);
    }
    if (Object.prototype.hasOwnProperty.call(input, "max_calls_per_minute")) {
      parsed.maxCallsPerMinute = parseLimit("max_calls_per_minute", input.max_calls_per_minute, 1000000);
    }
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_WORKLOAD_LIMITS", "invalid workload capacity limits", { details: errors }) };
    }
    const prev = workloadLimitsView(row);
    const changed = prev.max_concurrent_leases !== parsed.maxConcurrentLeases || prev.max_calls_per_minute !== parsed.maxCallsPerMinute;
    if (!changed) {
      return {
        ok: true, status: 200, changed: false,
        limits: prev,
        workload: viewOf(row, { events: true }),
      };
    }
    const t = now();
    const updated = store.runtimeWorkloadSetLimits(workloadId, parsed, t);
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "limits_set",
      actor: String(actor || "service").slice(0, 200),
      reason: `set workload capacity limits: max_concurrent_leases=${parsed.maxConcurrentLeases == null ? "unlimited" : parsed.maxConcurrentLeases}, max_calls_per_minute=${parsed.maxCallsPerMinute == null ? "unlimited" : parsed.maxCallsPerMinute}`,
      at: t,
    });
    return {
      ok: true, status: 200, changed: true,
      limits: workloadLimitsView(updated),
      workload: viewOf(updated, { events: true }),
    };
  }

  // Runtime plane v17: adjust an already-declared workload's SLA target in
  // place. Takes effect immediately for SLA alerting, rollout auto-abort and
  // auto-promote; unchanged input is a no-op with no audit event.
  function setWorkloadSlaTarget(workloadId, input, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (row.status === "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "a retired workload cannot change its SLA target") };
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_SLA_TARGET", "SLA target body must be an object", { details: ["body must be an object"] }) };
    }
    const errors = [];
    const allowed = ["sla_target", "reason"];
    for (const k of Object.keys(input)) if (!allowed.includes(k)) errors.push(`unsupported field "${k}"`);
    let next = null;
    if (!Object.prototype.hasOwnProperty.call(input, "sla_target")) {
      errors.push("sla_target is required (a number in (0, 1] or null to clear)");
    } else if (input.sla_target !== null) {
      if (typeof input.sla_target !== "number" || !Number.isFinite(input.sla_target) || input.sla_target <= 0 || input.sla_target > 1) {
        errors.push("sla_target must be a number in (0, 1] or null");
      } else {
        next = input.sla_target;
      }
    }
    let note = "";
    if (input.reason !== undefined && input.reason !== null) {
      if (typeof input.reason !== "string") {
        errors.push("reason must be a single-line string (<=500 chars)");
      } else {
        const trimmed = input.reason.trim();
        if (/[\r\n]/.test(trimmed)) errors.push("reason must be a single-line string");
        else if (trimmed.length > 500) errors.push("reason must be <=500 chars");
        else note = trimmed;
      }
    }
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_SLA_TARGET", "invalid SLA target update", { details: errors }) };
    }
    const prev = row.sla_target == null ? null : Number(row.sla_target);
    const changed = prev !== next;
    if (!changed) {
      return {
        ok: true, status: 200, changed: false,
        sla_target: prev,
        workload: viewOf(row, { events: true }),
      };
    }
    const t = now();
    const updated = store.runtimeWorkloadSetSlaTarget(workloadId, next, t);
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "sla_target_updated",
      actor: String(actor || "service").slice(0, 200),
      reason: `set sla_target=${next == null ? "none" : next} (was ${prev == null ? "none" : prev})${note ? ` — ${note}` : ""}`,
      at: t,
    });
    return {
      ok: true, status: 200, changed: true,
      sla_target: updated.sla_target == null ? null : Number(updated.sla_target),
      workload: viewOf(updated, { events: true }),
    };
  }

  // ── Runtime plane v15: planned maintenance windows ────────────────────────
  function listMaintenances(workloadId) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    const t = now();
    const rows = store.runtimeWorkloadMaintenanceList(workloadId, 200);
    const maintenances = rows.map((m) => maintenanceView(m, t));
    const summary = { total: rows.length, upcoming: 0, active: 0, ended: 0, cancelled: 0 };
    for (const m of maintenances) summary[m.state] = (summary[m.state] ?? 0) + 1;
    const active = store.runtimeWorkloadMaintenanceActive(workloadId, t);
    return {
      ok: true, status: 200,
      body: {
        generated_at: t,
        workload_id: workloadId,
        active_maintenance: maintenanceView(active, t),
        summary,
        maintenances,
      },
    };
  }

  function scheduleMaintenance(workloadId, input = {}, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (row.status === "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "a retired workload cannot schedule maintenance windows") };
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_MAINTENANCE", "maintenance window body must be an object", { details: ["body must be an object"] }) };
    }
    const errors = [];
    const allowed = ["starts_at", "ends_at", "duration_secs", "reason"];
    for (const k of Object.keys(input)) if (!allowed.includes(k)) errors.push(`unsupported field "${k}"`);
    let reason = "";
    if (input.reason !== undefined && input.reason !== null) {
      if (typeof input.reason !== "string") errors.push("reason must be a string");
      else {
        const r = input.reason.trim();
        if (r.length > 200 || /[\u0000-\u001f]/.test(r)) errors.push("reason must be a single-line string (<=200)");
        else reason = r;
      }
    }
    const t = now();
    let startsAt = t;
    if (input.starts_at !== undefined && input.starts_at !== null) {
      const raw = input.starts_at;
      const n = typeof raw === "boolean" || raw === "" ? NaN : Number(raw);
      if (!Number.isInteger(n) || n < t - 5000 || n > 4102444800000) {
        errors.push("starts_at must be an integer epoch-ms timestamp that is not in the past");
      } else {
        startsAt = n;
      }
    }
    const hasDuration = input.duration_secs !== undefined;
    const hasEndsAt = input.ends_at !== undefined;
    let endsAt = null;
    let durationSecs = null;
    if (hasDuration && hasEndsAt) errors.push("provide either duration_secs or ends_at, not both");
    else if (!hasDuration && !hasEndsAt) errors.push("duration_secs or ends_at is required");
    if (hasDuration) {
      const raw = input.duration_secs;
      const n = raw === null || raw === "" || typeof raw === "boolean" ? NaN : Number(raw);
      if (!Number.isInteger(n) || n < MAINTENANCE_MIN_DURATION_SECS || n > MAINTENANCE_MAX_DURATION_SECS) {
        errors.push(`duration_secs must be an integer ${MAINTENANCE_MIN_DURATION_SECS}..${MAINTENANCE_MAX_DURATION_SECS}`);
      } else {
        durationSecs = n;
        endsAt = startsAt + n * 1000;
      }
    }
    if (hasEndsAt) {
      const raw = input.ends_at;
      const n = raw === null || raw === "" || typeof raw === "boolean" ? NaN : Number(raw);
      if (!Number.isInteger(n) || n <= startsAt) {
        errors.push("ends_at must be an integer epoch-ms timestamp after starts_at");
      } else {
        const durMs = n - startsAt;
        if (durMs < MAINTENANCE_MIN_DURATION_SECS * 1000 || durMs > MAINTENANCE_MAX_DURATION_SECS * 1000) {
          errors.push(`maintenance window duration must be between ${MAINTENANCE_MIN_DURATION_SECS} and ${MAINTENANCE_MAX_DURATION_SECS} seconds`);
        } else {
          endsAt = n;
          durationSecs = Math.round(durMs / 1000);
        }
      }
    }
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_MAINTENANCE", "invalid maintenance window", { details: errors }) };
    }
    const overlaps = store.runtimeWorkloadMaintenanceOverlap(workloadId, startsAt, endsAt);
    if (overlaps.length) {
      const o = overlaps[0];
      return {
        ok: false, status: 409,
        error: errorBody("MAINTENANCE_OVERLAP", "maintenance window overlaps an existing window", {
          workload_id: workloadId, overlapping_id: o.id,
          overlapping_starts_at: Number(o.starts_at), overlapping_ends_at: Number(o.ends_at),
        }),
      };
    }
    const actorStr = String(actor || "service").slice(0, 200);
    const created = store.runtimeWorkloadMaintenanceAdd({
      id: `wxm_${ulid()}`,
      workload_id: workloadId,
      starts_at: startsAt,
      ends_at: endsAt,
      reason,
      created_at: t,
      created_by: actorStr,
    });
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "maintenance_scheduled",
      actor: actorStr,
      reason: `scheduled maintenance window ${created.id} ${new Date(startsAt).toISOString()} → ${new Date(endsAt).toISOString()}${reason ? ` (${reason})` : ""}`,
      at: t,
    });
    const fallbackWithEvents = (id) => viewOf(store.runtimeWorkloadGet(id), { events: true });
    return {
      ok: true, status: 201,
      maintenance: maintenanceView(created, t),
      active_maintenance: maintenanceView(store.runtimeWorkloadMaintenanceActive(workloadId, t), t),
      workload: fallbackWithEvents(workloadId),
    };
  }

  function cancelMaintenance(workloadId, maintenanceId, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    const existing = store.runtimeWorkloadMaintenanceGet(maintenanceId);
    if (!existing || existing.workload_id !== workloadId) {
      return { ok: false, status: 404, error: errorBody("MAINTENANCE_NOT_FOUND", `unknown maintenance window: ${maintenanceId}`, { workload_id: workloadId }) };
    }
    const t = now();
    const state = maintenanceStateOf(existing, t);
    if (existing.cancelled_at != null || state === "ended") {
      return { ok: true, status: 200, changed: false, cancelled: false, maintenance: maintenanceView(existing, t) };
    }
    const actorStr = String(actor || "service").slice(0, 200);
    const cancelled = store.runtimeWorkloadMaintenanceCancel(maintenanceId, t, actorStr);
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "maintenance_cancelled",
      actor: actorStr,
      reason: `cancelled maintenance window ${maintenanceId}${state === "active" ? " (was active)" : ""}`,
      at: t,
    });
    return {
      ok: true, status: 200, changed: true, cancelled: true,
      maintenance: maintenanceView(cancelled, t),
      active_maintenance: maintenanceView(store.runtimeWorkloadMaintenanceActive(workloadId, t), t),
    };
  }

  // Resolve the caller credential presented to a stable entry. Platform service
  // token still works unchanged; workload-scoped keys (`wxk_...`) are read from
  // the Authorization header too and bind caller label + tenant + optional pin.
  function resolveEntryCredential(req, workloadId, { platformToken } = {}) {
    const headers = req?.headers ?? {};
    const auth = typeof headers.authorization === "string" ? headers.authorization : "";
    const headerHolder = typeof headers["x-wanxing-holder"] === "string" ? headers["x-wanxing-holder"].trim().slice(0, 200) : "";
    const headerTenant = typeof headers["x-wanxing-tenant"] === "string" ? headers["x-wanxing-tenant"].trim().slice(0, 100) : "";
    const headerVersion = typeof headers["x-wanxing-version"] === "string" ? headers["x-wanxing-version"].trim().slice(0, 80) : "";
    if (platformToken && auth === `Bearer ${platformToken}`) {
      return {
        ok: true, kind: "platform", label: headerHolder || "entry-invocation",
        tenant: headerTenant || null, pinnedVersion: null, keyId: null,
        requestedVersion: headerVersion || null,
      };
    }
    const m = /^Bearer\s+(\S+)$/.exec(auth);
    if (m && m[1].startsWith(KEY_PREFIX)) {
      const key = store.runtimeWorkloadKeyByHash(sha256Hex(m[1]));
      if (!key || key.revoked_at != null || key.workload_id !== workloadId) {
        return { ok: false, status: 401, errorCode: "INVALID_CALLER_KEY" };
      }
      const t = now();
      if (key.expires_at != null && Number(key.expires_at) <= t) {
        return {
          ok: false, status: 401, errorCode: "CALLER_KEY_EXPIRED",
          keyId: key.key_id, label: key.label, tenant: key.tenant,
          requestedVersion: key.pinned_version || headerVersion || null,
          expiredAt: Number(key.expires_at),
        };
      }
      return {
        ok: true, kind: "workload-key", label: key.label, tenant: key.tenant,
        pinnedVersion: key.pinned_version || null, keyId: key.key_id,
        permissions: key.permissions ?? {},
        expiresAt: key.expires_at == null ? null : Number(key.expires_at),
        rateLimitPerMinute: key.rate_limit_per_minute == null ? null : Number(key.rate_limit_per_minute),
        requestedVersion: key.pinned_version || headerVersion || null,
      };
    }
    return { ok: false, status: 401, errorCode: "AUTH_REQUIRED" };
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
    // A configured budget requires a positive unit price: removing the price
    // would silently turn enforcement off, so the redeclare is rejected.
    if (existing && store.runtimeWorkloadBudgetGet(decl.id) && !(decl.unit_price_usd > 0)) {
      return {
        ok: false, status: 400,
        error: errorBody("INVALID_DECLARATION", "workload declaration rejected", {
          details: ["unit_price_usd must be > 0 while a spend budget is configured"],
        }),
      };
    }
    const t = now();
    const activeVersion = activeVersionOf(existing ?? { active_version: "v1" });
    const entryChanged = Boolean(existing) && (
      existing.entry_url !== decl.entry_url
      || JSON.stringify(existing.requirements) !== JSON.stringify(decl.requirements)
    );
    const activePins = existing && entryChanged ? activeKeysPinned(decl.id, activeVersion) : [];
    if (activePins.length) {
      return {
        ok: false, status: 409,
        error: errorBody("VERSION_PINNED", `active version ${activeVersion} is pinned by caller keys; publish a new version instead of re-pointing it`, {
          version: activeVersion,
          pinned_by: activePins.map((k) => ({ key_id: k.key_id, label: k.label, key_prefix: k.key_prefix })),
        }),
      };
    }
    const baseline = existing ? store.runtimeWorkloadVersionList(decl.id).find((v) => v.version === activeVersion) : null;
    const { created, row } = store.runtimeWorkloadUpsert(decl, t);
    if (existing && baseline && entryChanged) {
      store.runtimeWorkloadVersionUpdate(decl.id, activeVersion, {
        entryUrl: decl.entry_url, requirements: decl.requirements, nowMs: t,
      });
    }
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

  function act(id, action, { actor = "service", reason = null, migrationAdvice = null } = {}) {
    if (!WORKLOAD_ACTIONS.includes(action)) {
      return { ok: false, status: 400, error: errorBody("INVALID_ACTION", `action must be one of: ${WORKLOAD_ACTIONS.join(", ")}`) };
    }
    let migration = null;
    if (migrationAdvice !== undefined && migrationAdvice !== null) {
      if (typeof migrationAdvice !== "string" || !migrationAdvice.trim() || migrationAdvice.trim().length > 1000) {
        return { ok: false, status: 400, error: errorBody("INVALID_RETIREMENT", "migration_advice must be a non-empty string (<=1000)") };
      }
      migration = migrationAdvice.trim();
    }
    const cleanReason = reason == null ? null : String(reason).trim().slice(0, 500) || null;
    const row = store.runtimeWorkloadGet(id);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${id}`) };
    const target = action === "pause" ? "paused" : action === "resume" ? "online" : "retired";
    if (row.status === "retired" && target !== "retired") {
      return { ok: false, status: 409, error: retirementErrorFor(row) };
    }
    if (row.status === target) {
      // Retiring an already-retired workload is idempotent; a new migration
      // notice or reason updates the existing notice without touching history.
      if (target === "retired" && ((migration && migration !== row.retire_migration) || (cleanReason && cleanReason !== row.retire_reason))) {
        const t = now();
        const fresh = store.runtimeWorkloadSetRetirement(id, {
          reason: cleanReason ?? row.retire_reason,
          migration: migration ?? row.retire_migration,
          retiredAt: row.retired_at ?? row.status_changed_at ?? t,
        }, t);
        store.runtimeWorkloadEventAdd({
          id: `evt_${ulid()}`,
          workload_id: id,
          action: "retire_notice_updated",
          actor: String(actor || "service").slice(0, 200),
          reason: (migration ?? cleanReason ?? "").slice(0, 500),
          at: t,
        });
        return { ok: true, status: 200, changed: true, workload: viewOf(fresh, { events: true }) };
      }
      return { ok: true, status: 200, changed: false, workload: viewOf(row, { events: true }) };
    }
    const t = now();
    if (target === "retired") store.runtimeWorkloadSetRetirement(id, {
      reason: cleanReason,
      migration,
      retiredAt: t,
    }, t);
    const updated = store.runtimeWorkloadSetStatus(id, target, t);
    if (target === "retired") store.runtimeLeaseExpireByWorkload(id, t);
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`,
      workload_id: id,
      action,
      actor: String(actor || "service").slice(0, 200),
      reason: cleanReason ?? (target === "retired" && migration ? `migration: ${migration}`.slice(0, 500) : null),
      at: t,
    });
    return { ok: true, status: 200, changed: true, workload: viewOf(updated, { events: true }) };
  }

  // ── Catalog listing review, public catalog & playground (Runtime Plane v6) ──
  // Stories: us-wx-deploy-serve, us-wx-listing-review, us-wx-playground-before-buy.
  // A workload declaration makes a service live; appearing in the public
  // catalog requires an explicit listing submission followed by operator
  // approval. Pending/rejected listings are never visible publicly, and the
  // provider sees the rejection reason on their own workload view.

  function validateListingSubmission(input) {
    const errors = [];
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, errors: ["listing body must be an object"] };
    }
    const allowed = new Set([
      "description", "category", "calling_method",
      "playground_enabled", "playground_path", "playground_method",
    ]);
    for (const k of Object.keys(input)) {
      if (!allowed.has(k)) errors.push(`unsupported field "${k}"`);
    }
    const description = typeof input.description === "string" ? input.description.trim() : "";
    if (!description || description.length > 1000) errors.push("description must be a non-empty string (<=1000)");
    const category = typeof input.category === "string" ? input.category.trim() : "";
    if (!category || category.length > 80) errors.push("category must be a non-empty string (<=80)");
    const callingMethod = typeof input.calling_method === "string" ? input.calling_method.trim() : "";
    if (!callingMethod || callingMethod.length > 300) errors.push("calling_method must be a non-empty string (<=300)");
    let playgroundEnabled = true;
    if (input.playground_enabled !== undefined) {
      if (typeof input.playground_enabled !== "boolean") errors.push("playground_enabled must be a boolean");
      else playgroundEnabled = input.playground_enabled;
    }
    let playgroundPath = "/";
    if (input.playground_path !== undefined) {
      if (!validatePlaygroundPath(input.playground_path)) {
        errors.push("playground_path must be an absolute path (no scheme/host or whitespace, <=500)");
      } else {
        playgroundPath = input.playground_path.trim();
      }
    }
    let playgroundMethod = "GET";
    if (input.playground_method !== undefined) {
      const m = typeof input.playground_method === "string" ? input.playground_method.trim().toUpperCase() : "";
      if (!PLAYGROUND_METHODS.includes(m)) errors.push(`playground_method must be one of: ${PLAYGROUND_METHODS.join(", ")}`);
      else playgroundMethod = m;
    }
    if (errors.length) return { ok: false, errors };
    return {
      ok: true,
      value: {
        description, category, calling_method: callingMethod,
        playground_enabled: playgroundEnabled,
        playground_path: playgroundPath,
        playground_method: playgroundMethod,
      },
    };
  }

  function submitListing(id, input, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(id);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${id}`) };
    if (row.status === "retired") return { ok: false, status: 409, error: retirementErrorFor(row) };
    const validated = validateListingSubmission(input);
    if (!validated.ok) {
      return {
        ok: false, status: 400,
        error: errorBody("INVALID_LISTING_REQUEST", "invalid listing submission", { details: validated.errors }),
      };
    }
    const t = now();
    const updated = store.runtimeWorkloadSetListing(id, {
      status: "pending",
      ...validated.value,
      submitted_at: t,
      reviewed_at: null,
      reviewed_by: "",
      rejection_reason: null,
    }, t);
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`,
      workload_id: id,
      action: "listing_submitted",
      actor: String(actor || "service").slice(0, 200),
      reason: validated.value.description.slice(0, 200),
      at: t,
    });
    const view = viewOf(updated, { events: true });
    return { ok: true, status: 200, changed: true, listing: view.listing, workload: view };
  }

  function approveListing(id, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(id);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${id}`) };
    if (row.status === "retired") return { ok: false, status: 409, error: retirementErrorFor(row) };
    if (row.listing_status === "approved") {
      const view = viewOf(row, { events: true });
      return { ok: true, status: 200, changed: false, listing: view.listing, workload: view };
    }
    if (row.listing_status !== "pending") {
      return {
        ok: false, status: 409,
        error: errorBody("INVALID_LISTING_STATE", `listing must be pending before approval (current: ${row.listing_status || "unlisted"})`, {
          listing_status: row.listing_status || "unlisted",
        }),
      };
    }
    const t = now();
    const updated = store.runtimeWorkloadReviewListing(id, {
      status: "approved", reviewedAt: t, reviewedBy: actor, rejectionReason: null,
    }, t);
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`,
      workload_id: id,
      action: "listing_approved",
      actor: String(actor || "service").slice(0, 200),
      reason: "listing approved; visible in public catalog",
      at: t,
    });
    const view = viewOf(updated, { events: true });
    return { ok: true, status: 200, changed: true, listing: view.listing, workload: view };
  }

  function rejectListing(id, input, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(id);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${id}`) };
    if (row.status === "retired") return { ok: false, status: 409, error: retirementErrorFor(row) };
    const errors = [];
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      errors.push("review body must be an object");
    } else {
      for (const k of Object.keys(input)) if (k !== "reason") errors.push(`unsupported field "${k}"`);
    }
    const rejectionReason = typeof input?.reason === "string" ? input.reason.trim() : "";
    if (!rejectionReason || rejectionReason.length > 500) errors.push("reason must be a non-empty string (<=500)");
    if (errors.length) {
      return {
        ok: false, status: 400,
        error: errorBody("INVALID_LISTING_REVIEW", "invalid listing rejection", { details: errors }),
      };
    }
    if (row.listing_status !== "pending") {
      return {
        ok: false, status: 409,
        error: errorBody("INVALID_LISTING_STATE", `listing must be pending before rejection (current: ${row.listing_status || "unlisted"})`, {
          listing_status: row.listing_status || "unlisted",
        }),
      };
    }
    const t = now();
    const updated = store.runtimeWorkloadReviewListing(id, {
      status: "rejected", reviewedAt: t, reviewedBy: actor, rejectionReason,
    }, t);
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`,
      workload_id: id,
      action: "listing_rejected",
      actor: String(actor || "service").slice(0, 200),
      reason: rejectionReason.slice(0, 500),
      at: t,
    });
    const view = viewOf(updated, { events: true });
    return { ok: true, status: 200, changed: true, listing: view.listing, workload: view };
  }

  function listListings(query = {}) {
    const rawStatus = typeof query.status === "string" ? query.status.trim() : "";
    if (rawStatus && !LISTING_STATUSES.includes(rawStatus)) {
      return {
        ok: false, status: 400,
        error: errorBody("INVALID_QUERY", `status must be one of: ${LISTING_STATUSES.join(", ")}`),
      };
    }
    const t = now();
    const rows = store.runtimeWorkloadList()
      .filter((r) => {
        if (rawStatus) return (r.listing_status || "unlisted") === rawStatus;
        return (r.listing_status || "unlisted") !== "unlisted";
      })
      .sort((a, b) => Number(b.listing_submitted_at ?? 0) - Number(a.listing_submitted_at ?? 0) || a.id.localeCompare(b.id));
    const listings = rows.map((r) => {
      const listing = listingOf(r);
      return {
        workload_id: r.id,
        display_name: r.display_name,
        kind: r.kind,
        owner: r.owner,
        status: r.status,
        listing,
        retired_at: r.retired_at ?? null,
      };
    });
    return {
      ok: true, status: 200,
      body: { contract: RUNTIME_CONTRACT, generated_at: t, listings },
    };
  }

  function catalogRowOf(row, t) {
    const listing = listingOf(row);
    return {
      id: row.id,
      display_name: row.display_name,
      kind: row.kind,
      owner: row.owner,
      status: row.status,
      active_version: row.active_version || "v1",
      category: listing.category,
      description: listing.description,
      calling_method: listing.calling_method,
      pricing: listing.pricing,
      playground: listing.playground,
      entry: {
        stable_path: `/api/fleet/v1/workloads/${encodeURIComponent(row.id)}/entry`,
        auth: { required: true, scheme: "Bearer", credential: "workload-key" },
      },
      sla_target: row.sla_target,
      sla_window: slaWindowOf(row, t, 24),
      listing: {
        status: listing.status,
        submitted_at: listing.submitted_at,
        reviewed_at: listing.reviewed_at,
        reviewed_by: listing.reviewed_by,
      },
      health: { status: row.health_status },
    };
  }

  function catalogList() {
    const t = now();
    const workloads = store.runtimeWorkloadList()
      .filter((r) => (r.listing_status || "unlisted") === "approved" && r.status === "online")
      .map((r) => catalogRowOf(r, t));
    return {
      ok: true, status: 200,
      body: { contract: RUNTIME_CONTRACT, generated_at: t, workloads },
    };
  }

  function catalogGet(id) {
    const row = store.runtimeWorkloadGet(id);
    if (!row || row.listing_status !== "approved" || row.status !== "online") {
      return {
        ok: false, status: 404,
        error: errorBody("CATALOG_WORKLOAD_NOT_FOUND", `workload is not listed in the public catalog: ${id}`),
      };
    }
    const t = now();
    return {
      ok: true, status: 200,
      body: { contract: RUNTIME_CONTRACT, generated_at: t, workload: catalogRowOf(row, t) },
    };
  }

  function recordPlaygroundEvent(id, action, actor, reason) {
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`,
      workload_id: id,
      action,
      actor: String(actor || "playground").slice(0, 200),
      reason: String(reason || "").slice(0, 500),
      at: now(),
    });
  }

  function refusePlayground(id, status, code, message, extra, actor) {
    recordPlaygroundEvent(id, "playground_refused", actor, `${code}: ${message}`);
    return { ok: false, status, error: errorBody(code, message, extra) };
  }

  // A public trial call at the catalog. It never writes a paid invocation, a
  // lease, a settlement line or consumes tenant quota — billing states zero
  // explicitly. Missing listing/playground/credentials are refused by name;
  // upstream failures are returned as real failures, never a fake success.
  async function playgroundFor(id, rawInput = {}, { actor = "playground" } = {}) {
    if (!capabilityEnabled("playground")) {
      return {
        ok: false, status: 501,
        error: errorBody("CAPABILITY_NOT_AVAILABLE", "此部署不具备 playground 能力", { capability: "playground" }),
      };
    }
    const row = store.runtimeWorkloadGet(id);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${id}`) };
    if (row.status === "retired") return { ok: false, status: 410, error: retirementErrorFor(row) };
    const input = rawInput === undefined || rawInput === null ? {} : rawInput;
    if (typeof input !== "object" || Array.isArray(input)) {
      return refusePlayground(id, 400, "INVALID_PLAYGROUND_REQUEST", "playground body must be an object", { details: ["body must be an object"] }, actor);
    }
    const errors = [];
    const allowed = new Set(["method", "path", "payload"]);
    for (const k of Object.keys(input)) if (!allowed.has(k)) errors.push(`unsupported field "${k}"`);
    if (errors.length) {
      return refusePlayground(id, 400, "INVALID_PLAYGROUND_REQUEST", "invalid playground request", { details: errors }, actor);
    }
    if (row.listing_status !== "approved") {
      return refusePlayground(id, 409, "PLAYGROUND_NOT_OPEN",
        `试调未开通：服务尚未通过上架审核（当前 listing=${row.listing_status || "unlisted"}）`,
        { missing: ["listing"], listing_status: row.listing_status || "unlisted" }, actor);
    }
    if (row.status !== "online") {
      return refusePlayground(id, 409, "PLAYGROUND_NOT_OPEN",
        `试调未开通：服务当前状态为 ${row.status}，需要在线运行`,
        { missing: ["service_online"], workload_status: row.status }, actor);
    }
    if (!listingOf(row).playground.enabled) {
      return refusePlayground(id, 409, "PLAYGROUND_NOT_OPEN",
        "试调未开通：提供方未开启试调（需服务提供方开通试调）",
        { missing: ["playground"], playground_enabled: false }, actor);
    }
    const credentialNames = Array.isArray(row.requirements?.credentials) ? row.requirements.credentials : [];
    const missingCreds = credentialNames.filter((name) => !env || typeof env[name] !== "string" || !env[name].trim());
    if (missingCreds.length) {
      return refusePlayground(id, 409, "PLAYGROUND_CREDENTIAL_MISSING",
        `试调缺少运行凭据：${missingCreds.join(", ")}（请补齐凭据，不返回伪造成功）`,
        { missing: missingCreds.map((n) => `credentials:${n}`), credential_names: missingCreds }, actor);
    }
    let method = input.method !== undefined ? input.method : (row.listing_playground_method || "GET");
    if (typeof method !== "string" || !PLAYGROUND_METHODS.includes(method.trim().toUpperCase())) {
      return refusePlayground(id, 400, "INVALID_PLAYGROUND_REQUEST", "method must be GET or POST", { details: ["method must be GET or POST"] }, actor);
    }
    method = method.trim().toUpperCase();
    const rawPath = input.path !== undefined ? input.path : (row.listing_playground_path || "/");
    if (!validatePlaygroundPath(rawPath)) {
      return refusePlayground(id, 400, "INVALID_PLAYGROUND_REQUEST",
        "path must be an absolute path on this workload (no scheme/host, no whitespace, <=500)",
        { details: ["invalid path"] }, actor);
    }
    const pathUrl = new URL(rawPath.trim(), "http://local");
    if (method !== "POST" && input.payload !== undefined) {
      return refusePlayground(id, 400, "INVALID_PLAYGROUND_REQUEST", "payload is only allowed for POST", { details: ["payload requires method POST"] }, actor);
    }
    let body;
    if (method === "POST" && input.payload !== undefined) {
      try {
        body = JSON.stringify(input.payload);
      } catch {
        return refusePlayground(id, 400, "INVALID_PLAYGROUND_REQUEST", "payload must be JSON-serializable", { details: ["payload not JSON serializable"] }, actor);
      }
      if (Buffer.byteLength(body) > 32 * 1024) {
        return refusePlayground(id, 400, "INVALID_PLAYGROUND_REQUEST", "payload exceeds 32KB", { details: ["payload exceeds 32KB"] }, actor);
      }
    }
    let target;
    try {
      target = upstreamUrlFor(
        row,
        pathUrl.pathname.replace(/^\/+/, ""),
        `http://local${pathUrl.pathname}${pathUrl.search}`,
      );
    } catch (e) {
      recordPlaygroundEvent(id, "playground_failed", actor, `UPSTREAM_UNREACHABLE: ${e?.message ?? e}`);
      return { ok: false, status: 502, error: errorBody("PLAYGROUND_UPSTREAM_UNREACHABLE", `bad upstream url: ${e?.message ?? e}`) };
    }
    const timeoutMs = Math.max(100, Math.min(120000, Number(row.requirements?.timeout_ms) || 15000));
    const headers = {
      accept: "application/json",
      "x-wanxing-workload": row.id,
      "x-wanxing-version": row.active_version || "v1",
      "x-wanxing-tenant": row.tenant,
      "x-wanxing-playground": "1",
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    const started = now();
    try {
      const up = await doFetch(target.toString(), {
        method,
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const buf = Buffer.from(await up.arrayBuffer());
      const t = now();
      const latencyMs = Math.max(0, t - started);
      const contentType = up.headers.get("content-type") || null;
      const text = buf.toString("utf8");
      let parsed = text;
      try { parsed = text ? JSON.parse(text) : null; } catch { /* keep raw text */ }
      const callOk = up.status >= 200 && up.status < 400;
      const requestPath = `${pathUrl.pathname}${pathUrl.search}`;
      recordPlaygroundEvent(id, "playground_called", actor,
        `${method} ${requestPath} -> HTTP ${up.status} (${latencyMs} ms, 未计费、不扣租户配额)`);
      return {
        ok: true, status: 200,
        body: {
          contract: RUNTIME_CONTRACT,
          trial: true,
          workload_id: id,
          request: { method, path: requestPath },
          upstream_status: up.status,
          ok: callOk,
          content_type: contentType,
          body: parsed,
          latency_ms: latencyMs,
          billing: {
            currency: "USD",
            charged: false,
            amount_usd: 0,
            quota_deducted: false,
            unit_price_usd: row.unit_price_usd,
            note: "试调不扣额度：不计费、不消耗租户配额、不写入计量与结算",
          },
        },
      };
    } catch (e) {
      const isTimeout = e?.name === "TimeoutError" || e?.name === "AbortError";
      const code = isTimeout ? "UPSTREAM_TIMEOUT" : "UPSTREAM_UNREACHABLE";
      recordPlaygroundEvent(id, "playground_failed", actor, `${code}: ${e?.message ?? e}`);
      return {
        ok: false, status: isTimeout ? 504 : 502,
        error: errorBody(code, isTimeout
          ? "upstream timed out before the declared timeout_ms"
          : String(e?.message ?? e).slice(0, 300)),
      };
    }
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
    const at = now();
    const actorStr = String(actor || "service").slice(0, 200);
    const row = store.runtimeTenantQuotaSet({
      tenant: t,
      max_concurrent_leases: input.max_concurrent_leases,
      max_calls_per_minute: input.max_calls_per_minute,
      updated_by: actorStr,
    }, at);
    store.runtimeTenantEventAdd({
      id: `tevt_${ulid()}`, tenant: t, action: "quota_set", actor: actorStr,
      reason: `max_concurrent_leases=${input.max_concurrent_leases}, max_calls_per_minute=${input.max_calls_per_minute}`, at,
    });
    return { ok: true, status: 200, quota: { ...row, source: "configured" } };
  }

  // Runtime plane v10: reset a tenant's configured quota back to deployment
  // defaults (deletes only the override row; idempotent, no-op is not audited).
  function resetQuota(tenantRaw, { actor = "service" } = {}) {
    const tenant = typeof tenantRaw === "string" ? tenantRaw.trim() : "";
    if (!TENANT_RE.test(tenant)) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUOTA", "tenant must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$") };
    }
    const at = now();
    const actorStr = String(actor || "service").slice(0, 200);
    const changed = store.runtimeTenantQuotaRemove(tenant);
    if (changed) {
      store.runtimeTenantEventAdd({
        id: `tevt_${ulid()}`, tenant, action: "quota_reset", actor: actorStr,
        reason: `reset to defaults (max_concurrent_leases=${defaults.max_concurrent_leases}, max_calls_per_minute=${defaults.max_calls_per_minute})`, at,
      });
    }
    return { ok: true, status: 200, quota: { ...effectiveQuota(tenant), reset: changed } };
  }

  function setAdmission(workloadId, input, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (!capabilityEnabled("admission_budgets")) {
      return { ok: false, status: 501, error: errorBody("CAPABILITY_NOT_AVAILABLE", "此部署不具备 admission_budgets 能力", { capability: "admission_budgets" }) };
    }
    if (row.status === "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "a retired workload cannot change its admission policy") };
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_ADMISSION", "admission body must be an object") };
    }
    const errors = [];
    for (const k of Object.keys(input)) {
      if (k !== "mode" && k !== "allowed_tenants") errors.push(`unsupported field "${k}"`);
    }
    const mode = typeof input.mode === "string" ? input.mode.trim() : "";
    if (!ADMISSION_MODES.includes(mode)) errors.push(`mode must be one of: ${ADMISSION_MODES.join(", ")}`);
    const allowed = [];
    if (mode === "open") {
      if (input.allowed_tenants !== undefined) {
        if (!Array.isArray(input.allowed_tenants) || input.allowed_tenants.length > 0) {
          errors.push("allowed_tenants must be omitted or [] when mode=open");
        }
      }
    } else if (mode === "allowlist") {
      if (!Array.isArray(input.allowed_tenants)) {
        errors.push("allowed_tenants must be a non-empty array when mode=allowlist");
      } else {
        for (const raw of input.allowed_tenants) {
          if (typeof raw !== "string" || !TENANT_RE.test(raw.trim())) {
            errors.push(`allowed_tenants entry "${String(raw).slice(0, 40)}" is not a valid tenant`);
            continue;
          }
          const value = raw.trim();
          if (!allowed.includes(value)) allowed.push(value);
        }
        if (allowed.length === 0) errors.push("allowed_tenants must contain at least one valid tenant when mode=allowlist");
        if (allowed.length > 100) errors.push("allowed_tenants supports at most 100 tenants");
      }
    }
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_ADMISSION", "admission policy rejected", { details: errors }) };
    }
    const t = now();
    const actorStr = String(actor || "service").slice(0, 200);
    store.runtimeAdmissionPolicySet({
      workload_id: workloadId, mode, allowed_tenants: allowed, updated_by: actorStr,
    }, t);
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "admission_updated", actor: actorStr,
      reason: mode === "allowlist" ? `allowlist: ${allowed.join(", ")}` : "open (all tenants allowed)", at: t,
    });
    const updated = store.runtimeWorkloadGet(workloadId);
    return { ok: true, status: 200, admission: admissionView(workloadId), workload: viewOf(updated, { events: true }) };
  }

  function setBudget(workloadId, input, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (!capabilityEnabled("admission_budgets")) {
      return { ok: false, status: 501, error: errorBody("CAPABILITY_NOT_AVAILABLE", "此部署不具备 admission_budgets 能力", { capability: "admission_budgets" }) };
    }
    if (row.status === "retired") {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_RETIRED", "a retired workload cannot set a spend budget") };
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_BUDGET", "budget body must be an object") };
    }
    const errors = [];
    for (const k of Object.keys(input)) {
      if (k !== "limit_usd" && k !== "period" && k !== "alert_percent") errors.push(`unsupported field "${k}"`);
    }
    const limitRaw = input.limit_usd;
    let limitUsd = null;
    if (typeof limitRaw !== "number" || !Number.isFinite(limitRaw)) {
      errors.push("limit_usd must be a finite number");
    } else {
      limitUsd = round6(limitRaw);
      if (!(limitUsd > 0) || limitUsd > BUDGET_MAX_LIMIT_USD) {
        errors.push(`limit_usd must be > 0 and <= ${BUDGET_MAX_LIMIT_USD}`);
      }
    }
    const period = typeof input.period === "string" ? input.period.trim() : "";
    if (!BUDGET_PERIODS.includes(period)) errors.push(`period must be one of: ${BUDGET_PERIODS.join(", ")}`);
    const existingBudget = store.runtimeWorkloadBudgetGet(workloadId);
    let alertPercent = existingBudget?.alert_percent ?? DEFAULT_ALERT_PERCENT;
    if (input.alert_percent !== undefined) {
      if (typeof input.alert_percent !== "number" || !Number.isFinite(input.alert_percent) || input.alert_percent < 1 || input.alert_percent > 100) {
        errors.push("alert_percent must be a number between 1 and 100");
      } else {
        alertPercent = round4(input.alert_percent);
      }
    }
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_BUDGET", "spend budget rejected", { details: errors }) };
    }
    if (!(row.unit_price_usd > 0)) {
      return {
        ok: false, status: 400,
        error: errorBody("INVALID_BUDGET", "spend budget requires a positive unit_price_usd on the workload", {
          details: ["declare unit_price_usd > 0 first"],
        }),
      };
    }
    if (limitUsd + BUDGET_EPSILON < row.unit_price_usd) {
      return {
        ok: false, status: 400,
        error: errorBody("INVALID_BUDGET", "limit_usd must cover at least one call at the current unit_price_usd", {
          details: [`limit_usd (${limitUsd}) must be >= unit_price_usd (${row.unit_price_usd})`],
          unit_price_usd: row.unit_price_usd,
        }),
      };
    }
    const t = now();
    const actorStr = String(actor || "service").slice(0, 200);
    store.runtimeWorkloadBudgetSet({
      workload_id: workloadId, limit_usd: limitUsd, period, alert_percent: alertPercent, updated_by: actorStr,
    }, t);
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: workloadId, action: "budget_set", actor: actorStr,
      reason: `${period} budget $${limitUsd} (alert >= ${alertPercent}%)`, at: t,
    });
    const updated = store.runtimeWorkloadGet(workloadId);
    return { ok: true, status: 200, budget: budgetView(updated, t), workload: viewOf(updated, { events: true }) };
  }

  function clearBudget(workloadId, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (!capabilityEnabled("admission_budgets")) {
      return { ok: false, status: 501, error: errorBody("CAPABILITY_NOT_AVAILABLE", "此部署不具备 admission_budgets 能力", { capability: "admission_budgets" }) };
    }
    const t = now();
    const actorStr = String(actor || "service").slice(0, 200);
    const removed = store.runtimeWorkloadBudgetClear(workloadId);
    if (removed) {
      store.runtimeWorkloadEventAdd({
        id: `evt_${ulid()}`, workload_id: workloadId, action: "budget_cleared", actor: actorStr,
        reason: "spend budget removed", at: t,
      });
    }
    const updated = store.runtimeWorkloadGet(workloadId);
    return { ok: true, status: 200, changed: removed, budget: budgetView(updated, t), workload: viewOf(updated, { events: true }) };
  }

  // ── Tenant spend budget + budget alerts (Runtime Plane v8) ─────────────────
  // A tenant budget caps the aggregate spend across every workload of the
  // tenant in the current UTC window, priced at each workload's CURRENT
  // unit_price_usd for accepted (non-rejected) calls. Unpriced workloads have
  // no cost and neither consume nor are blocked by a spend budget. Rejected
  // calls never count toward spend.
  function tenantSpendDetail(tenant, sinceMs, untilMs) {
    const rows = store.runtimeTenantAcceptedByWorkload(tenant, sinceMs, untilMs);
    let calls = 0;
    let spent = 0;
    const byWorkload = [];
    for (const r of rows) {
      const w = store.runtimeWorkloadGet(r.workload_id);
      const price = w && typeof w.unit_price_usd === "number" && Number.isFinite(w.unit_price_usd) && w.unit_price_usd > 0 ? w.unit_price_usd : null;
      const amount = price == null ? 0 : round6(r.calls * price);
      calls += r.calls;
      spent = round6(spent + amount);
      byWorkload.push({
        workload_id: r.workload_id,
        display_name: w?.display_name ?? r.workload_id,
        calls: r.calls,
        priced: price != null,
        unit_price_usd: price,
        spent_usd: price == null ? null : amount,
      });
    }
    byWorkload.sort((a, b) => (b.spent_usd ?? -1) - (a.spent_usd ?? -1) || a.workload_id.localeCompare(b.workload_id));
    return {
      calls_in_period: calls,
      spent_usd: spent,
      priced_workloads: byWorkload.filter((x) => x.priced).length,
      by_workload: byWorkload,
    };
  }

  function tenantBudgetView(tenant, t = now()) {
    const b = store.runtimeTenantBudgetGet(tenant);
    if (!b) {
      return {
        tenant,
        configured: false,
        period: null,
        limit_usd: null,
        alert_percent: null,
        calls_in_period: null,
        spent_usd: null,
        remaining_usd: null,
        period_start: null,
        period_end: null,
        resets_at: null,
        exceeded: false,
        alert: { level: "none", threshold_percent: null, percent_used: null },
        by_workload: [],
        updated_at: null,
        updated_by: "",
        source: "none",
      };
    }
    const w = periodWindow(b.period, t);
    const detail = tenantSpendDetail(tenant, w.start, w.end);
    // No remaining room for another priced call once spend reaches the limit.
    const exceeded = detail.spent_usd >= b.limit_usd - BUDGET_EPSILON;
    return {
      tenant,
      configured: true,
      period: b.period,
      limit_usd: b.limit_usd,
      alert_percent: b.alert_percent ?? DEFAULT_ALERT_PERCENT,
      calls_in_period: detail.calls_in_period,
      spent_usd: detail.spent_usd,
      remaining_usd: round6(Math.max(0, b.limit_usd - detail.spent_usd)),
      period_start: w.start,
      period_end: w.end,
      resets_at: w.end,
      exceeded,
      alert: budgetAlertView({
        configured: true, enforceable: true, spentUsd: detail.spent_usd, limitUsd: b.limit_usd,
        alertPercent: b.alert_percent, exceeded,
      }),
      by_workload: detail.by_workload,
      updated_at: b.updated_at,
      updated_by: b.updated_by ?? "",
      source: "configured",
    };
  }

  function tenantBudgetDenied(row, tenant, t) {
    if (!capabilityEnabled("admission_budgets")) return null;
    const priced = typeof row.unit_price_usd === "number" && Number.isFinite(row.unit_price_usd) && row.unit_price_usd > 0;
    if (!priced) return null;
    const b = store.runtimeTenantBudgetGet(tenant);
    if (!b) return null;
    const w = periodWindow(b.period, t);
    const detail = tenantSpendDetail(tenant, w.start, w.end);
    const projected = round6(detail.spent_usd + row.unit_price_usd);
    if (!(projected > b.limit_usd + BUDGET_EPSILON)) return null;
    const retryAfterSec = Math.max(1, Math.ceil((w.end - t) / 1000));
    return {
      ok: false, status: 429,
      headers: { "Retry-After": String(retryAfterSec) },
      error: errorBody("TENANT_BUDGET_EXCEEDED", `tenant spend budget exceeded for the current ${b.period} period`, {
        tenant,
        workload_id: row.id,
        period: b.period,
        limit_usd: b.limit_usd,
        spent_usd: detail.spent_usd,
        unit_price_usd: row.unit_price_usd,
        projected_usd: projected,
        calls_in_period: detail.calls_in_period,
        period_start: w.start,
        period_end: w.end,
        resets_at: w.end,
        retry_after_sec: retryAfterSec,
        alert_percent: b.alert_percent ?? DEFAULT_ALERT_PERCENT,
      }),
    };
  }

  function validateTenantBudgetInput(tenantRaw, input) {
    const errors = [];
    const tenant = typeof tenantRaw === "string" ? tenantRaw.trim() : "";
    if (!TENANT_RE.test(tenant)) errors.push("tenant must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$");
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_BUDGET", "tenant budget body must be an object", { details: ["body must be an object"] }) };
    }
    for (const k of Object.keys(input)) {
      if (k !== "limit_usd" && k !== "period" && k !== "alert_percent") errors.push(`unsupported field "${k}"`);
    }
    let limitUsd = null;
    if (typeof input.limit_usd !== "number" || !Number.isFinite(input.limit_usd)) {
      errors.push("limit_usd must be a finite number");
    } else {
      limitUsd = round6(input.limit_usd);
      if (!(limitUsd > 0) || limitUsd > BUDGET_MAX_LIMIT_USD) errors.push(`limit_usd must be > 0 and <= ${BUDGET_MAX_LIMIT_USD}`);
    }
    const period = typeof input.period === "string" ? input.period.trim() : "";
    if (!BUDGET_PERIODS.includes(period)) errors.push(`period must be one of: ${BUDGET_PERIODS.join(", ")}`);
    let alertPercent = null;
    if (input.alert_percent !== undefined) {
      if (typeof input.alert_percent !== "number" || !Number.isFinite(input.alert_percent) || input.alert_percent < 1 || input.alert_percent > 100) {
        errors.push("alert_percent must be a number between 1 and 100");
      } else {
        alertPercent = round4(input.alert_percent);
      }
    }
    if (errors.length) return { ok: false, status: 400, error: errorBody("INVALID_BUDGET", "tenant budget rejected", { details: errors }) };
    return { ok: true, value: { tenant, limit_usd: limitUsd, period, alert_percent: alertPercent } };
  }

  function setTenantBudget(tenantRaw, input, { actor = "service" } = {}) {
    if (!capabilityEnabled("admission_budgets")) {
      return { ok: false, status: 501, error: errorBody("CAPABILITY_NOT_AVAILABLE", "此部署不具备 admission_budgets 能力", { capability: "admission_budgets" }) };
    }
    const parsed = validateTenantBudgetInput(tenantRaw, input);
    if (!parsed.ok) return parsed;
    const { tenant, limit_usd: limitUsd, period } = parsed.value;
    const existing = store.runtimeTenantBudgetGet(tenant);
    const alertPercent = parsed.value.alert_percent ?? existing?.alert_percent ?? DEFAULT_ALERT_PERCENT;
    const t = now();
    const actorStr = String(actor || "service").slice(0, 200);
    store.runtimeTenantBudgetSet({
      tenant, limit_usd: limitUsd, period, alert_percent: alertPercent,
      updated_by: actorStr,
    }, t);
    store.runtimeTenantEventAdd({
      id: `tevt_${ulid()}`, tenant, action: "tenant_budget_set", actor: actorStr,
      reason: `limit_usd=${limitUsd}, period=${period}, alert_percent=${alertPercent}`, at: t,
    });
    return { ok: true, status: 200, tenant, budget: tenantBudgetView(tenant, t) };
  }

  function clearTenantBudget(tenantRaw, { actor = "service" } = {}) {
    if (!capabilityEnabled("admission_budgets")) {
      return { ok: false, status: 501, error: errorBody("CAPABILITY_NOT_AVAILABLE", "此部署不具备 admission_budgets 能力", { capability: "admission_budgets" }) };
    }
    const tenant = typeof tenantRaw === "string" ? tenantRaw.trim() : "";
    if (!TENANT_RE.test(tenant)) {
      return { ok: false, status: 400, error: errorBody("INVALID_BUDGET", "tenant budget rejected", { details: ["tenant must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$"] }) };
    }
    const t = now();
    const changed = store.runtimeTenantBudgetClear(tenant);
    if (changed) {
      store.runtimeTenantEventAdd({
        id: `tevt_${ulid()}`, tenant, action: "tenant_budget_clear", actor: String(actor || "service").slice(0, 200),
        reason: "cleared", at: t,
      });
    }
    return { ok: true, status: 200, changed, tenant, budget: tenantBudgetView(tenant, t) };
  }

  function listTenantBudgets() {
    const t = now();
    return {
      generated_at: t,
      budgets: store.runtimeTenantBudgetList().map((b) => tenantBudgetView(b.tenant, t)),
    };
  }

  // Alert read face: configured budgets whose spend crossed the warning
  // threshold (warning) or left no room for another priced call (exceeded).
  // Unconfigured budgets are never listed — absence stays honest.
  function budgetAlerts() {
    const t = now();
    const alerts = [];
    if (capabilityEnabled("admission_budgets")) {
      for (const row of store.runtimeWorkloadList()) {
        if (row.status === "retired") continue;
        const b = budgetView(row, t);
        if (!b.configured) continue;
        if (b.alert.level !== "warning" && b.alert.level !== "exceeded") continue;
        alerts.push({
          scope: "workload", id: row.id, display_name: row.display_name, tenant: row.tenant,
          level: b.alert.level, period: b.period, limit_usd: b.limit_usd, spent_usd: b.spent_usd,
          remaining_usd: b.remaining_usd, percent_used: b.alert.percent_used,
          threshold_percent: b.alert.threshold_percent, resets_at: b.resets_at, updated_at: b.updated_at,
        });
      }
      for (const b of store.runtimeTenantBudgetList()) {
        const v = tenantBudgetView(b.tenant, t);
        if (v.alert.level !== "warning" && v.alert.level !== "exceeded") continue;
        alerts.push({
          scope: "tenant", id: b.tenant, display_name: b.tenant, tenant: b.tenant,
          level: v.alert.level, period: v.period, limit_usd: v.limit_usd, spent_usd: v.spent_usd,
          remaining_usd: v.remaining_usd, percent_used: v.alert.percent_used,
          threshold_percent: v.alert.threshold_percent, resets_at: v.resets_at, updated_at: v.updated_at,
        });
      }
    }
    alerts.sort((a, b) => {
      const rank = (l) => (l === "exceeded" ? 0 : 1);
      return rank(a.level) - rank(b.level) || (b.percent_used ?? -1) - (a.percent_used ?? -1) || a.scope.localeCompare(b.scope) || a.id.localeCompare(b.id);
    });
    const summary = { total: alerts.length, warning: 0, exceeded: 0 };
    for (const a of alerts) summary[a.level] = (summary[a.level] ?? 0) + 1;
    return { generated_at: t, alerts, summary };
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
    if (row.status === "retired") return { ok: false, status: 410, error: retirementErrorFor(row) };
    if (row.status === "paused") return { ok: false, status: 503, error: errorBody("WORKLOAD_PAUSED", "workload is paused") };

    // v15: an active planned maintenance window short-circuits all admissions
    // (no lease, no invocation, no charge) with 503 + Retry-After.
    {
      const tm = now();
      const maint = store.runtimeWorkloadMaintenanceActive(workloadId, tm);
      if (maint) {
        const retryAfterSecs = Math.max(1, Math.ceil((Number(maint.ends_at) - tm) / 1000));
        return {
          ok: false, status: 503,
          headers: { "Retry-After": String(retryAfterSecs) },
          error: errorBody("WORKLOAD_MAINTENANCE", "workload is in a maintenance window", {
            workload_id: workloadId,
            maintenance_id: maint.id,
            starts_at: Number(maint.starts_at),
            ends_at: Number(maint.ends_at),
            retry_after_secs: retryAfterSecs,
            reason: maint.reason ?? "",
          }),
        };
      }
    }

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

    // v7: admission allowlist first (who may call), then spend budget (how
    // much may be spent this period), then tenant quota/rate. Rejecting here
    // means no lease and no invocation is created; the entry path records the
    // refusal as a rejected trace entry.
    const deniedByAdmission = admissionDenied(row, tenant);
    if (deniedByAdmission) return deniedByAdmission;
    const deniedByBudget = budgetDenied(row, t);
    if (deniedByBudget) return deniedByBudget;
    const deniedByTenantBudget = tenantBudgetDenied(row, tenant, t);
    if (deniedByTenantBudget) return deniedByTenantBudget;

    // v14: per-workload capacity ceilings protect each workload independently
    // of tenant quotas; checked before tenant quota so the more specific
    // refusal is reported first.
    const wlLimits = workloadLimitsView(row);
    if (wlLimits.max_concurrent_leases != null) {
      const activeWl = store.runtimeLeaseCountActiveByWorkload(workloadId, t);
      if (activeWl >= wlLimits.max_concurrent_leases) {
        return {
          ok: false, status: 429,
          headers: { "Retry-After": "1" },
          error: errorBody("WORKLOAD_QUOTA_EXCEEDED", "workload concurrency limit exceeded", {
            workload_id: workloadId, active: activeWl, limit: wlLimits.max_concurrent_leases, retry_after_ms: 1000,
          }),
        };
      }
    }
    if (wlLimits.max_calls_per_minute != null) {
      const wlRpm = store.runtimeLeaseCountRecentByWorkload(workloadId, t - 60_000);
      if (wlRpm >= wlLimits.max_calls_per_minute) {
        return {
          ok: false, status: 429,
          headers: { "Retry-After": "1" },
          error: errorBody("WORKLOAD_RATE_LIMITED", "workload per-minute call limit exceeded", {
            workload_id: workloadId, used_last_minute: wlRpm, limit: wlLimits.max_calls_per_minute, retry_after_ms: 1000,
          }),
        };
      }
    }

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

  // Runtime plane v17: administrative reclaim of an active lease. Frees the
  // concurrency slot immediately (without waiting for TTL), records who/why on
  // a workload audit event and leaves already-accrued charges untouched.
  function reclaimLease(leaseId, input = {}, { actor = "service" } = {}) {
    if (input == null) input = {};
    if (typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_LEASE_RECLAIM", "reclaim body must be an object", { details: ["body must be an object"] }) };
    }
    const errors = [];
    for (const k of Object.keys(input)) if (k !== "reason") errors.push(`unsupported field "${k}"`);
    let note = "";
    if (input.reason !== undefined && input.reason !== null) {
      if (typeof input.reason !== "string") {
        errors.push("reason must be a single-line string (<=200 chars)");
      } else {
        const trimmed = input.reason.trim();
        if (/[\r\n]/.test(trimmed)) errors.push("reason must be a single-line string");
        else if (trimmed.length > 200) errors.push("reason must be <=200 chars");
        else note = trimmed;
      }
    }
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_LEASE_RECLAIM", "invalid lease reclaim request", { details: errors }) };
    }
    const t = now();
    store.runtimeLeaseSweepExpired(t);
    const row = store.runtimeLeaseGet(leaseId);
    if (!row) return { ok: false, status: 404, error: errorBody("LEASE_NOT_FOUND", `unknown lease: ${leaseId}`) };
    if (row.status !== "active") {
      return { ok: false, status: 409, error: errorBody("LEASE_NOT_ACTIVE", `lease is ${row.status}`, { lease: row }) };
    }
    const updated = store.runtimeLeaseReclaim(leaseId, t);
    const workload = store.runtimeWorkloadGet(row.workload_id);
    if (workload) {
      store.runtimeWorkloadEventAdd({
        id: `evt_${ulid()}`, workload_id: row.workload_id, action: "lease_reclaimed",
        actor: String(actor || "service").slice(0, 200),
        reason: `reclaimed lease ${row.lease_id} (holder ${row.holder || "-"}, tenant ${row.tenant || "-"})${note ? ` — ${note}` : ""}`,
        at: t,
      });
    }
    return {
      ok: true, status: 200,
      lease: updated,
      workload: workload ? viewOf(workload, { events: true }) : null,
    };
  }

  // Runtime plane v18: reclaim every active lease of one workload in a single
  // operator action. Each reclaimed lease gets its own lease_reclaimed audit
  // event (tagged [bulk]) and its concurrency/quota is released immediately.
  function bulkReclaimLeases(workloadId, input = {}, { actor = "service" } = {}) {
    const workloadRow = store.runtimeWorkloadGet(workloadId);
    if (!workloadRow) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (input == null) input = {};
    if (typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_LEASE_RECLAIM", "bulk reclaim body must be an object", { details: ["body must be an object"] }) };
    }
    const errors = [];
    for (const k of Object.keys(input)) if (k !== "reason") errors.push(`unsupported field "${k}"`);
    let note = "";
    if (input.reason !== undefined && input.reason !== null) {
      if (typeof input.reason !== "string") {
        errors.push("reason must be a single-line string (<=200 chars)");
      } else {
        const trimmed = input.reason.trim();
        if (/[\r\n]/.test(trimmed)) errors.push("reason must be a single-line string");
        else if (trimmed.length > 200) errors.push("reason must be <=200 chars");
        else note = trimmed;
      }
    }
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_LEASE_RECLAIM", "invalid bulk lease reclaim request", { details: errors }) };
    }
    const t = now();
    store.runtimeLeaseSweepExpired(t);
    const active = store.runtimeLeaseActiveByWorkload(workloadId);
    const leases = [];
    for (const row of active) {
      const updated = store.runtimeLeaseReclaim(row.lease_id, t);
      if (!updated || updated.status !== "reclaimed") continue;
      leases.push(updated);
      store.runtimeWorkloadEventAdd({
        id: `evt_${ulid()}`, workload_id: workloadId, action: "lease_reclaimed",
        actor: String(actor || "service").slice(0, 200),
        reason: `reclaimed lease ${row.lease_id} (holder ${row.holder || "-"}, tenant ${row.tenant || "-"})${note ? ` — ${note}` : ""} [bulk]`,
        at: t,
      });
    }
    const fresh = store.runtimeWorkloadGet(workloadId);
    return {
      ok: true, status: 200,
      changed: leases.length > 0,
      workload_id: workloadId,
      reclaimed_count: leases.length,
      lease_ids: leases.map((l) => l.lease_id),
      leases,
      workload: fresh ? viewOf(fresh, { events: true }) : null,
    };
  }

  // Runtime plane v19: administrative extension of an active lease. New
  // expires_at = max(current, now + ttl_ms) so it never shortens a lease;
  // unchanged requests are no-ops without audit, changes write lease_extended.
  function extendLease(leaseId, input = {}, { actor = "service" } = {}) {
    if (input == null) input = {};
    if (typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, status: 400, error: errorBody("INVALID_LEASE_EXTEND", "extend body must be an object", { details: ["body must be an object"] }) };
    }
    const errors = [];
    for (const k of Object.keys(input)) if (!["ttl_ms", "reason"].includes(k)) errors.push(`unsupported field "${k}"`);
    let ttl = null;
    if (input.ttl_ms === undefined || input.ttl_ms === null || input.ttl_ms === "") {
      errors.push(`ttl_ms is required and must be an integer ${ttlMin}..${ttlMax}`);
    } else {
      const raw = input.ttl_ms;
      const n = typeof raw === "boolean" ? NaN : Number(raw);
      if (!Number.isInteger(n) || n < ttlMin || n > ttlMax) errors.push(`ttl_ms must be an integer ${ttlMin}..${ttlMax}`);
      else ttl = n;
    }
    let note = "";
    if (input.reason !== undefined && input.reason !== null) {
      if (typeof input.reason !== "string") {
        errors.push("reason must be a single-line string (<=200 chars)");
      } else {
        const trimmed = input.reason.trim();
        if (/[\r\n]/.test(trimmed)) errors.push("reason must be a single-line string");
        else if (trimmed.length > 200) errors.push("reason must be <=200 chars");
        else note = trimmed;
      }
    }
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_LEASE_EXTEND", "invalid lease extend request", { details: errors }) };
    }
    const t = now();
    store.runtimeLeaseSweepExpired(t);
    const row = store.runtimeLeaseGet(leaseId);
    if (!row) return { ok: false, status: 404, error: errorBody("LEASE_NOT_FOUND", `unknown lease: ${leaseId}`) };
    if (row.status !== "active") {
      return { ok: false, status: 409, error: errorBody("LEASE_NOT_ACTIVE", `lease is ${row.status}`, { lease: row }) };
    }
    const previousExpiresAt = Number(row.expires_at);
    const target = Math.max(previousExpiresAt, t + ttl);
    if (target <= previousExpiresAt) {
      return { ok: true, status: 200, changed: false, lease: row, previous_expires_at: previousExpiresAt };
    }
    const updated = store.runtimeLeaseExtend(leaseId, target);
    const workload = store.runtimeWorkloadGet(row.workload_id);
    if (workload) {
      store.runtimeWorkloadEventAdd({
        id: `evt_${ulid()}`, workload_id: row.workload_id, action: "lease_extended",
        actor: String(actor || "service").slice(0, 200),
        reason: `extended lease ${row.lease_id} (holder ${row.holder || "-"}, tenant ${row.tenant || "-"}) expires ${new Date(previousExpiresAt).toISOString()} -> ${new Date(target).toISOString()}${note ? ` — ${note}` : ""}`,
        at: t,
      });
    }
    return { ok: true, status: 200, changed: true, lease: updated, previous_expires_at: previousExpiresAt };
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

  // Runtime plane v20: stale-heartbeat detector. An active lease whose holder
  // has stopped heartbeating (heartbeat_at older than threshold_secs) although
  // the lease itself has not expired yet is suspicious (zombie holder or an
  // admin-extended lease). Read-only: never mutates or reclaims; operators can
  // then reclaim/extend explicitly via existing endpoints.
  function listStaleLeases(query = {}) {
    let thresholdSecs = LEASE_STALE_DEFAULT_SECS;
    const raw = query?.threshold_secs;
    if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
      const v = String(raw).trim();
      if (!/^\d+$/.test(v) || Number(v) < LEASE_STALE_MIN_SECS || Number(v) > LEASE_STALE_MAX_SECS) {
        return { ok: false, status: 400, error: errorBody("INVALID_QUERY", `threshold_secs must be an integer ${LEASE_STALE_MIN_SECS}..${LEASE_STALE_MAX_SECS}`) };
      }
      thresholdSecs = Number(v);
    }
    const workloadId = query?.workload_id != null && String(query.workload_id).trim() !== ""
      ? String(query.workload_id).trim() : null;
    const t = now();
    store.runtimeLeaseSweepExpired(t);
    const active = store.runtimeLeaseList({ status: "active", workloadId, limit: 1000 });
    const cutoff = thresholdSecs * 1000;
    const stale = [];
    for (const l of active) {
      const hb = l.heartbeat_at == null ? l.created_at : Number(l.heartbeat_at);
      const age = Math.max(0, t - Number(hb));
      if (age <= cutoff) continue;
      stale.push({
        ...l,
        heartbeat_age_ms: age,
        expires_in_ms: Math.max(0, Number(l.expires_at) - t),
        stale: true,
      });
    }
    stale.sort((a, b) => Number(a.heartbeat_at) - Number(b.heartbeat_at) || String(a.lease_id).localeCompare(String(b.lease_id)));
    return {
      ok: true, status: 200,
      body: {
        generated_at: t,
        contract: RUNTIME_CONTRACT,
        threshold_secs: thresholdSecs,
        filters: { workload_id: workloadId },
        summary: { active_total: active.length, stale: stale.length, threshold_secs: thresholdSecs },
        leases: stale,
      },
    };
  }

  // Invocation trace: every entry call recorded with who / when / status /
  // latency / priced cost. Unknown pricing stays null (never $0, never guessed).
  // Runtime plane v9: one audit read across every workload's lifecycle events
  // (declare/update/pause/resume/retire/version/key/listing/admission/budget).
  // Filters are explicit; a malformed filter is a 400 INVALID_QUERY.
  function listAuditEvents(query = {}) {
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
    const workloadId = query.workload_id ? String(query.workload_id).trim() : null;
    const action = query.action ? String(query.action).trim() : null;
    const { total, events } = store.runtimeWorkloadEventsAll({ limit, workloadId, action, since, until });
    return {
      ok: true,
      status: 200,
      body: {
        contract: RUNTIME_CONTRACT,
        generated_at: now(),
        filters: { workload_id: workloadId, action, since, until, limit },
        total,
        shown: events.length,
        events,
      },
    };
  }

  // Runtime plane v17: CSV export of the global workload audit read face.
  // Reuses the exact filters of listAuditEvents with a larger row ceiling;
  // cells are RFC 4180 quoted and guarded against spreadsheet formula injection.
  function exportAuditEvents(query = {}) {
    const since = parseTimeMs(query.since);
    const until = parseTimeMs(query.until);
    if (Number.isNaN(since) || Number.isNaN(until)) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUERY", "since/until must be epoch milliseconds or an ISO-8601 timestamp") };
    }
    if (since != null && until != null && since > until) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUERY", "since must be <= until") };
    }
    const limitRaw = Number(query.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 5000) : 1000;
    const workloadId = query.workload_id ? String(query.workload_id).trim() : null;
    const action = query.action ? String(query.action).trim() : null;
    const { total, events } = store.runtimeWorkloadEventsAll({ limit, workloadId, action, since, until });
    const csvCell = csvCellText;
    const header = ["id", "at", "workload_id", "action", "actor", "reason"];
    const lines = [header.join(",")];
    for (const ev of events) {
      lines.push([
        ev.id,
        ev.at == null ? "" : new Date(Number(ev.at)).toISOString(),
        ev.workload_id,
        ev.action,
        ev.actor,
        ev.reason,
      ].map(csvCell).join(","));
    }
    const t = now();
    return {
      ok: true, status: 200,
      csv: `\ufeff${lines.join("\r\n")}\r\n`,
      filename: `wanxing-audit-${t}.csv`,
      total,
      shown: events.length,
      limit,
      filters: { workload_id: workloadId, action, since, until, limit },
    };
  }

  // Runtime plane v10: tenant-level config audit (quota set/reset + tenant
  // budget set/clear). Same filter/validation discipline as the workload audit.
  function listTenantAuditEvents(query = {}) {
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
    const tenant = query.tenant ? String(query.tenant).trim() : null;
    const action = query.action ? String(query.action).trim() : null;
    const { total, events } = store.runtimeTenantEvents({ limit, tenant, action, since, until });
    return {
      ok: true,
      status: 200,
      body: {
        contract: RUNTIME_CONTRACT,
        generated_at: now(),
        filters: { tenant, action, since, until, limit },
        total,
        shown: events.length,
        events,
      },
    };
  }

  // Runtime plane v22: CSV export of the tenant-level config audit read face.
  // Same filters/validation as listTenantAuditEvents with a larger ceiling;
  // reuses the audit export CSV safety rules (BOM, RFC 4180, formula guard).
  function exportTenantAuditEvents(query = {}) {
    const since = parseTimeMs(query.since);
    const until = parseTimeMs(query.until);
    if (Number.isNaN(since) || Number.isNaN(until)) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUERY", "since/until must be epoch milliseconds or an ISO-8601 timestamp") };
    }
    if (since != null && until != null && since > until) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUERY", "since must be <= until") };
    }
    const limitRaw = Number(query.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.min(Math.floor(limitRaw), TENANT_AUDIT_EXPORT_LIMIT_MAX)
      : TENANT_AUDIT_EXPORT_LIMIT_DEFAULT;
    const tenant = query.tenant ? String(query.tenant).trim() : null;
    const action = query.action ? String(query.action).trim() : null;
    const { total, events } = store.runtimeTenantEvents({ limit, tenant, action, since, until });
    const header = ["id", "at", "tenant", "action", "actor", "reason"];
    const lines = [header.join(",")];
    for (const ev of events) {
      lines.push([
        ev.id,
        ev.at == null ? "" : new Date(Number(ev.at)).toISOString(),
        ev.tenant,
        ev.action,
        ev.actor,
        ev.reason,
      ].map(csvCellText).join(","));
    }
    const t = now();
    return {
      ok: true, status: 200,
      csv: `\ufeff${lines.join("\r\n")}\r\n`,
      filename: `wanxing-tenant-audit-${t}.csv`,
      total,
      shown: events.length,
      limit,
      filters: { tenant, action, since, until, limit },
    };
  }

  // Runtime plane v22: read-only tenant operating overview. Composes the
  // existing effective quota, tenant budget view, workload status/health
  // counts, active tenant lease count and a trailing-window call summary.
  function tenantOverview(tenantRaw, query = {}) {
    const tenant = typeof tenantRaw === "string" ? tenantRaw.trim() : "";
    if (!TENANT_RE.test(tenant)) {
      return {
        ok: false, status: 400,
        error: errorBody("INVALID_QUERY", "tenant must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$"),
      };
    }
    let hours = TENANT_OVERVIEW_DEFAULT_HOURS;
    if (query.window_hours !== undefined && query.window_hours !== null && String(query.window_hours).trim() !== "") {
      const raw = String(query.window_hours).trim();
      if (!/^\d+$/.test(raw)) {
        return { ok: false, status: 400, error: errorBody("INVALID_QUERY", `window_hours must be an integer ${TENANT_OVERVIEW_MIN_HOURS}..${TENANT_OVERVIEW_MAX_HOURS}`) };
      }
      hours = Number(raw);
      if (hours < TENANT_OVERVIEW_MIN_HOURS || hours > TENANT_OVERVIEW_MAX_HOURS) {
        return { ok: false, status: 400, error: errorBody("INVALID_QUERY", `window_hours must be an integer ${TENANT_OVERVIEW_MIN_HOURS}..${TENANT_OVERVIEW_MAX_HOURS}`) };
      }
    }
    const t = now();
    store.runtimeLeaseSweepExpired(t);
    const since = t - hours * 3600 * 1000;
    const until = t;
    const rows = store.runtimeWorkloadList().filter((w) => w.tenant === tenant);
    const workloads = { total: rows.length, online: 0, paused: 0, retired: 0 };
    const health = Object.fromEntries(TENANT_OVERVIEW_HEALTH_KEYS.map((k) => [k, 0]));
    for (const w of rows) {
      if (workloads[w.status] !== undefined) workloads[w.status] += 1;
      if (w.status === "retired") continue;
      const hs = TENANT_OVERVIEW_HEALTH_KEYS.includes(w.health_status) ? w.health_status : "no_data";
      health[hs] += 1;
    }
    const summary = store.runtimeTenantInvocationSummary(tenant, since, until);
    const finished = summary.ok + summary.failed;
    const calls = {
      total: summary.total,
      accepted: summary.total - summary.rejected,
      ok: summary.ok,
      failed: summary.failed,
      pending: summary.pending,
      rejected: summary.rejected,
      availability: finished > 0 ? round4(summary.ok / finished) : null,
    };
    const known = rows.length > 0
      || store.runtimeTenantBudgetGet(tenant) != null
      || store.runtimeTenantQuotaGet(tenant) != null;
    return {
      ok: true, status: 200,
      body: {
        contract: RUNTIME_CONTRACT,
        generated_at: t,
        tenant,
        known,
        window_hours: hours,
        window: { since, until },
        quota: effectiveQuota(tenant),
        budget: tenantBudgetView(tenant, t),
        workloads,
        health,
        leases: { active: store.runtimeLeaseCountActive(tenant, t) },
        calls,
      },
    };
  }

  // Runtime plane v19: caller/key_id are exact-match trace filters (caller
  // max 200 chars, key_id max 100 chars); malformed values are 400 INVALID_QUERY.
  function parseCallerKeyQuery(query = {}) {
    const rawCaller = query.caller;
    const rawKey = query.key_id;
    const caller = rawCaller !== undefined && rawCaller !== null && String(rawCaller).trim() !== "" ? String(rawCaller).trim() : null;
    const keyId = rawKey !== undefined && rawKey !== null && String(rawKey).trim() !== "" ? String(rawKey).trim() : null;
    if (caller && caller.length > 200) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUERY", "caller must be <=200 chars") };
    }
    if (keyId && keyId.length > 100) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUERY", "key_id must be <=100 chars") };
    }
    return { ok: true, caller, keyId };
  }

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
    const ck = parseCallerKeyQuery(query);
    if (!ck.ok) return ck;
    const limitRaw = Number(query.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 500) : 50;
    const priced = row.unit_price_usd != null;
    const invocations = store.runtimeInvocationList(workloadId, { limit, outcome, tenant, caller: ck.caller, key_id: ck.keyId, since, until }).map((inv) => ({
      ...inv,
      cost: {
        currency: "USD",
        usd: priced && inv.outcome !== "pending" && inv.outcome !== "rejected" ? round6(row.unit_price_usd) : null,
        unit_price_usd: row.unit_price_usd,
        priced,
        basis: "calls",
      },
    }));
    const counts = store.runtimeInvocationSummary(workloadId, { outcome, tenant, caller: ck.caller, key_id: ck.keyId, since, until });
    const summary = { shown: invocations.length, limit, ...counts };
    const totals = store.runtimeInvocationTotals().get(row.id) || {
      calls_total: 0, calls_ok: 0, calls_failed: 0, calls_pending: 0, calls_rejected: 0, last_call_at: null,
    };
    const filtered = Boolean(outcome || tenant || ck.caller || ck.keyId || since != null || until != null);
    const accepted = counts.ok + counts.failed + counts.pending;
    const usageCostUsd = priced && totals.calls_total > 0 ? round6(totals.calls_total * row.unit_price_usd) : null;
    const traceCostUsd = priced && accepted > 0 ? round6(accepted * row.unit_price_usd) : null;
    return {
      ok: true, status: 200,
      body: {
        generated_at: now(),
        contract: RUNTIME_CONTRACT,
        workload_id: row.id,
        filters: { outcome, tenant, caller: ck.caller, key_id: ck.keyId, since, until },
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

  // Runtime plane v18: CSV export of one workload's invocation trace. Reuses
  // the exact outcome/tenant/since/until filters of listInvocations with a
  // larger ceiling (default 1000, max 5000) and the same CSV safety rules as
  // the audit export (BOM, RFC 4180 quoting, formula-injection guard).
  function exportInvocationsCsv(workloadId, query = {}) {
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
    const ck = parseCallerKeyQuery(query);
    if (!ck.ok) return ck;
    const limitRaw = Number(query.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 5000) : 1000;
    const priced = row.unit_price_usd != null && Number.isFinite(Number(row.unit_price_usd));
    const invocations = store.runtimeInvocationList(workloadId, { limit, outcome, tenant, caller: ck.caller, key_id: ck.keyId, since, until, maxLimit: 5000 });
    const counts = store.runtimeInvocationSummary(workloadId, { outcome, tenant, caller: ck.caller, key_id: ck.keyId, since, until });
    const header = [
      "id", "started_at", "ended_at", "outcome", "http_status", "error_code",
      "tenant", "caller", "caller_kind", "key_id", "version", "holder",
      "method", "path", "duration_ms", "cost_usd", "dispute_status",
    ];
    const iso = (ms) => (ms == null ? "" : new Date(Number(ms)).toISOString());
    const lines = [header.join(",")];
    for (const inv of invocations) {
      const cost = priced && inv.outcome !== "pending" && inv.outcome !== "rejected" ? round6(row.unit_price_usd) : "";
      lines.push([
        inv.id, iso(inv.started_at), iso(inv.ended_at), inv.outcome, inv.http_status, inv.error_code,
        inv.tenant, inv.caller, inv.caller_kind, inv.key_id, inv.version, inv.holder,
        inv.method, inv.path, inv.duration_ms, cost, inv.dispute?.status ?? "none",
      ].map(csvCellText).join(","));
    }
    const t = now();
    return {
      ok: true, status: 200,
      csv: `\ufeff${lines.join("\r\n")}\r\n`,
      filename: `wanxing-invocations-${row.id}-${t}.csv`,
      total: counts.total,
      shown: invocations.length,
      limit,
      filters: { outcome, tenant, caller: ck.caller, key_id: ck.keyId, since, until, limit },
    };
  }

  // Runtime plane v19: per-caller and per-error aggregation of a workload's
  // invocation trace over an explicit window (1..168 hours, default 24).
  function invocationStats(workloadId, query = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    let hours = 24;
    if (query.window_hours !== undefined && query.window_hours !== "") {
      const raw = String(query.window_hours).trim();
      if (!/^\d+$/.test(raw)) {
        return { ok: false, status: 400, error: errorBody("INVALID_QUERY", "window_hours must be an integer 1..168") };
      }
      hours = Number(raw);
      if (hours < 1 || hours > 168) {
        return { ok: false, status: 400, error: errorBody("INVALID_QUERY", "window_hours must be an integer 1..168") };
      }
    }
    const tenant = query.tenant !== undefined && query.tenant !== null && String(query.tenant).trim() !== "" ? String(query.tenant).trim() : null;
    if (tenant && tenant.length > 100) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUERY", "tenant must be <=100 chars") };
    }
    const t = now();
    const since = t - hours * 3600 * 1000;
    const until = t;
    const summary = store.runtimeInvocationSummary(workloadId, { tenant, since, until });
    const callers = store.runtimeInvocationCallerStats(workloadId, { tenant, since, until });
    const errors = store.runtimeInvocationErrorStats(workloadId, { tenant, since, until });
    return {
      ok: true, status: 200,
      body: {
        generated_at: t,
        contract: RUNTIME_CONTRACT,
        workload_id: row.id,
        window_hours: hours,
        window: { since, until },
        filters: { tenant },
        summary,
        by_caller_total: callers.length,
        by_caller: callers.slice(0, 20),
        by_error_total: errors.length,
        by_error: errors.slice(0, 20),
      },
    };
  }

  // SLA readout endpoint: explicit statistical window (1..168 hours). Same
  // shape as workload.sla_window; no finished calls -> availability/latency null.
  function slaFor(workloadId, query = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    let hours = 24;
    if (query.window_hours !== undefined && query.window_hours !== "") {
      const raw = String(query.window_hours).trim();
      if (!/^\d+$/.test(raw)) {
        return { ok: false, status: 400, error: errorBody("INVALID_QUERY", "window_hours must be an integer 1..168") };
      }
      hours = Number(raw);
      if (hours < 1 || hours > 168) {
        return { ok: false, status: 400, error: errorBody("INVALID_QUERY", "window_hours must be an integer 1..168") };
      }
    }
    const t = now();
    return {
      ok: true, status: 200,
      body: {
        generated_at: t,
        contract: RUNTIME_CONTRACT,
        workload_id: row.id,
        sla_window: slaWindowOf(row, t, hours),
      },
    };
  }

  // ── Settlement records + billing disputes (v5) ────────────────────────────
  function settlementView(row) {
    const amount = round6(row.amount_usd);
    const disputedCount = Math.max(0, Number(row.disputed_count) || 0);
    const disputedUsd = round6(Number(row.disputed_usd) || 0);
    return {
      id: row.id,
      workload_id: row.workload_id,
      tenant: row.tenant,
      period_start: Number(row.period_start),
      period_end: Number(row.period_end),
      calls_count: Number(row.calls_count),
      amount_usd: amount,
      disputed_count: disputedCount,
      disputed_usd: disputedUsd,
      payable_usd: round6(amount - disputedUsd),
      status: disputedCount > 0 ? "frozen" : "settled",
      frozen: disputedCount > 0,
      created_at: Number(row.created_at),
      created_by: row.created_by ?? "",
      note: row.note ?? null,
    };
  }

  function listSettlements(workloadId, query = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    const limitRaw = Number(query.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 200) : 50;
    const settlements = store.runtimeSettlementList(workloadId, limit).map(settlementView);
    return { ok: true, status: 200, body: { workload_id: row.id, settlements } };
  }

  function getSettlement(workloadId, settlementId) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    const stl = store.runtimeSettlementGet(workloadId, settlementId);
    if (!stl) return { ok: false, status: 404, error: errorBody("SETTLEMENT_NOT_FOUND", `unknown settlement: ${settlementId}`) };
    const settlement = settlementView(stl);
    const invocations = store.runtimeSettlementItems(workloadId, settlementId).map((it) => ({
      ...it,
      cost_usd: round6(it.cost_usd),
    }));
    const itemsTotal = round6(invocations.reduce((sum, it) => sum + (it.cost_usd || 0), 0));
    return {
      ok: true, status: 200,
      body: {
        workload_id: row.id,
        settlement,
        invocations,
        reconciliation: {
          item_count: invocations.length,
          calls_count: settlement.calls_count,
          items_total_usd: itemsTotal,
          amount_usd: settlement.amount_usd,
          matches_amount: itemsTotal === settlement.amount_usd && invocations.length === settlement.calls_count,
        },
      },
    };
  }

  // Create a settlement statement: snapshot every billable invocation in the
  // period and its call-priced cost. The line items are immutable, so the
  // settlement amount always equals the sum of its original invocations.
  // Runtime plane v22: CSV export of a settlement's immutable snapshot line
  // items. Reuses the settlement detail join (invocations + lease holder) and
  // the audit/invocation CSV safety rules (BOM, RFC 4180, formula guard).
  function exportSettlementCsv(workloadId, settlementId, query = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    const stl = store.runtimeSettlementGet(workloadId, settlementId);
    if (!stl) return { ok: false, status: 404, error: errorBody("SETTLEMENT_NOT_FOUND", `unknown settlement: ${settlementId}`) };
    const limitRaw = Number(query.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.min(Math.floor(limitRaw), SETTLEMENT_EXPORT_LIMIT_MAX)
      : SETTLEMENT_EXPORT_LIMIT_DEFAULT;
    const items = store.runtimeSettlementItems(workloadId, settlementId);
    const slice = items.slice(0, limit);
    const header = [
      "settlement_id", "invocation_id", "workload_id", "tenant", "started_at", "ended_at",
      "outcome", "http_status", "error_code", "caller", "caller_kind", "key_id", "version",
      "holder", "method", "path", "duration_ms", "cost_usd", "dispute_status",
    ];
    const iso = (ms) => (ms == null ? "" : new Date(Number(ms)).toISOString());
    const lines = [header.join(",")];
    for (const inv of slice) {
      lines.push([
        settlementId, inv.id, inv.workload_id, inv.tenant, iso(inv.started_at), iso(inv.ended_at),
        inv.outcome, inv.http_status, inv.error_code, inv.caller, inv.caller_kind, inv.key_id, inv.version,
        inv.holder, inv.method, inv.path, inv.duration_ms, round6(inv.cost_usd), inv.dispute?.status ?? "none",
      ].map(csvCellText).join(","));
    }
    const t = now();
    return {
      ok: true, status: 200,
      csv: `\ufeff${lines.join("\r\n")}\r\n`,
      filename: `wanxing-settlement-${settlementId}-${t}.csv`,
      total: items.length,
      shown: slice.length,
      limit,
      settlement: settlementView(stl),
      filters: { limit },
    };
  }

  function createSettlement(workloadId, input, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (row.unit_price_usd == null || !Number.isFinite(Number(row.unit_price_usd))) {
      return { ok: false, status: 409, error: errorBody("WORKLOAD_NOT_PRICED", "workload has no unit_price_usd; cannot create a USD settlement") };
    }
    if (input !== undefined && input !== null && (typeof input !== "object" || Array.isArray(input))) {
      return { ok: false, status: 400, error: errorBody("INVALID_SETTLEMENT", "settlement body must be an object") };
    }
    const body = input ?? {};
    const errors = [];
    for (const k of Object.keys(body)) {
      if (k !== "since" && k !== "until" && k !== "note") errors.push(`unsupported field "${k}"`);
    }
    let note = null;
    if (body.note !== undefined && body.note !== null) {
      if (typeof body.note !== "string") errors.push("note must be a string");
      else note = body.note.trim().slice(0, 500) || null;
    }
    const sinceRaw = parseTimeMs(body.since);
    const untilRaw = parseTimeMs(body.until);
    if (Number.isNaN(sinceRaw) || Number.isNaN(untilRaw)) errors.push("since/until must be epoch milliseconds or an ISO-8601 timestamp");
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_SETTLEMENT", "settlement request rejected", { details: errors }) };
    }
    const t = now();
    const end = untilRaw ?? t;
    const start = sinceRaw ?? (end - SLA_WINDOW_MS);
    if (start > end) return { ok: false, status: 400, error: errorBody("INVALID_QUERY", "since must be <= until") };
    const billable = store.runtimeInvocationBillableInRange(workloadId, start, end);
    if (billable.length === 0) {
      return { ok: false, status: 400, error: errorBody("NO_BILLABLE_CALLS", "no billable (ok/failed) invocations in the settlement period") };
    }
    const itemCost = round6(row.unit_price_usd);
    const items = billable.map((b) => ({ invocation_id: b.id, cost_usd: itemCost }));
    const amount = round6(items.reduce((sum, it) => sum + it.cost_usd, 0));
    const settlement = {
      id: `stl_${ulid()}`,
      workload_id: row.id,
      tenant: row.tenant,
      period_start: start,
      period_end: end,
      calls_count: items.length,
      amount_usd: amount,
      created_at: t,
      created_by: String(actor || "service").slice(0, 200),
      note,
    };
    store.runtimeSettlementAdd(settlement, items);
    store.runtimeWorkloadEventAdd({
      id: `evt_${ulid()}`, workload_id: row.id, action: "settlement_created", actor: settlement.created_by,
      reason: `settlement ${settlement.id} covers ${items.length} calls = $${amount}`, at: t,
    });
    const detail = getSettlement(workloadId, settlement.id);
    return { ...detail, status: 201 };
  }

  // Mark one invocation disputed. The invocation row is never deleted; any
  // settlement that snapshotted it becomes frozen for that disputed amount.
  function disputeInvocation(workloadId, invocationId, input, { actor = "service" } = {}) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    if (input !== undefined && input !== null && (typeof input !== "object" || Array.isArray(input))) {
      return { ok: false, status: 400, error: errorBody("INVALID_DISPUTE_REQUEST", "dispute body must be an object") };
    }
    const body = input ?? {};
    for (const k of Object.keys(body)) {
      if (k !== "reason") {
        return { ok: false, status: 400, error: errorBody("INVALID_DISPUTE_REQUEST", `unsupported field "${k}"`) };
      }
    }
    if (body.reason !== undefined && body.reason !== null && typeof body.reason !== "string") {
      return { ok: false, status: 400, error: errorBody("INVALID_DISPUTE_REQUEST", "reason must be a string") };
    }
    const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 500) : null;
    let invocation = store.runtimeInvocationGet(workloadId, invocationId);
    if (!invocation) return { ok: false, status: 404, error: errorBody("INVOCATION_NOT_FOUND", `unknown invocation: ${invocationId}`) };
    if (invocation.outcome !== "ok" && invocation.outcome !== "failed") {
      return { ok: false, status: 409, error: errorBody("INVOCATION_NOT_BILLABLE", "only accepted (ok/failed) invocations can be disputed") };
    }
    const t = now();
    const actorStr = String(actor || "service").slice(0, 200);
    if (invocation.dispute.status !== "disputed") {
      invocation = store.runtimeInvocationMarkDispute(workloadId, invocationId, { reason, by: actorStr, nowMs: t });
      store.runtimeWorkloadEventAdd({
        id: `evt_${ulid()}`, workload_id: row.id, action: "invocation_disputed", actor: actorStr,
        reason: `invocation ${invocationId} marked disputed${reason ? `: ${reason}` : ""}`, at: t,
      });
    }
    const affected = store.runtimeInvocationSettlementIds(workloadId, invocationId)
      .map((id) => store.runtimeSettlementGet(workloadId, id))
      .filter(Boolean)
      .map(settlementView);
    return {
      ok: true, status: 200,
      body: { workload_id: row.id, invocation, affected_settlements: affected },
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
  function recordRejected({ workloadId, tenant, caller, callerKind = "", keyId = null, version = "", method, path, httpStatus, errorCode }) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return null;
    const t = now();
    const invocationId = `inv_${ulid()}`;
    store.runtimeInvocationReject({
      id: invocationId,
      workload_id: workloadId,
      tenant: String(tenant || row.tenant || "unknown").slice(0, 100),
      caller: String(caller || "").slice(0, 200),
      caller_kind: String(callerKind || "").slice(0, 40),
      key_id: keyId ? String(keyId).slice(0, 100) : null,
      version: String(version || "").slice(0, 80),
      method: String(method || "ENTRY").slice(0, 16),
      path: String(path || "").slice(0, 500),
      http_status: httpStatus ?? null,
      error_code: errorCode ? String(errorCode).slice(0, 80) : null,
      started_at: t,
      ended_at: t,
    });
    return invocationId;
  }

  function recordEntryRejection(req, { httpStatus, errorCode, credential = null }) {
    const workloadId = req?.params?.id;
    if (!workloadId) return null;
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return null;
    const headers = req.headers ?? {};
    const headerTenant = typeof headers["x-wanxing-tenant"] === "string" ? headers["x-wanxing-tenant"].trim().slice(0, 100) : "";
    const headerHolder = typeof headers["x-wanxing-holder"] === "string" ? headers["x-wanxing-holder"].trim().slice(0, 200) : "";
    const headerVersion = typeof headers["x-wanxing-version"] === "string" ? headers["x-wanxing-version"].trim().slice(0, 80) : "";
    let caller;
    let tenant;
    let callerKind;
    let keyId = null;
    if (credential?.ok && credential.kind === "workload-key") {
      caller = credential.label;
      tenant = credential.tenant || row.tenant;
      callerKind = "workload-key";
      keyId = credential.keyId ?? null;
    } else if (credential?.ok) {
      caller = headerHolder || credential.label || "entry-invocation";
      tenant = headerTenant || row.tenant;
      callerKind = "platform";
    } else if (errorCode === "CALLER_KEY_EXPIRED" && credential?.keyId) {
      caller = credential.label || headerHolder || "expired-key";
      tenant = credential.tenant || row.tenant;
      callerKind = "workload-key";
      keyId = credential.keyId;
    } else if (errorCode === "AUTH_REQUIRED") {
      caller = headerHolder || "unauthenticated";
      tenant = headerTenant || "unauthenticated";
      callerKind = "anonymous";
    } else if (errorCode === "INVALID_CALLER_KEY") {
      caller = headerHolder || "unauthenticated";
      tenant = headerTenant || "unauthenticated";
      callerKind = "invalid-key";
    } else {
      caller = headerHolder || "entry-invocation";
      tenant = headerTenant || (errorCode === "AUTH_REQUIRED" ? "unauthenticated" : row.tenant);
      callerKind = "";
    }
    const version = credential?.requestedVersion || headerVersion || (credential?.ok ? (row.active_version || "v1") : "");
    return recordRejected({
      workloadId, tenant, caller, callerKind, keyId, version,
      method: req.method, path: req.originalUrl, httpStatus, errorCode,
    });
  }

  function beginInvocation({ workloadId, tenant, holder, caller, callerKind = "platform", keyId = null, version = "", method = "ENTRY", path = "" }) {
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return { ok: false, status: 404, error: errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`) };
    const resolvedCaller = String(caller || holder || "entry-invocation").slice(0, 200);
    const resolvedVersion = String(version || row.active_version || "v1").slice(0, 80);
    const reject = (httpStatus, errorCode) => {
      recordRejected({
        workloadId, tenant: tenant || row.tenant, caller: resolvedCaller, callerKind, keyId,
        version: resolvedVersion, method, path, httpStatus, errorCode,
      });
    };
    if (row.status === "retired") {
      reject(410, "WORKLOAD_RETIRED");
      return { ok: false, status: 410, error: retirementErrorFor(row) };
    }
    if (row.status === "paused") {
      reject(503, "WORKLOAD_PAUSED");
      return { ok: false, status: 503, error: errorBody("WORKLOAD_PAUSED", "workload is paused") };
    }
    const timeoutMs = Math.max(1000, Math.min(120000, Number(row.requirements?.timeout_ms) || 15000));
    const leaseRes = acquireLease({
      workload_id: workloadId,
      tenant,
      holder: holder || resolvedCaller,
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
      caller: resolvedCaller,
      caller_kind: callerKind,
      key_id: keyId,
      version: resolvedVersion,
      method: String(method || "ENTRY").slice(0, 16), path: String(path || "").slice(0, 500), started_at: t,
    });
    return { ok: true, workload: row, lease: leaseRes.lease, invocationId, startedAt: t, version: resolvedVersion };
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
  // `credential` comes from resolveEntryCredential; a workload-key credential
  // can pin a version and binds caller/tenant; a platform token can select a
  // version per call with `x-wanxing-version` (default: active version).
  async function handleEntry(req, res, workloadId, credential = null) {
    const headersIn = req.headers ?? {};
    const headerTenantRaw = typeof headersIn["x-wanxing-tenant"] === "string" ? headersIn["x-wanxing-tenant"].trim().slice(0, 100) : "";
    const headerHolder = typeof headersIn["x-wanxing-holder"] === "string" ? headersIn["x-wanxing-holder"].trim().slice(0, 200) : "";
    const headerVersion = typeof headersIn["x-wanxing-version"] === "string" ? headersIn["x-wanxing-version"].trim().slice(0, 80) : "";
    if (!credential) {
      credential = {
        ok: true, kind: "platform", label: headerHolder || "entry-invocation",
        tenant: headerTenantRaw || null, pinnedVersion: null, keyId: null,
        requestedVersion: headerVersion || null,
      };
    }
    if (!capabilityEnabled("entry_proxy")) {
      recordEntryRejection(req, { httpStatus: 501, errorCode: "CAPABILITY_NOT_AVAILABLE", credential });
      return res.status(501).json(errorBody("CAPABILITY_NOT_AVAILABLE", "此部署不具备 entry_proxy 能力", { capability: "entry_proxy" }));
    }
    if (!capabilityEnabled("workloads")) {
      recordEntryRejection(req, { httpStatus: 501, errorCode: "CAPABILITY_NOT_AVAILABLE", credential });
      return res.status(501).json(errorBody("CAPABILITY_NOT_AVAILABLE", "此部署不具备 workloads 能力", { capability: "workloads" }));
    }
    const row = store.runtimeWorkloadGet(workloadId);
    if (!row) return res.status(404).json(errorBody("WORKLOAD_NOT_FOUND", `unknown workload: ${workloadId}`));
    const isKey = credential.kind === "workload-key";
    const caller = isKey ? credential.label : (headerHolder || credential.label || "entry-invocation");
    const tenant = isKey ? credential.tenant : (headerTenantRaw || credential.tenant || undefined);
    const holder = caller;
    const callerKind = isKey ? "workload-key" : "platform";
    const keyId = isKey ? credential.keyId ?? null : null;
    const requestedVersion = credential.pinnedVersion || headerVersion || null;
    // v12 canary routing: only unpinned / unversioned entry calls participate;
    // stable hash on tenant+holder keeps a caller on one version per rollout.
    let routedVersion = requestedVersion;
    let rolloutMarker = null;
    if (row.status === "online" && !routedVersion) {
      const activeRollout = store.runtimeWorkloadRolloutActive(workloadId);
      if (activeRollout && activeRollout.stable_version === activeVersionOf(row)) {
        const bucket = rolloutBucket(workloadId, tenant || row.tenant, holder || caller);
        const chooseCandidate = bucket < Number(activeRollout.weight_percent);
        if (chooseCandidate) routedVersion = activeRollout.candidate_version;
        rolloutMarker = { id: activeRollout.id, selected: chooseCandidate ? "candidate" : "stable", bucket };
      }
    }
    const scopeDenied = isKey ? keyScopeDenied(credential, req) : null;
    if (scopeDenied) {
      recordRejected({
        workloadId, tenant: tenant || row.tenant, caller, callerKind, keyId,
        version: routedVersion || row.active_version || "v1",
        method: req.method, path: req.originalUrl,
        httpStatus: scopeDenied.status, errorCode: scopeDenied.error.error.code,
      });
      return res.status(scopeDenied.status).json(scopeDenied.error);
    }
    let versionSpec;
    if (row.status === "online") {
      versionSpec = resolveVersionSpec(row, routedVersion);
      if (!versionSpec.ok) {
        recordRejected({
          workloadId, tenant: tenant || row.tenant, caller, callerKind, keyId,
          version: routedVersion || "", method: req.method, path: req.originalUrl,
          httpStatus: versionSpec.status, errorCode: versionSpec.error.error.code,
        });
        return res.status(versionSpec.status).json(versionSpec.error);
      }
    } else {
      versionSpec = {
        ok: true,
        version: routedVersion || row.active_version || "v1",
        entry_url: row.entry_url,
        requirements: row.requirements,
      };
    }
    if (isKey && credential.rateLimitPerMinute != null) {
      const rl = keyRateLimitCheck(keyId, credential.rateLimitPerMinute, now());
      if (!rl.ok) {
        recordRejected({
          workloadId, tenant: tenant || row.tenant, caller, callerKind, keyId,
          version: versionSpec.version, method: req.method, path: req.originalUrl,
          httpStatus: 429, errorCode: "KEY_RATE_LIMITED",
        });
        res.set("Retry-After", String(rl.retryAfterSecs));
        return res.status(429).json(errorBody("KEY_RATE_LIMITED", `caller key exceeded ${rl.limit} accepted calls per minute`, {
          key_id: keyId, limit_per_minute: rl.limit, retry_after_secs: rl.retryAfterSecs,
        }));
      }
    }
    const begun = beginInvocation({
      workloadId, tenant, holder, caller, callerKind, keyId,
      version: versionSpec.version,
      method: req.method, path: req.originalUrl,
    });
    if (!begun.ok) {
      if (begun.headers) for (const [k, v] of Object.entries(begun.headers)) res.set(k, v);
      return res.status(begun.status).json(begun.error);
    }
    const { lease, invocationId, startedAt } = begun;
    const workloadForUpstream = {
      ...row,
      entry_url: versionSpec.entry_url,
      requirements: versionSpec.requirements ?? row.requirements,
    };
    let target;
    try {
      target = upstreamUrlFor(workloadForUpstream, req.params?.[0], req.originalUrl);
    } catch (e) {
      finishInvocation({ invocationId, leaseId: lease.lease_id, httpStatus: null, outcome: "failed", errorCode: "UPSTREAM_UNREACHABLE", startedAt });
      return res.status(502).json(errorBody("UPSTREAM_UNREACHABLE", `bad upstream url: ${e?.message ?? e}`));
    }
    const timeoutMs = Math.max(100, Math.min(120000, Number(workloadForUpstream.requirements?.timeout_ms) || 15000));
    const headers = { accept: req.headers.accept || "application/json" };
    if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
    headers["x-wanxing-workload"] = row.id;
    headers["x-wanxing-version"] = versionSpec.version;
    headers["x-wanxing-lease-id"] = lease.lease_id;
    headers["x-wanxing-tenant"] = lease.tenant;
    if (rolloutMarker) {
      headers["x-wanxing-rollout"] = rolloutMarker.selected;
      headers["x-wanxing-rollout-id"] = rolloutMarker.id;
    }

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
      maybeEvaluateRollout(workloadId, "entry");
      res.status(up.status);
      const ct = up.headers.get("content-type");
      if (ct) res.type(ct);
      res.set("X-Wanxing-Workload", row.id);
      res.set("X-Wanxing-Version", versionSpec.version);
      res.set("X-Wanxing-Lease-Id", lease.lease_id);
      res.set("X-Wanxing-Invocation-Id", invocationId);
      if (rolloutMarker) {
        res.set("X-Wanxing-Rollout", rolloutMarker.selected);
        res.set("X-Wanxing-Rollout-Id", rolloutMarker.id);
      }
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
      maybeEvaluateRollout(workloadId, "entry");
      if (isTimeout) return res.status(504).json(errorBody(code, "upstream timed out before the declared timeout_ms"));
      return res.status(502).json(errorBody(code, String(e?.message ?? e).slice(0, 300)));
    }
  }

  function resolveHealthUrlFor(entryUrl, requirements) {
    const declared = requirements?.health_url;
    if (typeof declared !== "string" || !declared.trim()) return null;
    if (declared.startsWith("/")) {
      try { return new URL(declared, entryUrl).toString(); } catch { return null; }
    }
    return declared;
  }

  async function probeHealthEndpoint(url, timeoutMs) {
    if (!url) return { status: "no_data", reason: "health_endpoint_not_declared" };
    let status = "unknown";
    let reason = null;
    try {
      const r = await doFetch(url, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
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
    return { status, reason };
  }

  async function probeWorkload(id) {
    const row = store.runtimeWorkloadGet(id);
    if (!row) return null;
    const stableUrl = resolveHealthUrlFor(row.entry_url, row.requirements);
    const stable = await probeHealthEndpoint(
      stableUrl,
      Math.min(healthTimeout, Number(row.requirements?.timeout_ms) || healthTimeout),
    );
    store.runtimeWorkloadSetHealth(id, now(), stable.status, stable.reason);
    const activeRollout = store.runtimeWorkloadRolloutActive(id);
    if (activeRollout) {
      const candVer = store.runtimeWorkloadVersionGet(id, activeRollout.candidate_version);
      if (candVer) {
        const candReq = candVer.requirements ?? row.requirements;
        const candUrl = resolveHealthUrlFor(candVer.entry_url, candReq);
        const cand = await probeHealthEndpoint(candUrl, Math.min(healthTimeout, Number(candReq?.timeout_ms) || healthTimeout));
        store.runtimeWorkloadRolloutSetCandidateHealth(activeRollout.id, {
          status: cand.status, reason: cand.reason, probedAt: now(),
        });
      } else {
        store.runtimeWorkloadRolloutSetCandidateHealth(activeRollout.id, {
          status: "no_data", reason: "candidate_version_missing", probedAt: now(),
        });
      }
      maybeEvaluateRollout(id, "probe");
    }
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

  // Runtime plane v10: quality signals for alert webhooks. Only `online`
  // workloads are projected; health/SLA readings come from the same fields the
  // board reads (no inferred health, no fabricated availability when calls=0).
  function alertSignals() {
    const t = now();
    // v20: precompute active leases once so a stalled heartbeat is visible per
    // online workload without N+1 lease queries.
    const activeLeases = store.runtimeLeaseList({ status: "active", limit: 1000 });
    const staleByWorkload = new Map();
    for (const l of activeLeases) {
      const hb = l.heartbeat_at == null ? l.created_at : Number(l.heartbeat_at);
      const age = Math.max(0, t - Number(hb));
      if (age <= LEASE_STALE_DEFAULT_SECS * 1000) continue;
      const arr = staleByWorkload.get(l.workload_id) ?? [];
      arr.push({
        lease_id: l.lease_id, holder: l.holder ?? "", tenant: l.tenant ?? "",
        heartbeat_at: Number(hb), heartbeat_age_ms: age,
        expires_at: Number(l.expires_at), expires_in_ms: Math.max(0, Number(l.expires_at) - t),
        threshold_secs: LEASE_STALE_DEFAULT_SECS,
      });
      staleByWorkload.set(l.workload_id, arr);
    }
    const callerSince = t - CALLER_ERROR_ALERT_WINDOW_HOURS * 3600_000;
    const expiringUntil = t + CALLER_KEY_EXPIRING_ALERT_HOURS * 3600_000;
    const workloads = store.runtimeWorkloadList()
      .filter((r) => r.status === "online")
      .map((r) => {
        const maintenance = store.runtimeWorkloadMaintenanceActive(r.id, t);
        // v20: caller error-rate breaches over the trailing 1h window.
        const callerErrorBreaches = store.runtimeInvocationCallerStats(r.id, { since: callerSince, until: t })
          .filter((c) => CALLER_ERROR_ALERT_KINDS.includes(c.caller_kind) && c.total >= CALLER_ERROR_ALERT_MIN_CALLS)
          .map((c) => {
            const errors = c.failed + c.rejected;
            return {
              caller: c.caller, caller_kind: c.caller_kind, key_id: c.key_id,
              total: c.total, ok: c.ok, failed: c.failed, pending: c.pending, rejected: c.rejected,
              error_rate: c.total > 0 ? Math.round((errors / c.total) * 10000) / 10000 : 0,
              top_error_code: c.top_error_code, top_error_count: c.top_error_count,
              last_call_at: c.last_call_at,
            };
          })
          .filter((c) => c.error_rate >= CALLER_ERROR_ALERT_THRESHOLD)
          .sort((a, b) => b.total - a.total
            || String(a.caller ?? "").localeCompare(String(b.caller ?? ""))
            || String(a.key_id ?? "").localeCompare(String(b.key_id ?? "")))
          .slice(0, CALLER_ERROR_ALERT_LIMIT);
        // v20: active keys approaching expiry within the default 168h window.
        const expiringKeys = store.runtimeWorkloadKeysList(r.id)
          .map(keyView)
          .filter((k) => k.active && k.expires_at != null && k.expires_at > t && k.expires_at <= expiringUntil)
          .map((k) => ({
            key_id: k.key_id, label: k.label, tenant: k.tenant, expires_at: k.expires_at,
            hours_remaining: Math.round(((k.expires_at - t) / 3600_000) * 100) / 100,
            alert_window_hours: CALLER_KEY_EXPIRING_ALERT_HOURS,
          }))
          .sort((a, b) => a.expires_at - b.expires_at || String(a.key_id).localeCompare(String(b.key_id)));
        const staleLeases = (staleByWorkload.get(r.id) ?? [])
          .sort((a, b) => a.heartbeat_at - b.heartbeat_at || String(a.lease_id).localeCompare(String(b.lease_id)));
        return {
          id: r.id,
          display_name: r.display_name,
          owner: r.owner,
          tenant: r.tenant,
          status: r.status,
          health: { status: r.health_status, reason: r.health_reason ?? null, probed_at: r.health_probed_at ?? null },
          sla_target: r.sla_target,
          sla_window: slaWindowOf(r, t, 24),
          caller_error_breaches: callerErrorBreaches,
          caller_error_window_hours: CALLER_ERROR_ALERT_WINDOW_HOURS,
          caller_error_window_start: callerSince,
          caller_error_window_end: t,
          caller_error_min_calls: CALLER_ERROR_ALERT_MIN_CALLS,
          caller_error_threshold: CALLER_ERROR_ALERT_THRESHOLD,
          expiring_keys: expiringKeys,
          stale_leases: staleLeases,
          maintenance_active: Boolean(maintenance),
          maintenance_id: maintenance?.id ?? null,
          maintenance_ends_at: maintenance ? Number(maintenance.ends_at) : null,
        };
      });
    return { generated_at: t, workloads };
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
    submitListing,
    approveListing,
    rejectListing,
    listListings,
    catalogList,
    catalogGet,
    playgroundFor,
    listVersions,
    publishVersion,
    activateVersion,
    retireVersion,
    listRollout,
    startRollout,
    adjustRolloutWeight,
    promoteRollout,
    abortRollout,
    evaluateRollout,
    listKeys,
    listExpiringKeys,
    createKey,
    revokeKey,
    bulkRevokeKeys,
    updateKey,
    rotateKey,
    setWorkloadLimits,
    setWorkloadSlaTarget,
    listMaintenances,
    scheduleMaintenance,
    cancelMaintenance,
    resolveEntryCredential,
    getQuota,
    setQuota,
    resetQuota,
    setAdmission,
    setBudget,
    clearBudget,
    setTenantBudget,
    clearTenantBudget,
    getTenantBudget: (tenant) => tenantBudgetView(String(tenant || "").trim()),
    listTenantBudgets,
    budgetAlerts,
    sweepLeases,
    acquireLease,
    heartbeatLease,
    releaseLease,
    reclaimLease,
    bulkReclaimLeases,
    extendLease,
    listLeases,
    listStaleLeases,
    listAuditEvents,
    exportAuditEvents,
    listTenantAuditEvents,
    exportTenantAuditEvents,
    tenantOverview,
    alertSignals,
    listInvocations,
    exportInvocationsCsv,
    invocationStats,
    slaFor,
    listSettlements,
    getSettlement,
    exportSettlementCsv,
    createSettlement,
    disputeInvocation,
    recordEntryRejection,
    beginInvocation,
    finishInvocation,
    handleEntry,
    probeWorkload,
    refreshHealthAll,
    activeLeaseCount,
    // exposed for tests/contract checks
    _internals: { effectiveQuota, defaults, ttlDefault, ttlMin, ttlMax, periodWindow, budgetView, tenantBudgetView, normalizeKeyPermissions },
  };
}