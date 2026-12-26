#!/usr/bin/env node
// ── runtime plane v10 tests: quality alerts + tenant quota reset + tenant audit ──
//
//   node --test scripts/test-runtime-v10.mjs
//
// Covers the v10 iteration against a real observer app (SQLite fixture) and
// local HTTP fakes:
//   - workload_health alerts: online + unhealthy/unreachable only; healthy,
//     paused, retired and no_data never alert; unhealthy -> unreachable new key
//     delivers immediately despite cooldown; signed payload and delivery log.
//   - sla_breach alerts: only online with finite sla_target, calls > 0 and
//     availability < target; no calls => no alert; paused workload excluded.
//   - backward compatible defaults: webhook created without events subscribes
//     only to budget + managed_infra; new events are opt-in.
//   - tenant quota reset: DELETE removes override, returns deployment defaults
//     with reset:true, idempotent reset:false and no audit row, invalid tenant
//     400 INVALID_QUOTA, enforcement falls back to defaults immediately.
//   - tenant audit: quota_set/quota_reset/tenant_budget_set/tenant_budget_clear;
//     newest first; tenant/action/since/until/limit filters; malformed 400
//     INVALID_QUERY; capability gate 501; unauthenticated 401.
//   - contract: alerts.events/default_events, tenant_audit_event fields,
//     status.tenant_actions.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");
const { signAlertPayload, validateWebhookInput } = await import("../services/fleet-observer/alert-webhooks.js");
const { TENANT_AUDIT_ACTIONS } = await import("../services/fleet-observer/workload-plane.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v10-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v10-token";
const START = Date.UTC(2027, 0, 12, 12, 0, 0);

function makeClock(start = START) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; return t; } };
}

async function harness({ clock = makeClock(), disabledCapabilities = "" } = {}) {
  const obs = createObserver({
    dataRoot: path.join(tmp, `d-${Math.random().toString(36).slice(2)}`),
    ingestToken: TOKEN,
    now: clock.now,
    leaseSweepIntervalMs: 3_600_000,
    workloadHealthIntervalMs: 3_600_000,
    managedInfraIntervalMs: 3_600_000,
    alertWebhookIntervalMs: 3_600_000,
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

async function slaUpstream() {
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      if (req.url.includes("/fail")) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, path: req.url }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url }));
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

async function alertTarget() {
  const requests = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, raw });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ received: true }));
    });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${srv.address().port}/hook`,
    requests,
    async close() {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    },
  };
}

async function healthServer() {
  let state = "healthy";
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") {
      if (state === "unreachable") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(state === "unhealthy" ? { ok: false, reason: "simulated outage" } : { ok: true }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${srv.address().port}`,
    setState: (s) => { state = s; },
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
    ...extra,
  };
}

test("v10 runtime quality alerts: workload_health + sla_breach, opt-in defaults, pause exclusion", async () => {
  const clock = makeClock();
  const up = await slaUpstream();
  const hs = await healthServer();
  const target = await alertTarget();
  const h = await harness({ clock });
  try {
    // Contract exposes the new events + tenant audit vocabulary.
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.equal(contract.status, 200, contract.text);
    assert.deepEqual(contract.json.alerts.events, ["budget", "managed_infra", "workload_health", "sla_breach", "managed_sla_breach", "managed_cost_threshold", "caller_error_rate", "lease_stale", "caller_key_expiring"]);
    assert.deepEqual(contract.json.alerts.default_events, ["budget", "managed_infra"]);
    assert.ok(contract.json.fields.tenant_audit_event.includes("tenant"));
    assert.deepEqual(contract.json.status.tenant_actions, TENANT_AUDIT_ACTIONS);

    // Default events stay backward compatible; new events are opt-in; bogus rejected.
    const validated = validateWebhookInput({ label: "default", url: target.url });
    assert.equal(validated.ok, true, JSON.stringify(validated.errors));
    assert.equal(validated.value.events.join(","), "budget,managed_infra");
    const bogus = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "bogus", url: target.url, events: ["workload_health", "nope"],
    });
    assert.equal(bogus.status, 400, bogus.text);
    assert.equal(bogus.json.error.code, "INVALID_ALERT_WEBHOOK");

    const hookA = (await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "quality", url: target.url, events: ["workload_health", "sla_breach"], cooldown_secs: 300,
    })).json;
    assert.ok(hookA.id && hookA.secret);
    assert.deepEqual(hookA.events, ["workload_health", "sla_breach"]);
    const hookBRes = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "legacy-default", url: target.url,
    });
    assert.equal(hookBRes.status, 201, hookBRes.text);
    const hookB = hookBRes.json;
    assert.deepEqual(hookB.events, ["budget", "managed_infra"]);

    // Declare an online workload with SLA target 0.99; no calls yet.
    const declared = await call(h.base, "POST", "/api/fleet/v1/workloads",
      decl("wx-v10-health", up.base, {
        sla_target: 0.99,
        requirements: { health_url: `${hs.base}/health`, timeout_ms: 5000, concurrency: 4, replicas: 1 },
      }));
    assert.equal(declared.status, 201, declared.text);

    // Healthy + no calls => evaluated 0, nothing dispatched (no inferred alert).
    let probe = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v10-health/probe", {});
    assert.equal(probe.status, 200, probe.text);
    assert.equal(probe.json.health.status, "healthy");
    let dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.status, 200, dispatch.text);
    assert.equal(dispatch.json.evaluated, 0);
    assert.equal(dispatch.json.attempted, 0);
    assert.equal(dispatch.json.skipped, 0);

    // Health degrades to unhealthy => workload_health alert delivered + signed.
    hs.setState("unhealthy");
    probe = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v10-health/probe", {});
    assert.equal(probe.json.health.status, "unhealthy");
    dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.evaluated, 1, "only hook A subscribes to workload_health");
    assert.equal(dispatch.json.attempted, 1);
    assert.equal(dispatch.json.delivered, 1);
    const unhealReq = target.requests.at(-1);
    assert.equal(unhealReq.headers["x-wanxing-event"], "workload_health");
    assert.equal(unhealReq.headers["x-wanxing-signature"], signAlertPayload(hookA.secret, unhealReq.raw));
    const unheal = JSON.parse(unhealReq.raw);
    assert.equal(unheal.alert_key, "workload_health:wx-v10-health:unhealthy");
    assert.equal(unheal.level, "warning");
    assert.equal(unheal.alert.scope, "workload_health");
    assert.equal(unheal.alert.id, "wx-v10-health");
    assert.equal(unheal.alert.status, "unhealthy");
    assert.equal(unheal.alert.status_reason, "simulated outage");

    // Same key within cooldown => skipped, no new HTTP request.
    const beforeSkip = target.requests.length;
    dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.attempted, 0);
    assert.ok(dispatch.json.skipped >= 1);
    assert.equal(target.requests.length, beforeSkip);

    // Escalation unhealthy -> unreachable gets a new key => immediate delivery.
    hs.setState("unreachable");
    probe = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v10-health/probe", {});
    assert.equal(probe.json.health.status, "unreachable");
    dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.attempted, 1, "escalation uses a new alert_key despite cooldown");
    assert.equal(dispatch.json.delivered, 1);
    const unreach = JSON.parse(target.requests.at(-1).raw);
    assert.equal(unreach.event, "workload_health");
    assert.equal(unreach.alert_key, "workload_health:wx-v10-health:unreachable");
    assert.equal(unreach.alert.status, "unreachable");

    // One ok + one failed call => availability 0.5 < 0.99 => sla_breach alert.
    const okCall = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v10-health/entry/ok");
    assert.equal(okCall.status, 200, okCall.text);
    const failCall = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v10-health/entry/fail");
    assert.equal(failCall.status, 500, failCall.text);
    dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.attempted, 1, "sla_breach is a new alert key");
    assert.equal(dispatch.json.delivered, 1);
    const slaReq = target.requests.at(-1);
    assert.equal(slaReq.headers["x-wanxing-event"], "sla_breach");
    assert.equal(slaReq.headers["x-wanxing-signature"], signAlertPayload(hookA.secret, slaReq.raw));
    const sla = JSON.parse(slaReq.raw);
    assert.equal(sla.alert_key, "sla_breach:wx-v10-health:24h");
    assert.equal(sla.alert.scope, "sla_breach");
    assert.equal(sla.alert.availability, 0.5);
    assert.equal(sla.alert.target, 0.99);
    assert.equal(sla.alert.window_hours, 24);
    assert.equal(sla.alert.calls, 2);
    assert.equal(sla.alert.ok, 1);
    assert.equal(sla.alert.failed, 1);
    assert.equal(typeof sla.alert.window_start, "number");
    assert.equal(typeof sla.alert.window_end, "number");

    // Health recovers; paused workload must never alert (even though the 24h
    // availability is still below target and cooldown expired).
    hs.setState("healthy");
    probe = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v10-health/probe", {});
    assert.equal(probe.json.health.status, "healthy");
    const paused = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v10-health/pause", { reason: "v10 test" });
    assert.equal(paused.status, 200, paused.text);
    clock.advance(301_000);
    dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.evaluated, 0, "paused workloads and healthy state produce no alerts");
    assert.equal(dispatch.json.attempted, 0);
    assert.equal(dispatch.json.skipped, 0);

    // Only hook A ever received quality events; hook B (default events) got none.
    const deliveries = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hookA.id}`);
    assert.equal(deliveries.status, 200, deliveries.text);
    assert.equal(deliveries.json.deliveries.length, 3);
    assert.deepEqual(deliveries.json.deliveries.map((d) => d.event).sort(),
      ["sla_breach", "workload_health", "workload_health"]);
    const deliveriesB = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hookB.id}`);
    assert.equal(deliveriesB.json.deliveries.length, 0);
  } finally {
    await h.close();
    await target.close();
    await hs.close();
    await up.close();
  }
});

test("v10 tenant quota reset: defaults, idempotent reset flag, invalid tenant, real throttle fallback", async () => {
  const clock = makeClock();
  const up = await slaUpstream();
  const h = await harness({ clock });
  try {
    const declared = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v10-quota", up.base));
    assert.equal(declared.status, 201, declared.text);

    const noAuth = await call(h.base, "DELETE", "/api/fleet/v1/tenants/tenant-b/quota", undefined, { token: null });
    assert.equal(noAuth.status, 401);

    // Configure tenant-b to 1 concurrent lease + 600 rpm; verify enforcement.
    const set = await call(h.base, "PUT", "/api/fleet/v1/tenants/tenant-b/quota",
      { max_concurrent_leases: 1, max_calls_per_minute: 600 }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(set.status, 200, set.text);
    assert.equal(set.json.source, "configured");
    assert.equal(set.json.max_concurrent_leases, 1);

    const lease1 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-v10-quota", tenant: "tenant-b" });
    assert.equal(lease1.status, 201, lease1.text);
    const lease2 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-v10-quota", tenant: "tenant-b" });
    assert.equal(lease2.status, 429, lease2.text);
    assert.equal(lease2.json.error.code, "TENANT_QUOTA_EXCEEDED");

    // DELETE removes the override => deployment defaults 8/240, reset:true.
    const reset = await call(h.base, "DELETE", "/api/fleet/v1/tenants/tenant-b/quota", undefined,
      { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(reset.status, 200, reset.text);
    assert.equal(reset.json.source, "default");
    assert.equal(reset.json.reset, true);
    assert.equal(reset.json.max_concurrent_leases, 8);
    assert.equal(reset.json.max_calls_per_minute, 240);

    // Enforcement immediately falls back to defaults: a second lease now succeeds.
    const lease3 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-v10-quota", tenant: "tenant-b" });
    assert.equal(lease3.status, 201, lease3.text);

    // Idempotent second DELETE: reset:false and no extra audit row.
    const auditAfterReset = await call(h.base, "GET", "/api/fleet/v1/tenant-audit?tenant=tenant-b");
    assert.equal(auditAfterReset.json.total, 2);
    const resetAgain = await call(h.base, "DELETE", "/api/fleet/v1/tenants/tenant-b/quota");
    assert.equal(resetAgain.status, 200, resetAgain.text);
    assert.equal(resetAgain.json.reset, false);
    assert.equal(resetAgain.json.source, "default");
    const auditAfterNoop = await call(h.base, "GET", "/api/fleet/v1/tenant-audit?tenant=tenant-b");
    assert.equal(auditAfterNoop.json.total, 2, "no-op reset must not write an audit row");

    for (const bad of ["bad%20tenant", "-bad", "bad~t"]) {
      const res = await call(h.base, "DELETE", `/api/fleet/v1/tenants/${bad}/quota`);
      assert.equal(res.status, 400, `${bad}: ${res.text}`);
      assert.equal(res.json.error.code, "INVALID_QUOTA");
    }
    const badPut = await call(h.base, "PUT", "/api/fleet/v1/tenants/tenant-b/quota", { max_concurrent_leases: 0 });
    assert.equal(badPut.status, 400, badPut.text);
    assert.equal(badPut.json.error.code, "INVALID_QUOTA");
    const auditAfterBad = await call(h.base, "GET", "/api/fleet/v1/tenant-audit?tenant=tenant-b");
    assert.equal(auditAfterBad.json.total, 2, "invalid quota writes must not add audit rows");
  } finally {
    await h.close();
    await up.close();
  }

  const off = await harness({ disabledCapabilities: "workloads,tenant_quotas" });
  try {
    const delOff = await call(off.base, "DELETE", "/api/fleet/v1/tenants/tenant-b/quota");
    assert.equal(delOff.status, 501);
    assert.equal(delOff.json.error.code, "CAPABILITY_NOT_AVAILABLE");
    assert.equal(delOff.json.error.capability, "tenant_quotas");
  } finally {
    await off.close();
  }
});

test("v10 tenant audit: actions, ordering, filters, validation and capability gate", async () => {
  const clock = makeClock();
  const h = await harness({ clock });
  try {
    const initial = await call(h.base, "GET", "/api/fleet/v1/tenant-audit");
    assert.equal(initial.status, 200, initial.text);
    assert.equal(initial.json.contract, "wanxing-runtime.v1");
    assert.equal(initial.json.total, 0);
    assert.equal(initial.json.shown, 0);
    assert.deepEqual(initial.json.events, []);
    assert.equal(initial.json.filters.limit, 50);

    const noAuth = await call(h.base, "GET", "/api/fleet/v1/tenant-audit", undefined, { token: null });
    assert.equal(noAuth.status, 401);

    for (const q of ["since=nope", "until=2027-13-99", `since=${START + 5000}&until=${START}`]) {
      const bad = await call(h.base, "GET", `/api/fleet/v1/tenant-audit?${q}`);
      assert.equal(bad.status, 400, `${q}: ${bad.text}`);
      assert.equal(bad.json.error.code, "INVALID_QUERY");
    }

    // quota_set
    let r = await call(h.base, "PUT", "/api/fleet/v1/tenants/tenant-a/quota",
      { max_concurrent_leases: 12, max_calls_per_minute: 600 }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(r.status, 200, r.text);
    clock.advance(1000);
    // quota_reset
    r = await call(h.base, "DELETE", "/api/fleet/v1/tenants/tenant-a/quota", undefined,
      { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(r.status, 200, r.text);
    clock.advance(1000);
    // tenant_budget_set
    r = await call(h.base, "PUT", "/api/fleet/v1/tenants/tenant-a/budget",
      { limit_usd: 5, period: "monthly", alert_percent: 75 }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(r.status, 200, r.text);
    clock.advance(1000);
    // tenant_budget_clear (changed=true -> audited)
    r = await call(h.base, "POST", "/api/fleet/v1/tenants/tenant-a/budget/clear", {},
      { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.changed, true);
    clock.advance(1000);
    // second clear is a no-op -> NOT audited
    r = await call(h.base, "POST", "/api/fleet/v1/tenants/tenant-a/budget/clear", {},
      { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.changed, false);
    clock.advance(1000);
    // another tenant action (default actor=service)
    r = await call(h.base, "PUT", "/api/fleet/v1/tenants/tenant-b/quota", { max_concurrent_leases: 3, max_calls_per_minute: 30 });
    assert.equal(r.status, 200, r.text);

    const all = await call(h.base, "GET", "/api/fleet/v1/tenant-audit");
    assert.equal(all.status, 200, all.text);
    assert.equal(all.json.total, 5);
    assert.equal(all.json.shown, 5);
    assert.deepEqual(all.json.events.map((e) => e.action),
      ["quota_set", "tenant_budget_clear", "tenant_budget_set", "quota_reset", "quota_set"]);
    assert.equal(all.json.events[0].tenant, "tenant-b");
    assert.equal(all.json.events[0].actor, "service");
    for (let i = 1; i < all.json.events.length; i++) assert.ok(all.json.events[i - 1].at >= all.json.events[i].at);
    const byAction = Object.fromEntries(all.json.events.filter((e) => e.tenant === "tenant-a").map((e) => [e.action, e]));
    assert.equal(byAction.quota_set.actor, "ops@test");
    assert.ok(byAction.quota_set.reason.includes("max_concurrent_leases=12"));
    assert.ok(byAction.quota_set.reason.includes("max_calls_per_minute=600"));
    assert.equal(byAction.quota_reset.actor, "ops@test");
    assert.ok(byAction.quota_reset.reason.includes("8"));
    assert.ok(byAction.tenant_budget_set.reason.includes("limit_usd=5"));
    assert.ok(byAction.tenant_budget_set.reason.includes("alert_percent=75"));
    assert.equal(byAction.tenant_budget_clear.reason, "cleared");
    for (const e of all.json.events) {
      assert.ok(e.id.startsWith("tevt_"));
      assert.deepEqual(Object.keys(e).sort(), ["action", "actor", "at", "id", "reason", "tenant"]);
    }

    const byTenant = await call(h.base, "GET", "/api/fleet/v1/tenant-audit?tenant=tenant-a");
    assert.equal(byTenant.json.total, 4);
    assert.ok(byTenant.json.events.every((e) => e.tenant === "tenant-a"));
    const byActionFilter = await call(h.base, "GET", "/api/fleet/v1/tenant-audit?action=quota_reset");
    assert.equal(byActionFilter.json.total, 1);
    assert.equal(byActionFilter.json.events[0].tenant, "tenant-a");
    const limited = await call(h.base, "GET", "/api/fleet/v1/tenant-audit?limit=2");
    assert.equal(limited.json.total, 5);
    assert.equal(limited.json.shown, 2);
    assert.equal(limited.json.events.length, 2);
    const windowed = await call(h.base, "GET",
      `/api/fleet/v1/tenant-audit?since=${START + 500}&until=${START + 2500}`);
    assert.equal(windowed.status, 200, windowed.text);
    assert.deepEqual(windowed.json.events.map((e) => e.action), ["tenant_budget_set", "quota_reset"]);
    const iso = await call(h.base, "GET",
      `/api/fleet/v1/tenant-audit?since=${encodeURIComponent(new Date(START + 500).toISOString())}&until=${encodeURIComponent(new Date(START + 2500).toISOString())}`);
    assert.equal(iso.status, 200, iso.text);
    assert.equal(iso.json.total, 2);

    // The workload audit does NOT include tenant-level actions (streams stay separate).
    const workloadAudit = await call(h.base, "GET", "/api/fleet/v1/audit");
    assert.equal(workloadAudit.status, 200, workloadAudit.text);
    assert.equal(workloadAudit.json.total, 0);
  } finally {
    await h.close();
  }

  const off = await harness({ disabledCapabilities: "workloads" });
  try {
    const res = await call(off.base, "GET", "/api/fleet/v1/tenant-audit");
    assert.equal(res.status, 501);
    assert.equal(res.json.error.code, "CAPABILITY_NOT_AVAILABLE");
    assert.equal(res.json.error.capability, "workloads");
  } finally {
    await off.close();
  }
});
