#!/usr/bin/env node
// ── runtime plane v8 tests: tenant budget + budget alerts + key scopes + managed-infra O3 ──
//
//   node --test scripts/test-runtime-v8.mjs
//
// Covers the v8 iteration end-to-end against a real observer app (SQLite
// fixture) and deterministic upstreams:
//   - tenant budget: aggregate spend across a tenant's priced workloads in the
//     UTC window; 429 TENANT_BUDGET_EXCEEDED + Retry-After on entry and explicit
//     lease; unpriced workloads and other tenants unaffected; rejected calls
//     never consume; clear restores; validation + capability gate.
//   - budget alerts: alert_percent validation, warning/exceeded levels,
//     GET /budget-alerts sorts exceeded first and summarizes; retired workloads
//     and unconfigured budgets never appear.
//   - caller-key scopes: methods + path_prefixes allowlist, 403 KEY_SCOPE_DENIED
//     with rejected trace and no lease/metering/cost; unrestricted legacy keys
//     unchanged; invalid permissions rejected; platform token unaffected.
//   - managed-infra O3: capacity/usage readings collected and counted in
//     summary.capacity_reported/usage_reported; re-pointing; board summary.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v8-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v8-token";
const START = Date.UTC(2027, 0, 10, 12, 0, 0); // 2027-01-10T12:00:00Z

function makeClock(start = START) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; return t; } };
}

async function harness({ clock = makeClock(), disabledCapabilities = "" } = {}) {
  const obs = createObserver({
    dataRoot: path.join(tmp, `d-${Math.random().toString(36).slice(2)}`),
    ingestToken: TOKEN,
    now: clock.now,
    leaseSweepIntervalMs: 25,
    workloadHealthIntervalMs: 3_600_000,
    managedInfraIntervalMs: 3_600_000,
    disabledCapabilities,
  });
  const srv = http.createServer(obs.app);
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    obs.close();
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  };
  return { obs, srv, base, clock, close };
}

async function upstream() {
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      const u = new URL(req.url, "http://local");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: u.pathname, method: req.method }));
    });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${srv.address().port}`,
    async close() {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    },
  };
}

async function managedUpstream() {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://local");
    if (u.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } else if (u.pathname === "/capacity") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ cpu: { used: 4, limit: 8 }, memory_mb: 512 }));
    } else if (u.pathname === "/usage") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ calls_last_hour: 12 }));
    } else if (u.pathname === "/v2/capacity") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ cpu: { used: 2, limit: 8 } }));
    } else {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false }));
    }
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${srv.address().port}`,
    async close() {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    },
  };
}

async function call(base, method, p, body, { token = TOKEN, headers: extraHeaders = {} } = {}) {
  const headers = { ...extraHeaders, ...(token ? { authorization: `Bearer ${token}` } : {}) };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${p}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  return { status: res.status, headers: res.headers, json, text };
}

function decl(id, entryUrl, extra = {}) {
  return {
    id,
    kind: "agent-service",
    display_name: `Demo ${id}`,
    owner: "platform",
    tenant: "tenant-a",
    entry_url: entryUrl,
    requirements: { health_url: "/health", timeout_ms: 5000, concurrency: 4, replicas: 1 },
    unit_price_usd: 0.002,
    ...extra,
  };
}

const entryPath = (id, suffix = "") => `/api/fleet/v1/workloads/${id}/entry${suffix}`;

test("runtime plane v8: tenant budget aggregates spend across priced workloads, blocks with 429 TENANT_BUDGET_EXCEEDED (entry + lease, rejected trace, no spend), leaves unpriced/other tenants alone, resets and clears; alerts expose warning/exceeded", async () => {
  const clock = makeClock();
  const up = await upstream();
  const h = await harness({ clock });
  try {
    for (const [id, extra] of [
      ["wx-v8-ta-pricey", { tenant: "tenant-a", unit_price_usd: 0.01 }],
      ["wx-v8-ta-cheap", { tenant: "tenant-a", unit_price_usd: 0.002 }],
      ["wx-v8-ta-free", { tenant: "tenant-a", unit_price_usd: null }],
      ["wx-v8-tb", { tenant: "tenant-b", unit_price_usd: 0.001 }],
    ]) {
      const r = await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, up.base, extra));
      assert.equal(r.status, 201, r.text);
    }

    // Unconfigured tenant budget is honest: configured=false, alert none, no spend.
    const before = await call(h.base, "GET", "/api/fleet/v1/tenants/tenant-a/budget");
    assert.equal(before.status, 200, before.text);
    assert.equal(before.json.budget.configured, false);
    assert.equal(before.json.budget.spent_usd, null);
    assert.equal(before.json.budget.alert.level, "none");
    const alertsBefore = await call(h.base, "GET", "/api/fleet/v1/budget-alerts");
    assert.equal(alertsBefore.status, 200, alertsBefore.text);
    assert.deepEqual(alertsBefore.json.alerts, []);
    assert.equal(alertsBefore.json.summary.total, 0);

    // Validation.
    for (const bad of [
      { limit_usd: 0, period: "daily" },
      { limit_usd: -1, period: "daily" },
      { limit_usd: "1", period: "daily" },
      { limit_usd: 1, period: "weekly" },
      { limit_usd: 1, period: "daily", alert_percent: 0 },
      { limit_usd: 1, period: "daily", alert_percent: 101 },
      { limit_usd: 1, period: "daily", alert_percent: "80" },
      { limit_usd: 1, period: "daily", extra: true },
    ]) {
      const r = await call(h.base, "PUT", "/api/fleet/v1/tenants/tenant-a/budget", bad);
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.equal(r.json.error.code, "INVALID_BUDGET");
    }
    const badTenant = await call(h.base, "PUT", "/api/fleet/v1/tenants/bad%20tenant/budget", { limit_usd: 1, period: "daily" });
    assert.equal(badTenant.status, 400);
    assert.equal(badTenant.json.error.code, "INVALID_BUDGET");

    // Tenant-a daily budget $0.026 with alert at 40%. One $0.01 call = 38.46% (ok);
    // adding a $0.002 call = 46.15% (warning); filling to exactly $0.026 =
    // 100% (exceeded); the next priced call is refused.
    const set = await call(h.base, "PUT", "/api/fleet/v1/tenants/tenant-a/budget", { limit_usd: 0.026, period: "daily", alert_percent: 40 }, { headers: { "x-wanxing-actor": "ops@example.com" } });
    assert.equal(set.status, 200, set.text);
    assert.equal(set.json.budget.configured, true);
    assert.equal(set.json.budget.limit_usd, 0.026);
    assert.equal(set.json.budget.alert_percent, 40);
    assert.equal(set.json.budget.spent_usd, 0);
    assert.equal(set.json.budget.alert.level, "ok");
    assert.equal(set.json.budget.updated_by, "ops@example.com");

    let r = await call(h.base, "GET", entryPath("wx-v8-ta-pricey"));
    assert.equal(r.status, 200, r.text);
    let view = await call(h.base, "GET", "/api/fleet/v1/tenants/tenant-a/budget");
    assert.equal(view.json.budget.spent_usd, 0.01);
    assert.equal(view.json.budget.calls_in_period, 1);
    assert.equal(view.json.budget.alert.level, "ok");
    assert.equal(view.json.budget.alert.percent_used, 38.4615);
    assert.equal(view.json.budget.by_workload[0].workload_id, "wx-v8-ta-pricey");
    assert.equal(view.json.budget.by_workload[0].spent_usd, 0.01);

    r = await call(h.base, "GET", entryPath("wx-v8-ta-cheap"));
    assert.equal(r.status, 200, r.text);
    view = await call(h.base, "GET", "/api/fleet/v1/tenants/tenant-a/budget");
    assert.equal(view.json.budget.spent_usd, 0.012);
    assert.equal(view.json.budget.calls_in_period, 2);
    assert.equal(view.json.budget.alert.level, "warning", ">= 40% but below cap is warning");
    assert.equal(view.json.budget.exceeded, false);

    // six more cheap calls fill the cap exactly: 0.012 + 0.012 = 0.024 -> 7 cheap calls total
    for (let i = 0; i < 5; i++) {
      r = await call(h.base, "GET", entryPath("wx-v8-ta-cheap"));
      assert.equal(r.status, 200, r.text);
    }
    // spent = 0.01 + 0.012 = 0.022; one more cheap call -> 0.024
    r = await call(h.base, "GET", entryPath("wx-v8-ta-cheap"));
    assert.equal(r.status, 200, r.text);
    view = await call(h.base, "GET", "/api/fleet/v1/tenants/tenant-a/budget");
    assert.equal(view.json.budget.spent_usd, 0.024);
    assert.equal(view.json.budget.calls_in_period, 8);
    assert.equal(view.json.budget.exceeded, false);
    // next cheap call projects 0.026 > 0.024? budget is 0.026, so 0.024+0.002=0.026 fits exactly.
    r = await call(h.base, "GET", entryPath("wx-v8-ta-cheap"));
    assert.equal(r.status, 200, r.text);
    view = await call(h.base, "GET", "/api/fleet/v1/tenants/tenant-a/budget");
    assert.equal(view.json.budget.spent_usd, 0.026);
    assert.equal(view.json.budget.calls_in_period, 9);
    assert.equal(view.json.budget.exceeded, true);
    assert.equal(view.json.budget.alert.level, "exceeded");
    assert.equal(view.json.budget.alert.percent_used, 100);
    assert.equal(view.json.budget.remaining_usd, 0);

    // Next priced call is blocked before any lease/invocation: 429 + Retry-After.
    const blocked = await call(h.base, "GET", entryPath("wx-v8-ta-cheap"));
    assert.equal(blocked.status, 429, blocked.text);
    assert.equal(blocked.json.error.code, "TENANT_BUDGET_EXCEEDED");
    assert.equal(blocked.json.error.tenant, "tenant-a");
    assert.equal(blocked.json.error.workload_id, "wx-v8-ta-cheap");
    assert.equal(blocked.json.error.limit_usd, 0.026);
    assert.equal(blocked.json.error.spent_usd, 0.026);
    assert.equal(blocked.json.error.unit_price_usd, 0.002);
    assert.equal(blocked.json.error.projected_usd, 0.028);
    assert.equal(blocked.json.error.period, "daily");
    assert.equal(blocked.json.error.resets_at, Date.UTC(2027, 0, 11));
    assert.ok(blocked.json.error.retry_after_sec >= 1);
    assert.equal(blocked.headers.get("retry-after"), String(blocked.json.error.retry_after_sec));

    // Explicit lease path hits the same tenant budget gate.
    const leaseBlocked = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-v8-ta-pricey", tenant: "tenant-a" });
    assert.equal(leaseBlocked.status, 429, leaseBlocked.text);
    assert.equal(leaseBlocked.json.error.code, "TENANT_BUDGET_EXCEEDED");

    // Blocked entry call: rejected trace, no spend, no accepted usage, no lease.
    const afterBlocked = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v8-ta-cheap");
    assert.equal(afterBlocked.json.usage.calls_total, 8);
    assert.equal(afterBlocked.json.usage.calls_rejected, 1);
    assert.equal(afterBlocked.json.cost.usd, 0.016);
    const rejected = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v8-ta-cheap/invocations?outcome=rejected");
    assert.equal(rejected.json.invocations[0].error_code, "TENANT_BUDGET_EXCEEDED");
    assert.equal(rejected.json.invocations[0].http_status, 429);
    assert.equal(rejected.json.invocations[0].cost.usd, null);
    const leases = await call(h.base, "GET", "/api/fleet/v1/leases?workload_id=wx-v8-ta-cheap");
    assert.equal(leases.json.leases.length, 8, "no lease for tenant-budget-blocked calls");
    assert.equal(leases.json.summary.active, 0);
    view = await call(h.base, "GET", "/api/fleet/v1/tenants/tenant-a/budget");
    assert.equal(view.json.budget.spent_usd, 0.026, "blocked calls never consume tenant budget");
    assert.equal(view.json.budget.calls_in_period, 9);

    // Unpriced workload in the same tenant is not blocked and contributes zero.
    const free = await call(h.base, "GET", entryPath("wx-v8-ta-free"));
    assert.equal(free.status, 200, free.text);
    view = await call(h.base, "GET", "/api/fleet/v1/tenants/tenant-a/budget");
    assert.equal(view.json.budget.spent_usd, 0.026);
    assert.ok(view.json.budget.by_workload.some((w) => w.workload_id === "wx-v8-ta-free" && w.priced === false && w.spent_usd === null));

    // Another tenant is untouched.
    const otherTenant = await call(h.base, "GET", entryPath("wx-v8-tb"));
    assert.equal(otherTenant.status, 200, otherTenant.text);

    // Workload-level alert + tenant exceeded alert appear in /budget-alerts,
    // exceeded sorted first.
    const wb = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v8-tb/budget", { limit_usd: 0.002, period: "monthly", alert_percent: 50 });
    assert.equal(wb.status, 200, wb.text);
    assert.equal(wb.json.budget.alert.level, "warning", "1 of 2 calls = 50% of limit is warning");
    const alerts = await call(h.base, "GET", "/api/fleet/v1/budget-alerts");
    assert.equal(alerts.status, 200, alerts.text);
    assert.equal(alerts.json.summary.total, 2);
    assert.equal(alerts.json.summary.exceeded, 1);
    assert.equal(alerts.json.summary.warning, 1);
    assert.equal(alerts.json.alerts[0].scope, "tenant");
    assert.equal(alerts.json.alerts[0].id, "tenant-a");
    assert.equal(alerts.json.alerts[0].level, "exceeded");
    assert.equal(alerts.json.alerts[1].scope, "workload");
    assert.equal(alerts.json.alerts[1].id, "wx-v8-tb");
    assert.equal(alerts.json.alerts[1].level, "warning");

    const listed = await call(h.base, "GET", "/api/fleet/v1/tenant-budgets");
    assert.equal(listed.status, 200, listed.text);
    assert.equal(listed.json.budgets.length, 1);
    assert.equal(listed.json.budgets[0].tenant, "tenant-a");

    // Next UTC day resets the tenant window automatically.
    clock.advance(86_400_000);
    const nextDay = await call(h.base, "GET", "/api/fleet/v1/tenants/tenant-a/budget");
    assert.equal(nextDay.json.budget.spent_usd, 0);
    assert.equal(nextDay.json.budget.calls_in_period, 0);
    assert.equal(nextDay.json.budget.exceeded, false);
    assert.equal(nextDay.json.budget.alert.level, "ok");
    const resetCall = await call(h.base, "GET", entryPath("wx-v8-ta-cheap"));
    assert.equal(resetCall.status, 200, resetCall.text);

    // Clear restores and removes the tenant alert.
    const cleared = await call(h.base, "POST", "/api/fleet/v1/tenants/tenant-a/budget/clear", {});
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(cleared.json.changed, true);
    assert.equal(cleared.json.budget.configured, false);
    assert.equal(cleared.json.budget.alert.level, "none");
    const clearedAgain = await call(h.base, "POST", "/api/fleet/v1/tenants/tenant-a/budget/clear", {});
    assert.equal(clearedAgain.json.changed, false);
  } finally {
    await h.close();
    await up.close();
  }
});

test("runtime plane v8: tenant budget capability gate returns 501 when admission_budgets is disabled", async () => {
  const h = await harness({ disabledCapabilities: "admission_budgets" });
  try {
    const put = await call(h.base, "PUT", "/api/fleet/v1/tenants/tenant-a/budget", { limit_usd: 1, period: "daily" });
    assert.equal(put.status, 501);
    assert.equal(put.json.error.code, "CAPABILITY_NOT_AVAILABLE");
    const alerts = await call(h.base, "GET", "/api/fleet/v1/budget-alerts");
    assert.equal(alerts.status, 501);
    const list = await call(h.base, "GET", "/api/fleet/v1/tenant-budgets");
    assert.equal(list.status, 501);
  } finally {
    await h.close();
  }
});

test("runtime plane v8: caller key permissions restrict methods + path prefixes, deny with 403 KEY_SCOPE_DENIED (rejected trace, no lease/cost), legacy keys stay unrestricted, malformed scopes rejected", async () => {
  const clock = makeClock();
  const up = await upstream();
  const h = await harness({ clock });
  try {
    const declared = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v8-scope", up.base, { unit_price_usd: 0.002 }));
    assert.equal(declared.status, 201, declared.text);

    // Invalid permissions are rejected with details, never partially stored.
    for (const bad of [
      { label: "x", permissions: "GET /health" },
      { label: "x", permissions: { methods: [] } },
      { label: "x", permissions: { methods: ["TRACE"] } },
      { label: "x", permissions: { methods: "GET" } },
      { label: "x", permissions: { path_prefixes: [] } },
      { label: "x", permissions: { path_prefixes: ["health"] } },
      { label: "x", permissions: { path_prefixes: ["/health?x=1"] } },
      { label: "x", permissions: { path_prefixes: ["/a/../b"] } },
      { label: "x", permissions: { path_prefixes: [123] } },
      { label: "x", permissions: { scopes: ["read"] } },
      { label: "x", permissions: { path_prefixes: Array.from({ length: 21 }, (_, i) => `/p${i}`) } },
    ]) {
      const r = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v8-scope/keys", bad);
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.equal(r.json.error.code, "INVALID_KEY_REQUEST");
      assert.ok(Array.isArray(r.json.error.details) && r.json.error.details.length > 0);
    }

    // Scoped key: GET only, /health and /docs prefixes.
    const scopedRes = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v8-scope/keys", {
      label: "reader", permissions: { methods: ["get"], path_prefixes: ["/health", "/docs/"] },
    });
    assert.equal(scopedRes.status, 201, scopedRes.text);
    const scoped = scopedRes.json;
    assert.equal(scoped.permissions.restricted, true);
    assert.deepEqual(scoped.permissions.methods, ["GET"]);
    assert.deepEqual(scoped.permissions.path_prefixes, ["/health", "/docs"]);
    assert.ok(scoped.key.startsWith("wxk_"));

    const keysList = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v8-scope/keys");
    assert.equal(keysList.json.keys[0].permissions.restricted, true);
    assert.deepEqual(keysList.json.keys[0].permissions.methods, ["GET"]);
    const detail = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v8-scope");
    const createdEvent = detail.json.events.find((e) => e.action === "key_created");
    assert.match(createdEvent.reason, /scoped GET \/health,\/docs/);

    // Allowed: GET /health, GET /health/live, GET /docs, GET /docs/api.
    for (const suffix of ["/health", "/health/live", "/docs", "/docs/api"]) {
      const r = await call(h.base, "GET", `${entryPath("wx-v8-scope", suffix)}`, undefined, { token: scoped.key });
      assert.equal(r.status, 200, `${suffix}: ${r.text}`);
    }
    // Denied: wrong method, wrong prefix, prefix boundary (/healthz), root.
    for (const [method, suffix] of [["POST", "/health"], ["GET", "/other"], ["GET", "/healthz"], ["GET", ""]]) {
      const r = await call(h.base, method, `${entryPath("wx-v8-scope", suffix)}`, method === "POST" ? { x: 1 } : undefined, { token: scoped.key });
      assert.equal(r.status, 403, `${method} ${suffix}: ${r.text}`);
      assert.equal(r.json.error.code, "KEY_SCOPE_DENIED");
      assert.equal(r.json.error.method, method);
      assert.deepEqual(r.json.error.allowed_methods, ["GET"]);
      assert.deepEqual(r.json.error.allowed_path_prefixes, ["/health", "/docs"]);
    }

    // Denied calls are rejected traces with key_id, no lease, no metering, no cost.
    const afterDenied = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v8-scope");
    assert.equal(afterDenied.json.usage.calls_total, 4, "only the allowed calls are usage");
    assert.equal(afterDenied.json.usage.calls_rejected, 4);
    assert.equal(afterDenied.json.cost.usd, 0.008);
    const rejected = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v8-scope/invocations?outcome=rejected");
    assert.equal(rejected.json.invocations.length, 4);
    assert.ok(rejected.json.invocations.every((i) => i.error_code === "KEY_SCOPE_DENIED" && i.caller_kind === "workload-key" && i.key_id === scoped.key_id && i.http_status === 403 && i.cost.usd === null));
    const leases = await call(h.base, "GET", "/api/fleet/v1/leases?workload_id=wx-v8-scope");
    assert.equal(leases.json.leases.length, 4, "no lease for scope-denied calls");
    assert.equal(leases.json.summary.active, 0);

    // Method-only scope normalizes case; path unrestricted.
    const methodOnly = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v8-scope/keys", { label: "poster", permissions: { methods: ["post"] } });
    assert.equal(methodOnly.status, 201, methodOnly.text);
    assert.deepEqual(methodOnly.json.permissions.methods, ["POST"]);
    assert.equal(methodOnly.json.permissions.path_prefixes, null);
    assert.equal((await call(h.base, "POST", entryPath("wx-v8-scope", "/anything"), { x: 1 }, { token: methodOnly.json.key })).status, 200);
    const postWrong = await call(h.base, "GET", entryPath("wx-v8-scope", "/anything"), undefined, { token: methodOnly.json.key });
    assert.equal(postWrong.status, 403);
    assert.equal(postWrong.json.error.code, "KEY_SCOPE_DENIED");

    // Path-only scope: any method allowed under the prefix.
    const pathOnly = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v8-scope/keys", { label: "health-only", permissions: { path_prefixes: ["/health"] } });
    assert.equal(pathOnly.status, 201, pathOnly.text);
    assert.equal(pathOnly.json.permissions.methods, null);
    assert.equal((await call(h.base, "POST", entryPath("wx-v8-scope", "/health"), { x: 1 }, { token: pathOnly.json.key })).status, 200);
    const pathWrong = await call(h.base, "GET", entryPath("wx-v8-scope", "/docs"), undefined, { token: pathOnly.json.key });
    assert.equal(pathWrong.status, 403);

    // Legacy / explicit unrestricted key: no restrictions.
    const openKey = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v8-scope/keys", { label: "open" });
    assert.equal(openKey.status, 201, openKey.text);
    assert.equal(openKey.json.permissions.restricted, false);
    assert.equal(openKey.json.permissions.methods, null);
    assert.equal(openKey.json.permissions.path_prefixes, null);
    assert.equal((await call(h.base, "GET", entryPath("wx-v8-scope", "/anything"), undefined, { token: openKey.json.key })).status, 200);
    const emptyScope = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v8-scope/keys", { label: "empty", permissions: {} });
    assert.equal(emptyScope.status, 201, emptyScope.text);
    assert.equal(emptyScope.json.permissions.restricted, false);

    // Platform service token is never scope-limited.
    assert.equal((await call(h.base, "POST", entryPath("wx-v8-scope", "/anything"), { x: 1 })).status, 200);
  } finally {
    await h.close();
    await up.close();
  }
});

test("runtime plane v8: managed-infra collects capacity/usage readings, re-points on re-post, and reports capacity_reported/usage_reported in snapshot + board summary", async () => {
  const clock = makeClock();
  const mup = await managedUpstream();
  const h = await harness({ clock });
  try {
    const first = await call(h.base, "POST", "/api/fleet/v1/managed-infra", {
      id: "wx-v8-infra", kind: "runner-fleet", display_name: "Runner Fleet", owner: "platform",
      endpoints: { health: `${mup.base}/health`, capacity: `${mup.base}/capacity`, usage: `${mup.base}/usage` },
    });
    assert.equal(first.status, 201, first.text);
    assert.equal(first.json.readings.capacity.state, "no_data");
    assert.equal(first.json.readings.usage.state, "no_data");

    const probed = await call(h.base, "POST", "/api/fleet/v1/managed-infra/wx-v8-infra/probe", {});
    assert.equal(probed.status, 200, probed.text);
    assert.equal(probed.json.status, "healthy");
    assert.equal(probed.json.readings.capacity.state, "ok");
    assert.deepEqual(probed.json.readings.capacity.data, { cpu: { used: 4, limit: 8 }, memory_mb: 512 });
    assert.equal(probed.json.readings.usage.state, "ok");
    assert.deepEqual(probed.json.readings.usage.data, { calls_last_hour: 12 });

    // Health-only second object reports no capacity/usage (never inferred).
    const second = await call(h.base, "POST", "/api/fleet/v1/managed-infra", {
      id: "wx-v8-infra-health", kind: "memory", display_name: "Memory", owner: "platform",
      endpoints: { health: `${mup.base}/health` },
    });
    assert.equal(second.status, 201, second.text);
    await call(h.base, "POST", "/api/fleet/v1/managed-infra/wx-v8-infra-health/probe", {});

    const snap = await call(h.base, "GET", "/api/fleet/v1/managed-infra");
    assert.equal(snap.status, 200, snap.text);
    assert.equal(snap.json.summary.total, 2);
    assert.equal(snap.json.summary.healthy, 2);
    assert.equal(snap.json.summary.capacity_reported, 1);
    assert.equal(snap.json.summary.usage_reported, 1);

    const board = await call(h.base, "GET", "/api/fleet/v1/board");
    assert.equal(board.status, 200, board.text);
    assert.equal(board.json.managed_infra.summary.capacity_reported, 1);
    assert.equal(board.json.managed_infra.summary.usage_reported, 1);

    // Re-post same id re-points capacity endpoint; caller keeps the same id.
    const repointed = await call(h.base, "POST", "/api/fleet/v1/managed-infra", {
      id: "wx-v8-infra", kind: "runner-fleet", display_name: "Runner Fleet v2", owner: "platform",
      endpoints: { health: `${mup.base}/health`, capacity: `${mup.base}/v2/capacity` },
    });
    assert.equal(repointed.status, 200, repointed.text);
    assert.equal(repointed.json.display_name, "Runner Fleet v2");
    assert.equal(repointed.json.endpoints.capacity, `${mup.base}/v2/capacity`);
    const reprobed = await call(h.base, "POST", "/api/fleet/v1/managed-infra/wx-v8-infra/probe", {});
    assert.equal(reprobed.status, 200, reprobed.text);
    assert.deepEqual(reprobed.json.readings.capacity.data, { cpu: { used: 2, limit: 8 } });
    assert.equal(reprobed.json.readings.usage.state, "no_data", "dropped usage endpoint stops reporting");
    const snap2 = await call(h.base, "GET", "/api/fleet/v1/managed-infra");
    assert.equal(snap2.json.summary.capacity_reported, 1);
    assert.equal(snap2.json.summary.usage_reported, 0);
  } finally {
    await h.close();
    await mup.close();
  }
});
