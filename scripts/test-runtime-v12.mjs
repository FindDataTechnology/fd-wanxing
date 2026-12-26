#!/usr/bin/env node
// ── runtime plane v12 tests: delivery retry/dead-letter/replay + canary rollout + managed thresholds ──
//
//   node --test scripts/test-runtime-v12.mjs
//
// Covers the v12 iteration against a real observer app (SQLite fixture) and
// local HTTP fakes:
//   - alert delivery retry: failed deliveries retry with exponential backoff
//     (60s, 120s, 240s) up to 4 attempts then become dead_letter; every attempt
//     is kept with attempt_number/max_attempts/retry_state; manual replay of a
//     dead letter creates a new signed job with replay_of; delivered or still
//     retrying rows are rejected 409; unknown delivery 404.
//   - canary rollout: start/read/promote/abort; deterministic tenant/holder
//     hash routing with X-Wanxing-Version + X-Wanxing-Rollout; explicit
//     x-wanxing-version bypass; guards while active (publish/activate/retire);
//     audit rollout_started/promoted/aborted; auto-abort on candidate health
//     degradation and candidate-only 24h SLA below sla_target (actor=system);
//     no sla_target => no SLA abort (never inferred).
//   - managed-infra thresholds: optional thresholds validated/stored; only
//     declared + state=ok + valid availability/cost_usd readings alert;
//     managed_sla_breach / managed_cost_threshold reuse signed webhooks,
//     cooldown and delivery records; undeclared/no_data/period-mismatch/invalid
//     readings never alert.
//   - contract exposes v12 fields/errors/retry/rollout.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { createHash } from "node:crypto";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");
const { signAlertPayload } = await import("../services/fleet-observer/alert-webhooks.js");
const { evaluateThresholds, validateDeclaration } = await import("../services/fleet-observer/managed-infra.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v12-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v12-token";
const START = Date.UTC(2027, 2, 10, 10, 0, 0);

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

async function managedThresholdServer() {
  let sla = { status: 200, body: { availability: 0.95 } };
  let cost = { status: 200, body: { cost_usd: 60, period: "day" } };
  const srv = http.createServer((req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "read only" }));
      return;
    }
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    const cfg = req.url === "/sla" ? sla : req.url === "/cost" ? cost : null;
    if (!cfg) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    res.writeHead(cfg.status, { "content-type": "application/json" });
    res.end(JSON.stringify(cfg.body));
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${srv.address().port}`,
    setSla: (v) => { sla = v; },
    setCost: (v) => { cost = v; },
    async close() {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    },
  };
}

test("v12 alert delivery retry: exponential backoff, dead letter, manual replay", async () => {
  const clock = makeClock();
  const target = await alertTarget();
  const h = await harness({ clock });
  try {
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.equal(contract.status, 200, contract.text);
    for (const f of ["job_id", "attempt_number", "max_attempts", "retry_state", "next_attempt_at", "dead_lettered_at", "replay_of", "state"]) {
      assert.ok(contract.json.fields.alert_delivery.includes(f), `missing delivery field ${f}`);
    }
    assert.deepEqual(contract.json.status.alert_delivery, ["delivered", "retrying", "dead_letter", "superseded"]);
    assert.deepEqual(contract.json.alerts.retry.states, ["delivered", "retrying", "dead_letter"]);
    assert.equal(contract.json.alerts.retry.max_attempts, 4);
    assert.ok(contract.json.error_codes.includes("ALERT_DELIVERY_NOT_REPLAYABLE"));
    assert.ok(contract.json.error_codes.includes("ALERT_DELIVERY_RETRY_PENDING"));

    const hook = (await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "retry-hook", url: target.url, events: ["budget"], cooldown_secs: 300,
    })).json;
    assert.ok(hook.id);

    // First attempt fails => retrying, attempt 1/4, next attempt at +60s.
    target.setStatus(500);
    const first = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hook.id}/test`, {});
    assert.equal(first.status, 200, first.text);
    const job1 = first.json.delivery;
    assert.equal(job1.status, "failed");
    assert.equal(job1.state, "retrying");
    assert.equal(job1.job_id, job1.id);
    assert.equal(job1.attempt_number, 1);
    assert.equal(job1.max_attempts, 4);
    assert.equal(job1.next_attempt_at, START + 60_000);

    // Not due yet: dispatch does not retry.
    let dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.retried, 0);
    assert.equal(target.requests.length, 1);

    // +60s => attempt 2, next backoff 120s.
    clock.advance(60_000);
    dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.retried, 1);
    assert.equal(dispatch.json.retry_failed, 1);
    let list = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hook.id}`);
    assert.equal(list.json.deliveries[0].attempt_number, 2);
    assert.equal(list.json.deliveries[0].job_id, job1.id);
    assert.equal(list.json.deliveries[0].state, "retrying");
    assert.equal(list.json.deliveries[0].next_attempt_at, START + 180_000);

    // +120s => attempt 3, next backoff 240s.
    clock.advance(120_000);
    dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.retried, 1);
    list = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hook.id}`);
    assert.equal(list.json.deliveries[0].attempt_number, 3);
    assert.equal(list.json.deliveries[0].next_attempt_at, START + 420_000);

    // +240s => 4th attempt exhausted => dead_letter.
    clock.advance(240_000);
    dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.retried, 1);
    assert.equal(dispatch.json.retry_failed, 1);
    assert.equal(dispatch.json.dead_lettered, 1);
    list = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hook.id}`);
    assert.equal(list.json.deliveries[0].attempt_number, 4);
    assert.equal(list.json.deliveries[0].status, "failed");
    assert.equal(list.json.deliveries[0].state, "dead_letter");
    assert.equal(list.json.deliveries[0].dead_lettered_at, START + 420_000);
    assert.equal(list.json.deliveries[0].next_attempt_at, null);
    const deadRow = list.json.deliveries[0];
    const jobRows = list.json.deliveries.filter((d) => d.job_id === job1.id);
    assert.equal(jobRows.length, 4);
    assert.equal(list.json.summary.dead_letter, 1);
    assert.equal(list.json.summary.superseded, 3);
    assert.deepEqual(jobRows.map((d) => d.state).sort(), ["dead_letter", "superseded", "superseded", "superseded"]);
    const failedRequests = target.requests.length;
    assert.equal(failedRequests, 4);
    for (const r of target.requests) {
      assert.equal(r.headers["x-wanxing-delivery"], job1.id);
      assert.equal(r.headers["x-wanxing-signature"], signAlertPayload(hook.secret, r.raw));
    }

    // Replay of a still-retrying delivery => 409.
    target.setStatus(500);
    const freshFail = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hook.id}/test`, {});
    assert.equal(freshFail.json.delivery.state, "retrying");
    const pendingReplay = await call(h.base, "POST", `/api/fleet/v1/alert-deliveries/${freshFail.json.delivery.id}/replay`, {});
    assert.equal(pendingReplay.status, 409, pendingReplay.text);
    assert.equal(pendingReplay.json.error.code, "ALERT_DELIVERY_RETRY_PENDING");

    // Delivered delivery cannot be replayed.
    target.setStatus(200);
    const delivered0 = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hook.id}/test`, {});
    assert.equal(delivered0.json.delivery.state, "delivered");
    const replayDelivered = await call(h.base, "POST", `/api/fleet/v1/alert-deliveries/${delivered0.json.delivery.id}/replay`, {});
    assert.equal(replayDelivered.status, 409);
    assert.equal(replayDelivered.json.error.code, "ALERT_DELIVERY_NOT_REPLAYABLE");

    // Superseded historical attempt is rejected; replay the latest dead-letter row.
    const replaySuperseded = await call(h.base, "POST", `/api/fleet/v1/alert-deliveries/${job1.id}/replay`, {});
    assert.equal(replaySuperseded.status, 409);
    assert.equal(replaySuperseded.json.error.code, "ALERT_DELIVERY_NOT_REPLAYABLE");
    const reqBefore = target.requests.length;
    const replay = await call(h.base, "POST", `/api/fleet/v1/alert-deliveries/${deadRow.id}/replay`, {}, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.json.replayed_from, job1.id);
    const rdel = replay.json.delivery;
    assert.notEqual(rdel.id, job1.id);
    assert.equal(rdel.job_id, rdel.id);
    assert.equal(rdel.state, "delivered");
    assert.equal(rdel.attempt_number, 1);
    assert.equal(rdel.replay_of, job1.id);
    assert.equal(rdel.payload.id, rdel.id);
    assert.equal(rdel.payload.replayed_from, job1.id);
    assert.equal(rdel.payload.event, "test");
    assert.equal(rdel.payload.alert.scope, "test");
    assert.equal(rdel.payload.alert.id, hook.id);
    assert.equal(target.requests.length, reqBefore + 1);
    const replayReq = target.requests.at(-1);
    assert.equal(replayReq.headers["x-wanxing-delivery"], rdel.id);
    assert.equal(replayReq.headers["x-wanxing-attempt"], "1");
    assert.equal(replayReq.headers["x-wanxing-signature"], signAlertPayload(hook.secret, replayReq.raw));
    const replayRaw = JSON.parse(replayReq.raw);
    assert.equal(replayRaw.replayed_from, job1.id);
    assert.equal(replayRaw.alert.id, hook.id);
    assert.equal(replayRaw.alert.scope, "test");

    const replayUnknown = await call(h.base, "POST", "/api/fleet/v1/alert-deliveries/wxad_missing/replay", {});
    assert.equal(replayUnknown.status, 404);
    assert.equal(replayUnknown.json.error.code, "ALERT_DELIVERY_NOT_FOUND");
  } finally {
    await h.close();
    await target.close();
  }
});

test("v12 canary rollout: deterministic weighted routing, promote/abort, guards, audit", async () => {
  const clock = makeClock();
  const upA = await upstreamServer("A");
  const upB = await upstreamServer("B");
  const h = await harness({ clock });
  try {
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.equal(contract.status, 200, contract.text);
    assert.ok(contract.json.rollout && contract.json.rollout.routing);
    assert.ok(contract.json.fields.workload.includes("rollout"));
    assert.ok(contract.json.fields.rollout.includes("candidate_sla_window"));
    assert.deepEqual(contract.json.status.rollout, ["active", "promoted", "aborted"]);
    for (const code of ["INVALID_ROLLOUT", "ROLLOUT_ACTIVE", "ROLLOUT_NOT_ACTIVE", "ROLLOUT_SAME_VERSION", "VERSION_IN_ROLLOUT"]) {
      assert.ok(contract.json.error_codes.includes(code), `missing error code ${code}`);
    }

    const declared = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v12-canary", upA.base, { sla_target: 0.99 }));
    assert.equal(declared.status, 201, declared.text);
    // v2 published (active), then v1 re-activated so stable=v1 and candidate=v2.
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-canary/versions", { version: "v2", entry_url: upB.base })).status, 201);
    const act = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-canary/versions/v1/activate", {});
    assert.equal(act.status, 200, act.text);
    assert.equal(act.json.active_version, "v1");

    // Validation errors.
    let bad = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-canary/rollout", { candidate_version: "v2", weight_percent: 0 });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.code, "INVALID_ROLLOUT");
    bad = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-canary/rollout", { candidate_version: "v9", weight_percent: 10 });
    assert.equal(bad.status, 404);
    assert.equal(bad.json.error.code, "VERSION_NOT_FOUND");
    bad = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-canary/rollout", { candidate_version: "v1", weight_percent: 10 });
    assert.equal(bad.status, 409);
    assert.equal(bad.json.error.code, "ROLLOUT_SAME_VERSION");

    const started = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-canary/rollout",
      { candidate_version: "v2", weight_percent: 50, reason: "canary test" },
      { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(started.status, 201, started.text);
    assert.equal(started.json.rollout.status, "active");
    assert.equal(started.json.rollout.stable_version, "v1");
    assert.equal(started.json.rollout.candidate_version, "v2");
    assert.equal(started.json.rollout.weight_percent, 50);
    assert.match(started.json.rollout.id, /^wxro_/);
    assert.equal(started.json.workload.rollout.id, started.json.rollout.id);

    // Only one active rollout + guards while active.
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-canary/rollout", { candidate_version: "v2", weight_percent: 10 })).json.error.code, "ROLLOUT_ACTIVE");
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-canary/versions", { version: "v3", entry_url: upA.base })).json.error.code, "ROLLOUT_ACTIVE");
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-canary/versions/v2/activate", {})).json.error.code, "ROLLOUT_ACTIVE");
    const retireBlocked = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-canary/versions/v2/retire", {});
    assert.equal(retireBlocked.status, 409);
    assert.equal(retireBlocked.json.error.code, "VERSION_IN_ROLLOUT");

    // Deterministic tenant/holder bucket routing: each holder sticks to one
    // version for the life of the rollout; both sides receive traffic.
    const seen = new Map();
    let cand = 0, stable = 0;
    let candidateHolder = null;
    for (let i = 0; i < 40; i += 1) {
      const holder = `holder-${String(i).padStart(2, "0")}`;
      const digest = createHash("sha256").update(`wx-v12-canary:tenant-a:${holder}`).digest();
      const bucket = (digest.readUInt32BE(0) / 0x100000000) * 100;
      const expectV = bucket < 50 ? "v2" : "v1";
      const entry = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v12-canary/entry/ping", undefined, { headers: { "x-wanxing-holder": holder } });
      assert.equal(entry.status, 200, entry.text);
      assert.equal(entry.headers.get("x-wanxing-version"), expectV);
      assert.equal(entry.headers.get("x-wanxing-rollout"), expectV === "v2" ? "candidate" : "stable");
      assert.equal(entry.json.upstream, expectV === "v2" ? "B" : "A");
      if (expectV === "v2") { cand += 1; candidateHolder = candidateHolder || holder; } else stable += 1;
      // Repeat call sticks to the same version.
      const again = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v12-canary/entry/ping", undefined, { headers: { "x-wanxing-holder": holder } });
      assert.equal(again.headers.get("x-wanxing-version"), expectV);
      seen.set(holder, expectV);
    }
    assert.ok(cand > 0 && stable > 0, `expected both buckets populated: cand=${cand} stable=${stable}`);

    // Explicit version header bypasses canary (candidate holder forced to stable).
    assert.ok(candidateHolder);
    const forced = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v12-canary/entry/ping", undefined, {
      headers: { "x-wanxing-holder": candidateHolder, "x-wanxing-version": "v1" },
    });
    assert.equal(forced.headers.get("x-wanxing-version"), "v1");
    assert.equal(forced.json.upstream, "A");

    const read = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v12-canary/rollout");
    assert.equal(read.status, 200, read.text);
    assert.equal(read.json.active_rollout.id, started.json.rollout.id);
    assert.equal(read.json.active_version, "v1");
    assert.equal(read.json.rollouts.length, 1);
    const versions = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v12-canary/versions");
    assert.equal(versions.json.rollout.id, started.json.rollout.id);

    // Promote => candidate becomes active, all traffic follows; audit recorded.
    const promoted = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-canary/rollout/promote",
      { reason: "metrics good" }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(promoted.status, 200, promoted.text);
    assert.equal(promoted.json.previous_version, "v1");
    assert.equal(promoted.json.active_version, "v2");
    assert.equal(promoted.json.rollout.status, "promoted");
    assert.equal(promoted.json.rollout.ended_by, "ops@test");
    const afterPromote = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v12-canary/entry/ping", undefined, { headers: { "x-wanxing-holder": "holder-00" } });
    assert.equal(afterPromote.headers.get("x-wanxing-version"), "v2");
    assert.equal(afterPromote.headers.get("x-wanxing-rollout"), null);
    assert.equal(afterPromote.json.upstream, "B");
    const promoteAgain = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-canary/rollout/promote", {});
    assert.equal(promoteAgain.status, 409);
    assert.equal(promoteAgain.json.error.code, "ROLLOUT_NOT_ACTIVE");

    // Start another rollout (candidate v1) then manual abort preserves stable v2.
    const started2 = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-canary/rollout",
      { candidate_version: "v1", weight_percent: 10, reason: "second canary" }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(started2.status, 201, started2.text);
    const aborted = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-canary/rollout/abort",
      { reason: "manual stop" }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(aborted.status, 200, aborted.text);
    assert.equal(aborted.json.rollout.status, "aborted");
    assert.equal(aborted.json.rollout.auto_aborted, false);
    assert.equal(aborted.json.workload.active_version, "v2");
    const afterAbort = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v12-canary/entry/ping");
    assert.equal(afterAbort.headers.get("x-wanxing-version"), "v2");
    assert.equal(afterAbort.json.upstream, "B");

    const history = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v12-canary/rollout");
    assert.equal(history.json.active_rollout, null);
    assert.equal(history.json.rollouts.length, 2);
    assert.deepEqual(history.json.rollouts.map((r) => r.status), ["aborted", "promoted"]);
    const auditStarted = await call(h.base, "GET", "/api/fleet/v1/audit?workload_id=wx-v12-canary&action=rollout_started");
    assert.equal(auditStarted.json.events.length, 2);
    assert.equal(auditStarted.json.events[0].actor, "ops@test");
    const auditPromoted = await call(h.base, "GET", "/api/fleet/v1/audit?workload_id=wx-v12-canary&action=rollout_promoted");
    assert.equal(auditPromoted.json.events.length, 1);
    assert.match(auditPromoted.json.events[0].reason, /promoted version v2 from rollout/);
    const auditAborted = await call(h.base, "GET", "/api/fleet/v1/audit?workload_id=wx-v12-canary&action=rollout_aborted");
    assert.equal(auditAborted.json.events.length, 1);
    assert.match(auditAborted.json.events[0].reason, /manual stop/);
  } finally {
    await h.close();
    await upA.close();
    await upB.close();
  }
});

test("v12 canary auto-abort: candidate health degradation + candidate-only 24h SLA below target", async () => {
  const clock = makeClock();
  const upA = await upstreamServer("A");
  const upB = await upstreamServer("B");
  const h = await harness({ clock });
  try {
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v12-auto", upA.base, { sla_target: 0.99 }))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-auto/versions", { version: "v2", entry_url: upB.base })).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-auto/versions/v1/activate", {})).status, 200);

    // 1) Candidate health degradation on probe => auto abort (actor=system).
    let started = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-auto/rollout", { candidate_version: "v2", weight_percent: 99 });
    assert.equal(started.status, 201, started.text);
    upB.setHealth("unhealthy");
    const probed = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-auto/probe", {});
    assert.equal(probed.status, 200, probed.text);
    let read = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v12-auto/rollout");
    assert.equal(read.json.active_rollout, null);
    assert.equal(read.json.rollouts[0].status, "aborted");
    assert.equal(read.json.rollouts[0].auto_aborted, true);
    assert.match(read.json.rollouts[0].end_reason, /candidate health unhealthy/);
    assert.equal(read.json.rollouts[0].ended_by, "system");
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v12-auto")).json.active_version, "v1");
    const autoAudit = await call(h.base, "GET", "/api/fleet/v1/audit?workload_id=wx-v12-auto&action=rollout_aborted");
    assert.equal(autoAudit.json.events[0].actor, "system");
    assert.match(autoAudit.json.events[0].reason, /auto-aborted rollout/);

    // 2) Candidate-only failed call drives candidate 24h SLA below target => auto abort
    //    during the entry invocation itself; stable v1 calls stay unaffected.
    upB.setHealth("healthy");
    started = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-auto/rollout", { candidate_version: "v2", weight_percent: 99 });
    assert.equal(started.status, 201, started.text);
    const failCall = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v12-auto/entry/fail", undefined, {
      headers: { "x-wanxing-version": "v2" },
    });
    assert.equal(failCall.status, 500, failCall.text);
    read = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v12-auto/rollout");
    assert.equal(read.json.active_rollout, null);
    assert.equal(read.json.rollouts[0].status, "aborted");
    assert.equal(read.json.rollouts[0].auto_aborted, true);
    assert.match(read.json.rollouts[0].end_reason, /candidate 24h SLA .* below target 0.99/);
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v12-auto")).json.active_version, "v1");

    // 3) No sla_target declared => failed candidate calls never infer an SLA abort.
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v12-nosla", upA.base))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-nosla/versions", { version: "v2", entry_url: upB.base })).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-nosla/versions/v1/activate", {})).status, 200);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v12-nosla/rollout", { candidate_version: "v2", weight_percent: 50 })).status, 201);
    const failNoSla = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v12-nosla/entry/fail", undefined, {
      headers: { "x-wanxing-version": "v2" },
    });
    assert.equal(failNoSla.status, 500);
    const still = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v12-nosla/rollout");
    assert.ok(still.json.active_rollout, "no sla_target must not auto-abort");
    assert.equal(still.json.active_rollout.candidate_sla_window.calls, 1);
    assert.equal(still.json.active_rollout.candidate_sla_window.availability, 0);
    assert.equal(still.json.active_rollout.candidate_sla_window.target, null);
  } finally {
    await h.close();
    await upA.close();
    await upB.close();
  }
});

test("v12 managed-infra thresholds: SLA/cost breach alerts, no_data/undeclared never alert", async () => {
  const clock = makeClock();
  const owner = await managedThresholdServer();
  const target = await alertTarget();
  const h = await harness({ clock });
  try {
    // Pure evaluator checks: declared + ok valid reading only.
    const evalSla = evaluateThresholds({ sla_min_availability: 0.99 }, { sla: { state: "ok", data: { availability: 0.98 } } });
    assert.equal(evalSla.sla.state, "breached");
    assert.equal(evaluateThresholds({}, { sla: { state: "ok", data: { availability: 0.1 } } }).sla.state, "not_declared");
    assert.equal(evaluateThresholds({ sla_min_availability: 0.99 }, { sla: { state: "no_data", reason: "endpoint_not_declared" } }).sla.state, "no_data");
    assert.equal(evaluateThresholds({ sla_min_availability: 0.99 }, { sla: { state: "ok", data: { slo: 0.99 } } }).sla.state, "no_data");
    const evalCost = evaluateThresholds({ cost_max_usd: 50, cost_period: "day" }, { cost: { state: "ok", data: { cost_usd: 60, period: "month" } } });
    assert.equal(evalCost.cost.state, "no_data");
    assert.match(evalCost.cost.reason, /period_mismatch:month/);
    assert.equal(evaluateThresholds({ cost_max_usd: 50 }, { cost: { state: "ok", data: { cost_usd: 60 } } }).cost.state, "breached");
    const valid = validateDeclaration({
      id: "wx-v12-managed", kind: "memory", display_name: "Memory", owner: "platform",
      endpoints: { health: "http://x/health", sla: "http://x/sla", cost: "http://x/cost" },
      thresholds: { sla_min_availability: 0.99, cost_max_usd: 50 },
    });
    assert.equal(valid.ok, true, JSON.stringify(valid.errors));
    assert.deepEqual(valid.value.thresholds, { sla_min_availability: 0.99, cost_max_usd: 50, cost_period: "day" });

    // Validation: threshold requires its endpoint; bad values rejected.
    const badNoEndpoint = await call(h.base, "POST", "/api/fleet/v1/managed-infra", {
      id: "wx-v12-bad", kind: "memory", display_name: "Bad", owner: "platform",
      endpoints: { health: `${owner.base}/health` }, thresholds: { sla_min_availability: 0.99 },
    });
    assert.equal(badNoEndpoint.status, 400, badNoEndpoint.text);
    assert.ok(JSON.stringify(badNoEndpoint.json).includes("requires endpoints.sla"));
    const badValue = await call(h.base, "POST", "/api/fleet/v1/managed-infra", {
      id: "wx-v12-bad2", kind: "memory", display_name: "Bad2", owner: "platform",
      endpoints: { health: `${owner.base}/health`, cost: `${owner.base}/cost` }, thresholds: { cost_max_usd: -1 },
    });
    assert.equal(badValue.status, 400, badValue.text);

    const hook = (await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "managed-thresholds", url: target.url,
      events: ["managed_infra", "managed_sla_breach", "managed_cost_threshold"], cooldown_secs: 300,
    })).json;
    assert.ok(hook.id);

    // Register with thresholds; before any probe both thresholds are no_data (no alert).
    const reg = await call(h.base, "POST", "/api/fleet/v1/managed-infra", {
      id: "wx-v12-managed", kind: "memory", display_name: "Memory", owner: "platform",
      endpoints: { health: `${owner.base}/health`, sla: `${owner.base}/sla`, cost: `${owner.base}/cost` },
      thresholds: { sla_min_availability: 0.99, cost_max_usd: 50, cost_period: "day" },
    });
    assert.ok(reg.status === 200 || reg.status === 201, reg.text);
    assert.equal(reg.json.thresholds.sla_min_availability, 0.99);
    assert.equal(reg.json.thresholds.cost_period, "day");
    assert.equal(reg.json.threshold_status.sla.state, "no_data");
    assert.equal(reg.json.threshold_status.cost.state, "no_data");
    let dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.evaluated, 0);
    assert.equal(dispatch.json.delivered, 0);

    // Probe with sla 0.95 (<0.99) and cost 60 USD/day (>50) => both breached.
    const probed = await call(h.base, "POST", "/api/fleet/v1/managed-infra/wx-v12-managed/probe", {});
    assert.equal(probed.status, 200, probed.text);
    assert.equal(probed.json.threshold_status.sla.state, "breached");
    assert.equal(probed.json.threshold_status.sla.value, 0.95);
    assert.equal(probed.json.threshold_status.cost.state, "breached");
    assert.equal(probed.json.threshold_status.cost.value, 60);
    assert.equal(probed.json.status, "healthy");
    const snap = await call(h.base, "GET", "/api/fleet/v1/managed-infra");
    assert.equal(snap.json.summary.sla_reported, 1);
    assert.equal(snap.json.summary.cost_reported, 1);
    assert.equal(snap.json.objects.find((o) => o.id === "wx-v12-managed").threshold_status.sla.state, "breached");

    dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.evaluated, 2, dispatch.text);
    assert.equal(dispatch.json.attempted, 2);
    assert.equal(dispatch.json.delivered, 2);
    const events = target.requests.map((r) => JSON.parse(r.raw)).sort((a, b) => a.event.localeCompare(b.event));
    assert.deepEqual(events.map((p) => p.event), ["managed_cost_threshold", "managed_sla_breach"]);
    const costPayload = events.find((p) => p.event === "managed_cost_threshold");
    assert.equal(costPayload.alert_key, "managed_cost_threshold:wx-v12-managed:day");
    assert.equal(costPayload.alert.cost_usd, 60);
    assert.equal(costPayload.alert.threshold_usd, 50);
    assert.equal(costPayload.alert.period, "day");
    const slaPayload = events.find((p) => p.event === "managed_sla_breach");
    assert.equal(slaPayload.alert_key, "managed_sla_breach:wx-v12-managed");
    assert.equal(slaPayload.alert.availability, 0.95);
    assert.equal(slaPayload.alert.threshold, 0.99);
    for (const r of target.requests) {
      assert.equal(r.headers["x-wanxing-signature"], signAlertPayload(hook.secret, r.raw));
    }
    const deliveries = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hook.id}`);
    assert.deepEqual(deliveries.json.deliveries.map((d) => d.event).sort(), ["managed_cost_threshold", "managed_sla_breach"]);
    assert.ok(deliveries.json.deliveries.every((d) => d.state === "delivered"));

    // Same clock => cooldown skips both; recovered readings => no alerts at all.
    dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.attempted, 0);
    assert.equal(dispatch.json.skipped, 2);
    owner.setSla({ status: 200, body: { availability: 0.995 } });
    owner.setCost({ status: 200, body: { cost_usd: 40, period: "day" } });
    await call(h.base, "POST", "/api/fleet/v1/managed-infra/wx-v12-managed/probe", {});
    clock.advance(301_000);
    dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.evaluated, 0);
    assert.equal(dispatch.json.delivered, 0);

    // Undeclared thresholds never alert even when readings would breach a threshold.
    const regNoTh = await call(h.base, "POST", "/api/fleet/v1/managed-infra", {
      id: "wx-v12-managed-no-th", kind: "memory", display_name: "NoTh", owner: "platform",
      endpoints: { health: `${owner.base}/health`, sla: `${owner.base}/sla`, cost: `${owner.base}/cost` },
    });
    assert.ok(regNoTh.status === 200 || regNoTh.status === 201, regNoTh.text);
    assert.deepEqual(regNoTh.json.thresholds, {});
    assert.equal(regNoTh.json.threshold_status.sla.state, "not_declared");
    assert.equal(regNoTh.json.threshold_status.cost.state, "not_declared");
    owner.setSla({ status: 200, body: { availability: 0.2 } });
    owner.setCost({ status: 200, body: { cost_usd: 999, period: "day" } });
    await call(h.base, "POST", "/api/fleet/v1/managed-infra/wx-v12-managed-no-th/probe", {});
    const probeNoTh = await call(h.base, "GET", "/api/fleet/v1/managed-infra/wx-v12-managed-no-th");
    assert.equal(probeNoTh.json.threshold_status.sla.state, "not_declared");
    assert.equal(probeNoTh.json.threshold_status.cost.state, "not_declared");
    const targetCount = target.requests.length;
    dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.evaluated, 0);
    assert.equal(target.requests.length, targetCount);

    // state != ok and period mismatch/invalid cost data => no_data, no alerts.
    owner.setSla({ status: 503, body: { error: "sla unavailable" } });
    owner.setCost({ status: 200, body: { cost_usd: 999, period: "month" } });
    const probedNoData = await call(h.base, "POST", "/api/fleet/v1/managed-infra/wx-v12-managed/probe", {});
    assert.equal(probedNoData.json.threshold_status.sla.state, "no_data");
    assert.match(probedNoData.json.threshold_status.sla.reason, /http_503/);
    assert.equal(probedNoData.json.threshold_status.cost.state, "no_data");
    assert.match(probedNoData.json.threshold_status.cost.reason, /period_mismatch:month/);
    owner.setCost({ status: 200, body: { monthly_usd: 999 } });
    const probedInvalid = await call(h.base, "POST", "/api/fleet/v1/managed-infra/wx-v12-managed/probe", {});
    assert.equal(probedInvalid.json.threshold_status.cost.state, "no_data");
    assert.match(probedInvalid.json.threshold_status.cost.reason, /invalid_reading_missing_cost_usd/);
    dispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch.json.evaluated, 0);
    assert.equal(dispatch.json.delivered, 0);
    assert.equal(target.requests.length, targetCount);

    // Contract JSON carries v12 managed-infra thresholds schema.
    const fs = await import("node:fs");
    const mi = JSON.parse(fs.readFileSync(new URL("../contracts/managed-infra.v1.json", import.meta.url), "utf8"));
    assert.equal(mi["x-contract-rev"], "4");
    assert.ok(mi.$defs.declaration.properties.thresholds);
    assert.ok(mi.$defs.objectView.properties.threshold_status);
  } finally {
    await h.close();
    await owner.close();
    await target.close();
  }
});