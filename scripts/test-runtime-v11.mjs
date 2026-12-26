#!/usr/bin/env node
// ── runtime plane v11 tests: version activate + alert silences + managed sla/cost reads ──
//
//   node --test scripts/test-runtime-v11.mjs
//
// Covers the v11 iteration against a real observer app (SQLite fixture) and
// local HTTP fakes:
//   - version activate / rollback: POST /workloads/:id/versions/:version/activate
//     switches active_version and the live entry_url to a non-retired version
//     without re-posting entry_url; entry proxy pins the new X-Wanxing-Version;
//     already active => 200 changed:false; unknown => 404 VERSION_NOT_FOUND;
//     invalid tag => 400 INVALID_VERSION; retired target => 409 VERSION_RETIRED;
//     retired workload => 409 WORKLOAD_RETIRED; audit records version_activated
//     with previous version; capability gate 501; anonymous 401.
//   - alert silences (maintenance windows): create/list/cancel, validation
//     400 INVALID_ALERT_SILENCE, unknown cancel 404 ALERT_SILENCE_NOT_FOUND,
//     dispatch summary.silenced, exact-token target scoping (workload id),
//     cancel restores delivery, expiry auto-expires, test delivery bypasses
//     silence, cancelled/expired rows are kept, capability gate 501, anon 401.
//   - managed-infra SLA / cost readouts: endpoints.sla + endpoints.cost are
//     first-class read-only GETs; readings keep original JSON; undeclared =>
//     no_data endpoint_not_declared; summary sla_reported/cost_reported
//     (board + snapshot); never inferred from health.
//   - contract exposes v11 fields/errors/alerts.silences.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");
const { validateSilenceInput } = await import("../services/fleet-observer/alert-webhooks.js");
const { ENDPOINT_KEYS } = await import("../services/fleet-observer/managed-infra.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v11-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v11-token";
const START = Date.UTC(2027, 1, 10, 10, 0, 0);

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

async function upstreamServer(tag) {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, upstream: tag, path: req.url }));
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

async function managedOwner() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (req.method !== "GET") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "read only" }));
      return;
    }
    const routes = {
      "/healthz": { ok: true, status: "up" },
      "/sla": { availability: 0.995, slo: 0.99, window: "30d" },
      "/cost": { currency: "USD", monthly_usd: 12.5, breakdown: { compute: 9.5, storage: 3 } },
    };
    if (!routes[req.url]) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(routes[req.url]));
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${srv.address().port}`,
    calls,
    async close() {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    },
  };
}

test("v11 version activate: rollback switches active_version + live entry, audit, errors", async () => {
  const clock = makeClock();
  const hs = await healthServer();
  const upA = await upstreamServer("A");
  const upB = await upstreamServer("B");
  const h = await harness({ clock });
  try {
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.equal(contract.status, 200, contract.text);
    assert.ok(contract.json.fields.alert_silence.includes("state"));
    assert.ok(contract.json.alerts.silences.endpoint);
    assert.equal(contract.json.alerts.silences.default_duration_secs, 3600);
    assert.ok(contract.json.error_codes.includes("INVALID_ALERT_SILENCE"));
    assert.ok(contract.json.error_codes.includes("ALERT_SILENCE_NOT_FOUND"));

    const declared = await call(h.base, "POST", "/api/fleet/v1/workloads",
      decl("wx-v11-roll", upA.base, { requirements: { health_url: `${hs.base}/health`, timeout_ms: 5000, concurrency: 4, replicas: 1 } }));
    assert.equal(declared.status, 201, declared.text);
    assert.equal(declared.json.active_version, "v1");

    let entry = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v11-roll/entry/ping");
    assert.equal(entry.status, 200, entry.text);
    assert.equal(entry.headers.get("x-wanxing-version"), "v1");
    assert.equal(entry.json.upstream, "A");

    // Publish v2 -> active switches to v2 and live entry follows immediately.
    const pub = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v11-roll/versions",
      { version: "v2", entry_url: upB.base }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(pub.status, 201, pub.text);
    assert.equal(pub.json.active_version, "v2");
    entry = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v11-roll/entry/ping");
    assert.equal(entry.headers.get("x-wanxing-version"), "v2");
    assert.equal(entry.json.upstream, "B");

    // Explicit rollback to v1 without re-posting entry_url.
    const rollback = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v11-roll/versions/v1/activate", {},
      { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(rollback.status, 200, rollback.text);
    assert.equal(rollback.json.changed, true);
    assert.equal(rollback.json.previous_version, "v2");
    assert.equal(rollback.json.active_version, "v1");
    assert.equal(rollback.json.version.active, true);
    assert.equal(rollback.json.workload.active_version, "v1");
    entry = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v11-roll/entry/ping");
    assert.equal(entry.status, 200, entry.text);
    assert.equal(entry.headers.get("x-wanxing-version"), "v1");
    assert.equal(entry.json.upstream, "A");

    // Audit records version_activated with previous version text.
    const audit = await call(h.base, "GET", "/api/fleet/v1/audit?workload_id=wx-v11-roll");
    assert.equal(audit.status, 200, audit.text);
    const activated = audit.json.events.find((e) => e.action === "version_activated");
    assert.ok(activated, "version_activated audit event missing");
    assert.equal(activated.actor, "ops@test");
    assert.equal(activated.reason, "activated version v1 (previous v2)");

    // Already active => idempotent changed:false, no extra audit row.
    const already = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v11-roll/versions/v1/activate", {});
    assert.equal(already.status, 200, already.text);
    assert.equal(already.json.changed, false);
    assert.equal(already.json.previous_version, "v1");
    assert.equal(already.json.active_version, "v1");
    const audit2 = await call(h.base, "GET", "/api/fleet/v1/audit?workload_id=wx-v11-roll&action=version_activated");
    assert.equal(audit2.json.total, 1);

    // Invalid / unknown version inputs.
    const missing = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v11-roll/versions/v9/activate", {});
    assert.equal(missing.status, 404, missing.text);
    assert.equal(missing.json.error.code, "VERSION_NOT_FOUND");
    const bad = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v11-roll/versions/bad%20version/activate", {});
    assert.equal(bad.status, 400, bad.text);
    assert.equal(bad.json.error.code, "INVALID_VERSION");
    const noWorkload = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-nope/versions/v1/activate", {});
    assert.equal(noWorkload.status, 404, noWorkload.text);
    assert.equal(noWorkload.json.error.code, "WORKLOAD_NOT_FOUND");

    // Retired version can never be reactivated; publish a new tag instead.
    await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v11-roll/versions/v2/activate", {});
    const retiredV1 = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v11-roll/versions/v1/retire", {});
    assert.equal(retiredV1.status, 200, retiredV1.text);
    const reactivateRetired = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v11-roll/versions/v1/activate", {});
    assert.equal(reactivateRetired.status, 409, reactivateRetired.text);
    assert.equal(reactivateRetired.json.error.code, "VERSION_RETIRED");

    // Retired workload cannot switch versions at all.
    const retired = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v11-roll/retire", { reason: "v11 test" });
    assert.equal(retired.status, 200, retired.text);
    const afterRetire = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v11-roll/versions/v2/activate", {});
    assert.equal(afterRetire.status, 409, afterRetire.text);
    assert.equal(afterRetire.json.error.code, "WORKLOAD_RETIRED");

    const anon = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v11-roll/versions/v2/activate", {}, { token: null });
    assert.equal(anon.status, 401);
  } finally {
    await h.close();
    await upA.close();
    await upB.close();
    await hs.close();
  }

  const off = await harness({ disabledCapabilities: "workloads" });
  try {
    const gated = await call(off.base, "POST", "/api/fleet/v1/workloads/wx-demo/versions/v1/activate", {});
    assert.equal(gated.status, 501);
    assert.equal(gated.json.error.code, "CAPABILITY_NOT_AVAILABLE");
    assert.equal(gated.json.error.capability, "workloads");
  } finally {
    await off.close();
  }
});

test("v11 alert silences: target scoping, dispatch.silenced, cancel/expiry, test bypass, validation", async () => {
  const clock = makeClock();
  const hs = await healthServer();
  const target = await alertTarget();
  const h = await harness({ clock });
  try {
    assert.equal(ENDPOINT_KEYS.includes("sla") && ENDPOINT_KEYS.includes("cost"), true);

    const hook = (await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "quality", url: target.url, events: ["workload_health"], cooldown_secs: 300,
    })).json;
    assert.ok(hook.id && hook.secret);

    for (const id of ["wx-v11-sil1", "wx-v11-sil2"]) {
      const declared = await call(h.base, "POST", "/api/fleet/v1/workloads",
        decl(id, hs.base, { requirements: { health_url: `${hs.base}/health`, timeout_ms: 5000, concurrency: 4, replicas: 1 } }));
      assert.equal(declared.status, 201, declared.text);
    }

    // Validation: unknown event, bad duration, control chars, over-long reason.
    for (const body of [
      { event: "nope" },
      { duration_secs: 5 },
      { duration_secs: 604801 },
      { target: "a\nb" },
      { target: "x".repeat(101) },
      { reason: "r".repeat(201) },
    ]) {
      const bad = await call(h.base, "POST", "/api/fleet/v1/alert-silences", body);
      assert.equal(bad.status, 400, JSON.stringify(body));
      assert.equal(bad.json.error.code, "INVALID_ALERT_SILENCE", JSON.stringify(body));
    }
    const parsed = validateSilenceInput({ event: "budget", target: " tenant-a ", reason: " ok ", duration_secs: "60" });
    assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
    assert.equal(parsed.value.target, "tenant-a");
    assert.equal(parsed.value.duration_secs, 60);

    const empty = await call(h.base, "GET", "/api/fleet/v1/alert-silences");
    assert.equal(empty.status, 200, empty.text);
    assert.deepEqual(empty.json.summary, { total: 0, active: 0, expired: 0, cancelled: 0 });

    // Silence only wx-v11-sil1 for workload_health.
    const created = await call(h.base, "POST", "/api/fleet/v1/alert-silences",
      { event: "workload_health", target: "wx-v11-sil1", reason: "发布窗口维护", duration_secs: 3600 },
      { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(created.status, 201, created.text);
    const sil1 = created.json;
    assert.match(sil1.id, /^wxsil_/);
    assert.equal(sil1.state, "active");
    assert.equal(sil1.active, true);
    assert.equal(sil1.created_by, "ops@test");
    assert.equal(sil1.expires_at, START + 3_600_000);

    const listed = await call(h.base, "GET", "/api/fleet/v1/alert-silences?active=1");
    assert.equal(listed.status, 200, listed.text);
    assert.equal(listed.json.summary.active, 1);
    assert.equal(listed.json.silences.length, 1);

    // Both workloads go unreachable: sil1 is silenced, sil2 still delivers.
    hs.setState("unreachable");
    for (const id of ["wx-v11-sil1", "wx-v11-sil2"]) {
      const probe = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/probe`, {});
      assert.equal(probe.status, 200, probe.text);
      assert.equal(probe.json.health.status, "unreachable");
    }
    let dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.status, 200, dispatch.text);
    assert.equal(dispatch.json.silenced, 1);
    assert.equal(dispatch.json.evaluated, 1);
    assert.equal(dispatch.json.attempted, 1);
    assert.equal(dispatch.json.delivered, 1);
    assert.equal(target.requests.length, 1);
    const delivered = JSON.parse(target.requests[0].raw);
    assert.equal(delivered.alert_key, "workload_health:wx-v11-sil2:unreachable");

    // Test delivery bypasses silence.
    const tested = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hook.id}/test`, {});
    assert.equal(tested.status, 200, tested.text);
    assert.equal(tested.json.delivery.status, "delivered");
    assert.equal(target.requests.length, 2);
    assert.equal(JSON.parse(target.requests[1].raw).event, "test");

    // Cancel unknown => 404; cancel twice is idempotent and keeps the row.
    const unknownCancel = await call(h.base, "DELETE", "/api/fleet/v1/alert-silences/wxsil_nope");
    assert.equal(unknownCancel.status, 404, unknownCancel.text);
    assert.equal(unknownCancel.json.error.code, "ALERT_SILENCE_NOT_FOUND");
    const cancelled = await call(h.base, "DELETE", `/api/fleet/v1/alert-silences/${sil1.id}`, undefined,
      { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(cancelled.status, 200, cancelled.text);
    assert.equal(cancelled.json.cancelled, true);
    assert.equal(cancelled.json.silence.state, "cancelled");
    assert.equal(cancelled.json.silence.cancelled_by, "ops@test");
    const cancelledAgain = await call(h.base, "DELETE", `/api/fleet/v1/alert-silences/${sil1.id}`);
    assert.equal(cancelledAgain.status, 200, cancelledAgain.text);
    assert.equal(cancelledAgain.json.cancelled, false);

    // After cancel, sil1 delivers (its key never consumed cooldown while silenced).
    dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.silenced, 0);
    assert.equal(dispatch.json.evaluated, 2);
    assert.equal(dispatch.json.attempted, 1, "sil2 is still inside cooldown; sil1 is newly delivered");
    assert.equal(dispatch.json.skipped, 1);
    assert.equal(dispatch.json.delivered, 1);
    assert.equal(target.requests.length, 3);
    assert.equal(JSON.parse(target.requests[2].raw).alert_key, "workload_health:wx-v11-sil1:unreachable");

    // A short silence expires on its own; rows remain with state=expired.
    const short = await call(h.base, "POST", "/api/fleet/v1/alert-silences",
      { event: "workload_health", target: "wx-v11-sil1", duration_secs: 60, reason: "short window" });
    assert.equal(short.status, 201, short.text);
    clock.advance(3_601_000);
    const after = await call(h.base, "GET", "/api/fleet/v1/alert-silences");
    const states = Object.fromEntries(after.json.silences.map((s) => [s.id, s.state]));
    assert.equal(states[short.json.id], "expired");
    assert.equal(states[sil1.id], "cancelled");
    assert.deepEqual(after.json.summary, { total: 2, active: 0, expired: 1, cancelled: 1 });
    dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.silenced, 0);
    assert.equal(dispatch.json.evaluated, 2);
    assert.equal(dispatch.json.attempted, 2, "both cooldown and silence have expired");
    assert.equal(dispatch.json.delivered, 2);

    const anon = await call(h.base, "GET", "/api/fleet/v1/alert-silences", undefined, { token: null });
    assert.equal(anon.status, 401);
  } finally {
    await h.close();
    await target.close();
    await hs.close();
  }

  const off = await harness({ disabledCapabilities: "alert_webhooks" });
  try {
    const gated = await call(off.base, "GET", "/api/fleet/v1/alert-silences");
    assert.equal(gated.status, 501);
    assert.equal(gated.json.error.code, "CAPABILITY_NOT_AVAILABLE");
    assert.equal(gated.json.error.capability, "alert_webhooks");
  } finally {
    await off.close();
  }
});

test("v11 managed-infra sla/cost readouts: first-class GETs, original JSON, summary counts, never inferred", async () => {
  const clock = makeClock();
  const owner = await managedOwner();
  const h = await harness({ clock });
  try {
    assert.equal(ENDPOINT_KEYS.join(","), "health,capacity,usage,sla,cost");

    const reg = await call(h.base, "POST", "/api/fleet/v1/managed-infra", {
      id: "wx-v11-owned",
      kind: "runner-fleet",
      display_name: "v11 owner",
      owner: "paas/runner",
      endpoints: { health: `${owner.base}/healthz`, sla: `${owner.base}/sla`, cost: `${owner.base}/cost` },
    });
    assert.equal(reg.status, 201, reg.text);
    assert.deepEqual(Object.keys(reg.json.readings).sort(), ["capacity", "cost", "health", "sla", "usage"]);
    assert.equal(reg.json.readings.sla.state, "no_data");
    assert.equal(reg.json.readings.cost.state, "no_data");

    const probed = await call(h.base, "POST", "/api/fleet/v1/managed-infra/wx-v11-owned/probe", {});
    assert.equal(probed.status, 200, probed.text);
    assert.equal(probed.json.status, "healthy");
    assert.equal(probed.json.readings.sla.state, "ok");
    assert.deepEqual(probed.json.readings.sla.data, { availability: 0.995, slo: 0.99, window: "30d" });
    assert.equal(probed.json.readings.cost.state, "ok");
    assert.deepEqual(probed.json.readings.cost.data, { currency: "USD", monthly_usd: 12.5, breakdown: { compute: 9.5, storage: 3 } });
    assert.deepEqual(probed.json.readings.capacity, { state: "no_data", reason: "endpoint_not_declared" });
    assert.deepEqual(probed.json.readings.usage, { state: "no_data", reason: "endpoint_not_declared" });
    assert.deepEqual(owner.calls, ["GET /healthz", "GET /sla", "GET /cost"]);

    const snap = await call(h.base, "GET", "/api/fleet/v1/managed-infra?refresh=0");
    assert.equal(snap.status, 200, snap.text);
    assert.equal(snap.json.summary.sla_reported, 1);
    assert.equal(snap.json.summary.cost_reported, 1);
    assert.equal(snap.json.summary.capacity_reported, 0);
    assert.equal(snap.json.summary.usage_reported, 0);

    const board = await call(h.base, "GET", "/api/fleet/v1/board");
    assert.equal(board.status, 200, board.text);
    assert.equal(board.json.managed_infra.summary.sla_reported, 1);
    assert.equal(board.json.managed_infra.summary.cost_reported, 1);

    // Only health declared => sla/cost stay no_data and are never inferred.
    const reg2 = await call(h.base, "POST", "/api/fleet/v1/managed-infra", {
      id: "wx-v11-health-only",
      kind: "memory",
      display_name: "health only",
      owner: "paas/memory",
      endpoints: { health: `${owner.base}/healthz` },
    });
    assert.equal(reg2.status, 201, reg2.text);
    const probed2 = await call(h.base, "POST", "/api/fleet/v1/managed-infra/wx-v11-health-only/probe", {});
    assert.equal(probed2.json.status, "healthy");
    assert.deepEqual(probed2.json.readings.sla, { state: "no_data", reason: "endpoint_not_declared" });
    assert.deepEqual(probed2.json.readings.cost, { state: "no_data", reason: "endpoint_not_declared" });
    const snap2 = await call(h.base, "GET", "/api/fleet/v1/managed-infra");
    assert.equal(snap2.json.summary.sla_reported, 1);
    assert.equal(snap2.json.summary.cost_reported, 1);
    assert.equal(snap2.json.summary.healthy, 2);
  } finally {
    await h.close();
    await owner.close();
  }
});