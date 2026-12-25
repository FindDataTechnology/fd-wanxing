#!/usr/bin/env node
// ── runtime plane tests (AI 运行面 v1) ───────────────────────────────────────
//
//   node --test scripts/test-runtime-plane.mjs
//
// Covers the four v4 runtime stories end-to-end against a real observer app:
//   us-wx-run-any-ai-workload : declare → online, stable entry, re-point,
//                               restart-surviving state, 400 on missing fields
//                               or credentials with no half-online row.
//   us-wx-one-plane           : same fields across two kinds, health/usage/
//                               cost/SLA(null when no data), pause/resume/
//                               retire state + audit events.
//   us-wx-lease-fair          : lease heartbeat/release/expiry reclaim (leak 0),
//                               per-tenant concurrency + RPM throttling while
//                               other tenants keep running; every entry call
//                               holds a lease.
//   us-wx-deliverable         : public-cloud vs private deployment run the same
//                               workload contract with the same response shape;
//                               disabled capability answers 501 此部署不具备.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");
const { validateWorkloadDeclaration, RUNTIME_CONTRACT } = await import("../services/fleet-observer/workload-plane.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-plane-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-plane-token";
const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

function makeClock(start = 1_800_100_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; return t; } };
}

async function harness({ dataRoot = path.join(tmp, `d-${Math.random().toString(36).slice(2)}`), clock = makeClock(), extra = {} } = {}) {
  const obs = createObserver({
    dataRoot,
    ingestToken: TOKEN,
    now: clock.now,
    leaseSweepIntervalMs: 25,
    workloadHealthIntervalMs: 3_600_000,
    managedInfraIntervalMs: 3_600_000,
    ...extra,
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
  return { obs, srv, base, dataRoot, clock, close };
}

async function upstream(label, { health = { ok: true }, healthStatus = 200, healthRaw = null, healthMissingOk = false } = {}) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      hits.push({ method: req.method, url: req.url, headers: req.headers, body: raw });
      if (req.url.startsWith("/health")) {
        const body = healthMissingOk
          ? { status: "ok", service: label }
          : healthRaw !== null ? healthRaw : health;
        if (healthRaw !== null) {
          res.writeHead(healthStatus, { "content-type": "text/plain" });
          return res.end(String(healthRaw));
        }
        res.writeHead(healthStatus, { "content-type": "application/json" });
        return res.end(JSON.stringify(body));
      }
      if (req.url.startsWith("/boom")) {
        res.writeHead(500, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: false, error: "boom" }));
      }
      let parsed = null;
      try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = raw; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        from: label,
        echo: { method: req.method, url: req.url, body: parsed },
        ok: true,
      }));
    });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    hits,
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

function shapeOf(v) {
  if (Array.isArray(v)) return v.length ? [shapeOf(v[0])] : [];
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, shapeOf(v[k])]));
  }
  return v === null ? "scalar" : typeof v === "object" ? "object" : "scalar";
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

test("us-wx-run-any-ai-workload: declaration validation, stable entry, re-point, restart survival", async () => {
  const a = await upstream("A");
  const b = await upstream("B");
  const clock = makeClock();
  const dataRoot = path.join(tmp, "run-any");
  let h = await harness({ dataRoot, clock });
  try {
    // Missing required fields: 400 with per-field details, no row stored.
    const bad = await call(h.base, "POST", "/api/fleet/v1/workloads", { id: "only-id" });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.code, "INVALID_DECLARATION");
    assert.ok(bad.json.error.details.some((d) => d.includes("kind")));
    assert.ok(bad.json.error.details.some((d) => d.includes("entry_url")));

    // Missing credential: explicitly named, still no half-online row.
    const missingCred = await call(h.base, "POST", "/api/fleet/v1/workloads",
      decl("wx-missing-cred", a.base, { requirements: { health_url: "/health", credentials: ["WX_RUNTIME_TEST_MISSING_CRED"] } }));
    assert.equal(missingCred.status, 400);
    assert.ok(missingCred.json.error.details.some((d) => d.includes("missing credentials: WX_RUNTIME_TEST_MISSING_CRED")));
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/workloads")).json.summary.total, 0);

    // Valid declaration with a present credential goes online immediately.
    process.env.WX_RUNTIME_TEST_PRESENT_CRED = "present";
    const created = await call(h.base, "POST", "/api/fleet/v1/workloads",
      decl("wx-demo", a.base, {
        requirements: { health_url: "/health", timeout_ms: 5000, credentials: ["WX_RUNTIME_TEST_PRESENT_CRED"] },
        unit_price_usd: 0.01,
        sla_target: 0.99,
      }));
    assert.equal(created.status, 201);
    assert.equal(created.json.status, "online");
    assert.equal(created.json.health.status, "no_data");
    assert.equal(created.json.entry.stable_path, "/api/fleet/v1/workloads/wx-demo/entry");
    assert.equal(created.json.sla_window.availability, null); // no calls yet → 暂无数据, never 100%
    assert.equal(created.json.cost.usd, null);
    assert.ok(created.json.events.some((e) => e.action === "declared"));

    // Stable entry proxies to A with lease + invocation headers.
    const one = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-demo/entry/chat?x=1", { hello: "world" });
    assert.equal(one.status, 200);
    assert.equal(one.json.from, "A");
    assert.equal(one.json.echo.url, "/chat?x=1");
    assert.deepEqual(one.json.echo.body, { hello: "world" });
    const leaseId = one.headers.get("x-wanxing-lease-id");
    assert.match(leaseId, /^ls_/);
    assert.ok(one.headers.get("x-wanxing-invocation-id"));
    assert.equal(a.hits.at(-1).headers["x-wanxing-workload"], "wx-demo");

    // Re-point to B: same stable path now reaches B; A is never called again.
    clock.advance(1000);
    const repointed = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-demo", b.base, { unit_price_usd: 0.01, sla_target: 0.99 }));
    assert.equal(repointed.status, 200);
    assert.ok(repointed.json.events.some((e) => e.action === "repointed"));
    assert.equal(repointed.json.health.status, "no_data"); // stale reading cleared on re-point
    const aHitsBefore = a.hits.length;
    const two = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-demo/entry/chat?x=2", { hello: "again" });
    assert.equal(two.status, 200);
    assert.equal(two.json.from, "B");
    assert.equal(a.hits.length, aHitsBefore);

    clock.advance(1000);
    const detail = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-demo");
    assert.equal(detail.json.usage.calls_total, 2);
    assert.equal(detail.json.usage.calls_ok, 2);
    assert.equal(detail.json.last_call_at, clock.now() - 1000);
    assert.equal(detail.json.sla_window.availability, 1);
    assert.equal(detail.json.cost.usd, 0.02);

    // Restart (new observer on same data root): declaration + entry survive.
    await h.close();
    h = await harness({ dataRoot, clock });
    const afterRestart = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-demo");
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.json.status, "online");
    assert.equal(afterRestart.json.entry.upstream_url, b.base);
    assert.equal(afterRestart.json.usage.calls_total, 2);
    const three = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-demo/entry/ping");
    assert.equal(three.status, 200);
    assert.equal(three.json.from, "B");

    // Every entry call held a lease and released it; none leaked.
    const leases = await call(h.base, "GET", "/api/fleet/v1/leases?workload_id=wx-demo");
    assert.equal(leases.json.summary.active, 0);
    assert.equal(leases.json.summary.leaked_active, 0);
    assert.ok(leases.json.summary.released >= 3);
  } finally {
    delete process.env.WX_RUNTIME_TEST_PRESENT_CRED;
    await h.close();
    await a.close();
    await b.close();
  }
});

test("us-wx-one-plane: unified fields across kinds, honest nulls, lifecycle actions with audit records", async () => {
  const a = await upstream("A", { health: { ok: true } });
  const unhealth = await upstream("U", { health: { ok: false, reason: "upstream down" } });
  const noBool = await upstream("N", { healthMissingOk: true });
  const badJson = await upstream("J", { healthRaw: "not-json", healthStatus: 200 });
  const clock = makeClock();
  const h = await harness({ clock });
  try {
    const agent = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-agent", a.base, { kind: "agent-service", display_name: "Agent A" }));
    assert.equal(agent.status, 201);
    const model = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-model", a.base, { kind: "model-endpoint", display_name: "Model M" }));
    assert.equal(model.status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-unhealthy", unhealth.base))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-unknown", noBool.base))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-badjson", badJson.base))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-nohealth", a.base, { requirements: {} }))).status, 201);

    // Probe honesty: healthy / unhealthy(reason) / unknown / unreachable / no_data.
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-agent/probe")).json.health.status, "healthy");
    const u = (await call(h.base, "POST", "/api/fleet/v1/workloads/wx-unhealthy/probe")).json;
    assert.equal(u.health.status, "unhealthy");
    assert.equal(u.health.reason, "upstream down");
    const unk = (await call(h.base, "POST", "/api/fleet/v1/workloads/wx-unknown/probe")).json;
    assert.equal(unk.health.status, "unknown");
    assert.match(unk.health.reason, /no boolean "ok"/);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-badjson/probe")).json.health.status, "unreachable");
    const nh = (await call(h.base, "POST", "/api/fleet/v1/workloads/wx-nohealth/probe")).json;
    assert.equal(nh.health.status, "no_data");
    assert.equal(nh.health.reason, "health_endpoint_not_declared");
    // Missing health URL and no calls: availability stays null.
    assert.equal(nh.sla_window.availability, null);

    // Same fields across two different kinds.
    const list = (await call(h.base, "GET", "/api/fleet/v1/workloads")).json;
    const va = list.workloads.find((w) => w.id === "wx-agent");
    const vm = list.workloads.find((w) => w.id === "wx-model");
    assert.deepEqual(shapeOf(va), shapeOf(vm));
    assert.notEqual(va.kind, vm.kind);
    for (const key of ["status", "last_call_at", "usage", "cost", "sla_window", "health", "quota"]) assert.ok(key in va);

    // Call once → availability appears; an uncalled workload remains null.
    await call(h.base, "POST", "/api/fleet/v1/workloads/wx-agent/entry/run", { q: 1 });
    const afterCall = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-agent")).json;
    assert.equal(afterCall.usage.calls_total, 1);
    assert.equal(afterCall.sla_window.availability, 1);
    assert.equal(afterCall.cost.usd, null); // no unit_price declared → cost unknown, not fake $0
    const vm2 = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-model")).json;
    assert.equal(vm2.sla_window.availability, null);
    assert.equal(vm2.sla_window.calls, 0);

    // Pause → entry refused 503, state + audit recorded.
    const paused = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-agent/pause", { actor: "ops-li", reason: "maintenance" });
    assert.equal(paused.status, 200);
    assert.equal(paused.json.status, "paused");
    const ev = paused.json.events.find((e) => e.action === "pause");
    assert.equal(ev.actor, "ops-li");
    assert.equal(ev.reason, "maintenance");
    const whilePaused = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-agent/entry/run", {});
    assert.equal(whilePaused.status, 503);
    assert.equal(whilePaused.json.error.code, "WORKLOAD_PAUSED");

    // Resume → entry works again.
    const resumed = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-agent/resume", { actor: "ops-li" });
    assert.equal(resumed.json.status, "online");
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-agent/entry/run", {})).status, 200);

    // Retire → entry 410, terminal; audit has all transitions.
    const retired = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-agent/retire", { actor: "ops-li", reason: "decommissioned" });
    assert.equal(retired.json.status, "retired");
    const gone = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-agent/entry/run", {});
    assert.equal(gone.status, 410);
    assert.equal(gone.json.error.code, "WORKLOAD_RETIRED");
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-agent/resume", {})).status, 409);
    const actions = retired.json.events.map((e) => e.action);
    assert.ok(actions.includes("pause") && actions.includes("resume") && actions.includes("retire"));
    // Retired workload cannot be re-declared; a new id is required.
    const redeclare = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-agent", a.base));
    assert.equal(redeclare.status, 409);

    // Board carries the same workloads summary + list (no probes on read).
    const board = (await call(h.base, "GET", "/api/fleet/v1/board")).json;
    assert.equal(board.workloads.summary.total, 6);
    assert.equal(board.workloads.summary.retired, 1);
    assert.equal(board.workloads.workloads.length, 6);
  } finally {
    await h.close();
    await a.close(); await unhealth.close(); await noBool.close(); await badJson.close();
  }
});

test("us-wx-lease-fair: tenant quotas throttle one tenant while others run; heartbeat/expiry/reclaim; leak=0", async () => {
  const up = await upstream("UP");
  const clock = makeClock();
  const h = await harness({ clock });
  try {
    await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-shared", up.base, { tenant: "tenant-hot" }));

    // Configure tenant-hot: 1 concurrent lease, plenty of RPM.
    const q = await call(h.base, "PUT", "/api/fleet/v1/tenants/tenant-hot/quota", { max_concurrent_leases: 1, max_calls_per_minute: 100 });
    assert.equal(q.status, 200);
    assert.equal(q.json.max_concurrent_leases, 1);
    assert.equal(q.json.source, "configured");

    const hot1 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-shared", tenant: "tenant-hot", holder: "runner-hot-1", ttl_ms: 30000 });
    assert.equal(hot1.status, 201);
    assert.match(hot1.json.lease_id, /^ls_/);
    assert.equal(hot1.json.status, "active");

    // Over quota → 429 throttled (Retry-After), other tenants unaffected.
    const hot2 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-shared", tenant: "tenant-hot", holder: "runner-hot-2", ttl_ms: 30000 });
    assert.equal(hot2.status, 429);
    assert.equal(hot2.json.error.code, "TENANT_QUOTA_EXCEEDED");
    assert.equal(hot2.headers.get("retry-after"), "1");
    const cold = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-shared", tenant: "tenant-b", holder: "runner-b", ttl_ms: 30000 });
    assert.equal(cold.status, 201);
    const coldC = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-shared", tenant: "tenant-c", holder: "runner-c", ttl_ms: 30000 });
    assert.equal(coldC.status, 201);

    // Entry call from the throttled tenant refused; another tenant's entry call succeeds.
    const hotEntry = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-shared/entry/run", { n: 1 }, { token: TOKEN });
    // default tenant is tenant-hot (workload.tenant) unless header overrides
    assert.equal(hotEntry.status, 429);
    assert.equal(hotEntry.json.error.code, "TENANT_QUOTA_EXCEEDED");
    const entryB = await fetch(`${h.base}/api/fleet/v1/workloads/wx-shared/entry/run`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-wanxing-tenant": "tenant-b" },
      body: JSON.stringify({ n: 2 }),
    });
    assert.equal(entryB.status, 200);
    assert.equal((await entryB.json()).from, "UP");
    assert.match(entryB.headers.get("x-wanxing-lease-id"), /^ls_/);

    // Releasing hot's lease frees the slot.
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/leases/${hot1.json.lease_id}/release`)).json.status, "released");
    const hot3 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-shared", tenant: "tenant-hot", holder: "runner-hot-1", ttl_ms: 30000 });
    assert.equal(hot3.status, 201);
    await call(h.base, "POST", `/api/fleet/v1/leases/${hot3.json.lease_id}/release`);
    await call(h.base, "POST", `/api/fleet/v1/leases/${cold.json.lease_id}/release`);
    await call(h.base, "POST", `/api/fleet/v1/leases/${coldC.json.lease_id}/release`);

    // RPM quota: 2/min → third acquisition within the same minute throttled.
    await call(h.base, "PUT", "/api/fleet/v1/tenants/tenant-rpm/quota", { max_concurrent_leases: 10, max_calls_per_minute: 2 });
    const r1 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-shared", tenant: "tenant-rpm", ttl_ms: 30000 });
    assert.equal(r1.status, 201);
    await call(h.base, "POST", `/api/fleet/v1/leases/${r1.json.lease_id}/release`);
    const r2 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-shared", tenant: "tenant-rpm", ttl_ms: 30000 });
    assert.equal(r2.status, 201);
    await call(h.base, "POST", `/api/fleet/v1/leases/${r2.json.lease_id}/release`);
    const r3 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-shared", tenant: "tenant-rpm", ttl_ms: 30000 });
    assert.equal(r3.status, 429);
    assert.equal(r3.json.error.code, "TENANT_RATE_LIMITED");

    // Heartbeat extends expiry: acquire 5s lease, at +3s heartbeat ttl 5s; at +6s still active.
    const hb = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-shared", tenant: "tenant-hb", ttl_ms: 5000 });
    clock.advance(3000);
    const hb2 = await call(h.base, "POST", `/api/fleet/v1/leases/${hb.json.lease_id}/heartbeat`, { ttl_ms: 5000 });
    assert.equal(hb2.status, 200);
    assert.equal(hb2.json.expires_at, hb.json.expires_at + 3000);
    clock.advance(3000); // t = +6s: original expiry (+5s) passed, renewed expiry (+8s) not yet
    const still = (await call(h.base, "GET", "/api/fleet/v1/leases?tenant=tenant-hb&status=active")).json;
    assert.equal(still.leases.length, 1);
    assert.equal(still.summary.leaked_active, 0);
    await call(h.base, "POST", `/api/fleet/v1/leases/${hb.json.lease_id}/release`);

    // kill -9 simulation: runner acquires a 15s lease and never heartbeats again.
    const dead = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-shared", tenant: "tenant-kill", holder: "runner-kill-9", ttl_ms: 15000 });
    assert.equal(dead.status, 201);
    // 30 seconds later (past TTL; sweeper already ran via timer at the advanced clock too):
    clock.advance(31000);
    await new Promise((r) => setTimeout(r, 80)); // let the 25ms lease sweep timer fire
    const stored = h.obs.store.runtimeLeaseGet(dead.json.lease_id);
    assert.equal(stored.status, "expired");
    assert.ok(stored.reclaimed_at != null);
    const leases = (await call(h.base, "GET", "/api/fleet/v1/leases")).json;
    assert.equal(leases.summary.active, 0);
    assert.equal(leases.summary.leaked_active, 0);
    assert.ok(leases.summary.expired >= 1);
    const expiredRow = leases.leases.find((l) => l.lease_id === dead.json.lease_id);
    assert.equal(expiredRow.status, "expired");
    assert.equal(expiredRow.reclaimed_at, clock.now());
    // A dead lease cannot be heartbeated back; a new lease is allowed.
    const lateHb = await call(h.base, "POST", `/api/fleet/v1/leases/${dead.json.lease_id}/heartbeat`, { ttl_ms: 5000 });
    assert.equal(lateHb.status, 409);
    assert.equal(lateHb.json.error.code, "LEASE_NOT_ACTIVE");
    const recovered = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-shared", tenant: "tenant-kill", ttl_ms: 15000 });
    assert.equal(recovered.status, 201);
    await call(h.base, "POST", `/api/fleet/v1/leases/${recovered.json.lease_id}/release`);
  } finally {
    await h.close();
    await up.close();
  }
});

test("us-wx-deliverable: public cloud and private deployment answer the same contract; missing capability says so explicitly", async () => {
  const up = await upstream("UP");
  const pub = await harness({ extra: { deploymentMode: "public-cloud" } });
  const priv = await harness({ extra: { deploymentMode: "private", disabledCapabilities: "tenant_quotas" } });
  try {
    const cPub = (await call(pub.base, "GET", "/api/fleet/v1/runtime/contract")).json;
    const cPriv = (await call(priv.base, "GET", "/api/fleet/v1/runtime/contract")).json;
    assert.equal(cPub.contract, RUNTIME_CONTRACT);
    assert.equal(cPriv.contract, RUNTIME_CONTRACT);
    assert.equal(cPub.deployment.mode, "public-cloud");
    assert.equal(cPriv.deployment.mode, "private");
    assert.deepEqual(Object.keys(cPub.deployment.capabilities).sort(), Object.keys(cPriv.deployment.capabilities).sort());
    assert.equal(cPub.deployment.capabilities.tenant_quotas, true);
    assert.equal(cPriv.deployment.capabilities.tenant_quotas, false);
    assert.deepEqual(cPub.fields, cPriv.fields);
    assert.deepEqual(cPub.status, cPriv.status);
    assert.deepEqual(cPub.error_codes, cPriv.error_codes);
    // The live contract advertises the v2 invocation trace fields + query error.
    assert.ok(cPub.fields.invocation.includes("holder"));
    assert.ok(cPub.fields.invocation.includes("cost"));
    assert.deepEqual(cPub.status.invocation, ["ok", "failed", "pending"]);
    assert.ok(cPub.error_codes.includes("INVALID_QUERY"));

    // The SAME declaration payload enters both deployments and answers the same shape.
    const declaration = decl("wx-portable", up.base, { kind: "model-endpoint", sla_target: 0.95, unit_price_usd: 0.002 });
    const dp = await call(pub.base, "POST", "/api/fleet/v1/workloads", declaration);
    const dq = await call(priv.base, "POST", "/api/fleet/v1/workloads", declaration);
    assert.equal(dp.status, 201);
    assert.equal(dq.status, 201);
    const pv = (await call(pub.base, "POST", "/api/fleet/v1/workloads/wx-portable/probe")).json;
    const qv = (await call(priv.base, "POST", "/api/fleet/v1/workloads/wx-portable/probe")).json;
    assert.equal(pv.status, "online");
    assert.equal(qv.status, "online");
    assert.equal(pv.health.status, "healthy");
    assert.equal(qv.health.status, "healthy");
    assert.deepEqual(shapeOf(pv), shapeOf(qv));

    // Both serve the stable entry with identical response shape / status fields.
    const ep = await call(pub.base, "POST", "/api/fleet/v1/workloads/wx-portable/entry/infer", { prompt: "hi" });
    const eq = await call(priv.base, "POST", "/api/fleet/v1/workloads/wx-portable/entry/infer", { prompt: "hi" });
    assert.equal(ep.status, 200);
    assert.equal(eq.status, 200);
    assert.deepEqual(shapeOf(ep.json), shapeOf(eq.json));
    assert.deepEqual(ep.json.echo, eq.json.echo);
    assert.deepEqual(shapeOf(ep.json.from), shapeOf(eq.json.from));
    const pAfter = (await call(pub.base, "GET", "/api/fleet/v1/workloads/wx-portable")).json;
    const qAfter = (await call(priv.base, "GET", "/api/fleet/v1/workloads/wx-portable")).json;
    assert.deepEqual(shapeOf(pAfter), shapeOf(qAfter));
    assert.equal(pAfter.usage.calls_total, 1);
    assert.equal(qAfter.usage.calls_total, 1);
    assert.equal(pAfter.sla_window.availability, 1);
    assert.equal(qAfter.sla_window.availability, 1);
    assert.equal(pAfter.cost.usd, 0.002);
    assert.equal(qAfter.cost.usd, 0.002);

    // Public supports tenant quota; private (capability disabled) explicitly says 此部署不具备 and stores nothing.
    assert.equal((await call(pub.base, "PUT", "/api/fleet/v1/tenants/t1/quota", { max_concurrent_leases: 2, max_calls_per_minute: 20 })).status, 200);
    const missing = await call(priv.base, "PUT", "/api/fleet/v1/tenants/t1/quota", { max_concurrent_leases: 2, max_calls_per_minute: 20 });
    assert.equal(missing.status, 501);
    assert.equal(missing.json.error.code, "CAPABILITY_NOT_AVAILABLE");
    assert.equal(missing.json.error.capability, "tenant_quotas");
    assert.match(missing.json.error.message, /此部署不具备/);
    assert.equal((await call(priv.base, "GET", "/api/fleet/v1/tenants/t1/quota")).status, 501);
    // Leases/entry still run in private mode (quota capability missing does not fake anything).
    const lease = await call(priv.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-portable", tenant: "t1", ttl_ms: 5000 });
    assert.equal(lease.status, 201);
    await call(priv.base, "POST", `/api/fleet/v1/leases/${lease.json.lease_id}/release`);
  } finally {
    await pub.close();
    await priv.close();
    await up.close();
  }
});

test("runtime plane v2: invocation trace carries who/when/status/latency/cost, filters, honest nulls, and declaration actor", async () => {
  const up = await upstream("TRACE");
  const h = await harness();
  try {
    // Console actor via x-wanxing-actor is recorded on the audit event.
    const pricedDecl = decl("wx-trace", up.base, { unit_price_usd: 0.0025 });
    const created = await call(h.base, "POST", "/api/fleet/v1/workloads", pricedDecl, { headers: { "x-wanxing-actor": "ops@example.com" } });
    assert.equal(created.status, 201);
    assert.ok(created.json.events.some((e) => e.action === "declared" && e.actor === "ops@example.com"), "declaration records the console actor");
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-free", up.base))).status, 201);

    // Two calls on the priced workload (one ok, one upstream 500) + one unpriced call.
    const okCall = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-trace/entry/run?x=1", { hello: 1 }, {
      headers: { "x-wanxing-holder": "worker-7", "x-wanxing-tenant": "tenant-a" },
    });
    assert.equal(okCall.status, 200);
    await new Promise((r) => setTimeout(r, 3));
    const badCall = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-trace/entry/boom", undefined, {
      headers: { "x-wanxing-holder": "runner-bad", "x-wanxing-tenant": "tenant-b" },
    });
    assert.equal(badCall.status, 500);
    const freeCall = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-free/entry/run");
    assert.equal(freeCall.status, 200);

    // Full trace for the priced workload: newest first, latency, holder via lease, priced cost.
    const trace = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-trace/invocations");
    assert.equal(trace.status, 200);
    const t = trace.json;
    assert.equal(t.contract, RUNTIME_CONTRACT);
    assert.equal(t.workload_id, "wx-trace");
    assert.deepEqual(t.pricing, { currency: "USD", unit_price_usd: 0.0025, priced: true, basis: "calls" });
    assert.deepEqual(t.filters, { outcome: null, tenant: null });
    assert.equal(t.summary.shown, 2);
    assert.equal(t.summary.limit, 50);
    assert.equal(t.summary.ok, 1);
    assert.equal(t.summary.failed, 1);
    assert.equal(t.summary.pending, 0);
    assert.equal(t.invocations.length, 2);
    const [latest, earlier] = t.invocations;
    assert.equal(latest.outcome, "failed");
    assert.equal(latest.error_code, "http_500");
    assert.equal(latest.http_status, 500);
    assert.equal(latest.method, "GET");
    assert.ok(latest.path.endsWith("/wx-trace/entry/boom"));
    assert.equal(latest.tenant, "tenant-b");
    assert.equal(latest.holder, "runner-bad");
    assert.ok(latest.lease_id, "trace row links back to the invocation lease");
    assert.ok(Number.isInteger(latest.duration_ms) && latest.duration_ms >= 0);
    assert.ok(latest.started_at >= earlier.started_at);
    assert.ok(latest.ended_at >= latest.started_at);
    assert.deepEqual(latest.cost, { currency: "USD", usd: 0.0025, unit_price_usd: 0.0025, priced: true, basis: "calls" });
    assert.equal(earlier.outcome, "ok");
    assert.equal(earlier.error_code, null);
    assert.equal(earlier.http_status, 200);
    assert.equal(earlier.method, "POST");
    assert.ok(earlier.path.endsWith("/wx-trace/entry/run?x=1"));
    assert.equal(earlier.tenant, "tenant-a");
    assert.equal(earlier.holder, "worker-7");
    assert.ok(Number.isInteger(earlier.duration_ms) && earlier.duration_ms >= 0);
    assert.equal(earlier.cost.usd, 0.0025);

    // Filters: outcome, tenant, limit, explicit all.
    const failedOnly = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-trace/invocations?outcome=failed")).json;
    assert.deepEqual(failedOnly.filters, { outcome: "failed", tenant: null });
    assert.equal(failedOnly.invocations.length, 1);
    assert.equal(failedOnly.invocations[0].outcome, "failed");
    assert.deepEqual(failedOnly.summary, { shown: 1, limit: 50, ok: 0, failed: 1, pending: 0 });
    const tenantOnly = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-trace/invocations?tenant=tenant-a")).json;
    assert.equal(tenantOnly.invocations.length, 1);
    assert.equal(tenantOnly.invocations[0].holder, "worker-7");
    assert.equal(tenantOnly.summary.ok, 1);
    const limited = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-trace/invocations?limit=1")).json;
    assert.equal(limited.summary.limit, 1);
    assert.equal(limited.summary.shown, 1);
    assert.equal(limited.invocations.length, 1);
    assert.equal(limited.invocations[0].outcome, "failed");
    const all = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-trace/invocations?outcome=all")).json;
    assert.equal(all.invocations.length, 2);
    assert.deepEqual(all.filters, { outcome: null, tenant: null });

    // Unpriced workload: rows exist, pricing and per-call cost stay null (never 0).
    const freeTrace = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-free/invocations")).json;
    assert.equal(freeTrace.pricing.priced, false);
    assert.equal(freeTrace.pricing.unit_price_usd, null);
    assert.equal(freeTrace.invocations.length, 1);
    assert.equal(freeTrace.invocations[0].outcome, "ok");
    assert.equal(freeTrace.invocations[0].cost.usd, null);
    assert.equal(freeTrace.invocations[0].cost.priced, false);
    assert.equal(freeTrace.invocations[0].cost.unit_price_usd, null);

    // Unknown workload and invalid outcome are explicit errors.
    const missing = await call(h.base, "GET", "/api/fleet/v1/workloads/nope/invocations");
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error.code, "WORKLOAD_NOT_FOUND");
    const invalid = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-trace/invocations?outcome=weird");
    assert.equal(invalid.status, 400);
    assert.equal(invalid.json.error.code, "INVALID_QUERY");
    // Trace endpoint requires the observer credential like every other runtime read.
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/workloads/wx-trace/invocations", undefined, { token: null })).status, 401);
  } finally {
    await h.close();
    await up.close();
  }
});

test("runtime plane: pure declaration validation", () => {
  const ok = validateWorkloadDeclaration(decl("wx-pure", "http://127.0.0.1:9999", { requirements: { health_url: "/healthz", replicas: 2, concurrency: 8, timeout_ms: 2000 } }));
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value.requirements, { health_url: "/healthz", replicas: 2, concurrency: 8, timeout_ms: 2000, credentials: [] });
  const bad = validateWorkloadDeclaration({ id: "Bad Id", kind: "nope", entry_url: "ftp://x", requirements: { credentials: ["NOT_SET_ENV"] }, extra: 1 });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes('unsupported field "extra"')));
  assert.ok(bad.errors.some((e) => e.includes("missing credentials: NOT_SET_ENV")));
});