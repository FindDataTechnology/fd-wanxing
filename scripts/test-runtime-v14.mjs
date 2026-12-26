#!/usr/bin/env node
// ── runtime plane v14 tests: workload capacity limits + caller key rotation + alert webhook edit/secret rotation ──
//
//   node --test scripts/test-runtime-v14.mjs
//
// Covers the v14 iteration against a real observer app (SQLite fixture) and
// local HTTP fakes:
//   - workload limits: optional per-workload concurrency / trailing-minute
//     ceilings, PUT replacement validation, no-op idempotency, audit
//     limits_set, enforcement before tenant quotas (429 WORKLOAD_QUOTA_EXCEEDED
//     / WORKLOAD_RATE_LIMITED + Retry-After), entry rejections recorded
//     without lease or charge, clear restores unlimited, retired 409.
//   - caller key rotation: successor inherits label/tenant/pin/permissions and
//     expiry/rate unless overridden (null clears), rotated_from lineage,
//     revoke_old true by default, smooth switch with revoke_old=false, revoked
//     source 409 KEY_NOT_ROTATABLE, expired source requires a new expiry/null,
//     raw secret shown once for the new key, audit pair, old key invalid.
//   - alert webhook management: PATCH label/url/events/cooldown/enabled with
//     unknown fields rejected, secret never exposed or cleared by edits,
//     rotate-secret returns a new whsec_ once and old secret stops verifying,
//     disabled webhook keeps due retries scheduled (skipped, not dead letter)
//     and resumes after re-enable; replay endpoints stay 404 while disabled.
//   - contract exposes v14 fields/errors/semantics.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");
const { signAlertPayload } = await import("../services/fleet-observer/alert-webhooks.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v14-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v14-token";
const START = Date.UTC(2027, 4, 13, 10, 0, 0);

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

// ── 1. per-workload capacity limits ──────────────────────────────────────────

test("runtime plane v14: workload limits validate, persist, enforce concurrency and per-minute calls before tenant quotas, record rejected entry traces without lease/charge", async () => {
  const clock = makeClock();
  const h = await harness({ clock });
  const up = await upstreamServer("limits");
  try {
    assert.equal((await fetch(`${h.base}/api/fleet/v1/workloads/wx-limits/limits`, { method: "PUT" })).status, 401);
    const d = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-limits", up.base));
    assert.equal(d.status, 201, d.text);
    assert.deepEqual(d.json.limits, { max_concurrent_leases: null, max_calls_per_minute: null });

    // validation failures never mutate the row
    for (const body of [{}, { bogus: 1 }, { max_concurrent_leases: 0 }, { max_concurrent_leases: 100001 }, { max_calls_per_minute: 0 }, { max_calls_per_minute: 1000001 }, { max_concurrent_leases: 1.5 }, { max_calls_per_minute: true }, { max_concurrent_leases: "5x" }]) {
      const bad = await call(h.base, "PUT", "/api/fleet/v1/workloads/wx-limits/limits", body);
      assert.equal(bad.status, 400, `${JSON.stringify(body)} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_WORKLOAD_LIMITS");
      assert.ok(Array.isArray(bad.json.error.details) && bad.json.error.details.length > 0);
    }
    const missing = await call(h.base, "PUT", "/api/fleet/v1/workloads/wx-nope/limits", { max_concurrent_leases: 1 });
    assert.equal(missing.status, 404);
    assert.equal(errCode(missing), "WORKLOAD_NOT_FOUND");

    const set = await call(h.base, "PUT", "/api/fleet/v1/workloads/wx-limits/limits", { max_concurrent_leases: 2, max_calls_per_minute: 3 }, { headers: { "x-wanxing-actor": "ops@example.com" } });
    assert.equal(set.status, 200, set.text);
    assert.equal(set.json.changed, true);
    assert.deepEqual(set.json.limits, { max_concurrent_leases: 2, max_calls_per_minute: 3 });
    assert.deepEqual(set.json.workload.limits, { max_concurrent_leases: 2, max_calls_per_minute: 3 });
    const detail = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-limits");
    assert.deepEqual(detail.json.limits, { max_concurrent_leases: 2, max_calls_per_minute: 3 });
    const events = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-limits/events");
    const limitEvents = events.json.events.filter((e) => e.action === "limits_set");
    assert.equal(limitEvents.length, 1);
    assert.equal(limitEvents[0].actor, "ops@example.com");
    assert.match(limitEvents[0].reason, /max_concurrent_leases=2/);
    assert.match(limitEvents[0].reason, /max_calls_per_minute=3/);

    // no-op PUT is idempotent and writes no extra audit event
    const same = await call(h.base, "PUT", "/api/fleet/v1/workloads/wx-limits/limits", { max_concurrent_leases: 2, max_calls_per_minute: 3 }, { headers: { "x-wanxing-actor": "other@example.com" } });
    assert.equal(same.status, 200);
    assert.equal(same.json.changed, false);
    const eventsAfterSame = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-limits/events");
    assert.equal(eventsAfterSame.json.events.filter((e) => e.action === "limits_set").length, 1);

    // concurrency ceiling: two active leases allowed, third -> 429 WORKLOAD_QUOTA_EXCEEDED
    const l1 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-limits", holder: "h1", ttl_ms: 60000 });
    const l2 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-limits", holder: "h2", ttl_ms: 60000 });
    assert.equal(l1.status, 201, l1.text);
    assert.equal(l2.status, 201, l2.text);
    const third = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-limits", holder: "h3", ttl_ms: 60000 });
    assert.equal(third.status, 429, third.text);
    assert.equal(errCode(third), "WORKLOAD_QUOTA_EXCEEDED");
    assert.equal(third.headers.get("retry-after"), "1");
    assert.equal(third.json.error.workload_id, "wx-limits");
    assert.equal(third.json.error.active, 2);
    assert.equal(third.json.error.limit, 2);
    assert.equal(third.json.error.retry_after_ms, 1000);

    // release one -> allowed again (recent leases now 3, so switch off concurrency to test RPM)
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/leases/${l1.json.lease_id}/release`, {})).status, 200);
    const cleared = await call(h.base, "PUT", "/api/fleet/v1/workloads/wx-limits/limits", { max_concurrent_leases: null, max_calls_per_minute: 3 });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(cleared.json.changed, true);
    assert.deepEqual(cleared.json.limits, { max_concurrent_leases: null, max_calls_per_minute: 3 });
    // l2 still active and a third lease was never created: recent count is 2
    const l3 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-limits", holder: "h3", ttl_ms: 60000 });
    assert.equal(l3.status, 201, l3.text);
    // now 3 leases created within the trailing 60s -> RPM ceiling rejects
    const rpmHit = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-limits", holder: "h4", ttl_ms: 60000 });
    assert.equal(rpmHit.status, 429, rpmHit.text);
    assert.equal(errCode(rpmHit), "WORKLOAD_RATE_LIMITED");
    assert.equal(rpmHit.headers.get("retry-after"), "1");
    assert.equal(rpmHit.json.error.workload_id, "wx-limits");
    assert.equal(rpmHit.json.error.used_last_minute, 3);
    assert.equal(rpmHit.json.error.limit, 3);
    assert.equal(rpmHit.json.error.retry_after_ms, 1000);

    // trailing window slides out -> accepted again
    clock.advance(60_001);
    const l4 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-limits", holder: "h4", ttl_ms: 60000 });
    assert.equal(l4.status, 201, l4.text);
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/leases/${l4.json.lease_id}/release`, {})).status, 200);

    // entry rejection trace: hold one lease with concurrency=1, then invoke entry -> 429 + rejected trace, no extra lease, no charge
    const limited = await call(h.base, "PUT", "/api/fleet/v1/workloads/wx-limits/limits", { max_concurrent_leases: 1, max_calls_per_minute: 100 });
    assert.equal(limited.status, 200, limited.text);
    const hold = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-limits", holder: "hold", ttl_ms: 120000 });
    assert.equal(hold.status, 201, hold.text);
    const before = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-limits");
    assert.equal(before.json.usage.calls_rejected, 0);
    const entry = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-limits/entry/blocked");
    assert.equal(entry.status, 429, entry.text);
    assert.equal(errCode(entry), "WORKLOAD_QUOTA_EXCEEDED");
    assert.equal(entry.headers.get("retry-after"), "1");
    const trace = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-limits/invocations?outcome=rejected");
    assert.equal(trace.status, 200, trace.text);
    const rejected = trace.json.invocations.find((i) => i.error_code === "WORKLOAD_QUOTA_EXCEEDED");
    assert.ok(rejected, "rejected entry trace recorded");
    assert.equal(rejected.outcome, "rejected");
    const after = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-limits");
    assert.equal(after.json.usage.calls_total, before.json.usage.calls_total, "rejected call did not create/charge an invocation");
    assert.equal(after.json.usage.calls_rejected, 1);
    const leaseCount = await call(h.base, "GET", "/api/fleet/v1/leases?workload_id=wx-limits&status=active");
    assert.equal(leaseCount.json.summary.active, 1, "rejected entry did not create a lease");

    // clear both -> unlimited again even with an active lease
    const clearedAll = await call(h.base, "PUT", "/api/fleet/v1/workloads/wx-limits/limits", { max_concurrent_leases: null, max_calls_per_minute: null });
    assert.equal(clearedAll.status, 200, clearedAll.text);
    assert.equal(clearedAll.json.changed, true);
    assert.deepEqual(clearedAll.json.limits, { max_concurrent_leases: null, max_calls_per_minute: null });
    const afterClear = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-limits", holder: "after-clear", ttl_ms: 10000 });
    assert.equal(afterClear.status, 201, afterClear.text);

    // retired workload rejects limit changes
    const d2 = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-limits-retired", up.base));
    assert.equal(d2.status, 201, d2.text);
    const ret = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-limits-retired/retire", { reason: "test retirement" });
    assert.equal(ret.status, 200, ret.text);
    const retiredSet = await call(h.base, "PUT", "/api/fleet/v1/workloads/wx-limits-retired/limits", { max_concurrent_leases: 1 });
    assert.equal(retiredSet.status, 409);
    assert.equal(errCode(retiredSet), "WORKLOAD_RETIRED");

    // contract
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.ok(contract.json.fields.workload.includes("limits"));
    for (const code of ["WORKLOAD_QUOTA_EXCEEDED", "WORKLOAD_RATE_LIMITED", "INVALID_WORKLOAD_LIMITS"]) {
      assert.ok(contract.json.error_codes.includes(code), `contract error_codes missing ${code}`);
    }
    assert.ok(contract.json.workload_limits);
  } finally {
    await up.close();
    await h.close();
  }
});

// ── 2. caller key rotation ───────────────────────────────────────────────────

test("runtime plane v14: caller key rotation inherits scope, records rotated_from, revokes old by default, supports smooth revoke_old=false and rejects invalid/revoked/expired sources", async () => {
  const clock = makeClock();
  const h = await harness({ clock });
  const up = await upstreamServer("rotation");
  try {
    const d = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-rotate", up.base));
    assert.equal(d.status, 201, d.text);
    const d2 = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-rotate-other", up.base));
    assert.equal(d2.status, 201, d2.text);

    const expires0 = clock.now() + 3_600_000;
    const created = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-rotate/keys", {
      label: "caller-a", tenant: "tenant-a", pinned_version: "v1",
      permissions: { methods: ["GET"], path_prefixes: ["/ok"] },
      expires_at: expires0, rate_limit_per_minute: 2,
    });
    assert.equal(created.status, 201, created.text);
    const keyA = created.json;
    assert.ok(keyA.key.startsWith("wxk_"));
    assert.equal(keyA.rotated_from, null);

    // smooth rotation: revoke_old=false keeps both keys usable
    const rotB = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-rotate/keys/${keyA.key_id}/rotate`, { revoke_old: false }, { headers: { "x-wanxing-actor": "ops@example.com" } });
    assert.equal(rotB.status, 201, rotB.text);
    assert.equal(rotB.json.rotated_from, keyA.key_id);
    assert.equal(rotB.json.revoked_old, false);
    const keyB = rotB.json.key;
    assert.ok(keyB.key.startsWith("wxk_"));
    assert.notEqual(keyB.key, keyA.key);
    assert.equal(keyB.rotated_from, keyA.key_id);
    assert.equal(keyB.label, "caller-a");
    assert.equal(keyB.tenant, "tenant-a");
    assert.equal(keyB.pinned_version, "v1");
    assert.deepEqual(keyB.permissions, keyA.permissions);
    assert.equal(keyB.expires_at, expires0);
    assert.equal(keyB.rate_limit_per_minute, 2);
    assert.equal(rotB.json.previous_key.key_id, keyA.key_id);
    assert.equal(rotB.json.previous_key.revoked_at, null);
    assert.equal(rotB.json.previous_key.active, true);

    const entryA = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-rotate/entry/ok", undefined, { token: keyA.key });
    const entryB = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-rotate/entry/ok", undefined, { token: keyB.key });
    assert.equal(entryA.status, 200, entryA.text);
    assert.equal(entryB.status, 200, entryB.text);
    const scopeDenied = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-rotate/entry/nope", undefined, { token: keyB.key });
    assert.equal(scopeDenied.status, 403);
    assert.equal(errCode(scopeDenied), "KEY_SCOPE_DENIED");
    const pinned = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-rotate/entry/ok", undefined, { token: keyB.key });
    assert.equal(pinned.headers.get("x-wanxing-version"), "v1");

    // default rotation revokes source in the same request
    const rotC = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-rotate/keys/${keyB.key_id}/rotate`, {}, { headers: { "x-wanxing-actor": "ops@example.com" } });
    assert.equal(rotC.status, 201, rotC.text);
    assert.equal(rotC.json.revoked_old, true);
    assert.equal(rotC.json.rotated_from, keyB.key_id);
    assert.equal(rotC.json.previous_key.revoked_at, clock.now());
    assert.equal(rotC.json.previous_key.active, false);
    const keyC = rotC.json.key;
    assert.equal(keyC.rotated_from, keyB.key_id);
    const oldB = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-rotate/entry/ok", undefined, { token: keyB.key });
    assert.equal(oldB.status, 401);
    assert.equal(errCode(oldB), "INVALID_CALLER_KEY");
    const entryC = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-rotate/entry/ok", undefined, { token: keyC.key });
    assert.equal(entryC.status, 200, entryC.text);

    // list views carry rotated_from and never carry raw secrets
    const listed = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-rotate/keys");
    const rowC = listed.json.keys.find((k) => k.key_id === keyC.key_id);
    assert.equal(rowC.rotated_from, keyB.key_id);
    assert.equal(rowC.key, undefined);
    assert.ok(!listed.text.includes(keyC.key));
    const keysEvents = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-rotate/events?limit=100");
    const evs = keysEvents.json.events;
    assert.ok(evs.some((e) => e.action === "key_created" && e.actor === "ops@example.com" && e.reason.includes("rotated from") && e.reason.includes(keyB.key_id)));
    assert.ok(evs.some((e) => e.action === "key_revoked" && e.actor === "ops@example.com" && e.reason.includes("rotated to") && e.reason.includes(keyC.key_id)));

    // override expiry and clear rate limit
    const newExpiry = clock.now() + 7_200_000;
    const rotD = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-rotate/keys/${keyC.key_id}/rotate`, { expires_at: newExpiry, rate_limit_per_minute: null });
    assert.equal(rotD.status, 201, rotD.text);
    const keyD = rotD.json.key;
    assert.equal(keyD.expires_at, newExpiry);
    assert.equal(keyD.rate_limit_per_minute, null);
    assert.equal(keyD.rotated_from, keyC.key_id);
    assert.equal(rotD.json.previous_key.revoked_at, clock.now());

    // errors: revoked source, missing key, foreign workload, bad body, expired source
    const again = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-rotate/keys/${keyC.key_id}/rotate`, {});
    assert.equal(again.status, 409, again.text);
    assert.equal(errCode(again), "KEY_NOT_ROTATABLE");
    const missing = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-rotate/keys/wkey_missing/rotate", {});
    assert.equal(missing.status, 404);
    assert.equal(errCode(missing), "KEY_NOT_FOUND");
    const foreign = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-rotate-other/keys/${keyD.key_id}/rotate`, {});
    assert.equal(foreign.status, 404);
    assert.equal(errCode(foreign), "KEY_NOT_FOUND");
    for (const body of [{ bogus: true }, { revoke_old: "yes" }, { expires_at: clock.now() - 1 }, { expires_at: 4102444800001 }, { rate_limit_per_minute: 0 }, { rate_limit_per_minute: 100001 }, { rate_limit_per_minute: "x" }]) {
      const bad = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-rotate/keys/${keyD.key_id}/rotate`, body);
      assert.equal(bad.status, 400, `${JSON.stringify(body)} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_KEY_REQUEST");
      assert.ok(Array.isArray(bad.json.error.details));
    }
    const expKey = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-rotate/keys", { label: "soon-expired", expires_at: clock.now() + 5_000 });
    assert.equal(expKey.status, 201, expKey.text);
    clock.advance(6_000);
    const expiredList = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-rotate/keys");
    const expRow = expiredList.json.keys.find((k) => k.key_id === expKey.json.key_id);
    assert.equal(expRow.expired, true);
    assert.equal(expRow.active, false);
    const expNoNew = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-rotate/keys/${expKey.json.key_id}/rotate`, {});
    assert.equal(expNoNew.status, 400, expNoNew.text);
    assert.equal(errCode(expNoNew), "INVALID_KEY_REQUEST");
    const future = clock.now() + 60_000;
    const expRot = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-rotate/keys/${expKey.json.key_id}/rotate`, { expires_at: future });
    assert.equal(expRot.status, 201, expRot.text);
    assert.equal(expRot.json.key.expires_at, future);
    assert.equal(expRot.json.key.rotated_from, expKey.json.key_id);
    assert.equal(expRot.json.previous_key.revoked_at, clock.now());
    const expOld = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-rotate/entry/ok", undefined, { token: expKey.json.key });
    assert.equal(expOld.status, 401);

    // retired workload refuses rotation
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-rotate-other/retire", { reason: "done" })).status, 200);
    const otherKey = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-rotate/keys", { label: "will-be-retired" });
    assert.equal(otherKey.status, 201, otherKey.text);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-rotate-other/retire", { reason: "retired" })).status, 200);
    const retiredRotate = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-rotate-other/keys/${otherKey.json.key_id}/rotate`, {});
    assert.equal(retiredRotate.status, 409);
    assert.equal(errCode(retiredRotate), "WORKLOAD_RETIRED");

    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.ok(contract.json.fields.key.includes("rotated_from"));
    assert.ok(contract.json.error_codes.includes("KEY_NOT_ROTATABLE"));
    assert.match(contract.json.caller_keys.rotation_endpoint, /keys\/:keyId\/rotate/);
  } finally {
    await up.close();
    await h.close();
  }
});

// ── 3. alert webhook edit + secret rotation + disabled retry semantics ────────

test("runtime plane v14: alert webhook edit/toggle/secret rotation, old secret invalidation, and disabled hook retries stay scheduled then resume", async () => {
  const clock = makeClock();
  const h = await harness({ clock });
  const t1 = await alertTarget();
  const t2 = await alertTarget();
  try {
    const auth = { headers: { "x-wanxing-actor": "ops@example.com" } };
    assert.equal((await fetch(`${h.base}/api/fleet/v1/alert-webhooks`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${h.base}/api/fleet/v1/alert-webhooks/wxwh_x`, { method: "PATCH" })).status, 401);
    assert.equal((await fetch(`${h.base}/api/fleet/v1/alert-webhooks/wxwh_x/rotate-secret`, { method: "POST" })).status, 401);

    const created = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", { label: "hooks", url: t1.url, events: ["budget"], cooldown_secs: 300 }, auth);
    assert.equal(created.status, 201, created.text);
    const wh = created.json;
    const secret1 = wh.secret;
    assert.ok(secret1.startsWith("whsec_"));
    assert.equal(wh.secret_rotated_at, null);
    assert.equal(wh.enabled, true);
    assert.equal(wh.updated_by, "ops@example.com");

    // test delivery signs with secret1
    const test1 = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${wh.id}/test`, {}, auth);
    assert.equal(test1.status, 200, test1.text);
    assert.equal(test1.json.delivery.state, "delivered");
    assert.equal(t1.requests.length, 1);
    assert.equal(t1.requests[0].headers["x-wanxing-signature"], signAlertPayload(secret1, t1.requests[0].raw));

    // invalid PATCH bodies
    for (const body of [{}, { bogus: 1 }, { label: "" }, { url: "ftp://x" }, { events: [] }, { events: ["nope"] }, { cooldown_secs: -1 }, { cooldown_secs: 86401 }, { cooldown_secs: "abc" }, { cooldown_secs: null }, { enabled: "yes" }]) {
      const bad = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${wh.id}`, body, auth);
      assert.equal(bad.status, 400, `${JSON.stringify(body)} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_ALERT_WEBHOOK");
      assert.ok(Array.isArray(bad.json.error.details) && bad.json.error.details.length > 0);
    }
    const missPatch = await call(h.base, "PATCH", "/api/fleet/v1/alert-webhooks/wxwh_missing", { enabled: false }, auth);
    assert.equal(missPatch.status, 404);
    assert.equal(errCode(missPatch), "ALERT_WEBHOOK_NOT_FOUND");

    // edit config without rotating secret
    const edited = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${wh.id}`, { label: "hooks-2", url: t2.url, events: ["workload_health", "budget"], cooldown_secs: 45 }, { headers: { "x-wanxing-actor": "editor@example.com" } });
    assert.equal(edited.status, 200, edited.text);
    assert.equal(edited.json.changed, true);
    assert.equal(edited.json.id, wh.id);
    assert.equal(edited.json.label, "hooks-2");
    assert.equal(edited.json.url, t2.url);
    assert.deepEqual(edited.json.events, ["budget", "workload_health"]);
    assert.equal(edited.json.cooldown_secs, 45);
    assert.equal(edited.json.enabled, true);
    assert.equal(edited.json.updated_by, "editor@example.com");
    assert.equal(edited.json.secret, undefined, "edit never returns or clears the signing secret");
    assert.equal(edited.json.secret_rotated_at, null);
    const updatedAt = edited.json.updated_at;
    clock.advance(1000);
    const noop = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${wh.id}`, { label: "hooks-2", url: t2.url, events: ["budget", "workload_health"], cooldown_secs: 45 }, { headers: { "x-wanxing-actor": "noop@example.com" } });
    assert.equal(noop.status, 200, noop.text);
    assert.equal(noop.json.changed, false);
    assert.equal(noop.json.updated_at, updatedAt, "no-op edit does not rewrite updated_at");
    assert.equal(noop.json.updated_by, "editor@example.com");
    const listed = await call(h.base, "GET", "/api/fleet/v1/alert-webhooks");
    const row = listed.json.webhooks.find((w) => w.id === wh.id);
    assert.equal(row.label, "hooks-2");
    assert.equal(row.url, t2.url);
    assert.equal(row.secret_rotated_at, null);
    assert.equal(row.secret, undefined);
    assert.ok(!listed.text.includes(secret1));

    // next test goes to t2 still signed with secret1 (config edit does not rotate)
    const test2 = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${wh.id}/test`, {}, auth);
    assert.equal(test2.status, 200, test2.text);
    assert.equal(test2.json.delivery.state, "delivered");
    assert.equal(t1.requests.length, 1, "old URL receives nothing after edit");
    assert.equal(t2.requests.length, 1);
    assert.equal(t2.requests[0].headers["x-wanxing-signature"], signAlertPayload(secret1, t2.requests[0].raw));

    // disable -> pending retry stays scheduled (not dead letter), dispatch skips it
    t2.setStatus(500);
    const failTest = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${wh.id}/test`, {}, auth);
    assert.equal(failTest.status, 200, failTest.text);
    assert.equal(failTest.json.delivery.state, "retrying");
    assert.equal(failTest.json.delivery.status, "failed");
    const failedJobId = failTest.json.delivery.job_id;
    const disabled = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${wh.id}`, { enabled: false }, auth);
    assert.equal(disabled.status, 200, disabled.text);
    assert.equal(disabled.json.enabled, false);
    assert.equal(disabled.json.changed, true);
    const replayDisabled = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${wh.id}/replay-dead-letters`, {}, auth);
    assert.equal(replayDisabled.status, 404);
    assert.equal(errCode(replayDisabled), "ALERT_WEBHOOK_NOT_FOUND");

    clock.advance(60_001);
    const reqCountBeforeDisabledDispatch = t2.requests.length;
    const dispatch1 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {}, auth);
    assert.equal(dispatch1.status, 200, dispatch1.text);
    assert.equal(dispatch1.json.retried, 0, "disabled hook retry not attempted");
    assert.equal(dispatch1.json.dead_lettered, 0, "disabled hook pending retry is not dead-lettered");
    assert.ok(dispatch1.json.skipped >= 1, "disabled due retry counted as skipped");
    assert.equal(t2.requests.length, reqCountBeforeDisabledDispatch, "no request sent while disabled");
    const deliv1 = await call(h.base, "GET", "/api/fleet/v1/alert-deliveries?webhook_id=" + encodeURIComponent(wh.id) + "&limit=20");
    const pendingRow = deliv1.json.deliveries.find((d) => d.job_id === failedJobId);
    assert.equal(pendingRow.state, "retrying");
    assert.equal(pendingRow.retry_state, "scheduled");
    assert.equal(pendingRow.dead_lettered_at, null);

    // re-enable + target healthy -> next dispatch resumes the pending retry
    t2.setStatus(200);
    const reenabled = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${wh.id}`, { enabled: true }, auth);
    assert.equal(reenabled.status, 200, reenabled.text);
    assert.equal(reenabled.json.enabled, true);
    const dispatch2 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {}, auth);
    assert.equal(dispatch2.status, 200, dispatch2.text);
    assert.equal(dispatch2.json.retried, 1, dispatch2.text);
    assert.equal(dispatch2.json.retry_delivered, 1, dispatch2.text);
    assert.equal(t2.requests.length, reqCountBeforeDisabledDispatch + 1);
    const resumedReq = t2.requests.at(-1);
    assert.equal(resumedReq.headers["x-wanxing-attempt"], "2");
    assert.equal(resumedReq.headers["x-wanxing-signature"], signAlertPayload(secret1, resumedReq.raw));
    const deliv2 = await call(h.base, "GET", "/api/fleet/v1/alert-deliveries?webhook_id=" + encodeURIComponent(wh.id) + "&limit=20");
    const resumedRow = deliv2.json.deliveries.find((d) => d.job_id === failedJobId);
    assert.equal(resumedRow.state, "delivered");

    // rotate signing secret: new secret returned once, old secret immediately invalid
    clock.advance(2000);
    const rotatedAt = clock.now();
    const rotated = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${wh.id}/rotate-secret`, {}, { headers: { "x-wanxing-actor": "rotator@example.com" } });
    assert.equal(rotated.status, 200, rotated.text);
    const secret2 = rotated.json.secret;
    assert.ok(secret2.startsWith("whsec_"));
    assert.notEqual(secret2, secret1);
    assert.equal(rotated.json.id, wh.id);
    assert.equal(rotated.json.secret_rotated_at, rotatedAt);
    assert.equal(rotated.json.updated_by, "rotator@example.com");
    assert.equal(rotated.json.enabled, true);
    const listed2 = await call(h.base, "GET", "/api/fleet/v1/alert-webhooks");
    const row2 = listed2.json.webhooks.find((w) => w.id === wh.id);
    assert.equal(row2.secret_rotated_at, rotatedAt);
    assert.equal(row2.secret, undefined);
    assert.ok(!listed2.text.includes(secret2));
    assert.ok(!listed2.text.includes(secret1));

    const test3 = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${wh.id}/test`, {}, auth);
    assert.equal(test3.status, 200, test3.text);
    assert.equal(test3.json.delivery.state, "delivered");
    const reqAfterRotate = t2.requests.at(-1);
    assert.equal(reqAfterRotate.headers["x-wanxing-signature"], signAlertPayload(secret2, reqAfterRotate.raw), "new secret signs subsequent deliveries");
    assert.notEqual(reqAfterRotate.headers["x-wanxing-signature"], signAlertPayload(secret1, reqAfterRotate.raw), "old secret no longer verifies");
    const missRotate = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/wxwh_missing/rotate-secret", {}, auth);
    assert.equal(missRotate.status, 404);
    assert.equal(errCode(missRotate), "ALERT_WEBHOOK_NOT_FOUND");

    // contract surface
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.ok(contract.json.fields.alert_webhook.includes("secret_rotated_at"));
    assert.ok(contract.json.alerts.management);
    assert.match(contract.json.alerts.management.update_endpoint, /PATCH/);
    assert.match(contract.json.alerts.management.rotate_secret_endpoint, /rotate-secret/);
  } finally {
    await t1.close();
    await t2.close();
    await h.close();
  }
});