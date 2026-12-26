#!/usr/bin/env node
// ── runtime plane v20 tests: expiring caller keys + stale leases + caller error-rate alert ──
//
//   node --test scripts/test-runtime-v20.mjs
//
// Covers v20 against a real observer app (SQLite fixture), local HTTP fakes:
//   - expiring caller keys: read-only endpoint, default 168h window, active
//     keys only, no secrets, sort order, validation, unknown workload, contract.
//   - stale lease detection: read-only default 90s heartbeat age, exclusions,
//     threshold/workload filters, heartbeat recovery, expiry sweep, contract.
//   - alert webhooks: caller_error_rate (>=5 calls, >=50% failed+rejected,
//     authenticated kinds only), lease_stale, caller_key_expiring; payloads,
//     workload_ids filtering, maintenance auto-silence; default events unchanged.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v20-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v20-token";
const START = Date.UTC(2027, 11, 20, 9, 0, 0);

function makeClock(start = START) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; return t; } };
}

async function harness({ clock = makeClock() } = {}) {
  const obs = createObserver({
    dataRoot: path.join(tmp, `d-${Math.random().toString(36).slice(2)}`),
    ingestToken: TOKEN,
    now: clock.now,
    leaseSweepIntervalMs: 3_600_000,
    workloadHealthIntervalMs: 3_600_000,
    managedInfraIntervalMs: 3_600_000,
    alertWebhookIntervalMs: 3_600_000,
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
  return { obs, base, clock, close };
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
    tenant: "tenant-v20",
    entry_url: entryUrl,
    requirements: { health_url: "/health", timeout_ms: 5000, concurrency: 8, replicas: 1 },
    ...extra,
  };
}

async function upstreamServer(tag) {
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url.includes("/fail")) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, upstream: tag, path: req.url }));
      return;
    }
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

function errCode(res) {
  return res.json?.error?.code ?? res.json?.code ?? null;
}

// ── 1. expiring caller keys ───────────────────────────────────────────────────

test("runtime plane v20: expiring caller keys lists only active keys inside the window, hides secrets, validates query, and exposes contract", async () => {
  const clock = makeClock();
  const up = await upstreamServer("keys-expiring");
  const h = await harness({ clock });
  try {
    const id = "wx-v20-keys";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, up.base))).status, 201);
    const mk = async (body) => {
      const r = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys`, body);
      assert.equal(r.status, 201, r.text);
      return r.json;
    };
    const kSoon2 = await mk({ label: "soon-b", expires_at: START + 3600_000 });
    const kSoon1 = await mk({ label: "soon-a", expires_at: START + 2 * 3600_000 });
    const kFar = await mk({ label: "far", expires_at: START + 200 * 3600_000 });
    const kNoExp = await mk({ label: "forever" });
    const kRevoked = await mk({ label: "revoked-soon", expires_at: START + 3600_000 });
    const kExpired = await mk({ label: "already-expired", expires_at: START + 500 });
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys/${kRevoked.key_id}/revoke`, {})).status, 200);
    clock.advance(1000);

    const def = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/keys/expiring`);
    assert.equal(def.status, 200, def.text);
    assert.equal(def.json.workload_id, id);
    assert.equal(def.json.within_hours, 168);
    assert.equal(def.json.window.since, START + 1000);
    assert.equal(def.json.window.until, START + 1000 + 168 * 3600_000);
    assert.equal(def.json.count, 2);
    assert.deepEqual(def.json.keys.map((k) => k.key_id), [kSoon2.key_id, kSoon1.key_id], "sorted by expires_at asc");
    for (const k of def.json.keys) {
      assert.equal(k.active, true);
      assert.equal("key" in k, false, "secret must never be returned");
      assert.equal("secret" in k, false);
      assert.equal(typeof k.hours_remaining, "number");
      assert.ok(k.hours_remaining > 0 && k.hours_remaining <= 2);
    }
    assert.equal(def.json.keys[0].hours_remaining, 1, "rounded to 2 decimals: 3599s => 1.00h");
    assert.equal(def.json.keys[1].hours_remaining, 2, "rounded to 2 decimals: 7199s => 2.00h");
    assert.equal(def.json.keys.some((k) => [kFar.key_id, kNoExp.key_id, kRevoked.key_id, kExpired.key_id].includes(k.key_id)), false);

    const oneHour = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/keys/expiring?within_hours=1`);
    assert.equal(oneHour.status, 200, oneHour.text);
    assert.equal(oneHour.json.within_hours, 1);
    assert.deepEqual(oneHour.json.keys.map((k) => k.key_id), [kSoon2.key_id]);

    const tenHours = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/keys/expiring?within_hours=10`);
    assert.equal(tenHours.status, 200, tenHours.text);
    assert.deepEqual(tenHours.json.keys.map((k) => k.key_id), [kSoon2.key_id, kSoon1.key_id]);

    for (const bad of ["0", "721", "abc", "1.5", "-1"]) {
      const r = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/keys/expiring?within_hours=${bad}`);
      assert.equal(r.status, 400, `${bad} -> ${r.text}`);
      assert.equal(errCode(r), "INVALID_QUERY");
    }
    const unknown = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-nope/keys/expiring");
    assert.equal(unknown.status, 404);
    assert.equal(errCode(unknown), "WORKLOAD_NOT_FOUND");
    assert.equal((await fetch(`${h.base}/api/fleet/v1/workloads/${id}/keys/expiring`)).status, 401);

    // retired workloads remain readable for key cleanup
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/retire`, {})).status, 200);
    assert.equal((await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/keys/expiring`)).status, 200);

    const contract = (await call(h.base, "GET", "/api/fleet/v1/runtime/contract")).json;
    assert.equal(contract.caller_keys.expiring_endpoint, "GET /api/fleet/v1/workloads/:id/keys/expiring");
    assert.equal(contract.caller_keys.console_expiring_endpoint, "GET /api/wanxing/v1/console/workloads/:id/keys/expiring");
    assert.deepEqual(contract.caller_keys.expiring_within_hours_range, [1, 720]);
    assert.equal(contract.caller_keys.expiring_within_hours_default, 168);
    assert.equal(contract.caller_keys.expiring_alert_hours, 168);
    assert.equal(contract.lease_control.stale_endpoint, "GET /api/fleet/v1/leases/stale");
    assert.equal(contract.lease_control.console_stale_endpoint, "GET /api/wanxing/v1/console/leases/stale");
    assert.deepEqual(contract.lease_control.stale_threshold_range_secs, [10, 3600]);
    assert.equal(contract.lease_control.stale_default_threshold_secs, 90);
    for (const ev of ["caller_error_rate", "lease_stale", "caller_key_expiring"]) {
      assert.ok(contract.alerts.events.includes(ev), `events includes ${ev}`);
      assert.ok(contract.alerts[ev], `alerts contract has ${ev}`);
    }
    assert.deepEqual(contract.alerts.default_events, ["budget", "managed_infra"]);
    assert.deepEqual(contract.alerts.maintenance_silence.events, ["workload_health", "sla_breach", "caller_error_rate", "lease_stale", "caller_key_expiring"]);
  } finally {
    await h.close();
    await up.close();
  }
});

// ── 2. stale lease detection ──────────────────────────────────────────────────

test("runtime plane v20: stale lease endpoint reports active overdue-heartbeat leases, honors threshold/workload filters, and recovers after heartbeat", async () => {
  const clock = makeClock();
  const up = await upstreamServer("stale-leases");
  const h = await harness({ clock });
  try {
    const id = "wx-v20-lease";
    const other = "wx-v20-lease-other";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, up.base))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(other, up.base))).status, 201);

    const a1 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: id, tenant: "tenant-v20", holder: "zombie-holder", ttl_ms: 300000 });
    assert.equal(a1.status, 201, a1.text);
    const a2 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: id, tenant: "tenant-v20", holder: "released-holder", ttl_ms: 300000 });
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/leases/${a2.json.lease_id}/release`, {})).status, 200);
    const b1 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: other, tenant: "tenant-v20", holder: "other-holder", ttl_ms: 300000 });
    assert.equal(b1.status, 201, b1.text);

    // just below threshold -> nothing stale
    clock.advance(90_000);
    const justNow = await call(h.base, "GET", "/api/fleet/v1/leases/stale");
    assert.equal(justNow.status, 200, justNow.text);
    assert.equal(justNow.json.threshold_secs, 90);
    assert.equal(justNow.json.summary.stale, 0);
    assert.equal(justNow.json.summary.active_total, 2);
    assert.deepEqual(justNow.json.leases, []);

    // 1s past threshold -> both active leases stale (a1 and b1), released excluded
    clock.advance(1000);
    const def = await call(h.base, "GET", "/api/fleet/v1/leases/stale");
    assert.equal(def.status, 200, def.text);
    assert.equal(def.json.summary.stale, 2);
    assert.equal(def.json.summary.active_total, 2);
    assert.deepEqual(def.json.leases.map((l) => l.holder).sort(), ["other-holder", "zombie-holder"]);
    const la = def.json.leases.find((l) => l.lease_id === a1.json.lease_id);
    assert.equal(la.stale, true);
    assert.equal(la.heartbeat_age_ms, 91000);
    assert.equal(la.expires_in_ms, 300000 - 91000);
    assert.equal(la.heartbeat_at, START);

    const byWl = await call(h.base, "GET", `/api/fleet/v1/leases/stale?workload_id=${id}`);
    assert.equal(byWl.status, 200, byWl.text);
    assert.equal(byWl.json.filters.workload_id, id);
    assert.equal(byWl.json.summary.active_total, 1);
    assert.equal(byWl.json.summary.stale, 1);
    assert.equal(byWl.json.leases[0].lease_id, a1.json.lease_id);

    const with100 = await call(h.base, "GET", `/api/fleet/v1/leases/stale?threshold_secs=100&workload_id=${id}`);
    assert.equal(with100.status, 200, with100.text);
    assert.equal(with100.json.threshold_secs, 100);
    assert.equal(with100.json.summary.stale, 0);
    const with10 = await call(h.base, "GET", `/api/fleet/v1/leases/stale?threshold_secs=10&workload_id=${id}`);
    assert.equal(with10.json.summary.stale, 1);

    for (const bad of ["0", "9", "3601", "abc", "9.5"]) {
      const r = await call(h.base, "GET", `/api/fleet/v1/leases/stale?threshold_secs=${bad}`);
      assert.equal(r.status, 400, `${bad} -> ${r.text}`);
      assert.equal(errCode(r), "INVALID_QUERY");
    }
    assert.equal((await fetch(`${h.base}/api/fleet/v1/leases/stale`)).status, 401);

    // heartbeat clears stale immediately (read-only endpoint never mutates by itself)
    const hb = await call(h.base, "POST", `/api/fleet/v1/leases/${a1.json.lease_id}/heartbeat`, { ttl_ms: 300000 });
    assert.equal(hb.status, 200, hb.text);
    const afterHb = await call(h.base, "GET", `/api/fleet/v1/leases/stale?workload_id=${id}`);
    assert.equal(afterHb.json.summary.stale, 0);
    assert.equal(afterHb.json.summary.active_total, 1);

    // expiry sweep removes the stale lease once expired
    clock.advance(300_000);
    const afterExpiry = await call(h.base, "GET", `/api/fleet/v1/leases/stale?workload_id=${id}`);
    assert.equal(afterExpiry.status, 200, afterExpiry.text);
    assert.equal(afterExpiry.json.summary.active_total, 0);
    assert.equal(afterExpiry.json.summary.stale, 0);
    assert.deepEqual(afterExpiry.json.leases, []);
  } finally {
    await h.close();
    await up.close();
  }
});

// ── 3. v20 alert webhooks: caller_error_rate + lease_stale + caller_key_expiring ──

test("runtime plane v20: alert webhooks fire caller_error_rate, lease_stale and caller_key_expiring with filter and maintenance silence", async () => {
  const clock = makeClock();
  const up = await upstreamServer("v20-alerts");
  const hook = await alertTarget();
  const h = await harness({ clock });
  try {
    const id = "wx-v20-alert";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, up.base))).status, 201);

    const mk = async (body) => {
      const r = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys`, body);
      assert.equal(r.status, 201, r.text);
      return r.json;
    };
    const soonKey = await mk({ label: "soon-key", expires_at: START + 24 * 3600_000 });
    const badKey = await mk({ label: "bad-caller" });
    const entryKey = (secret, sub = "/ok") => call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry${sub}`, undefined, {
      token: null, headers: { authorization: `Bearer ${secret}` },
    });

    // bad-caller: 5 calls, 3 failed + 2 ok => error_rate 0.6 (>= 0.5, total >= 5)
    assert.equal((await entryKey(badKey.key, "/fail")).status, 500);
    assert.equal((await entryKey(badKey.key, "/fail")).status, 500);
    assert.equal((await entryKey(badKey.key, "/fail")).status, 500);
    assert.equal((await entryKey(badKey.key, "/ok")).status, 200);
    assert.equal((await entryKey(badKey.key, "/ok")).status, 200);
    // anonymous / invalid-key rejections must not become caller_error_rate groups
    for (let i = 0; i < 5; i += 1) {
      await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry/ok`, undefined, { token: null });
      await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry/ok`, undefined, { token: null, headers: { authorization: "Bearer wxk_not_a_real_key" } });
    }

    // lease with long TTL; advance 100s so heartbeat is stale (>90s) but lease is still active
    const lease = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: id, tenant: "tenant-v20", holder: "zombie-holder", ttl_ms: 300000 });
    assert.equal(lease.status, 201, lease.text);
    clock.advance(100_000);

    const sig = h.obs.workloadPlane.alertSignals().workloads.find((w) => w.id === id);
    assert.equal(sig.caller_error_breaches.length, 1);
    assert.equal(sig.caller_error_breaches[0].caller, "bad-caller");
    assert.equal(sig.caller_error_breaches[0].caller_kind, "workload-key");
    assert.equal(sig.caller_error_breaches[0].key_id, badKey.key_id);
    assert.equal(sig.caller_error_breaches[0].total, 5);
    assert.equal(sig.caller_error_breaches[0].failed, 3);
    assert.equal(sig.caller_error_breaches[0].rejected, 0);
    assert.equal(sig.caller_error_breaches[0].error_rate, 0.6);
    assert.equal(sig.caller_error_window_hours, 1);
    assert.equal(sig.caller_error_min_calls, 5);
    assert.equal(sig.caller_error_threshold, 0.5);
    assert.equal(sig.expiring_keys.length, 1);
    assert.equal(sig.expiring_keys[0].key_id, soonKey.key_id);
    assert.equal(sig.expiring_keys[0].alert_window_hours, 168);
    assert.equal(sig.stale_leases.length, 1);
    assert.equal(sig.stale_leases[0].lease_id, lease.json.lease_id);
    assert.equal(sig.stale_leases[0].heartbeat_age_ms, 100000);
    assert.equal(sig.stale_leases[0].threshold_secs, 90);

    const hookAll = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "v20-all", url: hook.url,
      events: ["caller_error_rate", "lease_stale", "caller_key_expiring", "workload_health"],
      cooldown_secs: 0,
    });
    assert.equal(hookAll.status, 201, hookAll.text);
    assert.deepEqual(hookAll.json.events, ["workload_health", "caller_error_rate", "lease_stale", "caller_key_expiring"]);
    const hookOther = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "v20-other", url: hook.url,
      events: ["caller_error_rate", "lease_stale", "caller_key_expiring"],
      workload_ids: ["wx-v20-other"], cooldown_secs: 0,
    });
    assert.equal(hookOther.status, 201, hookOther.text);

    const d1 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(d1.status, 200, d1.text);
    assert.equal(d1.json.maintenance_silenced, 0);
    assert.equal(d1.json.evaluated, 3);
    assert.equal(d1.json.attempted, 3, "hookAll receives 3, hookOther filtered 3");
    assert.equal(d1.json.delivered, 3);
    assert.equal(d1.json.workload_filtered, 3);

    const delAll = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hookAll.json.id}`);
    const byEvent = new Map(delAll.json.deliveries.map((d) => [d.event, d]));
    assert.deepEqual([...byEvent.keys()].sort(), ["caller_error_rate", "caller_key_expiring", "lease_stale"]);
    const dErr = byEvent.get("caller_error_rate");
    assert.equal(dErr.alert_key, `caller_error_rate:${id}:workload-key:${badKey.key_id}`);
    assert.equal(dErr.level, "warning");
    assert.equal(dErr.payload.alert.scope, "caller_error_rate");
    assert.equal(dErr.payload.alert.id, id);
    assert.equal(dErr.payload.alert.caller, "bad-caller");
    assert.equal(dErr.payload.alert.key_id, badKey.key_id);
    assert.equal(dErr.payload.alert.total, 5);
    assert.equal(dErr.payload.alert.ok, 2);
    assert.equal(dErr.payload.alert.failed, 3);
    assert.equal(dErr.payload.alert.error_rate, 0.6);
    assert.equal(dErr.payload.alert.top_error_code, "http_500");
    assert.equal(dErr.payload.alert.top_error_count, 3);
    assert.equal(dErr.payload.alert.window_hours, 1);
    assert.equal(dErr.payload.alert.min_calls, 5);
    assert.equal(dErr.payload.alert.threshold, 0.5);
    const dStale = byEvent.get("lease_stale");
    assert.equal(dStale.alert_key, `lease_stale:${id}:${lease.json.lease_id}`);
    assert.equal(dStale.payload.alert.scope, "lease_stale");
    assert.equal(dStale.payload.alert.lease_id, lease.json.lease_id);
    assert.equal(dStale.payload.alert.holder, "zombie-holder");
    assert.equal(dStale.payload.alert.heartbeat_age_ms, 100000);
    assert.equal(dStale.payload.alert.threshold_secs, 90);
    const dKey = byEvent.get("caller_key_expiring");
    assert.equal(dKey.alert_key, `caller_key_expiring:${id}:${soonKey.key_id}:${START + 24 * 3600_000}`);
    assert.equal(dKey.payload.alert.scope, "caller_key_expiring");
    assert.equal(dKey.payload.alert.key_id, soonKey.key_id);
    assert.equal(dKey.payload.alert.label, "soon-key");
    assert.equal(dKey.payload.alert.expires_at, START + 24 * 3600_000);
    assert.equal(dKey.payload.alert.hours_remaining, 23.97);
    assert.equal(dKey.payload.alert.alert_window_hours, 168);
    assert.equal(JSON.stringify(dKey.payload).includes(soonKey.key), false, "webhook payload must never leak the secret");
    assert.equal(JSON.stringify(dKey.payload).includes(badKey.key), false);

    const delOther = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hookOther.json.id}`);
    assert.equal(delOther.json.deliveries.length, 0);

    // active maintenance window auto-silences all v20 signals (no rows, counted)
    const maint = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/maintenance`, { duration_secs: 60, reason: "v20 silence" });
    assert.equal(maint.status, 201, maint.text);
    const d2 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(d2.status, 200, d2.text);
    assert.equal(d2.json.evaluated, 0);
    assert.equal(d2.json.maintenance_silenced, 3);
    assert.equal(d2.json.attempted, 0);
    assert.equal(d2.json.workload_filtered, 0);
    const delAll2 = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hookAll.json.id}`);
    assert.equal(delAll2.json.deliveries.length, 3, "silenced signals create no new deliveries");

    // after maintenance ends, alerts resume (cooldown 0)
    clock.advance(60_000);
    // refresh lease heartbeat age is now 160s -> still stale; key still within 168h; caller still in 1h
    const d3 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(d3.status, 200, d3.text);
    assert.equal(d3.json.maintenance_silenced, 0);
    assert.equal(d3.json.evaluated, 3);
    assert.equal(d3.json.delivered, 3);
    assert.equal(d3.json.workload_filtered, 3);
  } finally {
    await h.close();
    await hook.close();
    await up.close();
  }
});
