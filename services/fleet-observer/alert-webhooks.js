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

export const ALERT_WEBHOOK_EVENTS = ["budget", "managed_infra", "workload_health", "sla_breach"];
// Backward compatible default: existing callers that omit `events` keep the two
// v9 sources; the new v10 quality signals are opt-in.
export const ALERT_WEBHOOK_DEFAULT_EVENTS = ["budget", "managed_infra"];
export const ALERT_WEBHOOK_DEFAULT_COOLDOWN_SECS = 300;
export const ALERT_WEBHOOK_MAX_COOLDOWN_SECS = 86400;
export const ALERT_WEBHOOK_MIN_COOLDOWN_SECS = 0;
export const MANAGED_INFRA_ALERT_STATUSES = ["unhealthy", "unreachable"];
export const WORKLOAD_HEALTH_ALERT_STATUSES = ["unhealthy", "unreachable"];

const LABEL_MAX = 100;
const URL_MAX = 1000;
const SIGNATURE_HEADER = "x-wanxing-signature";

function errorBody(code, message, extra = {}) {
  return { error: { code, message, ...extra } };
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
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { label, url, events, cooldown_secs: cooldownSecs } };
}

function webhookView(row) {
  return {
    id: row.id,
    label: row.label,
    url: row.url,
    events: [...row.events],
    cooldown_secs: row.cooldown_secs,
    enabled: row.enabled,
    created_at: row.created_at,
    created_by: row.created_by,
    updated_at: row.updated_at,
    updated_by: row.updated_by,
    last_attempt_at: row.last_attempt_at,
    last_status: row.last_status,
    last_error: row.last_error,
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
  log = () => {},
} = {}) {
  const doFetch = fetchImpl ?? globalThis.fetch;
  const sendTimeoutMs = Math.max(100, Number(timeoutMs) || 5000);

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
      cooldown_secs: parsed.value.cooldown_secs,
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

  function removeWebhook(id) {
    const key = String(id || "").trim();
    const changed = store.runtimeAlertWebhookRemove(key);
    if (!changed) {
      return { ok: false, status: 404, error: errorBody("ALERT_WEBHOOK_NOT_FOUND", `unknown alert webhook: ${key}`) };
    }
    return { ok: true, status: 200, changed: true, id: key };
  }

  function collectAlerts() {
    const out = [];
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
      if (!MANAGED_INFRA_ALERT_STATUSES.includes(o.status)) continue;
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
    // v10 quality signals are projected from workload-plane.alertSignals():
    // only `online` workloads can alert (a paused workload is intentionally not
    // serving), health alerts only for unhealthy/unreachable, SLA breach only
    // when at least one accepted call finished and availability < target —
    // never inferred from no_data/unknown/no calls.
    const workloadRows = workloads()?.workloads ?? [];
    for (const w of workloadRows) {
      if (w.status !== "online") continue;
      const hs = w.health?.status;
      if (WORKLOAD_HEALTH_ALERT_STATUSES.includes(hs)) {
        out.push({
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
        out.push({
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
    }
    return out;
  }

  async function attemptSend(hook, { event, alert_key, level, alert }) {
    const t = now();
    const deliveryId = `wxad_${ulid()}`;
    const payload = {
      contract: "wanxing-runtime.v1",
      id: deliveryId,
      event,
      alert_key,
      level,
      generated_at: t,
      alert,
    };
    const raw = JSON.stringify(payload);
    const headers = {
      "content-type": "application/json",
      "user-agent": "wanxing-runtime-alerts/1",
      "x-wanxing-event": event,
      "x-wanxing-delivery": deliveryId,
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
    const delivery = store.runtimeAlertDeliveryAdd({
      id: deliveryId,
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
    });
    store.runtimeAlertWebhookTouch(hook.id, { lastAttemptAt: t, lastStatus: status, lastError: error });
    return delivery;
  }

  async function dispatchAll() {
    const t = now();
    const hooks = store.runtimeAlertWebhookList().filter((h) => h.enabled);
    const alerts = collectAlerts();
    const summary = { generated_at: t, evaluated: alerts.length, attempted: 0, delivered: 0, failed: 0, skipped: 0 };
    if (!hooks.length) return summary;
    for (const hook of hooks) {
      for (const a of alerts) {
        if (!hook.events.includes(a.event)) continue;
        const last = store.runtimeAlertLastAttemptAt(hook.id, a.alert_key);
        if (last != null && t - last < hook.cooldown_secs * 1000) {
          summary.skipped += 1;
          continue;
        }
        summary.attempted += 1;
        try {
          const delivery = await attemptSend(hook, a);
          if (delivery.status === "delivered") summary.delivered += 1;
          else summary.failed += 1;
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

  function deliveries({ limit = 50, webhookId = null } = {}) {
    const n = Math.max(1, Math.min(Number(limit) || 50, 500));
    const wid = webhookId ? String(webhookId).trim() : null;
    return {
      generated_at: now(),
      deliveries: store.runtimeAlertDeliveries({ limit: n, webhookId: wid }),
    };
  }

  return { listWebhooks, createWebhook, removeWebhook, dispatchAll, sendTest, deliveries, collectAlerts };
}