#!/usr/bin/env node
// ── runtime plane v15 tests: workload maintenance windows + caller key rotation grace + alert webhook retry policy ──
//
//   node --test scripts/test-runtime-v15.mjs
//
// Covers the v15 iteration against a real observer app (SQLite fixture) and
// local HTTP fakes:
//   - workload maintenance windows: schedule immediate or future windows,
//     validation, overlap rejection, cancel (idempotent), automatic expiry,
//     active window rejects stable entry + POST /leases with 503
//     WORKLOAD_MAINTENANCE + Retry-After without lease/invocation/charge
//     (entry refusal still recorded as rejected), workload view + board
//     summary, audit events, retired 409.
//   - key rotation grace period: grace_period_secs shortens the source key's
//     expires_at to min(existing expiry, now + grace) without revoking it,
//     both keys work during grace, old key expires with 401 CALLER_KEY_EXPIRED,
//     new key keeps working; invalid/conflicting/expired-source cases 400;
//     default rotation still revokes immediately.
//   - alert webhook retry policy: per-webhook max_attempts 1..10 and
//     retry_base_secs 1..3600, defaults 4/60, PATCH validation and immediate
//     application to scheduled retries, exponential backoff uses the webhook
//     base, dead-letter at max_attempts, replay uses current max_attempts.
//   - contract exposes v15 fields/errors/semantics.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");
const { signAlertPayload } = await import("../services/fleet-observer/alert-webhooks.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v15-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v15-token";
const START = Date.UTC(2027, 5, 11, 10, 0, 0);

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
    tenant: "tenant-a",
    entry_url: entryUrl,
    requirements: { health_url: "/health", timeout_ms: 5000, concurrency: 4, replicas: 1 },
    ...extra,
  };
}

async function upstreamServer(tag) {
  const requests = [];
  const srv = http.createServer((req, res) => {
    requests.push({ url: req.url, method: req.method });
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, upstream: tag, path: req.url }));
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${srv.address().port}`,
    requests,
    async close() {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    },
  };
}

async function alertTarget() {
  let status = 200;
  const requests = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, raw });
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ received: status >= 200 && status < 300 }));
    });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${srv.address().port}/hook`,
    requests,
    setStatus: (s) => { status = s; },
    async close() {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    },
  };
}

function errCode(res) {
  return res.json?.error?.code ?? res.json?.code ?? null;
}

// ── 1. workload maintenance windows ───────────────────────────────────────────

test("runtime plane v15: workload maintenance windows schedule/overlap/cancel/expire and reject entry + explicit leases with 503 WORKLOAD_MAINTENANCE + Retry-After without lease or charge", async () => {
  const clock = makeClock();
  const h = await harness({ clock });
  const up = await upstreamServer("maintenance");
  try {
    // auth + unknown workload
    assert.equal((await fetch(`${h.base}/api/fleet/v1/workloads/wx-maint/maintenance`)).status, 401);
    assert.equal((await fetch(`${h.base}/api/fleet/v1/workloads/wx-maint/maintenance`, { method: "POST" })).status, 401);
    const d = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-maint", up.base));
    assert.equal(d.status, 201, d.text);
    assert.deepEqual(d.json.maintenance, { active: null, upcoming: null });

    const missingList = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-nope/maintenance");
    assert.equal(missingList.status, 404);
    assert.equal(errCode(missingList), "WORKLOAD_NOT_FOUND");
    const missingPost = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-nope/maintenance", { duration_secs: 60 });
    assert.equal(missingPost.status, 404);
    assert.equal(errCode(missingPost), "WORKLOAD_NOT_FOUND");
    const missingCancel = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-maint/maintenance/wxm_nope/cancel", {});
    assert.equal(missingCancel.status, 404);
    assert.equal(errCode(missingCancel), "MAINTENANCE_NOT_FOUND");

    // invalid bodies never create a window
    const invalidBodies = [
      {}, { duration_secs: 59 }, { duration_secs: 604801 }, { duration_secs: 60.5 }, { duration_secs: true },
      { duration_secs: 60, ends_at: clock.now() + 120_000 }, { duration_secs: 60, bogus: 1 },
      { starts_at: clock.now() - 60_000, duration_secs: 60 }, { ends_at: clock.now() + 10_000, duration_secs: 60 },
      { ends_at: clock.now() + 59_000 }, { ends_at: clock.now() + 604_801_000 },
      { duration_secs: 60, reason: "line1\nline2" }, { duration_secs: 60, reason: "x".repeat(201) },
    ];
    for (const body of invalidBodies) {
      const bad = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-maint/maintenance", body);
      assert.equal(bad.status, 400, `${JSON.stringify(body)} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_MAINTENANCE");
      assert.ok(Array.isArray(bad.json.error.details) && bad.json.error.details.length > 0);
    }
    const emptyList = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-maint/maintenance");
    assert.equal(emptyList.status, 200);
    assert.equal(emptyList.json.summary.total, 0);
    assert.equal(emptyList.json.active_maintenance, null);

    // schedule a future window
    const t0 = clock.now();
    const futureStart = t0 + 5 * 60_000;
    const futureEnd = futureStart + 3_600_000;
    const auth = { headers: { "x-wanxing-actor": "ops@example.com" } };
    const sched = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-maint/maintenance", { starts_at: futureStart, ends_at: futureEnd, reason: "db upgrade" }, auth);
    assert.equal(sched.status, 201, sched.text);
    const future = sched.json.maintenance;
    assert.match(future.id, /^wxm_/);
    assert.equal(future.state, "upcoming");
    assert.equal(future.active, false);
    assert.equal(future.starts_at, futureStart);
    assert.equal(future.ends_at, futureEnd);
    assert.equal(future.reason, "db upgrade");
    assert.equal(future.created_by, "ops@example.com");
    assert.equal(future.retry_after_secs, null);
    assert.equal(sched.json.active_maintenance, null);
    assert.equal(sched.json.workload.maintenance.upcoming.id, future.id);
    assert.equal(sched.json.workload.maintenance.active, null);

    // overlapping windows rejected (contained, partial, exact start, inside)
    for (const body of [
      { starts_at: futureStart + 60_000, duration_secs: 600 },
      { starts_at: futureStart - 60_000, duration_secs: 120 },
      { starts_at: futureStart, duration_secs: 3600 },
      { ends_at: futureEnd + 60_000, starts_at: futureEnd - 60_000 },
    ]) {
      const ov = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-maint/maintenance", body);
      assert.equal(ov.status, 409, `${JSON.stringify(body)} -> ${ov.text}`);
      assert.equal(errCode(ov), "MAINTENANCE_OVERLAP");
      assert.equal(ov.json.error.overlapping_id, future.id);
    }

    // cancel upcoming window; idempotent second cancel writes no extra event
    const cancel1 = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-maint/maintenance/${future.id}/cancel`, {}, auth);
    assert.equal(cancel1.status, 200, cancel1.text);
    assert.equal(cancel1.json.cancelled, true);
    assert.equal(cancel1.json.changed, true);
    assert.equal(cancel1.json.maintenance.state, "cancelled");
    assert.equal(cancel1.json.maintenance.cancelled_by, "ops@example.com");
    assert.equal(cancel1.json.maintenance.cancelled_at, clock.now());
    const cancel2 = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-maint/maintenance/${future.id}/cancel`, {}, auth);
    assert.equal(cancel2.status, 200, cancel2.text);
    assert.equal(cancel2.json.cancelled, false);
    assert.equal(cancel2.json.changed, false);

    // adjacent window after the cancelled one's end is allowed; schedule it for later then cancel to keep state simple
    const adjacent = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-maint/maintenance", { starts_at: futureEnd, duration_secs: 60, reason: "adjacent" }, auth);
    assert.equal(adjacent.status, 201, adjacent.text);
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/workloads/wx-maint/maintenance/${adjacent.json.maintenance.id}/cancel`, {}, auth)).json.cancelled, true);

    // immediate active window
    const activeRes = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-maint/maintenance", { duration_secs: 120, reason: "live patch" }, auth);
    assert.equal(activeRes.status, 201, activeRes.text);
    const active = activeRes.json.maintenance;
    assert.equal(active.state, "active");
    assert.equal(active.active, true);
    assert.equal(active.starts_at, clock.now());
    assert.equal(active.ends_at, clock.now() + 120_000);
    assert.equal(active.retry_after_secs, 120);
    assert.equal(activeRes.json.active_maintenance.id, active.id);
    assert.equal(activeRes.json.workload.maintenance.active.id, active.id);
    const detail = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-maint");
    assert.equal(detail.json.maintenance.active.id, active.id);
    const board = await call(h.base, "GET", "/api/fleet/v1/workloads");
    assert.ok(board.json.summary.maintenance_active >= 1);
    assert.equal(board.json.workloads.find((w) => w.id === "wx-maint").maintenance.active.id, active.id);

    // overlapping active window rejected
    const ovActive = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-maint/maintenance", { duration_secs: 60 });
    assert.equal(ovActive.status, 409);
    assert.equal(errCode(ovActive), "MAINTENANCE_OVERLAP");
    assert.equal(ovActive.json.error.overlapping_id, active.id);

    // stable entry returns 503 + Retry-After, no upstream hit, rejected trace, no lease/charge
    const blockedEntry = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-maint/entry/hello");
    assert.equal(blockedEntry.status, 503, blockedEntry.text);
    assert.equal(errCode(blockedEntry), "WORKLOAD_MAINTENANCE");
    const ra = Number(blockedEntry.headers.get("retry-after"));
    assert.ok(ra >= 119 && ra <= 120, `Retry-After=${ra}`);
    const det = blockedEntry.json.error.details ?? blockedEntry.json.error;
    assert.equal(det.workload_id, "wx-maint");
    assert.equal(det.maintenance_id, active.id);
    assert.equal(det.starts_at, active.starts_at);
    assert.equal(det.ends_at, active.ends_at);
    assert.ok(det.retry_after_secs >= 119 && det.retry_after_secs <= 120);
    assert.equal(det.reason, "live patch");
    assert.equal(up.requests.length, 0, "upstream never called during maintenance");

    // explicit lease also 503 + Retry-After, no lease created
    const leaseBlocked = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-maint", tenant: "tenant-a", holder: "ops" });
    assert.equal(leaseBlocked.status, 503, leaseBlocked.text);
    assert.equal(errCode(leaseBlocked), "WORKLOAD_MAINTENANCE");
    assert.ok(Number(leaseBlocked.headers.get("retry-after")) >= 119);
    const afterBlock = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-maint");
    assert.equal(afterBlock.json.quota.active_leases, 0);
    assert.equal(afterBlock.json.usage.calls_total, 0, "maintenance refusal creates no invocation charge");
    assert.equal(afterBlock.json.usage.calls_rejected, 1, "entry refusal recorded as rejected trace");
    const inv = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-maint/invocations");
    assert.equal(inv.json.invocations.length, 1);
    assert.equal(inv.json.invocations[0].outcome, "rejected");
    assert.equal(inv.json.invocations[0].error_code, "WORKLOAD_MAINTENANCE");
    const leaseList = await call(h.base, "GET", "/api/fleet/v1/leases?workload_id=wx-maint");
    assert.equal((leaseList.json.leases ?? []).length, 0);

    // window auto-expires at ends_at without any scheduler call
    clock.advance(121_000);
    const listAfter = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-maint/maintenance");
    assert.equal(listAfter.status, 200);
    assert.equal(listAfter.json.active_maintenance, null);
    assert.equal(listAfter.json.summary.active, 0);
    assert.ok(listAfter.json.summary.ended >= 1);
    const endedRow = listAfter.json.maintenances.find((m) => m.id === active.id);
    assert.equal(endedRow.state, "ended");
    assert.equal(endedRow.active, false);
    const detailAfter = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-maint");
    assert.equal(detailAfter.json.maintenance.active, null);
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/workloads/wx-maint/maintenance/${active.id}/cancel`, {}, auth)).json.cancelled, false);

    // traffic resumes after expiry
    const entryOk = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-maint/entry/hello");
    assert.equal(entryOk.status, 200, entryOk.text);
    assert.equal(entryOk.json.upstream, "maintenance");
    const leaseOk = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-maint", tenant: "tenant-a", holder: "ops" });
    assert.equal(leaseOk.status, 201, leaseOk.text);
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/leases/${leaseOk.json.lease_id}/release`, {})).status, 200);

    // audit events
    const events = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-maint/events");
    const scheduled = events.json.events.filter((e) => e.action === "maintenance_scheduled");
    assert.equal(scheduled.length, 3);
    assert.ok(scheduled.some((e) => e.actor === "ops@example.com" && /scheduled maintenance window wxm_/.test(e.reason) && /db upgrade/.test(e.reason)));
    const cancelledEvents = events.json.events.filter((e) => e.action === "maintenance_cancelled");
    assert.equal(cancelledEvents.length, 2);

    // retired workload cannot schedule maintenance
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-maint/retire", { reason: "done" })).status, 200);
    const retiredSched = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-maint/maintenance", { duration_secs: 60 });
    assert.equal(retiredSched.status, 409);
    assert.equal(errCode(retiredSched), "WORKLOAD_RETIRED");

    // contract
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.ok(contract.json.fields.workload.includes("maintenance"));
    assert.ok(contract.json.fields.maintenance.includes("retry_after_secs"));
    assert.deepEqual(contract.json.status.maintenance, ["upcoming", "active", "ended", "cancelled"]);
    assert.equal(contract.json.workload_maintenance.min_duration_secs, 60);
    assert.equal(contract.json.workload_maintenance.max_duration_secs, 604800);
    assert.match(contract.json.workload_maintenance.schedule_endpoint, /\/maintenance$/);
    assert.match(contract.json.workload_maintenance.cancel_endpoint, /\/cancel$/);
    for (const code of ["WORKLOAD_MAINTENANCE", "INVALID_MAINTENANCE", "MAINTENANCE_OVERLAP", "MAINTENANCE_NOT_FOUND"]) {
      assert.ok(contract.json.error_codes.includes(code), `missing error code ${code}`);
    }
  } finally {
    await up.close();
    await h.close();
  }
});

// ── 2. caller key rotation grace period ───────────────────────────────────────

test("runtime plane v15: caller key rotation grace_period_secs keeps the old key valid until min(source expiry, now+grace) then 401 CALLER_KEY_EXPIRED, validates conflicts, and leaves default revocation intact", async () => {
  const clock = makeClock();
  const h = await harness({ clock });
  const up = await upstreamServer("grace");
  try {
    assert.equal((await fetch(`${h.base}/api/fleet/v1/workloads/wx-grace/keys`)).status, 401);
    const w = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-grace", up.base));
    assert.equal(w.status, 201, w.text);

    const keyA = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-grace/keys", { label: "grace-key", expires_at: clock.now() + 3_600_000, rate_limit_per_minute: 50 });
    assert.equal(keyA.status, 201, keyA.text);
    const kA = keyA.json;

    // invalid grace inputs
    for (const body of [
      { grace_period_secs: 0 }, { grace_period_secs: 86401 }, { grace_period_secs: 1.5 },
      { grace_period_secs: "abc" }, { grace_period_secs: true }, { grace_period_secs: null },
      { grace_period_secs: 30, revoke_old: true }, { grace_period_secs: 30, revoke_old: "yes" },
      { grace_period_secs: 30, bogus: 1 },
    ]) {
      const bad = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-grace/keys/${kA.key_id}/rotate`, body);
      assert.equal(bad.status, 400, `${JSON.stringify(body)} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_KEY_REQUEST");
      assert.ok(Array.isArray(bad.json.error.details));
    }
    // source key is untouched by all rejected attempts
    const stillActive = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-grace/keys")).json.keys.find((k) => k.key_id === kA.key_id);
    assert.equal(stillActive.revoked_at, null);
    assert.equal(stillActive.expires_at, kA.expires_at);
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/workloads/wx-grace/entry/ok", undefined, { token: kA.key })).status, 200);

    // grace rotation: source key stays valid for 3s, not revoked
    const tRot = clock.now();
    const rot = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-grace/keys/${kA.key_id}/rotate`, { grace_period_secs: 3 }, { headers: { "x-wanxing-actor": "ops@example.com" } });
    assert.equal(rot.status, 201, rot.text);
    assert.equal(rot.json.rotated_from, kA.key_id);
    assert.equal(rot.json.revoked_old, false);
    assert.equal(rot.json.grace_period_secs, 3);
    assert.equal(rot.json.grace_expires_at, tRot + 3000);
    assert.equal(rot.json.previous_key.key_id, kA.key_id);
    assert.equal(rot.json.previous_key.revoked_at, null);
    assert.equal(rot.json.previous_key.expires_at, tRot + 3000);
    assert.equal(rot.json.previous_key.expired, false);
    assert.equal(rot.json.previous_key.active, true);
    const newKey = rot.json.key;
    assert.notEqual(newKey.key, kA.key);
    assert.equal(newKey.rotated_from, kA.key_id);
    assert.equal(newKey.expires_at, kA.expires_at, "new key inherits the source's original expiry");
    assert.equal(newKey.rate_limit_per_minute, 50);
    assert.equal(newKey.key.startsWith("wxk_"), true);

    // audit: key_created with grace note, no new key_revoked event
    const evAfterRot = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-grace/events")).json.events;
    assert.equal(evAfterRot.filter((e) => e.action === "key_created").length, 2);
    assert.match(evAfterRot.find((e) => e.action === "key_created").reason, /old key grace 3s/);
    assert.equal(evAfterRot.filter((e) => e.action === "key_revoked").length, 0);

    // both keys work during grace
    const oldDuring = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-grace/entry/ok", undefined, { token: kA.key });
    assert.equal(oldDuring.status, 200, oldDuring.text);
    const newDuring = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-grace/entry/ok", undefined, { token: newKey.key });
    assert.equal(newDuring.status, 200, newDuring.text);
    const keysDuring = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-grace/keys")).json.keys;
    const oldRowDuring = keysDuring.find((k) => k.key_id === kA.key_id);
    assert.equal(oldRowDuring.active, true);
    assert.equal(oldRowDuring.expired, false);
    assert.equal(oldRowDuring.revoked_at, null);
    assert.equal(oldRowDuring.expires_at, tRot + 3000);

    // after grace ends the old key fails 401 CALLER_KEY_EXPIRED; new key still works
    clock.advance(3001);
    const oldAfter = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-grace/entry/ok", undefined, { token: kA.key });
    assert.equal(oldAfter.status, 401, oldAfter.text);
    assert.equal(errCode(oldAfter), "CALLER_KEY_EXPIRED");
    const newAfter = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-grace/entry/ok", undefined, { token: newKey.key });
    assert.equal(newAfter.status, 200, newAfter.text);
    const oldRowAfter = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-grace/keys")).json.keys.find((k) => k.key_id === kA.key_id);
    assert.equal(oldRowAfter.expired, true);
    assert.equal(oldRowAfter.active, false);
    assert.equal(oldRowAfter.revoked_at, null, "grace expiry is not a revocation");

    // grace is capped by an earlier source expiry
    const tB = clock.now();
    const keyB = (await call(h.base, "POST", "/api/fleet/v1/workloads/wx-grace/keys", { label: "short-lived", expires_at: tB + 2000 })).json;
    const rotB = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-grace/keys/${keyB.key_id}/rotate`, { grace_period_secs: 60 });
    assert.equal(rotB.status, 201, rotB.text);
    assert.equal(rotB.json.grace_period_secs, 60);
    assert.equal(rotB.json.grace_expires_at, tB + 2000);
    assert.equal(rotB.json.previous_key.expires_at, tB + 2000);
    assert.equal(rotB.json.revoked_old, false);
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/workloads/wx-grace/entry/ok", undefined, { token: keyB.key })).status, 200);
    clock.advance(2001);
    const oldB = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-grace/entry/ok", undefined, { token: keyB.key });
    assert.equal(oldB.status, 401);
    assert.equal(errCode(oldB), "CALLER_KEY_EXPIRED");

    // already expired source refuses grace
    const keyC = (await call(h.base, "POST", "/api/fleet/v1/workloads/wx-grace/keys", { label: "already-expired", expires_at: clock.now() + 1000 })).json;
    clock.advance(1001);
    const graceExpired = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-grace/keys/${keyC.key_id}/rotate`, { grace_period_secs: 30 });
    assert.equal(graceExpired.status, 400, graceExpired.text);
    assert.equal(errCode(graceExpired), "INVALID_KEY_REQUEST");
    assert.ok(graceExpired.json.error.details.some((d) => /grace_period_secs/.test(d)));

    // explicit revoke_old:false without grace still behaves like v14; default revoke still immediate
    const keyD = (await call(h.base, "POST", "/api/fleet/v1/workloads/wx-grace/keys", { label: "immediate" })).json;
    const rotD = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-grace/keys/${keyD.key_id}/rotate`, {});
    assert.equal(rotD.status, 201, rotD.text);
    assert.equal(rotD.json.revoked_old, true);
    assert.equal(rotD.json.grace_period_secs, null);
    assert.equal(rotD.json.previous_key.revoked_at, clock.now());
    const oldD = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-grace/entry/ok", undefined, { token: keyD.key });
    assert.equal(oldD.status, 401);
    assert.equal(errCode(oldD), "INVALID_CALLER_KEY");

    // revoked key cannot rotate even with grace
    const revokedGrace = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-grace/keys/${keyD.key_id}/rotate`, { grace_period_secs: 30 });
    assert.equal(revokedGrace.status, 409);
    assert.equal(errCode(revokedGrace), "KEY_NOT_ROTATABLE");

    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.match(contract.json.caller_keys.rotation_semantics, /grace_period_secs/);
    assert.ok(contract.json.fields.maintenance);
  } finally {
    await up.close();
    await h.close();
  }
});

// ── 3. alert webhook per-webhook retry policy ─────────────────────────────────

test("runtime plane v15: alert webhook retry policy max_attempts/retry_base_secs validates, defaults 4/60, drives backoff/dead-letter, updates in-flight retries immediately, and replays with current max_attempts", async () => {
  const clock = makeClock();
  const h = await harness({ clock });
  const target = await alertTarget();
  try {
    const auth = { headers: { "x-wanxing-actor": "ops@example.com" } };
    // auth + defaults
    assert.equal((await fetch(`${h.base}/api/fleet/v1/alert-webhooks`, { method: "POST" })).status, 401);
    const created = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", { label: "retry-hook", url: target.url, events: ["budget"], cooldown_secs: 0 }, auth);
    assert.equal(created.status, 201, created.text);
    const wh = created.json;
    assert.equal(wh.max_attempts, 4);
    assert.equal(wh.retry_base_secs, 60);
    const listed = await call(h.base, "GET", "/api/fleet/v1/alert-webhooks");
    assert.equal(listed.json.webhooks.find((w) => w.id === wh.id).max_attempts, 4);
    assert.equal(listed.json.webhooks.find((w) => w.id === wh.id).retry_base_secs, 60);
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.ok(contract.json.fields.alert_webhook.includes("max_attempts"));
    assert.ok(contract.json.fields.alert_webhook.includes("retry_base_secs"));
    assert.ok(contract.json.alerts.management.update_fields.includes("max_attempts"));
    assert.ok(contract.json.alerts.management.update_fields.includes("retry_base_secs"));
    assert.deepEqual(contract.json.alerts.retry.per_webhook.max_attempts_range, [1, 10]);
    assert.deepEqual(contract.json.alerts.retry.per_webhook.retry_base_secs_range, [1, 3600]);
    assert.deepEqual(contract.json.alerts.retry.per_webhook.defaults, { max_attempts: 4, retry_base_secs: 60 });

    // invalid create values
    for (const body of [
      { label: "bad", url: target.url, max_attempts: 0 }, { label: "bad", url: target.url, max_attempts: 11 },
      { label: "bad", url: target.url, max_attempts: 1.5 }, { label: "bad", url: target.url, max_attempts: "x" },
      { label: "bad", url: target.url, retry_base_secs: 0 }, { label: "bad", url: target.url, retry_base_secs: 3601 },
      { label: "bad", url: target.url, retry_base_secs: true },
    ]) {
      const bad = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", body, auth);
      assert.equal(bad.status, 400, `${JSON.stringify(body)} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_ALERT_WEBHOOK");
    }

    // create one with a custom fast policy: 3 attempts, 2s base
    const custom = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", { label: "fast-hook", url: target.url, events: ["budget"], cooldown_secs: 0, max_attempts: 3, retry_base_secs: 2 }, auth);
    assert.equal(custom.status, 201, custom.text);
    assert.equal(custom.json.max_attempts, 3);
    assert.equal(custom.json.retry_base_secs, 2);
    const fast = custom.json;

    // invalid PATCH values
    for (const body of [
      { max_attempts: 0 }, { max_attempts: 11 }, { max_attempts: null }, { max_attempts: "" }, { max_attempts: "x" }, { max_attempts: true },
      { retry_base_secs: 0 }, { retry_base_secs: 3601 }, { retry_base_secs: null }, { retry_base_secs: "x" },
    ]) {
      const bad = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${fast.id}`, body, auth);
      assert.equal(bad.status, 400, `${JSON.stringify(body)} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_ALERT_WEBHOOK");
      assert.ok(Array.isArray(bad.json.error.details));
    }

    // failing test delivery creates retry #1 scheduled 2s later (attempt 1 of 3)
    target.setStatus(500);
    const testFail = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${fast.id}/test`, {}, auth);
    assert.equal(testFail.status, 200, testFail.text);
    const d1 = testFail.json.delivery;
    assert.equal(d1.state, "retrying");
    assert.equal(d1.attempt_number, 1);
    assert.equal(d1.max_attempts, 3);
    assert.equal(d1.next_attempt_at, clock.now() + 2000);

    // PATCH to 5 attempts / 5s base; no-op PATCH returns changed:false
    const patched = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${fast.id}`, { max_attempts: 5, retry_base_secs: 5 }, { headers: { "x-wanxing-actor": "tuner@example.com" } });
    assert.equal(patched.status, 200, patched.text);
    assert.equal(patched.json.changed, true);
    assert.equal(patched.json.max_attempts, 5);
    assert.equal(patched.json.retry_base_secs, 5);
    assert.equal(patched.json.updated_by, "tuner@example.com");
    assert.equal(patched.json.secret, undefined);
    const noop = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${fast.id}`, { max_attempts: 5, retry_base_secs: 5 }, { headers: { "x-wanxing-actor": "noop@example.com" } });
    assert.equal(noop.json.changed, false);
    assert.equal(noop.json.updated_by, "tuner@example.com");
    // the in-flight scheduled retry row adopted max_attempts=5 immediately
    const delList = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${fast.id}`);
    const jobRow1 = delList.json.deliveries.find((d) => d.job_id === d1.job_id);
    assert.equal(jobRow1.max_attempts, 5);
    assert.equal(jobRow1.retry_state, "scheduled");

    // retry #2 at +2s fails; backoff for attempt 2 uses the new base 5s → next = + (5s * 2^1) = +10s
    clock.advance(2000);
    const disp1 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {}, auth);
    assert.equal(disp1.status, 200, disp1.text);
    const two = disp1.json;
    const after2 = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${fast.id}`);
    assert.equal(after2.json.deliveries.length, 2);
    const r2 = after2.json.deliveries.find((d) => d.attempt_number === 2);
    assert.equal(r2.attempt_number, 2);
    assert.equal(r2.max_attempts, 5);
    assert.equal(r2.retry_state, "scheduled");
    assert.equal(r2.next_attempt_at, clock.now() + 10_000);
    assert.ok(two.retried >= 1);

    // retry #3 not due at +9.9s, due at +10s; shorten max_attempts to 2 so this retry dead-letters
    const beforeDue = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {}, auth);
    assert.equal(beforeDue.json.retried, 0, "retry #3 not due before next_attempt_at");
    const patch2 = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${fast.id}`, { max_attempts: 2 }, auth);
    assert.equal(patch2.json.max_attempts, 2);
    // in-flight scheduled row now capped at 2 → attempt #3 will dead-letter
    const afterPatch2 = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${fast.id}`);
    assert.equal(afterPatch2.json.deliveries.find((d) => d.attempt_number === 2).max_attempts, 2);
    clock.advance(10_000);
    const disp2 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {}, auth);
    assert.equal(disp2.status, 200, disp2.text);
    const after3 = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${fast.id}`);
    const r3 = after3.json.deliveries.find((d) => d.attempt_number === 3);
    assert.equal(r3.retry_state, "dead_letter");
    assert.equal(r3.state, "dead_letter");
    assert.equal(r3.http_status, 500);
    assert.equal(r3.next_attempt_at, null);
    assert.equal(r3.max_attempts, 2);
    assert.ok(r3.dead_lettered_at != null);

    // replay uses the webhook's CURRENT max_attempts (set to 4 now), not the dead row's 2
    const patch3 = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${fast.id}`, { max_attempts: 4, retry_base_secs: 3 }, auth);
    assert.equal(patch3.json.max_attempts, 4);
    target.setStatus(200);
    const replay = await call(h.base, "POST", `/api/fleet/v1/alert-deliveries/${r3.id}/replay`, {}, auth);
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.json.delivery.attempt_number, 1);
    assert.equal(replay.json.delivery.max_attempts, 4);
    assert.equal(replay.json.delivery.state, "delivered");
    assert.equal(replay.json.delivery.replay_of, r3.job_id);
    const lastReq = target.requests[target.requests.length - 1];
    assert.equal(lastReq.headers["x-wanxing-signature"], signAlertPayload(fast.secret ?? custom.json.secret, lastReq.raw));

    // default-policy hook keeps v12 timing: failing test schedules +60s, cap 4
    target.setStatus(500);
    const defFail = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${wh.id}/test`, {}, auth);
    assert.equal(defFail.status, 200, defFail.text);
    assert.equal(defFail.json.delivery.max_attempts, 4);
    assert.equal(defFail.json.delivery.next_attempt_at, clock.now() + 60_000);
  } finally {
    await target.close();
    await h.close();
  }
});
