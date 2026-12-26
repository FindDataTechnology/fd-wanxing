// ── Alert webhooks (Runtime plane v9) ────────────────────────────────────────
//
// Outbound notification for the things an operator must not have to poll for:
// a configured spend budget crossing its warning threshold / limit, a managed
// AI-native infra object degrading (`unhealthy` / `unreachable`), and (v10) a
// running workload degrading in health or breaching its SLA target.
//
// Discipline:
//   - Only these four sources are alerted; nothing is inferred. A webhook that
//     has never fired is honest, not "ok".
//   - Delivery is best-effort and recorded: every attempt (delivered or
//     failed, including tests) lands in runtime_alert_deliveries with the
//     exact payload that was signed and the HTTP outcome — never silently lost.
//   - Cooldown is per (webhook, alert_key, level), so a repeated same-level
//     alert is suppressed for cooldown_secs while an escalation (warning →
//     exceeded, unhealthy → unreachable) still goes out immediately.
//   - Every delivery is HMAC-SHA256 signed over the exact request body:
//     `x-wanxing-signature: sha256=<hex>`, `x-wanxing-timestamp: <ms since epoch>`,
//     `x-wanxing-event: <event>`, `x-wanxing-delivery: <delivery id>`.
//   - The webhook secret is shown once at creation; views never return it.

import { createHmac, randomBytes } from "node:crypto";
import { ulid } from "./ulid.js";

export const ALERT_WEBHOOK_EVENTS = [
  "budget", "managed_infra", "workload_health", "sla_breach",
  "managed_sla_breach", "managed_cost_threshold",
  // Runtime plane v20: caller reliability, stale lease heartbeats, and
  // caller credentials approaching expiry.
  "caller_error_rate", "lease_stale", "caller_key_expiring",
];
// Backward compatible default: existing callers that omit `events` keep the two
// v9 sources; the v10/v12 quality/threshold signals are opt-in.
export const ALERT_WEBHOOK_DEFAULT_EVENTS = ["budget", "managed_infra"];
export const ALERT_WEBHOOK_DEFAULT_COOLDOWN_SECS = 300;
export const ALERT_WEBHOOK_MAX_COOLDOWN_SECS = 86400;
export const ALERT_WEBHOOK_MIN_COOLDOWN_SECS = 0;
export const MANAGED_INFRA_ALERT_STATUSES = ["unhealthy", "unreachable"];
export const WORKLOAD_HEALTH_ALERT_STATUSES = ["unhealthy", "unreachable"];
// Runtime plane v12: failed deliveries retry with exponential backoff up to
// max attempts, then become dead_letter and can be manually replayed.
export const ALERT_DELIVERY_MAX_ATTEMPTS = 4;
export const ALERT_RETRY_BASE_MS = 60_000;
export const ALERT_RETRY_MAX_DELAY_MS = 3_600_000;
// Runtime plane v15: per-webhook retry policy (defaults preserve v12 behavior).
export const ALERT_WEBHOOK_DEFAULT_MAX_ATTEMPTS = 4;
export const ALERT_WEBHOOK_MIN_MAX_ATTEMPTS = 1;
export const ALERT_WEBHOOK_MAX_MAX_ATTEMPTS = 10;
export const ALERT_WEBHOOK_DEFAULT_RETRY_BASE_SECS = 60;
export const ALERT_WEBHOOK_MIN_RETRY_BASE_SECS = 1;
export const ALERT_WEBHOOK_MAX_RETRY_BASE_SECS = 3600;
export const ALERT_DELIVERY_STATES = ["delivered", "retrying", "dead_letter", "superseded"];
// Runtime plane v11: maintenance windows that silence matching alerts at
// dispatch time. Default one hour, bounded so an operator cannot forget a
// permanent mute (max 7 days); rows are kept after expiry/cancel for audit.
export const ALERT_SILENCE_DEFAULT_DURATION_SECS = 3600;
export const ALERT_SILENCE_MIN_DURATION_SECS = 60;
export const ALERT_SILENCE_MAX_DURATION_SECS = 604800;
// Runtime plane v16: optional per-webhook workload scope filter. Empty list =
// all workloads (v15 behavior). IDs follow the workload id grammar.
export const ALERT_WEBHOOK_WORKLOAD_FILTER_MAX = 50;
const WORKLOAD_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
// Alert scopes that carry a concrete workload id in alert.id.
const WORKLOAD_SCOPED_ALERT_SCOPES = ["workload", "workload_health", "sla_breach", "caller_error_rate", "lease_stale", "caller_key_expiring"];

const LABEL_MAX = 100;
const URL_MAX = 1000;
const SILENCE_TARGET_MAX = 100;
const SILENCE_REASON_MAX = 200;
const SIGNATURE_HEADER = "x-wanxing-signature";

function errorBody(code, message, extra = {}) {
  return { error: { code, message, ...extra } };
}

function parseWorkloadFilter(raw, label, errors) {
  if (raw === undefined || raw === null || raw === "") return [];
  if (!Array.isArray(raw)) {
    errors.push(`${label} must be an array of workload ids (or null/[] to clear)`);
    return [];
  }
  if (raw.length > ALERT_WEBHOOK_WORKLOAD_FILTER_MAX) {
    errors.push(`${label} accepts at most ${ALERT_WEBHOOK_WORKLOAD_FILTER_MAX} workload ids`);
    return [];
  }
  const bad = raw.filter((x) => typeof x !== "string" || !WORKLOAD_ID_RE.test(x));
  if (bad.length) {
    errors.push(`${label} entries must match ^[a-z0-9][a-z0-9._-]{1,63}$`);
    return [];
  }
  return [...new Set(raw)].sort();
}

function isHttpUrl(value) {
  if (typeof value !== "string" || value.trim() === "" || value.trim().length > URL_MAX) return false;
  try {
    const u = new URL(value.trim());
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
  } catch {
    return false;
  }
}

export function signAlertPayload(secret, body) {
  return `sha256=${createHmac("sha256", String(secret)).update(String(body)).digest("hex")}`;
}

/** Validate a webhook registration body. Unknown fields are ignored. */
export function validateWebhookInput(input) {
  const errors = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["webhook declaration must be an object"] };
  }
  const label = typeof input.label === "string" ? input.label.trim() : "";
  if (!label || label.length > LABEL_MAX || /[\u0000-\u001f]/.test(label)) {
    errors.push(`label must be a non-empty single-line string (<=${LABEL_MAX})`);
  }
  const url = typeof input.url === "string" ? input.url.trim() : "";
  if (!isHttpUrl(url)) {
    errors.push("url must be an http(s) URL without embedded credentials");
  }
  let events = [...ALERT_WEBHOOK_DEFAULT_EVENTS];
  if (input.events !== undefined) {
    if (!Array.isArray(input.events) || input.events.length === 0) {
      errors.push(`events must be a non-empty array of: ${ALERT_WEBHOOK_EVENTS.join(", ")}`);
    } else {
      const bad = input.events.filter((e) => !ALERT_WEBHOOK_EVENTS.includes(e));
      if (bad.length) errors.push(`unsupported events: ${bad.join(", ")} (allowed: ${ALERT_WEBHOOK_EVENTS.join(", ")})`);
      events = [...new Set(input.events)].sort((a, b) => ALERT_WEBHOOK_EVENTS.indexOf(a) - ALERT_WEBHOOK_EVENTS.indexOf(b));
    }
  }
  let cooldownSecs = ALERT_WEBHOOK_DEFAULT_COOLDOWN_SECS;
  if (input.cooldown_secs !== undefined && input.cooldown_secs !== null && input.cooldown_secs !== "") {
    const n = typeof input.cooldown_secs === "boolean" ? NaN : Number(input.cooldown_secs);
    if (!Number.isInteger(n) || n < ALERT_WEBHOOK_MIN_COOLDOWN_SECS || n > ALERT_WEBHOOK_MAX_COOLDOWN_SECS) {
      errors.push(`cooldown_secs must be an integer ${ALERT_WEBHOOK_MIN_COOLDOWN_SECS}..${ALERT_WEBHOOK_MAX_COOLDOWN_SECS}`);
    } else {
      cooldownSecs = n;
    }
  }
  let maxAttempts = ALERT_WEBHOOK_DEFAULT_MAX_ATTEMPTS;
  if (input.max_attempts !== undefined && input.max_attempts !== null && input.max_attempts !== "") {
    const n = typeof input.max_attempts === "boolean" ? NaN : Number(input.max_attempts);
    if (!Number.isInteger(n) || n < ALERT_WEBHOOK_MIN_MAX_ATTEMPTS || n > ALERT_WEBHOOK_MAX_MAX_ATTEMPTS) {
      errors.push(`max_attempts must be an integer ${ALERT_WEBHOOK_MIN_MAX_ATTEMPTS}..${ALERT_WEBHOOK_MAX_MAX_ATTEMPTS}`);
    } else {
      maxAttempts = n;
    }
  }
  let retryBaseSecs = ALERT_WEBHOOK_DEFAULT_RETRY_BASE_SECS;
  if (input.retry_base_secs !== undefined && input.retry_base_secs !== null && input.retry_base_secs !== "") {
    const n = typeof input.retry_base_secs === "boolean" ? NaN : Number(input.retry_base_secs);
    if (!Number.isInteger(n) || n < ALERT_WEBHOOK_MIN_RETRY_BASE_SECS || n > ALERT_WEBHOOK_MAX_RETRY_BASE_SECS) {
      errors.push(`retry_base_secs must be an integer ${ALERT_WEBHOOK_MIN_RETRY_BASE_SECS}..${ALERT_WEBHOOK_MAX_RETRY_BASE_SECS}`);
    } else {
      retryBaseSecs = n;
    }
  }
  const workloadIds = parseWorkloadFilter(input.workload_ids, "workload_ids", errors);
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { label, url, events, workload_ids: workloadIds, cooldown_secs: cooldownSecs, max_attempts: maxAttempts, retry_base_secs: retryBaseSecs } };
}

/** Validate a webhook edit body (v14). Unknown fields are rejected. */
export function validateWebhookPatch(input) {
  const errors = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["webhook update body must be an object"] };
  }
  const allowed = ["label", "url", "events", "workload_ids", "cooldown_secs", "enabled", "max_attempts", "retry_base_secs"];
  const keys = Object.keys(input);
  if (!keys.length) errors.push(`at least one of ${allowed.join(", ")} is required`);
  for (const k of keys) if (!allowed.includes(k)) errors.push(`unsupported field "${k}"`);
  const value = {};
  if (input.label !== undefined) {
    const label = typeof input.label === "string" ? input.label.trim() : "";
    if (!label || label.length > LABEL_MAX || /[\u0000-\u001f]/.test(label)) {
      errors.push(`label must be a non-empty single-line string (<=${LABEL_MAX})`);
    } else value.label = label;
  }
  if (input.url !== undefined) {
    const url = typeof input.url === "string" ? input.url.trim() : "";
    if (!isHttpUrl(url)) errors.push("url must be an http(s) URL without embedded credentials");
    else value.url = url;
  }
  if (input.events !== undefined) {
    if (!Array.isArray(input.events) || input.events.length === 0) {
      errors.push(`events must be a non-empty array of: ${ALERT_WEBHOOK_EVENTS.join(", ")}`);
    } else {
      const bad = input.events.filter((e) => !ALERT_WEBHOOK_EVENTS.includes(e));
      if (bad.length) errors.push(`unsupported events: ${bad.join(", ")} (allowed: ${ALERT_WEBHOOK_EVENTS.join(", ")})`);
      else value.events = [...new Set(input.events)].sort((a, b) => ALERT_WEBHOOK_EVENTS.indexOf(a) - ALERT_WEBHOOK_EVENTS.indexOf(b));
    }
  }
  if (input.workload_ids !== undefined) {
    value.workload_ids = parseWorkloadFilter(input.workload_ids, "workload_ids", errors);
  }
  if (input.cooldown_secs !== undefined) {
    const raw = input.cooldown_secs;
    const n = raw === null || raw === "" || typeof raw === "boolean" ? NaN : Number(raw);
    if (!Number.isInteger(n) || n < ALERT_WEBHOOK_MIN_COOLDOWN_SECS || n > ALERT_WEBHOOK_MAX_COOLDOWN_SECS) {
      errors.push(`cooldown_secs must be an integer ${ALERT_WEBHOOK_MIN_COOLDOWN_SECS}..${ALERT_WEBHOOK_MAX_COOLDOWN_SECS}`);
    } else value.cooldown_secs = n;
  }
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== "boolean") errors.push("enabled must be a boolean");
    else value.enabled = input.enabled;
  }
  if (input.max_attempts !== undefined) {
    const raw = input.max_attempts;
    const n = raw === null || raw === "" || typeof raw === "boolean" ? NaN : Number(raw);
    if (!Number.isInteger(n) || n < ALERT_WEBHOOK_MIN_MAX_ATTEMPTS || n > ALERT_WEBHOOK_MAX_MAX_ATTEMPTS) {
      errors.push(`max_attempts must be an integer ${ALERT_WEBHOOK_MIN_MAX_ATTEMPTS}..${ALERT_WEBHOOK_MAX_MAX_ATTEMPTS}`);
    } else value.max_attempts = n;
  }
  if (input.retry_base_secs !== undefined) {
    const raw = input.retry_base_secs;
    const n = raw === null || raw === "" || typeof raw === "boolean" ? NaN : Number(raw);
    if (!Number.isInteger(n) || n < ALERT_WEBHOOK_MIN_RETRY_BASE_SECS || n > ALERT_WEBHOOK_MAX_RETRY_BASE_SECS) {
      errors.push(`retry_base_secs must be an integer ${ALERT_WEBHOOK_MIN_RETRY_BASE_SECS}..${ALERT_WEBHOOK_MAX_RETRY_BASE_SECS}`);
    } else value.retry_base_secs = n;
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, value };
}

/** Validate a silence (maintenance window) body. Unknown fields are ignored. */
export function validateSilenceInput(input) {
  const errors = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["silence declaration must be an object"] };
  }
  let event = null;
  if (input.event !== undefined && input.event !== null && input.event !== "") {
    if (typeof input.event !== "string" || !ALERT_WEBHOOK_EVENTS.includes(input.event.trim())) {
      errors.push(`event must be one of: ${ALERT_WEBHOOK_EVENTS.join(", ")} (or omitted for all events)`);
    } else {
      event = input.event.trim();
    }
  }
  let target = null;
  if (input.target !== undefined && input.target !== null && input.target !== "") {
    if (typeof input.target !== "string") {
      errors.push("target must be a string");
    } else {
      const t = input.target.trim();
      if (!t) {
        target = null;
      } else if (t.length > SILENCE_TARGET_MAX || /[\u0000-\u001f]/.test(t)) {
        errors.push(`target must be a single-line string (<=${SILENCE_TARGET_MAX})`);
      } else {
        target = t;
      }
    }
  }
  let reason = "";
  if (input.reason !== undefined && input.reason !== null) {
    if (typeof input.reason !== "string") {
      errors.push("reason must be a string");
    } else {
      const r = input.reason.trim();
      if (r.length > SILENCE_REASON_MAX || /[\u0000-\u001f]/.test(r)) {
        errors.push(`reason must be a single-line string (<=${SILENCE_REASON_MAX})`);
      } else {
        reason = r;
      }
    }
  }
  let durationSecs = ALERT_SILENCE_DEFAULT_DURATION_SECS;
  if (input.duration_secs !== undefined && input.duration_secs !== null && input.duration_secs !== "") {
    const n = typeof input.duration_secs === "boolean" ? NaN : Number(input.duration_secs);
    if (!Number.isInteger(n) || n < ALERT_SILENCE_MIN_DURATION_SECS || n > ALERT_SILENCE_MAX_DURATION_SECS) {
      errors.push(`duration_secs must be an integer ${ALERT_SILENCE_MIN_DURATION_SECS}..${ALERT_SILENCE_MAX_DURATION_SECS}`);
    } else {
      durationSecs = n;
    }
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { event, target, reason, duration_secs: durationSecs } };
}

function webhookView(row) {
  return {
    id: row.id,
    label: row.label,
    url: row.url,
    events: [...row.events],
    workload_ids: [...(row.workload_ids ?? [])],
    cooldown_secs: row.cooldown_secs,
    enabled: row.enabled,
    created_at: row.created_at,
    created_by: row.created_by,
    updated_at: row.updated_at,
    updated_by: row.updated_by,
    last_attempt_at: row.last_attempt_at,
    last_status: row.last_status,
    last_error: row.last_error,
    secret_rotated_at: row.secret_rotated_at ?? null,
    max_attempts: Number(row.max_attempts ?? ALERT_WEBHOOK_DEFAULT_MAX_ATTEMPTS),
    retry_base_secs: Number(row.retry_base_secs ?? ALERT_WEBHOOK_DEFAULT_RETRY_BASE_SECS),
  };
}

export function createAlertNotifier({
  store,
  budgetAlerts = () => ({ alerts: [] }),
  managedInfra = () => ({ objects: [] }),
  workloads = () => ({ workloads: [] }),
  fetchImpl = null,
  now = Date.now,
  timeoutMs = 5000,
  maxAttempts = ALERT_DELIVERY_MAX_ATTEMPTS,
  retryBaseMs = ALERT_RETRY_BASE_MS,
  log = () => {},
} = {}) {
  const doFetch = fetchImpl ?? globalThis.fetch;
  const sendTimeoutMs = Math.max(100, Number(timeoutMs) || 5000);
  const retryMaxAttempts = Math.max(1, Math.min(10, Number(maxAttempts) || ALERT_DELIVERY_MAX_ATTEMPTS));
  const retryDelayBaseMs = Math.max(0, Number.isFinite(Number(retryBaseMs)) ? Number(retryBaseMs) : ALERT_RETRY_BASE_MS);

  function backoffMs(attempt, baseMs = retryDelayBaseMs) {
    const n = Math.max(1, Number(attempt) || 1);
    const base = Number.isFinite(Number(baseMs)) && Number(baseMs) >= 0 ? Number(baseMs) : retryDelayBaseMs;
    return Math.min(ALERT_RETRY_MAX_DELAY_MS, base * (2 ** (n - 1)));
  }

  // Per-webhook retry policy (v15): a stored webhook carries max_attempts and
  // retry_base_secs; absent fields fall back to the notifier defaults so
  // pre-v15 callers/tests keep their 4-attempt / 60s behavior.
  function hookMaxAttempts(hook, fallback = retryMaxAttempts) {
    const n = Number(hook?.max_attempts);
    return Number.isInteger(n) && n >= 1 && n <= 10 ? n : fallback;
  }

  function hookRetryBaseMs(hook) {
    const n = Number(hook?.retry_base_secs);
    return Number.isInteger(n) && n >= 1 && n <= 3600 ? n * 1000 : retryDelayBaseMs;
  }

  function deliveryView(row, t = now()) {
    if (!row) return null;
    const jobId = row.job_id || row.id;
    let state = "dead_letter";
    if (row.status === "delivered") state = "delivered";
    else if (row.retry_state === "scheduled") state = "retrying";
    else if (row.retry_state === "superseded") state = "superseded";
    return {
      ...row,
      job_id: jobId,
      attempt_number: Number(row.attempt_number ?? 1),
      max_attempts: Number(row.max_attempts ?? retryMaxAttempts),
      retry_state: row.retry_state ?? (row.status === "delivered" ? "delivered" : "dead_letter"),
      state,
      next_attempt_at: row.next_attempt_at == null ? null : Number(row.next_attempt_at),
      dead_lettered_at: row.dead_lettered_at == null ? null : Number(row.dead_lettered_at),
      replay_of: row.replay_of ?? null,
    };
  }

  function listWebhooks() {
    const webhooks = store.runtimeAlertWebhookList().map(webhookView);
    return { generated_at: now(), webhooks };
  }

  function createWebhook(input, { actor = "service" } = {}) {
    const parsed = validateWebhookInput(input);
    if (!parsed.ok) {
      return { ok: false, status: 400, error: errorBody("INVALID_ALERT_WEBHOOK", "alert webhook rejected", { details: parsed.errors }) };
    }
    const t = now();
    const row = store.runtimeAlertWebhookAdd({
      id: `wxwh_${ulid()}`,
      label: parsed.value.label,
      url: parsed.value.url,
      secret: `whsec_${randomBytes(24).toString("hex")}`,
      events: parsed.value.events,
      workload_ids: parsed.value.workload_ids,
      cooldown_secs: parsed.value.cooldown_secs,
      max_attempts: parsed.value.max_attempts,
      retry_base_secs: parsed.value.retry_base_secs,
      enabled: true,
      created_at: t,
      created_by: actor,
      updated_at: t,
      updated_by: actor,
      last_attempt_at: null,
      last_status: null,
      last_error: null,
    });
    // The secret is returned exactly once, here; list views never include it.
    return { ok: true, status: 201, webhook: { ...webhookView(row), secret: row.secret } };
  }

  // Runtime plane v14: edit label/url/events/cooldown/enabled without touching
  // the signing secret; a no-op edit does not write updated_at/updated_by.
  function updateWebhook(id, input, { actor = "service" } = {}) {
    const key = String(id || "").trim();
    const existing = store.runtimeAlertWebhookGet(key);
    if (!existing) {
      return { ok: false, status: 404, error: errorBody("ALERT_WEBHOOK_NOT_FOUND", `unknown alert webhook: ${key}`) };
    }
    const parsed = validateWebhookPatch(input);
    if (!parsed.ok) {
      return { ok: false, status: 400, error: errorBody("INVALID_ALERT_WEBHOOK", "alert webhook update rejected", { details: parsed.errors }) };
    }
    const v = parsed.value;
    const next = {
      label: v.label ?? existing.label,
      url: v.url ?? existing.url,
      events: v.events ?? existing.events,
      workload_ids: v.workload_ids ?? existing.workload_ids ?? [],
      cooldown_secs: v.cooldown_secs ?? existing.cooldown_secs,
      max_attempts: v.max_attempts ?? Number(existing.max_attempts ?? ALERT_WEBHOOK_DEFAULT_MAX_ATTEMPTS),
      retry_base_secs: v.retry_base_secs ?? Number(existing.retry_base_secs ?? ALERT_WEBHOOK_DEFAULT_RETRY_BASE_SECS),
      enabled: v.enabled ?? existing.enabled,
    };
    const changed = next.label !== existing.label || next.url !== existing.url
      || Number(next.cooldown_secs) !== Number(existing.cooldown_secs)
      || Number(next.max_attempts) !== Number(existing.max_attempts ?? ALERT_WEBHOOK_DEFAULT_MAX_ATTEMPTS)
      || Number(next.retry_base_secs) !== Number(existing.retry_base_secs ?? ALERT_WEBHOOK_DEFAULT_RETRY_BASE_SECS)
      || Boolean(next.enabled) !== Boolean(existing.enabled)
      || JSON.stringify(next.events) !== JSON.stringify(existing.events)
      || JSON.stringify(next.workload_ids) !== JSON.stringify(existing.workload_ids ?? []);
    if (!changed) return { ok: true, status: 200, changed: false, webhook: webhookView(existing) };
    const updated = store.runtimeAlertWebhookUpdate(key, {
      label: next.label,
      url: next.url,
      events: next.events,
      workloadIds: next.workload_ids,
      cooldownSecs: next.cooldown_secs,
      maxAttempts: next.max_attempts,
      retryBaseSecs: next.retry_base_secs,
      enabled: next.enabled,
      updatedAt: now(),
      updatedBy: String(actor || "service").slice(0, 200),
    });
    return { ok: true, status: 200, changed: true, webhook: webhookView(updated) };
  }

  // Runtime plane v14: rotate the HMAC signing secret. The new secret is
  // returned exactly once; subsequent retries/replays/tests sign with it.
  function rotateWebhookSecret(id, { actor = "service" } = {}) {
    const key = String(id || "").trim();
    const existing = store.runtimeAlertWebhookGet(key);
    if (!existing) {
      return { ok: false, status: 404, error: errorBody("ALERT_WEBHOOK_NOT_FOUND", `unknown alert webhook: ${key}`) };
    }
    const t = now();
    const secret = `whsec_${randomBytes(24).toString("hex")}`;
    const updated = store.runtimeAlertWebhookUpdate(key, {
      label: existing.label,
      url: existing.url,
      events: existing.events,
      cooldownSecs: existing.cooldown_secs,
      enabled: existing.enabled,
      updatedAt: t,
      updatedBy: String(actor || "service").slice(0, 200),
      secret,
      secretRotatedAt: t,
    });
    log(`alert webhook ${key} signing secret rotated by ${String(actor || "service").slice(0, 200)}`);
    return { ok: true, status: 200, changed: true, webhook: { ...webhookView(updated), secret: updated.secret } };
  }

  function removeWebhook(id) {
    const key = String(id || "").trim();
    const changed = store.runtimeAlertWebhookRemove(key);
    if (!changed) {
      return { ok: false, status: 404, error: errorBody("ALERT_WEBHOOK_NOT_FOUND", `unknown alert webhook: ${key}`) };
    }
    return { ok: true, status: 200, changed: true, id: key };
  }

  // ── v11: alert silences (maintenance windows) ──────────────────────────
  function silenceState(row, t = now()) {
    if (row.cancelled_at != null) return "cancelled";
    if (Number(row.expires_at) <= t) return "expired";
    return "active";
  }

  function silenceView(row, t = now()) {
    const state = silenceState(row, t);
    return {
      id: row.id,
      event: row.event ?? null,
      target: row.target ?? null,
      reason: row.reason ?? "",
      created_at: Number(row.created_at),
      created_by: row.created_by ?? "",
      expires_at: Number(row.expires_at),
      cancelled_at: row.cancelled_at == null ? null : Number(row.cancelled_at),
      cancelled_by: row.cancelled_by ?? "",
      state,
      active: state === "active",
    };
  }

  function listSilences({ activeOnly = false } = {}) {
    const t = now();
    const rows = store.runtimeAlertSilenceList();
    const views = rows.map((r) => silenceView(r, t));
    const summary = { total: views.length, active: 0, expired: 0, cancelled: 0 };
    for (const v of views) summary[v.state] = (summary[v.state] ?? 0) + 1;
    return {
      generated_at: t,
      summary,
      silences: activeOnly ? views.filter((v) => v.state === "active") : views,
    };
  }

  function createSilence(input, { actor = "service" } = {}) {
    const parsed = validateSilenceInput(input);
    if (!parsed.ok) {
      return { ok: false, status: 400, error: errorBody("INVALID_ALERT_SILENCE", "alert silence rejected", { details: parsed.errors }) };
    }
    const t = now();
    const row = store.runtimeAlertSilenceAdd({
      id: `wxsil_${ulid()}`,
      event: parsed.value.event,
      target: parsed.value.target,
      reason: parsed.value.reason,
      created_at: t,
      created_by: String(actor || "service").slice(0, 200),
      expires_at: t + parsed.value.duration_secs * 1000,
      cancelled_at: null,
      cancelled_by: "",
    });
    return { ok: true, status: 201, silence: silenceView(row, t) };
  }

  function cancelSilence(id, { actor = "service" } = {}) {
    const key = String(id || "").trim();
    const row = store.runtimeAlertSilenceGet(key);
    if (!row) {
      return { ok: false, status: 404, error: errorBody("ALERT_SILENCE_NOT_FOUND", `unknown alert silence: ${key}`) };
    }
    const t = now();
    if (row.cancelled_at != null) {
      return { ok: true, status: 200, changed: false, silence: silenceView(row, t) };
    }
    const updated = store.runtimeAlertSilenceCancel(key, { cancelledAt: t, cancelledBy: String(actor || "service").slice(0, 200) });
    return { ok: true, status: 200, changed: true, silence: silenceView(updated ?? row, t) };
  }

  // A silence matches when event is omitted/all or equals the alert event, and
  // target is omitted/all or equals the alert's id, tenant, scope or any
  // colon-separated segment of its alert_key (workload id, managed object id,
  // tenant, budget scope, ...). Deliberately exact-token, not substring.
  function silenceMatches(silence, alert) {
    if (silence.event && silence.event !== alert.event) return false;
    if (!silence.target) return true;
    const candidates = new Set();
    const raw = String(alert.alert_key || "");
    if (raw) candidates.add(raw);
    for (const seg of raw.split(":")) if (seg) candidates.add(seg);
    const payload = alert.alert && typeof alert.alert === "object" ? alert.alert : null;
    if (payload) {
      for (const k of ["id", "tenant", "scope", "workload_id"]) {
        if (payload[k] != null && payload[k] !== "") candidates.add(String(payload[k]));
      }
    }
    return candidates.has(silence.target);
  }

  function activeSilences(t) {
    return store.runtimeAlertSilenceList().filter((s) => silenceState(s, t) === "active");
  }

  function collectSignalAlerts() {
    const out = [];
    let maintenanceSilenced = 0;
    const budgets = budgetAlerts()?.alerts ?? [];
    for (const a of budgets) {
      if (a.level !== "warning" && a.level !== "exceeded") continue;
      out.push({
        event: "budget",
        alert_key: `budget:${a.scope}:${a.id}:${a.level}`,
        level: a.level,
        alert: a,
      });
    }
    const objects = managedInfra()?.objects ?? [];
    for (const o of objects) {
      if (MANAGED_INFRA_ALERT_STATUSES.includes(o.status)) {
        out.push({
          event: "managed_infra",
          alert_key: `managed_infra:${o.id}:${o.status}`,
          level: "warning",
          alert: {
            scope: "managed_infra", id: o.id, display_name: o.display_name, kind: o.kind, owner: o.owner,
            status: o.status, status_reason: o.status_reason ?? null, probed_at: o.probed_at ?? null,
          },
        });
      }
      // v12: thresholds only fire when declared AND evaluated against an ok
      // reading (evaluateThresholds); undeclared/no_data never reaches here.
      const ts = o.threshold_status;
      if (ts?.sla?.state === "breached") {
        out.push({
          event: "managed_sla_breach",
          alert_key: `managed_sla_breach:${o.id}`,
          level: "warning",
          alert: {
            scope: "managed_sla_breach", id: o.id, display_name: o.display_name, kind: o.kind, owner: o.owner,
            availability: ts.sla.value, threshold: ts.sla.threshold, probed_at: o.probed_at ?? null,
          },
        });
      }
      if (ts?.cost?.state === "breached") {
        out.push({
          event: "managed_cost_threshold",
          alert_key: `managed_cost_threshold:${o.id}:${ts.cost.period}`,
          level: "warning",
          alert: {
            scope: "managed_cost_threshold", id: o.id, display_name: o.display_name, kind: o.kind, owner: o.owner,
            cost_usd: ts.cost.value, threshold_usd: ts.cost.threshold, period: ts.cost.period, probed_at: o.probed_at ?? null,
          },
        });
      }
    }
    // v10 quality signals are projected from workload-plane.alertSignals():
    // only `online` workloads can alert (a paused workload is intentionally not
    // serving), health alerts only for unhealthy/unreachable, SLA breach only
    // when at least one accepted call finished and availability < target —
    // never inferred from no_data/unknown/no calls.
    const workloadRows = workloads()?.workloads ?? [];
    for (const w of workloadRows) {
      if (w.status !== "online") continue;
      const wAlerts = [];
      const hs = w.health?.status;
      if (WORKLOAD_HEALTH_ALERT_STATUSES.includes(hs)) {
        wAlerts.push({
          event: "workload_health",
          alert_key: `workload_health:${w.id}:${hs}`,
          level: "warning",
          alert: {
            scope: "workload_health", id: w.id, display_name: w.display_name, owner: w.owner, tenant: w.tenant,
            status: hs, status_reason: w.health?.reason ?? null, probed_at: w.health?.probed_at ?? null,
          },
        });
      }
      const sw = w.sla_window;
      const target = w.sla_target;
      if (typeof target === "number" && Number.isFinite(target) && sw && Number(sw.calls) > 0 && sw.availability != null && sw.availability < target) {
        wAlerts.push({
          event: "sla_breach",
          alert_key: `sla_breach:${w.id}:${sw.window_hours}h`,
          level: "warning",
          alert: {
            scope: "sla_breach", id: w.id, display_name: w.display_name, owner: w.owner, tenant: w.tenant,
            availability: sw.availability, target, window_hours: sw.window_hours,
            calls: sw.calls, ok: sw.ok, failed: sw.failed,
            window_start: sw.window_start, window_end: sw.window_end,
          },
        });
      }
      // v20: one alert per caller group whose 1h invocation error rate
      // breaches the fixed threshold (>=5 accepted/attempted invocations,
      // >=50% failed+rejected, authenticated caller kinds only).
      for (const b of (w.caller_error_breaches ?? [])) {
        const ckey = `${b.caller_kind || "caller"}:${b.key_id || b.caller || "unknown"}`;
        wAlerts.push({
          event: "caller_error_rate",
          alert_key: `caller_error_rate:${w.id}:${ckey}`,
          level: "warning",
          alert: {
            scope: "caller_error_rate", id: w.id, display_name: w.display_name, owner: w.owner, tenant: w.tenant,
            caller: b.caller, caller_kind: b.caller_kind, key_id: b.key_id,
            total: b.total, ok: b.ok, failed: b.failed, pending: b.pending, rejected: b.rejected,
            error_rate: b.error_rate, top_error_code: b.top_error_code, top_error_count: b.top_error_count,
            window_hours: w.caller_error_window_hours, window_start: w.caller_error_window_start, window_end: w.caller_error_window_end,
            min_calls: w.caller_error_min_calls, threshold: w.caller_error_threshold,
          },
        });
      }
      // v20: active leases whose heartbeat is older than the default stale
      // threshold (90s) while the lease itself has not yet expired.
      for (const sl of (w.stale_leases ?? [])) {
        wAlerts.push({
          event: "lease_stale",
          alert_key: `lease_stale:${w.id}:${sl.lease_id}`,
          level: "warning",
          alert: {
            scope: "lease_stale", id: w.id, display_name: w.display_name, owner: w.owner, tenant: w.tenant,
            lease_id: sl.lease_id, holder: sl.holder, lease_tenant: sl.tenant,
            heartbeat_at: sl.heartbeat_at, heartbeat_age_ms: sl.heartbeat_age_ms,
            expires_at: sl.expires_at, expires_in_ms: sl.expires_in_ms,
            threshold_secs: sl.threshold_secs,
          },
        });
      }
      // v20: active caller credentials expiring within the default warning
      // window (168h). alert_key includes expires_at so re-issuing a key with
      // a new expiry is a distinct alert rather than suppressed by cooldown.
      for (const k of (w.expiring_keys ?? [])) {
        wAlerts.push({
          event: "caller_key_expiring",
          alert_key: `caller_key_expiring:${w.id}:${k.key_id}:${k.expires_at}`,
          level: "warning",
          alert: {
            scope: "caller_key_expiring", id: w.id, display_name: w.display_name, owner: w.owner, tenant: w.tenant,
            key_id: k.key_id, label: k.label, key_tenant: k.tenant,
            expires_at: k.expires_at, hours_remaining: k.hours_remaining,
            alert_window_hours: k.alert_window_hours,
          },
        });
      }
      // v16/v20: an active maintenance window auto-silences this workload's
      // fresh quality/ops alerts (workload_health, sla_breach, caller_error_rate,
      // lease_stale, caller_key_expiring). They are dropped before cooldown and
      // delivery (no row, no audit) and counted in maintenance_silenced; other
      // workloads and manual silences are untouched.
      if (w.maintenance_active) {
        maintenanceSilenced += wAlerts.length;
        continue;
      }
      out.push(...wAlerts);
    }
    return { alerts: out, maintenance_silenced: maintenanceSilenced };
  }

  function collectAlerts() {
    return collectAlertsWithSilences(now()).alerts;
  }

  function collectAlertsWithSilences(t) {
    const { alerts: raw, maintenance_silenced: maintenanceSilenced = 0 } = collectSignalAlerts();
    const silences = activeSilences(t);
    if (!silences.length) return { alerts: raw, silenced: 0, maintenance_silenced: maintenanceSilenced };
    const alerts = raw.filter((a) => !silences.some((s) => silenceMatches(s, a)));
    return { alerts, silenced: raw.length - alerts.length, maintenance_silenced: maintenanceSilenced };
  }

  // v16: per-webhook workload scope. Empty/absent list = all workloads (v15
  // behavior). Only alerts carrying a workload id (scope workload,
  // workload_health, sla_breach) can match; tenant-budget and managed-infra
  // alerts carry no workload id and are filtered out when the list is set.
  function alertWorkloadId(a) {
    const payload = a?.alert && typeof a.alert === "object" ? a.alert : null;
    if (!payload) return null;
    if (!WORKLOAD_SCOPED_ALERT_SCOPES.includes(payload.scope)) return null;
    return payload.id == null || payload.id === "" ? null : String(payload.id);
  }

  function hookAllowsWorkload(hook, a) {
    const filter = Array.isArray(hook?.workload_ids) ? hook.workload_ids : [];
    if (filter.length === 0) return true;
    const wid = alertWorkloadId(a);
    return wid != null && filter.includes(wid);
  }

  async function attemptSend(hook, {
    event, alert_key, level, alert,
    jobId = null, attemptNumber = 1, maxAttempts: attemptCap = null,
    payloadRaw = null, payloadObj = null, replayOf = null,
  }) {
    const t = now();
    const job = jobId ? String(jobId) : `wxad_${ulid()}`;
    const attempt = Math.max(1, Number(attemptNumber) || 1);
    const cap = Math.max(1, Number(attemptCap) || hookMaxAttempts(hook));
    let payload = null;
    let raw;
    if (typeof payloadRaw === "string") {
      raw = payloadRaw;
      try { payload = JSON.parse(raw); } catch { payload = null; }
    } else {
      payload = payloadObj ?? {
        contract: "wanxing-runtime.v1",
        id: job,
        event,
        alert_key,
        level,
        generated_at: t,
        alert,
        ...(replayOf ? { replayed_from: replayOf } : {}),
      };
      raw = JSON.stringify(payload);
    }
    const rowId = attempt === 1 ? job : `wxad_${ulid()}`;
    const headers = {
      "content-type": "application/json",
      "user-agent": "wanxing-runtime-alerts/1",
      "x-wanxing-event": event,
      "x-wanxing-delivery": job,
      "x-wanxing-attempt": String(attempt),
      "x-wanxing-timestamp": String(t),
      [SIGNATURE_HEADER]: signAlertPayload(hook.secret, raw),
    };
    const startedAt = Date.now();
    let status = "failed";
    let httpStatus = null;
    let error = null;
    try {
      const res = await doFetch(hook.url, {
        method: "POST",
        headers,
        body: raw,
        signal: AbortSignal.timeout(sendTimeoutMs),
      });
      httpStatus = Number.isInteger(res?.status) ? res.status : null;
      if (res && res.ok) {
        status = "delivered";
      } else {
        error = `http_${httpStatus ?? "unknown"}`;
      }
    } catch (e) {
      const msg = String(e?.message ?? e ?? "fetch_failed");
      error = msg.length > 200 ? `${msg.slice(0, 200)}…` : msg;
    }
    const durationMs = Math.max(0, Date.now() - startedAt);
    let retryState = "delivered";
    let nextAttemptAt = null;
    let deadLetteredAt = null;
    if (status !== "delivered") {
      if (attempt < cap) {
        retryState = "scheduled";
        nextAttemptAt = t + backoffMs(attempt, hookRetryBaseMs(hook));
      } else {
        retryState = "dead_letter";
        deadLetteredAt = t;
      }
    }
    const delivery = store.runtimeAlertDeliveryAdd({
      id: rowId,
      job_id: job,
      webhook_id: hook.id,
      event,
      alert_key,
      level,
      status,
      http_status: httpStatus,
      error,
      attempted_at: t,
      duration_ms: durationMs,
      payload_json: raw,
      attempt_number: attempt,
      max_attempts: cap,
      retry_state: retryState,
      next_attempt_at: nextAttemptAt,
      dead_lettered_at: deadLetteredAt,
      replay_of: replayOf,
    });
    store.runtimeAlertWebhookTouch(hook.id, { lastAttemptAt: t, lastStatus: status, lastError: error });
    return deliveryView(delivery, t);
  }

  async function dispatchAll() {
    const t = now();
    const allHooks = store.runtimeAlertWebhookList();
    const hooks = allHooks.filter((h) => h.enabled);
    const hookById = new Map(allHooks.map((h) => [h.id, h]));
    const summary = {
      generated_at: t, evaluated: 0, attempted: 0, delivered: 0, failed: 0, skipped: 0, silenced: 0,
      maintenance_silenced: 0, workload_filtered: 0,
      retried: 0, retry_delivered: 0, retry_failed: 0, dead_lettered: 0,
    };

    // 1) Due retries first: a successful retry refreshes the webhook last
    // attempt and therefore naturally suppresses a duplicate fresh alert in
    // the same pass (cooldown from delivery).
    const due = store.runtimeAlertDeliveryDueRetries(t);
    for (const row of due) {
      const hook = hookById.get(row.webhook_id);
      if (!hook) {
        store.runtimeAlertDeliveryMarkDeadLetter(row.id, { deadLetteredAt: t, error: "webhook_removed" });
        summary.dead_lettered += 1;
        continue;
      }
      // v14: a disabled webhook keeps pending retries scheduled; re-enabling
      // lets the next dispatch resume them instead of losing them to dead_letter.
      if (!hook.enabled) {
        summary.skipped += 1;
        continue;
      }
      if (!store.runtimeAlertDeliveryMarkRetryAttempted(row.id)) continue;
      summary.retried += 1;
      try {
        const delivery = await attemptSend(hook, {
          event: row.event,
          alert_key: row.alert_key,
          level: row.level,
          jobId: row.job_id || row.id,
          attemptNumber: Number(row.attempt_number || 1) + 1,
          maxAttempts: row.max_attempts,
          payloadRaw: row.payload ? JSON.stringify(row.payload) : null,
          replayOf: row.replay_of ?? null,
        });
        if (delivery.status === "delivered") summary.retry_delivered += 1;
        else {
          summary.retry_failed += 1;
          if (delivery.state === "dead_letter") summary.dead_lettered += 1;
        }
      } catch (e) {
        summary.retry_failed += 1;
        log(`alert webhook ${row.webhook_id} retry error: ${e?.message ?? e}`);
      }
    }

    // 2) Fresh alert scan with cooldown + silences.
    const { alerts, silenced, maintenance_silenced: maintenanceSilenced = 0 } = collectAlertsWithSilences(t);
    summary.evaluated = alerts.length;
    summary.silenced = silenced;
    summary.maintenance_silenced = maintenanceSilenced;
    if (!hooks.length) return summary;
    for (const hook of hooks) {
      for (const a of alerts) {
        if (!hook.events.includes(a.event)) continue;
        if (!hookAllowsWorkload(hook, a)) {
          summary.workload_filtered += 1;
          continue;
        }
        const last = store.runtimeAlertLastAttemptAt(hook.id, a.alert_key);
        if (last != null && t - last < hook.cooldown_secs * 1000) {
          summary.skipped += 1;
          continue;
        }
        summary.attempted += 1;
        try {
          const delivery = await attemptSend(hook, a);
          if (delivery.status === "delivered") summary.delivered += 1;
          else {
            summary.failed += 1;
            if (delivery.state === "dead_letter") summary.dead_lettered += 1;
          }
        } catch (e) {
          summary.failed += 1;
          log(`alert webhook ${hook.id} attempt error: ${e?.message ?? e}`);
        }
      }
    }
    return summary;
  }

  async function sendTest(id) {
    const key = String(id || "").trim();
    const hook = store.runtimeAlertWebhookGet(key);
    if (!hook) {
      return { ok: false, status: 404, error: errorBody("ALERT_WEBHOOK_NOT_FOUND", `unknown alert webhook: ${key}`) };
    }
    const delivery = await attemptSend(hook, {
      event: "test",
      alert_key: `test:${hook.id}`,
      level: "info",
      alert: {
        scope: "test", id: hook.id, display_name: hook.label,
        message: "test alert from wanxing runtime plane",
      },
    });
    return { ok: true, status: 200, delivery };
  }

  // v12: manually replay a dead-letter/failed delivery. A retry-pending or
  // already-delivered row is rejected (never silent duplicate sends). Replay
  // creates a new delivery job with a fresh id and re-signs the payload; the
  // original alert content and webhook are reused and the new job records
  // replay_of for traceability.
  async function replayDelivery(id, { actor = "service" } = {}) {
    const key = String(id || "").trim();
    const raw = store.runtimeAlertDeliveryGet(key);
    if (!raw) {
      return { ok: false, status: 404, error: errorBody("ALERT_DELIVERY_NOT_FOUND", `unknown alert delivery: ${key}`) };
    }
    const row = deliveryView(raw, now());
    if (row.status === "delivered" || row.state === "delivered") {
      return { ok: false, status: 409, error: errorBody("ALERT_DELIVERY_NOT_REPLAYABLE", "delivered delivery cannot be replayed", { id: key, state: row.state }) };
    }
    if (row.retry_state === "scheduled" || row.state === "retrying") {
      return { ok: false, status: 409, error: errorBody("ALERT_DELIVERY_RETRY_PENDING", "delivery is still scheduled for retry; dispatch or wait for the retry window", { id: key, state: row.state, next_attempt_at: row.next_attempt_at }) };
    }
    if (row.retry_state === "superseded" || row.state === "superseded") {
      return { ok: false, status: 409, error: errorBody("ALERT_DELIVERY_NOT_REPLAYABLE", "superseded delivery attempt was replaced by a later retry; replay the latest dead-letter row for its job instead", { id: key, state: row.state, job_id: row.job_id }) };
    }
    const hook = store.runtimeAlertWebhookGet(row.webhook_id);
    if (!hook || !hook.enabled) {
      return { ok: false, status: 404, error: errorBody("ALERT_WEBHOOK_NOT_FOUND", `alert webhook no longer exists: ${row.webhook_id}`) };
    }
    let original = null;
    if (raw.payload && typeof raw.payload === "object") original = raw.payload;
    else {
      try { original = JSON.parse(raw.payload_json || "null"); } catch { original = null; }
    }
    const originalJob = row.job_id || row.id;
    const t = now();
    const newJobId = `wxad_${ulid()}`;
    const payloadObj = {
      contract: "wanxing-runtime.v1",
      id: newJobId,
      event: row.event,
      alert_key: row.alert_key,
      level: row.level,
      generated_at: t,
      alert: original && typeof original === "object" ? original.alert : null,
      replayed_from: originalJob,
    };
    const delivery = await attemptSend(hook, {
      event: row.event,
      alert_key: row.alert_key,
      level: row.level,
      jobId: newJobId,
      attemptNumber: 1,
      maxAttempts: hookMaxAttempts(hook, row.max_attempts),
      payloadObj,
      replayOf: originalJob,
    });
    log(`alert delivery ${originalJob} replayed by ${String(actor || "service").slice(0, 200)} as ${newJobId}`);
    return { ok: true, status: 200, replayed_from: originalJob, delivery };
  }

  // Runtime plane v13: replay every unreplayed dead letter of one webhook
  // (oldest first, bounded by limit 1..100, default 20). Each item reuses
  // replayDelivery so payload/signature/replay_of semantics stay identical.
  // Dead letters that already spawned a replay job are excluded by the store
  // query, so repeated calls never duplicate sends.
  async function replayDeadLetters(webhookId, { limit, actor = "service" } = {}) {
    const wid = String(webhookId || "").trim();
    let lim = 20;
    if (limit !== undefined && limit !== null && limit !== "") {
      const n = Number(limit);
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        return { ok: false, status: 400, error: errorBody("INVALID_REPLAY_REQUEST", "limit must be an integer 1..100") };
      }
      lim = n;
    }
    const hook = store.runtimeAlertWebhookGet(wid);
    if (!hook || !hook.enabled) {
      return { ok: false, status: 404, error: errorBody("ALERT_WEBHOOK_NOT_FOUND", `alert webhook not found or disabled: ${wid}`) };
    }
    const candidates = store.runtimeAlertDeliveryDeadLetters(wid, lim);
    const jobs = [];
    const failures = [];
    for (const raw of candidates) {
      const res = await replayDelivery(raw.id, { actor });
      if (res.ok) {
        jobs.push({
          delivery_id: raw.id,
          replayed_from: res.replayed_from,
          job_id: res.delivery?.job_id || res.delivery?.id || null,
          state: res.delivery?.state || null,
        });
      } else {
        failures.push({
          delivery_id: raw.id,
          job_id: raw.job_id || raw.id,
          status: res.status,
          error: res.error,
        });
      }
    }
    const t = now();
    log(`alert webhook ${wid}: batch replay found=${candidates.length} replayed=${jobs.length} failed=${failures.length}`);
    return {
      ok: true,
      status: 200,
      body: {
        generated_at: t,
        webhook_id: wid,
        found: candidates.length,
        replayed: jobs.length,
        failed: failures.length,
        jobs,
        failures,
      },
    };
  }

  // Runtime plane v21: alert delivery observability. Lists accept explicit
  // webhook/event/state/time filters, stats aggregate a bounded trailing
  // window, and export writes the same filtered rows as spreadsheet-safe CSV.
  function alertDeliveryParseTime(value) {
    if (value === undefined || value === null || value === "") return null;
    const s = String(value).trim();
    const n = Number(s);
    if (Number.isFinite(n)) return Math.trunc(n);
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) ? parsed : NaN;
  }

  function alertDeliveryCsvCell(value) {
    let text = value == null ? "" : String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function parseAlertDeliveryFilters(query = {}) {
    const errors = [];
    const webhookRaw = query.webhook_id ?? query.webhookId;
    const webhookId = webhookRaw == null || String(webhookRaw).trim() === "" ? null : String(webhookRaw).trim();
    if (webhookId && webhookId.length > 100) errors.push("webhook_id must be <=100 characters");
    const eventRaw = query.event;
    const event = eventRaw == null || String(eventRaw).trim() === "" ? null : String(eventRaw).trim();
    if (event && !ALERT_WEBHOOK_EVENTS.includes(event) && event !== "test") {
      errors.push(`event must be one of ${[...ALERT_WEBHOOK_EVENTS, "test"].join(", ")}`);
    }
    const stateRaw = query.state;
    const state = stateRaw == null || String(stateRaw).trim() === "" ? null : String(stateRaw).trim();
    if (state && !ALERT_DELIVERY_STATES.includes(state)) {
      errors.push(`state must be one of ${ALERT_DELIVERY_STATES.join(", ")}`);
    }
    const since = alertDeliveryParseTime(query.since);
    const until = alertDeliveryParseTime(query.until);
    if (Number.isNaN(since) || Number.isNaN(until)) {
      errors.push("since/until must be epoch milliseconds or an ISO-8601 timestamp");
    } else if (since != null && until != null && since > until) {
      errors.push("since must be <= until");
    }
    if (errors.length) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUERY", errors[0], { details: errors }) };
    }
    return { ok: true, value: { webhookId, event, state, since, until } };
  }

  function deliveryStateSummary(rows) {
    const summary = { total: rows.length, delivered: 0, retrying: 0, dead_letter: 0, superseded: 0 };
    for (const d of rows) summary[d.state] = (summary[d.state] ?? 0) + 1;
    return summary;
  }

  function deliveryRate(delivered, total) {
    return total > 0 ? Number((delivered / total).toFixed(4)) : 0;
  }

  function deliveries(query = {}) {
    const rawLimit = query.limit;
    const n = Math.max(1, Math.min(Number(rawLimit) || 50, 500));
    const parsed = parseAlertDeliveryFilters(query);
    if (!parsed.ok) return parsed;
    const { webhookId, event, state, since, until } = parsed.value;
    const t = now();
    // State is derived in deliveryView (status + retry_state), so a state
    // filter scans matching rows then slices; other queries stay limit-pushed.
    const matched = store.runtimeAlertDeliveriesQuery({
      webhookId, event, since, until, limit: state ? null : n,
    }).map((r) => deliveryView(r, t));
    const filtered = state ? matched.filter((d) => d.state === state) : matched;
    const rows = filtered.slice(0, n);
    const summary = deliveryStateSummary(rows);
    return {
      ok: true, status: 200,
      body: {
        generated_at: t,
        summary,
        filters: { webhook_id: webhookId, event, state, since, until, limit: n },
        deliveries: rows,
      },
    };
  }

  function deliveryStats(query = {}) {
    const rawHours = query.window_hours === undefined || query.window_hours === "" ? "24" : String(query.window_hours).trim();
    if (!/^\d+$/.test(rawHours)) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUERY", "window_hours must be an integer between 1 and 720") };
    }
    const windowHours = Number(rawHours);
    if (windowHours < 1 || windowHours > 720) {
      return { ok: false, status: 400, error: errorBody("INVALID_QUERY", "window_hours must be an integer between 1 and 720") };
    }
    const parsed = parseAlertDeliveryFilters({ webhook_id: query.webhook_id });
    if (!parsed.ok) return parsed;
    const webhookId = parsed.value.webhookId;
    const t = now();
    const since = t - windowHours * 3_600_000;
    const rows = store.runtimeAlertDeliveriesQuery({ webhookId, since, until: t }).map((r) => deliveryView(r, t));
    const summary = deliveryStateSummary(rows);
    summary.delivery_rate = deliveryRate(summary.delivered, summary.total);

    const group = (keyOf, decorate) => {
      const map = new Map();
      for (const d of rows) {
        const key = keyOf(d);
        if (!map.has(key)) {
          map.set(key, { ...decorate(key, d), total: 0, delivered: 0, retrying: 0, dead_letter: 0, superseded: 0 });
        }
        const g = map.get(key);
        g.total += 1;
        g[d.state] = (g[d.state] ?? 0) + 1;
      }
      for (const g of map.values()) g.delivery_rate = deliveryRate(g.delivered, g.total);
      return map;
    };

    const eventMap = group((d) => d.event, (key) => ({ event: key }));
    const byEvent = [...eventMap.values()].sort((a, b) => b.total - a.total || a.event.localeCompare(b.event));
    const webhookLabels = new Map(store.runtimeAlertWebhookList().map((w) => [w.id, w.label]));
    const webhookMap = group((d) => d.webhook_id, (key) => ({ webhook_id: key, label: webhookLabels.get(key) ?? null }));
    const byWebhook = [...webhookMap.values()].sort((a, b) => b.total - a.total || a.webhook_id.localeCompare(b.webhook_id));

    return {
      ok: true, status: 200,
      body: {
        contract: "wanxing-runtime.v1",
        generated_at: t,
        window_hours: windowHours,
        window: { since, until: t },
        filters: { webhook_id: webhookId },
        summary,
        by_event_total: byEvent.length,
        by_event: byEvent.slice(0, 20),
        by_webhook_total: byWebhook.length,
        by_webhook: byWebhook.slice(0, 20),
      },
    };
  }

  function exportDeliveriesCsv(query = {}) {
    const parsed = parseAlertDeliveryFilters(query);
    if (!parsed.ok) return parsed;
    const { webhookId, event, state, since, until } = parsed.value;
    const limitRaw = Number(query.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 5000) : 1000;
    const t = now();
    const all = store.runtimeAlertDeliveriesQuery({ webhookId, event, since, until }).map((r) => deliveryView(r, t));
    const filtered = state ? all.filter((d) => d.state === state) : all;
    const rows = filtered.slice(0, limit);
    const iso = (ms) => (ms == null ? "" : new Date(Number(ms)).toISOString());
    const header = [
      "id", "webhook_id", "event", "alert_key", "level", "state", "status",
      "http_status", "error", "attempted_at", "duration_ms", "attempt_number",
      "max_attempts", "retry_state", "next_attempt_at", "dead_lettered_at",
      "replay_of", "job_id",
    ];
    const lines = [header.join(",")];
    for (const d of rows) {
      lines.push([
        d.id, d.webhook_id, d.event, d.alert_key, d.level, d.state, d.status,
        d.http_status, d.error, iso(d.attempted_at), d.duration_ms, d.attempt_number,
        d.max_attempts, d.retry_state, iso(d.next_attempt_at), iso(d.dead_lettered_at),
        d.replay_of, d.job_id,
      ].map(alertDeliveryCsvCell).join(","));
    }
    return {
      ok: true, status: 200,
      csv: `\ufeff${lines.join("\r\n")}\r\n`,
      filename: `wanxing-alert-deliveries-${t}.csv`,
      total: filtered.length,
      shown: rows.length,
      limit,
      filters: { webhook_id: webhookId, event, state, since, until, limit },
    };
  }

  return {
    listWebhooks, createWebhook, updateWebhook, rotateWebhookSecret, removeWebhook, dispatchAll, sendTest,
    replayDelivery, replayDeadLetters, deliveries, deliveryStats, exportDeliveriesCsv,
    collectAlerts, listSilences, createSilence, cancelSilence,
  };
}