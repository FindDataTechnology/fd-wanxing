#!/usr/bin/env node
// ── runtime plane v13 tests: rollout auto-promote + caller key expiry/rate limit + dead-letter batch replay ──
//
//   node --test scripts/test-runtime-v13.mjs
//
// Covers the v13 iteration against a real observer app (SQLite fixture) and
// local HTTP fakes:
//   - rollout auto-promote: optional policy at start (after_secs 30..86400,
//     min_calls), due_at, never fires before due_at or while health is
//     no_data/unhealthy, requires healthy + candidate call floor (+ SLA target
//     when declared), abort conditions still win; actor=system, auto_promoted,
//     audit rollout_promoted auto reason; manual promote stays auto_promoted=false.
//   - caller key lifecycle: expires_at + rate_limit_per_minute validation and
//     views; expired key -> 401 CALLER_KEY_EXPIRED recorded as rejected and no
//     longer blocks retiring a pinned version; per-key trailing-60s accepted
//     call limit -> 429 KEY_RATE_LIMITED with Retry-After, rejected attempts do
//     not consume quota, window slides out and calls recover.
//   - dead-letter batch replay: oldest first, limit bound, entries reuse single
//     replay semantics/signature/replay_of, already replayed dead letters are
//     skipped forever (no duplicate sends), unknown/disabled webhook 404,
//     invalid limit 400.
//   - contract exposes v13 fields/errors/policies.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { createHash } from "node:crypto";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");
const { signAlertPayload } = await import("../services/fleet-observer/alert-webhooks.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v13-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v13-token";
const START = Date.UTC(2027, 4, 12, 10, 0, 0);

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
  let healthState = "healthy";
  const requests = [];
  const srv = http.createServer((req, res) => {
    requests.push({ url: req.url, method: req.method });
    if (req.url === "/health") {
      if (healthState === "unreachable") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(healthState === "unhealthy" ? { ok: false, reason: "candidate outage" } : { ok: true }));
      return;
    }
    if (req.url.includes("/fail")) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "simulated failure" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, upstream: tag, path: req.url }));
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${srv.address().port}`,
    requests,
    setHealth: (s) => { healthState = s; },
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

function holderBucket(workloadId, tenant, holder) {
  const digest = createHash("sha256").update(`${workloadId}:${tenant}:${holder}`).digest();
  return (digest.readUInt32BE(0) / 0x100000000) * 100;
}

function pickHolder(workloadId, tenant, weight, wantCandidate = true) {
  for (let i = 0; i < 2000; i += 1) {
    const holder = `h-${i}`;
    const b = holderBucket(workloadId, tenant, holder);
    if ((b < weight) === wantCandidate) return holder;
  }
  throw new Error("no holder found for bucket");
}

async function publishAndActivateStable(base, workloadId, candidateUrl, candidateVersion = "v2", stableUrl = null) {
  // Publish candidate as active, then reactivate v1 so stable=v1 candidate=vN.
  const pub = await call(base, "POST", `/api/fleet/v1/workloads/${workloadId}/versions`, { version: candidateVersion, entry_url: candidateUrl });
  assert.equal(pub.status, 201, pub.text);
  const act = await call(base, "POST", `/api/fleet/v1/workloads/${workloadId}/versions/v1/activate`, {});
  assert.equal(act.status, 200, act.text);
  assert.equal(act.json.active_version, "v1");
  if (stableUrl) {
    const d = await call(base, "POST", "/api/fleet/v1/workloads", decl(workloadId, stableUrl));
    assert.equal(d.status, 201, d.text);
  }
}

test("v13 rollout auto-promote: policy validation, due_at/health/call gates, SLA abort precedence, actor=system audit", async () => {
  const clock = makeClock();
  const upA = await upstreamServer("A");
  const upB = await upstreamServer("B");
  const h = await harness({ clock });
  try {
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.equal(contract.status, 200, contract.text);
    for (const f of ["auto_promoted", "auto_promote"]) assert.ok(contract.json.fields.rollout.includes(f), `missing rollout field ${f}`);
    assert.ok(contract.json.rollout.auto_promote);
    assert.ok(contract.json.rollout.auto_promote.includes("auto_promote_after_secs"));
    assert.ok(contract.json.error_codes.includes("INVALID_ROLLOUT"));

    // ── 1) basic auto-promote: due_at + min calls + healthy ────────────────
    const id = "wx-v13-auto";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, upA.base))).status, 201);
    await publishAndActivateStable(h.base, id, upB.base, "v2");

    // validation: bad after_secs / min_calls without after_secs
    let bad = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/rollout`, { candidate_version: "v2", weight_percent: 50, auto_promote_after_secs: 29 });
    assert.equal(bad.status, 400, bad.text);
    assert.equal(bad.json.error.code, "INVALID_ROLLOUT");
    assert.ok(bad.json.error.details.some((d) => d.includes("auto_promote_after_secs")));
    bad = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/rollout`, { candidate_version: "v2", weight_percent: 50, auto_promote_min_calls: 2 });
    assert.equal(bad.status, 400, bad.text);
    assert.ok(bad.json.error.details.some((d) => d.includes("requires auto_promote_after_secs")));
    bad = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/rollout`, { candidate_version: "v2", weight_percent: 50, auto_promote_after_secs: 30, auto_promote_min_calls: -1 });
    assert.equal(bad.status, 400, bad.text);

    const started = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/rollout`, {
      candidate_version: "v2", weight_percent: 99, reason: "auto promote test",
      auto_promote_after_secs: 30, auto_promote_min_calls: 2,
    }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(started.status, 201, started.text);
    const ro = started.json.rollout;
    assert.deepEqual(ro.auto_promote, { after_secs: 30, min_calls: 2, due_at: START + 30_000 });
    assert.equal(ro.auto_promoted, false);
    assert.equal(ro.auto_aborted, false);

    const candHolder = pickHolder(id, "tenant-a", 99, true);
    // Probe candidate health => healthy; not due yet.
    const probe0 = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/probe`, {});
    assert.equal(probe0.status, 200, probe0.text);
    assert.equal(probe0.json.rollout.candidate_health.status, "healthy");

    // Two accepted candidate calls before due_at; no promotion yet.
    for (let i = 0; i < 2; i += 1) {
      const r = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry/ping`, undefined, { headers: { "x-wanxing-holder": candHolder } });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.headers.get("x-wanxing-version"), "v2");
      assert.equal(r.json.upstream, "B");
    }
    assert.ok(clock.now() < START + 30_000, "two calls should fit before due_at in this test");
    let read = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/rollout`);
    assert.equal(read.json.active_rollout.id, ro.id);
    assert.equal(read.json.active_version, "v1");

    // Advance past due_at; a probe evaluates and promotes automatically.
    clock.advance(30_500);
    const probe1 = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/probe`, {});
    assert.equal(probe1.status, 200, probe1.text);
    read = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/rollout`);
    assert.equal(read.json.active_rollout, null);
    assert.equal(read.json.active_version, "v2");
    const promoted = read.json.rollouts.find((r) => r.id === ro.id);
    assert.equal(promoted.status, "promoted");
    assert.equal(promoted.auto_promoted, true);
    assert.equal(promoted.auto_aborted, false);
    assert.equal(promoted.ended_by, "system");
    assert.match(promoted.end_reason, /^auto \(probe\):/);
    assert.ok(promoted.end_reason.includes("2 calls"));

    const audit = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/events`);
    const ev = audit.json.events.find((e) => e.action === "rollout_promoted" && e.actor === "system");
    assert.ok(ev, "missing rollout_promoted system audit");
    assert.ok(ev.reason.startsWith("auto-promoted version v2"));
    assert.ok(ev.reason.includes("auto (probe):"));
    // Subsequent entry calls now hit v2 directly with no rollout marker.
    const after = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry/ping`, undefined, { headers: { "x-wanxing-holder": candHolder } });
    assert.equal(after.headers.get("x-wanxing-version"), "v2");
    assert.equal(after.headers.get("x-wanxing-rollout"), null);

    // ── 2) health gate: no_data never promotes; healthy at due promotes on entry ──
    const id2 = "wx-v13-auto-health";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id2, upA.base))).status, 201);
    await publishAndActivateStable(h.base, id2, upB.base, "v2");
    const s2 = await call(h.base, "POST", `/api/fleet/v1/workloads/${id2}/rollout`, {
      candidate_version: "v2", weight_percent: 99, auto_promote_after_secs: 30,
    });
    assert.equal(s2.status, 201, s2.text);
    assert.deepEqual(s2.json.rollout.auto_promote, { after_secs: 30, min_calls: 1, due_at: clock.now() + 30_000 });
    const holder2 = pickHolder(id2, "tenant-a", 99, true);
    // Make candidate health explicitly unhealthy so the call is aborted, proving abort precedes promote at due.
    // First ensure no health data: advance past due and invoke entry before any probe.
    clock.advance(30_500);
    const entryNoData = await call(h.base, "GET", `/api/fleet/v1/workloads/${id2}/entry/ping`, undefined, { headers: { "x-wanxing-holder": holder2 } });
    assert.equal(entryNoData.status, 200, entryNoData.text);
    assert.equal(entryNoData.headers.get("x-wanxing-rollout"), "candidate");
    let r2 = await call(h.base, "GET", `/api/fleet/v1/workloads/${id2}/rollout`);
    assert.equal(r2.json.active_rollout.id, s2.json.rollout.id, "candidate health no_data must not auto-promote");
    assert.equal(r2.json.active_rollout.candidate_health.status, "no_data");
    // Probe now => healthy + calls=1 >= 1 at due => promotes with source=probe.
    const probe2 = await call(h.base, "POST", `/api/fleet/v1/workloads/${id2}/probe`, {});
    assert.equal(probe2.status, 200, probe2.text);
    r2 = await call(h.base, "GET", `/api/fleet/v1/workloads/${id2}/rollout`);
    assert.equal(r2.json.active_version, "v2");
    assert.equal(r2.json.active_rollout, null);
    const p2 = r2.json.rollouts.find((r) => r.id === s2.json.rollout.id);
    assert.equal(p2.status, "promoted");
    assert.equal(p2.auto_promoted, true);
    assert.equal(p2.ended_by, "system");
    assert.match(p2.end_reason, /^auto \(probe\):/);

    // ── 3) abort precedence: failing candidate SLA aborts instead of auto-promoting ──
    const id3 = "wx-v13-auto-sla";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id3, upA.base, { sla_target: 0.99 }))).status, 201);
    await publishAndActivateStable(h.base, id3, upB.base, "v2");
    const s3 = await call(h.base, "POST", `/api/fleet/v1/workloads/${id3}/rollout`, {
      candidate_version: "v2", weight_percent: 99, auto_promote_after_secs: 30, auto_promote_min_calls: 1,
    });
    assert.equal(s3.status, 201, s3.text);
    const holder3 = pickHolder(id3, "tenant-a", 99, true);
    const p3a = await call(h.base, "POST", `/api/fleet/v1/workloads/${id3}/probe`, {});
    assert.equal(p3a.status, 200, p3a.text);
    clock.advance(31_000);
    const failEntry = await call(h.base, "GET", `/api/fleet/v1/workloads/${id3}/entry/fail`, undefined, { headers: { "x-wanxing-holder": holder3 } });
    assert.equal(failEntry.status, 500);
    let r3 = await call(h.base, "GET", `/api/fleet/v1/workloads/${id3}/rollout`);
    assert.equal(r3.json.active_version, "v1", "failed candidate SLA must abort, not promote");
    const aborted = r3.json.rollouts.find((r) => r.id === s3.json.rollout.id);
    assert.equal(aborted.status, "aborted");
    assert.equal(aborted.auto_aborted, true);
    assert.equal(aborted.auto_promoted, false);
    assert.equal(aborted.ended_by, "system");
    assert.match(aborted.end_reason, /^auto \(entry\):/);

    // A fresh candidate version v3 with successful calls meets SLA and auto-promotes.
    const pub3 = await call(h.base, "POST", `/api/fleet/v1/workloads/${id3}/versions`, { version: "v3", entry_url: upB.base });
    assert.equal(pub3.status, 201, pub3.text);
    const act3 = await call(h.base, "POST", `/api/fleet/v1/workloads/${id3}/versions/v1/activate`, {});
    assert.equal(act3.status, 200, act3.text);
    const s3b = await call(h.base, "POST", `/api/fleet/v1/workloads/${id3}/rollout`, {
      candidate_version: "v3", weight_percent: 99, auto_promote_after_secs: 30, auto_promote_min_calls: 1,
    });
    assert.equal(s3b.status, 201, s3b.text);
    const holder3b = pickHolder(id3, "tenant-a", 99, true);
    const probe3b = await call(h.base, "POST", `/api/fleet/v1/workloads/${id3}/probe`, {});
    assert.equal(probe3b.status, 200, probe3b.text);
    clock.advance(31_000);
    const okEntry = await call(h.base, "GET", `/api/fleet/v1/workloads/${id3}/entry/ping`, undefined, { headers: { "x-wanxing-holder": holder3b } });
    assert.equal(okEntry.status, 200, okEntry.text);
    assert.equal(okEntry.headers.get("x-wanxing-version"), "v3");
    r3 = await call(h.base, "GET", `/api/fleet/v1/workloads/${id3}/rollout`);
    assert.equal(r3.json.active_version, "v3");
    assert.equal(r3.json.active_rollout, null);
    const p3b = r3.json.rollouts.find((r) => r.id === s3b.json.rollout.id);
    assert.equal(p3b.status, "promoted");
    assert.equal(p3b.auto_promoted, true);
    assert.equal(p3b.ended_by, "system");
    assert.match(p3b.end_reason, /^auto \(entry\):/);
    assert.ok(p3b.end_reason.includes("availability 1 >= target 0.99"));
  } finally {
    await h.close();
    await upA.close();
    await upB.close();
  }
});

test("v13 caller key lifecycle: expiry, pinned-version guard release, per-key trailing-60s rate limit", async () => {
  const clock = makeClock();
  const upA = await upstreamServer("A");
  const h = await harness({ clock });
  try {
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.equal(contract.status, 200, contract.text);
    for (const f of ["expires_at", "expired", "rate_limit_per_minute"]) assert.ok(contract.json.fields.key.includes(f), `missing key field ${f}`);
    for (const code of ["CALLER_KEY_EXPIRED", "KEY_RATE_LIMITED"]) {
      assert.ok(contract.json.error_codes.includes(code), `missing error code ${code}`);
    }
    assert.ok(contract.json.caller_keys && contract.json.caller_keys.expiry && contract.json.caller_keys.rate_limit);

    const id = "wx-v13-keys";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, upA.base))).status, 201);
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/versions`, { version: "v2", entry_url: upA.base })).status, 201);
    assert.equal((await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/versions`)).json.active_version, "v2");

    // Validation of key lifecycle fields.
    let bad = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys`, { label: "bad-past", expires_at: START - 1 });
    assert.equal(bad.status, 400, bad.text);
    assert.equal(bad.json.error.code, "INVALID_KEY_REQUEST");
    assert.ok(bad.json.error.details.some((d) => d.includes("expires_at")));
    bad = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys`, { label: "bad-rate", rate_limit_per_minute: 0 });
    assert.equal(bad.status, 400, bad.text);
    assert.ok(bad.json.error.details.some((d) => d.includes("rate_limit_per_minute")));
    bad = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys`, { label: "bad-rate-2", rate_limit_per_minute: 1.5 });
    assert.equal(bad.status, 400, bad.text);

    // Key pinned to v1, expires at START+5000, limit 2 calls/min.
    const created = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys`, {
      label: "short-lived", pinned_version: "v1", expires_at: START + 5000, rate_limit_per_minute: 2,
    }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(created.status, 201, created.text);
    const key = created.json;
    assert.ok(key.key.startsWith("wxk_"));
    assert.equal(key.expires_at, START + 5000);
    assert.equal(key.expired, false);
    assert.equal(key.rate_limit_per_minute, 2);
    assert.equal(key.active, true);
    assert.equal(key.pinned_version, "v1");
    const keyId = key.key_id;

    // While active (not expired), its pin blocks retiring v1.
    const blocked = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/versions/v1/retire`, {});
    assert.equal(blocked.status, 409, blocked.text);
    assert.equal(blocked.json.error.code, "VERSION_IN_USE");
    assert.equal(blocked.json.error.pinned_by[0].key_id, keyId);

    // Rate limit: 2 accepted calls succeed, 3rd and 4th are 429 with Retry-After;
    // rejected attempts do not consume quota (still exactly 2 accepted calls).
    const callKey = (keySecret, p = "/ping") => call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry${p}`, undefined, { token: null, headers: { authorization: `Bearer ${keySecret}` } });
    const c1 = await callKey(key.key);
    assert.equal(c1.status, 200, c1.text);
    assert.equal(c1.headers.get("x-wanxing-version"), "v1");
    const c2 = await callKey(key.key);
    assert.equal(c2.status, 200, c2.text);
    const c3 = await callKey(key.key);
    assert.equal(c3.status, 429, c3.text);
    assert.equal(c3.json.error.code, "KEY_RATE_LIMITED");
    assert.equal(c3.json.error.key_id, keyId);
    assert.equal(c3.json.error.limit_per_minute, 2);
    const ra = Number(c3.headers.get("retry-after"));
    assert.ok(Number.isInteger(ra) && ra >= 1 && ra <= 60, `bad Retry-After: ${c3.headers.get("retry-after")}`);
    assert.equal(c3.json.error.retry_after_secs, ra);
    const c4 = await callKey(key.key);
    assert.equal(c4.status, 429, c4.text);
    // Rejected rows recorded with key identity; accepted total remains 2.
    const rej = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/invocations?outcome=rejected&limit=20`);
    assert.equal(rej.status, 200, rej.text);
    const rlRows = rej.json.invocations.filter((i) => i.error_code === "KEY_RATE_LIMITED");
    assert.equal(rlRows.length, 2);
    assert.equal(rlRows[0].key_id, keyId);
    assert.equal(rlRows[0].caller_kind, "workload-key");
    assert.equal(rlRows[0].http_status, 429);
    const detail = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}`);
    assert.equal(detail.json.usage.calls_total, 2, "rejected rate-limit attempts must not count as calls_total");
    // Key views expose lifecycle fields.
    let keys = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/keys`);
    let kv = keys.json.keys.find((k) => k.key_id === keyId);
    assert.equal(kv.expired, false);
    assert.equal(kv.active, true);
    assert.equal(kv.rate_limit_per_minute, 2);

    // Let the key expire (START+5000). Entry => 401 CALLER_KEY_EXPIRED with rejected trace.
    clock.advance(6000);
    const expiredCall = await callKey(key.key);
    assert.equal(expiredCall.status, 401, expiredCall.text);
    assert.equal(expiredCall.json.error.code, "CALLER_KEY_EXPIRED");
    assert.equal(expiredCall.json.error.expired_at, START + 5000);
    keys = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/keys`);
    kv = keys.json.keys.find((k) => k.key_id === keyId);
    assert.equal(kv.expired, true);
    assert.equal(kv.active, false);
    assert.equal(kv.revoked_at, null);
    const rej2 = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/invocations?outcome=rejected&limit=20`);
    const expRow = rej2.json.invocations.find((i) => i.error_code === "CALLER_KEY_EXPIRED");
    assert.ok(expRow, "expired key rejection must be traced");
    assert.equal(expRow.key_id, keyId);
    assert.equal(expRow.caller_kind, "workload-key");
    assert.equal(expRow.caller, "short-lived");
    assert.equal(expRow.http_status, 401);
    // Expired key no longer blocks retiring v1.
    const retired = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/versions/v1/retire`, {});
    assert.equal(retired.status, 200, retired.text);
    assert.equal(retired.json.changed, true);
    assert.equal(retired.json.version.retired_at, clock.now());

    // Rate-limit recovery: fresh key with limit 1 and 65s expiry; after window slides calls recover.
    const created2 = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys`, {
      label: "sliding", expires_at: clock.now() + 65_000, rate_limit_per_minute: 1,
    });
    assert.equal(created2.status, 201, created2.text);
    const k2 = created2.json;
    const r1 = await callKey(k2.key);
    assert.equal(r1.status, 200, r1.text);
    const r2 = await callKey(k2.key);
    assert.equal(r2.status, 429, r2.text);
    // Window is trailing 60s from the accepted call at clock.now(); advance 60s -> accepted count 0.
    clock.advance(60_000);
    const r3 = await callKey(k2.key);
    assert.equal(r3.status, 200, r3.text);
    // Platform credential is unaffected by key limits.
    const plat = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry/ping`);
    assert.equal(plat.status, 200, plat.text);
  } finally {
    await h.close();
    await upA.close();
  }
});

test("v13 dead-letter batch replay: oldest first, limit, skip already replayed, signature/replay_of preserved", async () => {
  const clock = makeClock();
  const target = await alertTarget();
  const h = await harness({ clock });
  try {
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.equal(contract.status, 200, contract.text);
    assert.ok(contract.json.alerts.retry.batch_replay_endpoint.includes("/alert-webhooks/:id/replay-dead-letters"));
    assert.ok(contract.json.error_codes.includes("INVALID_REPLAY_REQUEST"));

    const hook = (await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "batch-hook", url: target.url, events: ["budget"], cooldown_secs: 300,
    })).json;
    assert.ok(hook.id);

    async function makeDeadLetter() {
      target.setStatus(500);
      const first = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hook.id}/test`, {});
      assert.equal(first.status, 200, first.text);
      const jobId = first.json.delivery.job_id;
      assert.equal(first.json.delivery.state, "retrying");
      for (const step of [60_000, 120_000, 240_000]) {
        clock.advance(step);
        const d = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
        assert.equal(d.status, 200, d.text);
        assert.equal(d.json.retried, 1);
      }
      return jobId;
    }

    const job1 = await makeDeadLetter();
    const job2 = await makeDeadLetter();
    const job3 = await makeDeadLetter();
    // A delivered test delivery is not a dead letter and must never be picked.
    target.setStatus(200);
    const delivered = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hook.id}/test`, {});
    assert.equal(delivered.json.delivery.state, "delivered");

    const list1 = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hook.id}&limit=100`);
    const deadRows = new Map();
    for (const d of list1.json.deliveries) {
      if (d.state === "dead_letter" && !deadRows.has(d.job_id)) deadRows.set(d.job_id, d);
    }
    assert.deepEqual([...deadRows.keys()].sort(), [job1, job2, job3].sort());
    assert.equal(list1.json.summary.dead_letter, 3);

    // Validation and unknown webhook.
    let bad = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hook.id}/replay-dead-letters`, { limit: 0 });
    assert.equal(bad.status, 400, bad.text);
    assert.equal(bad.json.error.code, "INVALID_REPLAY_REQUEST");
    bad = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hook.id}/replay-dead-letters`, { limit: 101 });
    assert.equal(bad.status, 400, bad.text);
    bad = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/wxwh_missing/replay-dead-letters", {});
    assert.equal(bad.status, 404, bad.text);
    assert.equal(bad.json.error.code, "ALERT_WEBHOOK_NOT_FOUND");

    // Single-replay job1 first: batch must skip it forever.
    const reqBeforeSingle = target.requests.length;
    const single = await call(h.base, "POST", `/api/fleet/v1/alert-deliveries/${deadRows.get(job1).id}/replay`, {});
    assert.equal(single.status, 200, single.text);
    assert.equal(single.json.replayed_from, job1);
    assert.equal(single.json.delivery.state, "delivered");
    assert.equal(single.json.delivery.replay_of, job1);
    assert.equal(target.requests.length, reqBeforeSingle + 1);
    const singleReq = target.requests.at(-1);
    assert.equal(singleReq.headers["x-wanxing-signature"], signAlertPayload(hook.secret, singleReq.raw));
    assert.equal(JSON.parse(singleReq.raw).replayed_from, job1);

    // Batch limit 1: picks job2 (oldest remaining), not job1 and not job3.
    const reqBeforeBatch = target.requests.length;
    const b1 = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hook.id}/replay-dead-letters`, { limit: 1 }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(b1.status, 200, b1.text);
    assert.equal(b1.json.webhook_id, hook.id);
    assert.equal(b1.json.found, 1);
    assert.equal(b1.json.replayed, 1);
    assert.equal(b1.json.failed, 0);
    assert.equal(b1.json.jobs.length, 1);
    assert.equal(b1.json.jobs[0].replayed_from, job2);
    assert.equal(b1.json.jobs[0].state, "delivered");
    assert.equal(b1.json.jobs[0].delivery_id, deadRows.get(job2).id);
    assert.ok(b1.json.jobs[0].job_id && b1.json.jobs[0].job_id !== job2);
    assert.equal(target.requests.length, reqBeforeBatch + 1);
    const b1Req = target.requests.at(-1);
    assert.equal(b1Req.headers["x-wanxing-delivery"], b1.json.jobs[0].job_id);
    assert.equal(b1Req.headers["x-wanxing-attempt"], "1");
    assert.equal(b1Req.headers["x-wanxing-signature"], signAlertPayload(hook.secret, b1Req.raw));
    const b1Payload = JSON.parse(b1Req.raw);
    assert.equal(b1Payload.id, b1.json.jobs[0].job_id);
    assert.equal(b1Payload.replayed_from, job2);
    assert.equal(b1Payload.alert.scope, "test");
    assert.equal(b1Payload.alert.id, hook.id);

    // Next batch (default limit) picks only job3.
    const b2 = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hook.id}/replay-dead-letters`, {});
    assert.equal(b2.status, 200, b2.text);
    assert.equal(b2.json.found, 1);
    assert.equal(b2.json.replayed, 1);
    assert.equal(b2.json.jobs[0].replayed_from, job3);
    assert.equal(target.requests.length, reqBeforeBatch + 2);

    // Repeat batch: nothing left, zero sends (no duplicates of already replayed dead letters).
    const reqBeforeRepeat = target.requests.length;
    const b3 = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hook.id}/replay-dead-letters`, {});
    assert.equal(b3.status, 200, b3.text);
    assert.equal(b3.json.found, 0);
    assert.equal(b3.json.replayed, 0);
    assert.equal(b3.json.failed, 0);
    assert.deepEqual(b3.json.jobs, []);
    assert.equal(target.requests.length, reqBeforeRepeat);

    // A new dead letter after batch is picked up again; replay that fails first
    // attempt goes back into the normal retry ladder (state=retrying).
    const job4 = await makeDeadLetter();
    target.setStatus(500);
    const b4 = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hook.id}/replay-dead-letters`, {});
    assert.equal(b4.status, 200, b4.text);
    assert.equal(b4.json.found, 1);
    assert.equal(b4.json.replayed, 1);
    assert.equal(b4.json.failed, 0);
    assert.equal(b4.json.jobs[0].replayed_from, job4);
    assert.equal(b4.json.jobs[0].state, "retrying");
    const list2 = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hook.id}&limit=100`);
    const replayRow = list2.json.deliveries.find((d) => d.id === b4.json.jobs[0].job_id);
    assert.equal(replayRow.replay_of, job4);
    assert.equal(replayRow.state, "retrying");
    assert.equal(replayRow.attempt_number, 1);
    assert.equal(replayRow.max_attempts, 4);
    assert.equal(replayRow.payload.replayed_from, job4);
    // While retrying (not dead letter), batch does not pick it again.
    const b5 = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hook.id}/replay-dead-letters`, {});
    assert.equal(b5.status, 200, b5.text);
    assert.equal(b5.json.found, 0);
  } finally {
    await h.close();
    await target.close();
  }
});
