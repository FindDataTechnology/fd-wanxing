#!/usr/bin/env node
// ── runtime plane v16 tests: rollout weight adjust + alert webhook workload filter + maintenance auto-silence ──
//
//   node --test scripts/test-runtime-v16.mjs
//
// Covers the v16 iteration against a real observer app (SQLite fixture) and
// local HTTP fakes:
//   - rollout weight adjust: POST /workloads/:id/rollout/weight validates,
//     updates the active rollout in place (same id/started_at, no new row),
//     immediately re-buckets unpinned entry traffic, same weight -> changed
//     false without audit, change -> rollout_weight_changed audit, 409 when no
//     active rollout or retired, contract exposes endpoint/audit action.
//   - alert webhook workload filter: optional workload_ids on create/PATCH
//     (0..50 valid ids, deduped+sorted, null/[]/"" clears), fresh alerts only
//     delivered when the alert's workload id matches; tenant-budget alerts are
//     excluded and counted in summary.workload_filtered; test sends, retries
//     and replays ignore the filter; PATCH no-op keeps updated_by.
//   - maintenance auto-silence: while a workload has an active maintenance
//     window its fresh workload_health/sla_breach alerts are dropped before
//     cooldown/delivery and counted in summary.maintenance_silenced; other
//     workloads still alert; manual silences stack; test and due retries are
//     unaffected; recovery after the window ends.
//   - contract exposes v16 fields/semantics.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v16-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v16-token";
const START = Date.UTC(2027, 6, 15, 9, 0, 0);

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

function declHealth(id, entryUrl, healthBase, extra = {}) {
  return decl(id, entryUrl, {
    ...extra,
    requirements: { health_url: `${healthBase}/health`, timeout_ms: 5000, concurrency: 4, replicas: 1 },
  });
}

async function upstreamServer(tag) {
  const srv = http.createServer((req, res) => {
    if (req.url.includes("/fail")) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, upstream: tag, path: req.url }));
      return;
    }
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

function bucketOf(workloadId, holder, tenant = "tenant-a") {
  const digest = createHash("sha256").update(`${workloadId}:${tenant}:${holder}`).digest();
  return (digest.readUInt32BE(0) / 0x100000000) * 100;
}

// ── 1. rollout weight adjust ──────────────────────────────────────────────────

test("runtime plane v16: rollout weight adjust validates, updates the active rollout in place, re-buckets traffic immediately, audits rollout_weight_changed and handles no-active/retired", async () => {
  const clock = makeClock();
  const upA = await upstreamServer("A");
  const upB = await upstreamServer("B");
  const h = await harness({ clock });
  try {
    // auth
    assert.equal((await fetch(`${h.base}/api/fleet/v1/workloads/wx-v16-roll/rollout/weight`, { method: "POST" })).status, 401);

    const declared = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v16-roll", upA.base));
    assert.equal(declared.status, 201, declared.text);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-roll/versions", { version: "v2", entry_url: upB.base })).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-roll/versions/v1/activate", {})).status, 200);

    // unknown workload + no active rollout
    const unknown = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-nope/rollout/weight", { weight_percent: 20 });
    assert.equal(unknown.status, 404);
    assert.equal(errCode(unknown), "WORKLOAD_NOT_FOUND");
    const noActive = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-roll/rollout/weight", { weight_percent: 20 });
    assert.equal(noActive.status, 409, noActive.text);
    assert.equal(errCode(noActive), "ROLLOUT_NOT_ACTIVE");

    // invalid bodies are rejected before anything else
    const invalidBodies = [
      {}, { weight_percent: 0 }, { weight_percent: 100 }, { weight_percent: 1.5 }, { weight_percent: "x" },
      { weight_percent: true }, { weight_percent: null }, { weight_percent: 20, bogus: 1 },
      { weight_percent: 20, reason: "line1\nline2" }, { weight_percent: 20, reason: "x".repeat(501) },
    ];
    for (const body of invalidBodies) {
      const bad = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-roll/rollout/weight", body);
      assert.equal(bad.status, 400, `${JSON.stringify(body)} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_ROLLOUT");
      assert.ok(Array.isArray(bad.json.error.details) && bad.json.error.details.length > 0);
    }

    // start rollout at 10%
    const started = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-roll/rollout",
      { candidate_version: "v2", weight_percent: 10, reason: "canary test", auto_promote_after_secs: 3600 },
      { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(started.status, 201, started.text);
    const ro = started.json.rollout;
    assert.equal(ro.weight_percent, 10);
    assert.match(ro.id, /^wxro_/);

    // choose a holder whose bucket falls in [10, 50): stable at 10%, candidate at 45%
    let holder = null;
    for (let i = 0; i < 400; i += 1) {
      const candidateHolder = `holder-${String(i).padStart(3, "0")}`;
      const b = bucketOf("wx-v16-roll", candidateHolder);
      if (b >= 12 && b < 45) { holder = candidateHolder; break; }
    }
    assert.ok(holder, "found a holder in [12,45) bucket");
    const before = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v16-roll/entry/ping", undefined, { headers: { "x-wanxing-holder": holder } });
    assert.equal(before.status, 200, before.text);
    assert.equal(before.headers.get("x-wanxing-version"), "v1");
    assert.equal(before.headers.get("x-wanxing-rollout"), "stable");
    assert.equal(before.json.upstream, "A");

    // invalid adjust requests leave the rollout untouched
    const invalidActive = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-roll/rollout/weight", { weight_percent: 0 });
    assert.equal(invalidActive.status, 400);
    assert.equal(errCode(invalidActive), "INVALID_ROLLOUT");

    // adjust to 45% with actor+reason; same rollout id/timestamps, single rollout row
    const adjusted = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-roll/rollout/weight",
      { weight_percent: 45, reason: "ramp up" }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(adjusted.status, 200, adjusted.text);
    assert.equal(adjusted.json.changed, true);
    assert.equal(adjusted.json.rollout.id, ro.id);
    assert.equal(adjusted.json.rollout.weight_percent, 45);
    assert.equal(adjusted.json.rollout.started_at, ro.started_at);
    assert.equal(adjusted.json.rollout.candidate_version, "v2");
    assert.equal(adjusted.json.rollout.stable_version, "v1");
    assert.equal(adjusted.json.workload.rollout.weight_percent, 45);

    const read = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v16-roll/rollout");
    assert.equal(read.json.active_rollout.id, ro.id);
    assert.equal(read.json.active_rollout.weight_percent, 45);
    assert.equal(read.json.rollouts.length, 1, "weight adjust must not create a new rollout row");

    const evAfter = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v16-roll/events");
    const weightEvents = evAfter.json.events.filter((e) => e.action === "rollout_weight_changed");
    assert.equal(weightEvents.length, 1);
    assert.equal(weightEvents[0].actor, "ops@test");
    assert.match(weightEvents[0].reason, /10% -> 45%/);
    assert.match(weightEvents[0].reason, /candidate v2/);
    assert.match(weightEvents[0].reason, /stable v1/);
    assert.match(weightEvents[0].reason, /ramp up/);

    // same holder now routes to candidate immediately
    const after = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v16-roll/entry/ping", undefined, { headers: { "x-wanxing-holder": holder } });
    assert.equal(after.status, 200, after.text);
    assert.equal(after.headers.get("x-wanxing-version"), "v2");
    assert.equal(after.headers.get("x-wanxing-rollout"), "candidate");
    assert.equal(after.json.upstream, "B");

    // same weight -> changed false, no new audit
    const same = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-roll/rollout/weight",
      { weight_percent: 45 }, { headers: { "x-wanxing-actor": "noop@test" } });
    assert.equal(same.status, 200, same.text);
    assert.equal(same.json.changed, false);
    assert.equal(same.json.rollout.weight_percent, 45);
    const evSame = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v16-roll/events");
    assert.equal(evSame.json.events.filter((e) => e.action === "rollout_weight_changed").length, 1);

    // adjust down to 1% -> holder returns to stable
    const down = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-roll/rollout/weight", { weight_percent: 1 });
    assert.equal(down.status, 200, down.text);
    assert.equal(down.json.changed, true);
    assert.equal(down.json.rollout.weight_percent, 1);
    const afterDown = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v16-roll/entry/ping", undefined, { headers: { "x-wanxing-holder": holder } });
    assert.equal(afterDown.headers.get("x-wanxing-version"), "v1");
    assert.equal(afterDown.headers.get("x-wanxing-rollout"), "stable");
    const evDown = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v16-roll/events");
    const downEvent = evDown.json.events.find((e) => e.action === "rollout_weight_changed" && /45% -> 1%/.test(e.reason));
    assert.ok(downEvent);
    assert.equal(downEvent.actor, "service");

    // abort -> no active rollout; retire -> WORKLOAD_RETIRED
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-roll/rollout/abort", { reason: "done" })).status, 200);
    const afterAbort = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-roll/rollout/weight", { weight_percent: 10 });
    assert.equal(afterAbort.status, 409, afterAbort.text);
    assert.equal(errCode(afterAbort), "ROLLOUT_NOT_ACTIVE");
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-roll/retire", { reason: "done" })).status, 200);
    const retired = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-roll/rollout/weight", { weight_percent: 10 });
    assert.equal(retired.status, 409, retired.text);
    assert.equal(errCode(retired), "WORKLOAD_RETIRED");

    // contract
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.match(contract.json.rollout.weight_endpoint, /\/rollout\/weight$/);
    assert.match(contract.json.rollout.console_weight_endpoint, /\/console\/workloads\/:id\/rollout\/weight$/);
    assert.match(contract.json.rollout.weight_adjust, /rollout_weight_changed/);
    assert.ok(contract.json.rollout.audit_actions.includes("rollout_weight_changed"));
  } finally {
    await upA.close();
    await upB.close();
    await h.close();
  }
});

// ── 2. alert webhook workload_ids filter ─────────────────────────────────────

test("runtime plane v16: alert webhook workload_ids validates/dedupes/sorts, filters fresh alerts to matching workloads, counts workload_filtered, and leaves test/retry/replay unfiltered", async () => {
  const clock = makeClock();
  const upA = await upstreamServer("A");
  const upB = await upstreamServer("B");
  const hsA = await healthServer();
  const hsB = await healthServer();
  const target = await alertTarget();
  const h = await harness({ clock });
  try {
    const auth = { headers: { "x-wanxing-actor": "ops@example.com" } };
    assert.equal((await fetch(`${h.base}/api/fleet/v1/alert-webhooks`, { method: "POST" })).status, 401);

    // invalid workload_ids on create
    const badBodies = [
      { workload_ids: "wx-v16-fa" },
      { workload_ids: ["wx-v16-fa", "wx-v16-fa"].concat(Array.from({ length: 50 }, (_, i) => `wload-${String(i).padStart(2, "0")}`)) },
      { workload_ids: ["BAD_ID"] },
      { workload_ids: ["a"] },
      { workload_ids: [123] },
      { workload_ids: ["wx ok"] },
      { workload_ids: ["-leading"] },
    ];
    for (const extra of badBodies) {
      const bad = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", { label: "bad", url: target.url, ...extra }, auth);
      assert.equal(bad.status, 400, `${JSON.stringify(extra).slice(0, 120)} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_ALERT_WEBHOOK");
      assert.ok(Array.isArray(bad.json.error.details) && bad.json.error.details.length > 0);
    }

    // create hooks: no filter (all), only A, only B, and one sorted/deduped then disabled
    const hookAll = (await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "all-hook", url: target.url, events: ["workload_health", "sla_breach", "budget"], cooldown_secs: 300,
    }, auth)).json;
    assert.deepEqual(hookAll.workload_ids, []);
    const hookA = (await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "a-hook", url: target.url, events: ["workload_health", "sla_breach", "budget"], workload_ids: ["wx-v16-fa"], cooldown_secs: 300,
    }, auth)).json;
    assert.deepEqual(hookA.workload_ids, ["wx-v16-fa"]);
    const hookB = (await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "b-hook", url: target.url, events: ["workload_health", "sla_breach", "budget"], workload_ids: ["wx-v16-fb"], cooldown_secs: 300,
    }, auth)).json;
    assert.deepEqual(hookB.workload_ids, ["wx-v16-fb"]);
    const hookSort = (await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "sort-hook", url: target.url, events: ["workload_health"],
      workload_ids: ["wx-v16-fb", "wx-v16-fa", "wx-v16-fb"],
    }, auth)).json;
    assert.deepEqual(hookSort.workload_ids, ["wx-v16-fa", "wx-v16-fb"], "deduped and sorted");
    assert.equal((await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${hookSort.id}`, { enabled: false }, auth)).status, 200);

    // declare A and B, set tenant daily budget alert at 1%, spend on A so a tenant-scope budget warning fires
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", declHealth("wx-v16-fa", upA.base, hsA.base, { sla_target: 0.99, unit_price_usd: 0.01 }))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", declHealth("wx-v16-fb", upB.base, hsB.base, { sla_target: 0.99, unit_price_usd: 0.002 }))).status, 201);
    const budgetSet = await call(h.base, "PUT", "/api/fleet/v1/tenants/tenant-a/budget", { limit_usd: 1, period: "daily", alert_percent: 1 }, auth);
    assert.equal(budgetSet.status, 200, budgetSet.text);
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v16-fa/entry/ok")).status, 200);
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v16-fa/entry/fail")).status, 500);
    hsA.setState("unhealthy");
    hsB.setState("unhealthy");
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-fa/probe", {})).json.health.status, "unhealthy");
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-fb/probe", {})).json.health.status, "unhealthy");

    // dispatch #1: alerts = tenant budget warning + A health + B health + A sla (4)
    const d1 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {}, auth);
    assert.equal(d1.status, 200, d1.text);
    assert.equal(d1.json.evaluated, 4);
    assert.equal(d1.json.maintenance_silenced, 0);
    assert.equal(d1.json.attempted, 7, "all=4 + onlyA=2 + onlyB=1");
    assert.equal(d1.json.delivered, 7);
    assert.equal(d1.json.workload_filtered, 5, "onlyA skips B health + tenant budget; onlyB skips A health + A sla + tenant budget");

    const delAll = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hookAll.id}`);
    assert.equal(delAll.json.deliveries.length, 4);
    const budgetDelivery = delAll.json.deliveries.find((d) => d.event === "budget");
    assert.ok(budgetDelivery, "unfiltered hook receives the tenant budget alert");
    assert.equal(budgetDelivery.payload.alert.scope, "tenant");
    assert.equal(budgetDelivery.payload.alert.id, "tenant-a");
    const delA = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hookA.id}`);
    assert.equal(delA.json.deliveries.length, 2);
    assert.deepEqual(delA.json.deliveries.map((d) => d.event).sort(), ["sla_breach", "workload_health"]);
    for (const d of delA.json.deliveries) assert.equal(d.payload.alert.id, "wx-v16-fa");
    const delB = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hookB.id}`);
    assert.equal(delB.json.deliveries.length, 1);
    assert.equal(delB.json.deliveries[0].event, "workload_health");
    assert.equal(delB.json.deliveries[0].payload.alert.id, "wx-v16-fb");
    const delSort = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hookSort.id}`);
    assert.equal(delSort.json.deliveries.length, 0, "disabled hook receives nothing");

    // PATCH validation + changed/no-op + clearing semantics
    for (const body of [
      { workload_ids: "wx-v16-fa" }, { workload_ids: ["BAD ID"] }, { workload_ids: [123] },
      { workload_ids: Array.from({ length: 51 }, (_, i) => `wload-${String(i).padStart(2, "0")}`) },
    ]) {
      const bad = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${hookAll.id}`, body, auth);
      assert.equal(bad.status, 400, `${JSON.stringify(body).slice(0, 100)} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_ALERT_WEBHOOK");
      assert.ok(Array.isArray(bad.json.error.details));
    }
    const patched = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${hookAll.id}`, { workload_ids: ["wx-v16-fb"] }, { headers: { "x-wanxing-actor": "tuner@example.com" } });
    assert.equal(patched.status, 200, patched.text);
    assert.equal(patched.json.changed, true);
    assert.deepEqual(patched.json.workload_ids, ["wx-v16-fb"]);
    assert.equal(patched.json.updated_by, "tuner@example.com");
    const noop = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${hookAll.id}`, { workload_ids: ["wx-v16-fb"] }, { headers: { "x-wanxing-actor": "noop@example.com" } });
    assert.equal(noop.json.changed, false);
    assert.equal(noop.json.updated_by, "tuner@example.com");
    const clearedArr = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${hookAll.id}`, { workload_ids: [] }, { headers: { "x-wanxing-actor": "clear@example.com" } });
    assert.equal(clearedArr.json.changed, true);
    assert.deepEqual(clearedArr.json.workload_ids, []);
    const clearedNullNoop = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${hookAll.id}`, { workload_ids: null }, { headers: { "x-wanxing-actor": "noop2@example.com" } });
    assert.equal(clearedNullNoop.json.changed, false, "null/[] both mean clear; same list is a no-op");
    const setAgain = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${hookAll.id}`, { workload_ids: ["wx-v16-fa"] }, auth);
    assert.equal(setAgain.json.changed, true);
    const clearedEmpty = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${hookAll.id}`, { workload_ids: "" }, { headers: { "x-wanxing-actor": "clear2@example.com" } });
    assert.equal(clearedEmpty.status, 200, clearedEmpty.text);
    assert.equal(clearedEmpty.json.changed, true);
    assert.deepEqual(clearedEmpty.json.workload_ids, []);

    // test + replay bypass the filter: hookFail only accepts B, yet test (no workload id) is attempted
    const hookFail = (await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "fail-hook", url: target.url, events: ["workload_health"], workload_ids: ["wx-v16-fb"],
      cooldown_secs: 300, max_attempts: 1, retry_base_secs: 2,
    }, auth)).json;
    target.setStatus(500);
    const testSend = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hookFail.id}/test`, {}, auth);
    assert.equal(testSend.status, 200, testSend.text);
    assert.equal(testSend.json.delivery.event, "test");
    assert.equal(testSend.json.delivery.status, "failed");
    assert.equal(testSend.json.delivery.state, "dead_letter");
    // now move its filter to A (still excludes B) and replay the dead test delivery
    const movedFail = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${hookFail.id}`, { workload_ids: ["wx-v16-fa"] }, auth);
    assert.equal(movedFail.json.changed, true);
    target.setStatus(200);
    const replay = await call(h.base, "POST", `/api/fleet/v1/alert-deliveries/${testSend.json.delivery.id}/replay`, {}, auth);
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.json.delivery.status, "delivered");
    assert.equal(replay.json.delivery.state, "delivered");
    assert.equal(replay.json.delivery.replay_of, testSend.json.delivery.job_id);

    // retry bypass: disable earlier hooks, add workload C + hookRetry scoped to C
    for (const id of [hookAll.id, hookA.id, hookB.id, hookFail.id]) {
      assert.equal((await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${id}`, { enabled: false }, auth)).status, 200);
    }
    const hsC = await healthServer();
    const upC = await upstreamServer("C");
    try {
      assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", declHealth("wx-v16-fc", upC.base, hsC.base, { sla_target: 0.99 }))).status, 201);
      hsC.setState("unhealthy");
      assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-fc/probe", {})).json.health.status, "unhealthy");
      const hookRetry = (await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
        label: "retry-hook", url: target.url, events: ["workload_health"], workload_ids: ["wx-v16-fc"],
        cooldown_secs: 300, max_attempts: 2, retry_base_secs: 2,
      }, auth)).json;
      target.setStatus(500);
      const d2 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {}, auth);
      assert.equal(d2.status, 200, d2.text);
      assert.equal(d2.json.evaluated, 5, "tenant budget + A health + B health + A sla + C health");
      assert.equal(d2.json.attempted, 1);
      assert.equal(d2.json.failed, 1);
      assert.equal(d2.json.workload_filtered, 2, "A health and B health do not match filter C");
      assert.equal(d2.json.retried, 0);
      const failedDeliveries = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hookRetry.id}`);
      assert.equal(failedDeliveries.json.deliveries.length, 1);
      const retryRow = failedDeliveries.json.deliveries[0];
      assert.equal(retryRow.alert_key, "workload_health:wx-v16-fc:unhealthy");
      assert.equal(retryRow.retry_state, "scheduled");
      assert.equal(retryRow.next_attempt_at, clock.now() + 2000);

      // move the filter to A before the retry is due; the due retry must still run and deliver
      const movedRetry = await call(h.base, "PATCH", `/api/fleet/v1/alert-webhooks/${hookRetry.id}`, { workload_ids: ["wx-v16-fa"] }, auth);
      assert.equal(movedRetry.json.changed, true);
      target.setStatus(200);
      clock.advance(2000);
      const d3 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {}, auth);
      assert.equal(d3.status, 200, d3.text);
      assert.equal(d3.json.retried, 1);
      assert.equal(d3.json.retry_delivered, 1);
      const retriedList = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hookRetry.id}`);
      const retryAttempt2 = retriedList.json.deliveries.find((d) => d.alert_key === "workload_health:wx-v16-fc:unhealthy" && d.attempt_number === 2);
      assert.ok(retryAttempt2);
      assert.equal(retryAttempt2.state, "delivered");
      assert.equal(retryAttempt2.status, "delivered");
    } finally {
      await hsC.close();
      await upC.close();
    }

    // contract
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.ok(contract.json.fields.alert_webhook.includes("workload_ids"));
    assert.ok(contract.json.alerts.management.update_fields.includes("workload_ids"));
    assert.match(contract.json.alerts.workload_filter.semantics, /workload_filtered/);
    assert.match(contract.json.alerts.dispatch_summary, /maintenance_silenced/);
    assert.match(contract.json.alerts.dispatch_summary, /workload_filtered/);
  } finally {
    await upA.close();
    await upB.close();
    await hsA.close();
    await hsB.close();
    await target.close();
    await h.close();
  }
});

// ── 3. maintenance window auto-silences workload quality alerts ───────────────

test("runtime plane v16: active maintenance window auto-silences its fresh workload_health/sla_breach alerts (maintenance_silenced), stacks with manual silences, keeps retries/tests working and recovers after expiry", async () => {
  const clock = makeClock();
  const upM = await upstreamServer("M");
  const upN = await upstreamServer("N");
  const hsM = await healthServer();
  const hsN = await healthServer();
  const target = await alertTarget();
  const h = await harness({ clock });
  try {
    const auth = { headers: { "x-wanxing-actor": "ops@example.com" } };
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", declHealth("wx-v16-m", upM.base, hsM.base, { sla_target: 0.99 }))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", declHealth("wx-v16-n", upN.base, hsN.base, { sla_target: 0.99 }))).status, 201);

    // M: one ok + one failed call => sla_breach; both M and N unhealthy
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v16-m/entry/ok")).status, 200);
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v16-m/entry/fail")).status, 500);
    hsM.setState("unhealthy");
    hsN.setState("unhealthy");
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-m/probe", {})).json.health.status, "unhealthy");
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-n/probe", {})).json.health.status, "unhealthy");

    const hook = (await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "maint-hook", url: target.url, events: ["workload_health", "sla_breach"],
      cooldown_secs: 10, max_attempts: 2, retry_base_secs: 2,
    }, auth)).json;

    // dispatch #1 (target failing): 3 alerts attempted, all fail, retries scheduled +2s
    target.setStatus(500);
    const t0 = clock.now();
    const d1 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {}, auth);
    assert.equal(d1.status, 200, d1.text);
    assert.equal(d1.json.evaluated, 3);
    assert.equal(d1.json.maintenance_silenced, 0);
    assert.equal(d1.json.workload_filtered, 0);
    assert.equal(d1.json.attempted, 3);
    assert.equal(d1.json.failed, 3);
    assert.equal(d1.json.dead_lettered, 0);
    assert.equal(target.requests.length, 3);

    // schedule an active 60s maintenance window for M
    const sched = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v16-m/maintenance", { duration_secs: 60, reason: "live patch" }, auth);
    assert.equal(sched.status, 201, sched.text);
    assert.equal(sched.json.maintenance.state, "active");

    // due retries run during maintenance (unaffected); fresh scan auto-silences M's 2 alerts
    target.setStatus(200);
    clock.advance(2000);
    const d2 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {}, auth);
    assert.equal(d2.status, 200, d2.text);
    assert.equal(d2.json.retried, 3, "due retries are not silenced by maintenance");
    assert.equal(d2.json.retry_delivered, 3);
    assert.equal(d2.json.maintenance_silenced, 2, "M workload_health + M sla_breach skipped");
    assert.equal(d2.json.evaluated, 1, "only N health remains after maintenance silence");
    assert.equal(d2.json.silenced, 0);
    assert.equal(d2.json.attempted, 0, "N health is within cooldown after its retry");
    assert.equal(d2.json.skipped, 1);
    assert.equal(target.requests.length, 6);

    const delAfterRetry = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hook.id}`);
    const rowsFor = (key) => delAfterRetry.json.deliveries.filter((d) => d.alert_key === key);
    assert.equal(rowsFor("workload_health:wx-v16-m:unhealthy").length, 2, "no fresh delivery for M during maintenance");
    assert.equal(rowsFor("sla_breach:wx-v16-m:24h").length, 2);
    assert.equal(rowsFor("workload_health:wx-v16-n:unhealthy").length, 2);

    // test delivery bypasses maintenance silence (event=test has no workload id)
    const testSend = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hook.id}/test`, {}, auth);
    assert.equal(testSend.status, 200, testSend.text);
    assert.equal(testSend.json.delivery.status, "delivered");
    assert.equal(target.requests.length, 7);

    // manual silence on N stacks with M's maintenance auto-silence
    const sil = await call(h.base, "POST", "/api/fleet/v1/alert-silences", { event: "workload_health", target: "wx-v16-n", duration_secs: 120, reason: "planned" }, auth);
    assert.equal(sil.status, 201, sil.text);
    clock.advance(61_000); // M maintenance ended; N manual silence still active; cooldowns expired
    const d3 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {}, auth);
    assert.equal(d3.status, 200, d3.text);
    assert.equal(d3.json.maintenance_silenced, 0, "M maintenance window has ended");
    assert.equal(d3.json.silenced, 1, "N health skipped by the manual silence");
    assert.equal(d3.json.evaluated, 2, "M health + M sla are back");
    assert.equal(d3.json.attempted, 2);
    assert.equal(d3.json.delivered, 2);
    assert.equal(d3.json.skipped, 0);
    assert.equal(target.requests.length, 9);

    // after the manual silence expires everything delivers again
    clock.advance(61_000);
    const d4 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {}, auth);
    assert.equal(d4.status, 200, d4.text);
    assert.equal(d4.json.maintenance_silenced, 0);
    assert.equal(d4.json.silenced, 0);
    assert.equal(d4.json.evaluated, 3);
    assert.equal(d4.json.attempted, 3);
    assert.equal(d4.json.delivered, 3);
    assert.equal(target.requests.length, 12);

    // contract
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.deepEqual(contract.json.alerts.maintenance_silence.events, ["workload_health", "sla_breach", "caller_error_rate", "lease_stale", "caller_key_expiring"]);
    assert.match(contract.json.alerts.maintenance_silence.semantics, /maintenance_silenced/);
    assert.match(contract.json.alerts.maintenance_silence.semantics, /Retries|retries/);
    assert.equal(typeof t0, "number");
  } finally {
    await upM.close();
    await upN.close();
    await hsM.close();
    await hsN.close();
    await target.close();
    await h.close();
  }
});