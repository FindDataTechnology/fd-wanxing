#!/usr/bin/env node
// ── runtime plane v9 tests: audit feed + managed-infra removal + alert webhooks ──
//
//   node --test scripts/test-runtime-v9.mjs
//
// Covers the v9 iteration end-to-end against a real observer app (SQLite
// fixture) and local HTTP fakes:
//   - global audit: cross-workload lifecycle events, newest first, workload_id /
//     action / since / until filters, limit, malformed filters => 400, capability
//     gate.
//   - managed-infra removal: DELETE removes only declaration + reading; object
//     summary count drops; unknown id => 404 MANAGED_INFRA_NOT_FOUND; auth.
//   - alert webhooks: validation, secret returned once, list never leaks secret,
//     HMAC-SHA256 signature over the raw body, budget warning/exceeded delivery,
//     cooldown dedupe without swallowing escalation, failure recorded + retried
//     after cooldown, event filter, test send bypasses cooldown and is recorded,
//     managed-infra unhealthy/unreachable alerts, removal keeps delivery log,
//     capability gate 501.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");
const { signAlertPayload, validateWebhookInput } = await import("../services/fleet-observer/alert-webhooks.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v9-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v9-token";
const START = Date.UTC(2027, 0, 11, 12, 0, 0);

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

async function upstream() {
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url, method: req.method }));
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
  let status = 200;
  const requests = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, raw });
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ received: true }));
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

async function healthServer() {
  let state = "healthy";
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") {
      if (state === "unreachable") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, reason: "not used by unreachable" }));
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
    unit_price_usd: 0.002,
    ...extra,
  };
}

test("v9 audit feed: cross-workload events, filters, order, validation and capability gate", async () => {
  const clock = makeClock();
  const up = await upstream();
  const h = await harness({ clock });
  try {
    const a = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v9-a", up.base));
    assert.equal(a.status, 201, a.text);
    clock.advance(1000);
    const b = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v9-b", up.base));
    assert.equal(b.status, 201, b.text);
    clock.advance(1000);
    const paused = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v9-a/pause", { reason: "v9 audit" }, { headers: { "x-wanxing-actor": "tester" } });
    assert.equal(paused.status, 200, paused.text);

    const all = await call(h.base, "GET", "/api/fleet/v1/audit");
    assert.equal(all.status, 200, all.text);
    assert.equal(all.json.contract, "wanxing-runtime.v1");
    assert.equal(all.json.total, 3);
    assert.equal(all.json.shown, 3);
    assert.equal(all.json.events.length, 3);
    assert.deepEqual(all.json.events.map((e) => e.action), ["pause", "declared", "declared"]);
    for (let i = 1; i < all.json.events.length; i++) assert.ok(all.json.events[i - 1].at >= all.json.events[i].at);
    assert.equal(all.json.events[0].workload_id, "wx-v9-a");
    assert.equal(all.json.events[0].actor, "tester");
    assert.equal(all.json.events[0].reason, "v9 audit");

    const byWorkload = await call(h.base, "GET", "/api/fleet/v1/audit?workload_id=wx-v9-a");
    assert.equal(byWorkload.status, 200, byWorkload.text);
    assert.equal(byWorkload.json.total, 2);
    assert.ok(byWorkload.json.events.every((e) => e.workload_id === "wx-v9-a"));

    const byAction = await call(h.base, "GET", "/api/fleet/v1/audit?action=pause");
    assert.equal(byAction.status, 200, byAction.text);
    assert.equal(byAction.json.total, 1);
    assert.equal(byAction.json.events[0].action, "pause");

    const limited = await call(h.base, "GET", "/api/fleet/v1/audit?limit=1");
    assert.equal(limited.status, 200, limited.text);
    assert.equal(limited.json.total, 3);
    assert.equal(limited.json.shown, 1);

    const windowed = await call(h.base, "GET", `/api/fleet/v1/audit?since=${START + 500}&until=${START + 1500}`);
    assert.equal(windowed.status, 200, windowed.text);
    assert.deepEqual(windowed.json.events.map((e) => e.workload_id), ["wx-v9-b"]);

    for (const q of ["since=nope", "until=2027-13-99", `since=${START + 5000}&until=${START}`]) {
      const bad = await call(h.base, "GET", `/api/fleet/v1/audit?${q}`);
      assert.equal(bad.status, 400, `${q}: ${bad.text}`);
      assert.equal(bad.json.error.code, "INVALID_QUERY");
    }

    const noAuth = await call(h.base, "GET", "/api/fleet/v1/audit", undefined, { token: null });
    assert.equal(noAuth.status, 401);
  } finally {
    await h.close();
    await up.close();
  }

  const off = await harness({ disabledCapabilities: "workloads,alert_webhooks" });
  try {
    const auditOff = await call(off.base, "GET", "/api/fleet/v1/audit");
    assert.equal(auditOff.status, 501);
    assert.equal(auditOff.json.error.code, "CAPABILITY_NOT_AVAILABLE");
    assert.equal(auditOff.json.error.capability, "workloads");
    const hooksOff = await call(off.base, "GET", "/api/fleet/v1/alert-webhooks");
    assert.equal(hooksOff.status, 501);
    assert.equal(hooksOff.json.error.capability, "alert_webhooks");
    const deliveriesOff = await call(off.base, "GET", "/api/fleet/v1/alert-deliveries");
    assert.equal(deliveriesOff.status, 501);
    const createOff = await call(off.base, "POST", "/api/fleet/v1/alert-webhooks", { label: "x", url: "http://127.0.0.1:1/h" });
    assert.equal(createOff.status, 501);
  } finally {
    await off.close();
  }
});

test("v9 managed-infra removal: deletes only Wanxing declaration + reading, 404 unknown, auth", async () => {
  const mup = await healthServer();
  const h = await harness();
  try {
    for (const id of ["wx-v9-keep", "wx-v9-drop"]) {
      const reg = await call(h.base, "POST", "/api/fleet/v1/managed-infra", {
        id, kind: "runner-fleet", display_name: `Runner ${id}`, owner: "platform/runner",
        endpoints: { health: `${mup.base}/health` },
      });
      assert.equal(reg.status, 201, reg.text);
      const probe = await call(h.base, "POST", `/api/fleet/v1/managed-infra/${id}/probe`, {});
      assert.equal(probe.status, 200, probe.text);
      assert.equal(probe.json.status, "healthy");
    }
    const before = await call(h.base, "GET", "/api/fleet/v1/managed-infra");
    assert.equal(before.json.summary.total, 2);
    assert.equal(before.json.summary.healthy, 2);

    const noAuth = await call(h.base, "DELETE", "/api/fleet/v1/managed-infra/wx-v9-drop", undefined, { token: null });
    assert.equal(noAuth.status, 401);

    const unknown = await call(h.base, "DELETE", "/api/fleet/v1/managed-infra/wx-v9-missing");
    assert.equal(unknown.status, 404, unknown.text);
    assert.equal(unknown.json.error.code, "MANAGED_INFRA_NOT_FOUND");

    const removed = await call(h.base, "DELETE", "/api/fleet/v1/managed-infra/wx-v9-drop");
    assert.equal(removed.status, 200, removed.text);
    assert.equal(removed.json.removed, true);
    assert.equal(removed.json.id, "wx-v9-drop");
    assert.equal(removed.json.object.owner, "platform/runner");

    const after = await call(h.base, "GET", "/api/fleet/v1/managed-infra");
    assert.equal(after.json.summary.total, 1);
    assert.equal(after.json.summary.healthy, 1);
    assert.deepEqual(after.json.objects.map((o) => o.id), ["wx-v9-keep"]);
    assert.equal(h.obs.store.managedInfraGet("wx-v9-drop"), null);
    assert.equal(h.obs.store.managedInfraGetReading("wx-v9-drop"), null, "reading is removed with the declaration");

    const again = await call(h.base, "DELETE", "/api/fleet/v1/managed-infra/wx-v9-drop");
    assert.equal(again.status, 404);

    const single = await call(h.base, "GET", "/api/fleet/v1/managed-infra/wx-v9-drop");
    assert.equal(single.status, 404);

    // The remaining object can still be probed and re-pointed.
    const still = await call(h.base, "GET", "/api/fleet/v1/managed-infra/wx-v9-keep?refresh=1");
    assert.equal(still.status, 200, still.text);
    assert.equal(still.json.status, "healthy");
  } finally {
    await h.close();
    await mup.close();
  }
});

test("v9 alert webhooks: validation, secret-once, HMAC signature, budget + managed-infra alerts, cooldown/escalation, failure, test, remove", async () => {
  const clock = makeClock();
  const up = await upstream();
  const target = await alertTarget();
  const mup = await healthServer();
  const h = await harness({ clock });
  try {
    // Validation is enforced before anything is stored.
    for (const badBody of [
      { label: "", url: target.url },
      { label: "x", url: "ftp://example.com/hook" },
      { label: "x", url: "http://user:pass@example.com/hook" },
      { label: "x", url: target.url, events: [] },
      { label: "x", url: target.url, events: ["bogus"] },
      { label: "x", url: target.url, cooldown_secs: -1 },
      { label: "x", url: target.url, cooldown_secs: 90000 },
      { label: "x", url: target.url, cooldown_secs: true },
    ]) {
      const bad = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", badBody);
      assert.equal(bad.status, 400, JSON.stringify(badBody));
      assert.equal(bad.json.error.code, "INVALID_ALERT_WEBHOOK");
      assert.ok(Array.isArray(bad.json.error.details) && bad.json.error.details.length > 0);
    }
    assert.equal(validateWebhookInput({ label: "ok", url: target.url }).value.events.join(","), "budget,managed_infra");
    assert.equal(validateWebhookInput({ label: "ok", url: target.url }).value.cooldown_secs, 300);

    // Webhook A: both events, cooldown 300s. Webhook B: managed-infra only.
    const created = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "oncall", url: target.url, events: ["budget", "managed_infra"], cooldown_secs: 300,
    }, { headers: { "x-wanxing-actor": "ops@example.com" } });
    assert.equal(created.status, 201, created.text);
    assert.match(created.json.id, /^wxwh_/);
    assert.match(created.json.secret, /^whsec_[0-9a-f]{48}$/);
    assert.equal(created.json.created_by, "ops@example.com");
    assert.deepEqual(created.json.events, ["budget", "managed_infra"]);
    assert.equal(created.json.cooldown_secs, 300);
    const hookA = created.json;
    const createdB = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "infra-only", url: target.url, events: ["managed_infra"], cooldown_secs: 0,
    });
    assert.equal(createdB.status, 201, createdB.text);
    const hookB = createdB.json;

    const listed = await call(h.base, "GET", "/api/fleet/v1/alert-webhooks");
    assert.equal(listed.status, 200, listed.text);
    assert.equal(listed.json.webhooks.length, 2);
    assert.equal(listed.text.includes(hookA.secret), false, "list must never leak the secret");
    assert.equal(listed.json.webhooks.some((w) => "secret" in w), false);
    assert.ok(listed.json.webhooks.every((w) => w.last_attempt_at === null && w.last_status === null));

    // Build a priced workload + a 50% alert threshold budget.
    const declared = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v9-budget", up.base, { unit_price_usd: 0.002 }));
    assert.equal(declared.status, 201, declared.text);
    const budget = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v9-budget/budget", {
      limit_usd: 0.004, period: "daily", alert_percent: 50,
    });
    assert.equal(budget.status, 200, budget.text);

    // First accepted call => spent 0.002 => warning (percent 50, still room for one more).
    const firstCall = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v9-budget/entry");
    assert.equal(firstCall.status, 200, firstCall.text);

    // First dispatch: target returns 500 => failure is recorded, never silent.
    target.setStatus(500);
    const failedDispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(failedDispatch.status, 200, failedDispatch.text);
    assert.ok(failedDispatch.json.evaluated >= 1);
    assert.equal(failedDispatch.json.attempted, 1, "only hook A subscribes to budget; hook B is filtered out");
    assert.equal(failedDispatch.json.failed, 1);
    const failedDeliveries = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hookA.id}`);
    assert.equal(failedDeliveries.status, 200, failedDeliveries.text);
    assert.equal(failedDeliveries.json.deliveries.length, 1);
    const failedD = failedDeliveries.json.deliveries[0];
    assert.equal(failedD.status, "failed");
    assert.equal(failedD.http_status, 500);
    assert.equal(failedD.error, "http_500");
    assert.equal(failedD.event, "budget");
    assert.equal(failedD.level, "warning");
    assert.equal(failedD.alert_key, "budget:workload:wx-v9-budget:warning");
    assert.equal(failedD.payload.alert.scope, "workload");
    const failedTargetReq = target.requests.at(-1);
    assert.equal(failedTargetReq.headers["x-wanxing-signature"], signAlertPayload(hookA.secret, failedTargetReq.raw));
    let listedAfterFail = await call(h.base, "GET", "/api/fleet/v1/alert-webhooks");
    let viewA = listedAfterFail.json.webhooks.find((w) => w.id === hookA.id);
    assert.equal(viewA.last_status, "failed");
    assert.equal(viewA.last_error, "http_500");
    assert.equal(viewA.last_attempt_at, START);

    // Same clock + same key => suppressed by cooldown (no new HTTP attempt).
    const beforeSkip = target.requests.length;
    const skipped = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(skipped.json.attempted, 0);
    assert.ok(skipped.json.skipped >= 1);
    assert.equal(target.requests.length, beforeSkip);

    // Advance past the retry backoff and recover target => the due retry is the
    // signed delivery that succeeds; because that delivery refreshes the
    // webhook's last attempt, the fresh same-key scan is cooldown-skipped.
    clock.advance(301_000);
    target.setStatus(200);
    const deliveredDispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(deliveredDispatch.status, 200, deliveredDispatch.text);
    assert.equal(deliveredDispatch.json.retried, 1);
    assert.equal(deliveredDispatch.json.retry_delivered, 1);
    assert.equal(deliveredDispatch.json.attempted, 0);
    assert.ok(deliveredDispatch.json.skipped >= 1);
    const okReq = target.requests.at(-1);
    assert.equal(okReq.headers["x-wanxing-event"], "budget");
    assert.equal(okReq.headers["x-wanxing-signature"], signAlertPayload(hookA.secret, okReq.raw));
    assert.equal(okReq.headers["x-wanxing-delivery"], JSON.parse(okReq.raw).id);
    const okPayload = JSON.parse(okReq.raw);
    assert.equal(okPayload.contract, "wanxing-runtime.v1");
    assert.equal(okPayload.event, "budget");
    assert.equal(okPayload.level, "warning");
    assert.equal(okPayload.alert_key, "budget:workload:wx-v9-budget:warning");
    assert.equal(okPayload.alert.id, "wx-v9-budget");
    const afterOk = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hookA.id}`);
    assert.equal(afterOk.json.deliveries[0].status, "delivered");
    assert.equal(afterOk.json.deliveries[0].http_status, 200);
    assert.equal(afterOk.json.deliveries[0].payload.id, okPayload.id);
    const listedAfterOk = await call(h.base, "GET", "/api/fleet/v1/alert-webhooks");
    viewA = listedAfterOk.json.webhooks.find((w) => w.id === hookA.id);
    assert.equal(viewA.last_status, "delivered");

    // Second call pushes spend to the limit => exceeded; new alert_key is NOT
    // suppressed even though the cooldown for the warning key is still active.
    const secondCall = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v9-budget/entry");
    assert.equal(secondCall.status, 200, secondCall.text);
    const escalated = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(escalated.status, 200, escalated.text);
    assert.equal(escalated.json.attempted, 1, "escalation warning->exceeded has a new alert_key");
    assert.equal(escalated.json.delivered, 1);
    const escPayload = JSON.parse(target.requests.at(-1).raw);
    assert.equal(escPayload.event, "budget");
    assert.equal(escPayload.level, "exceeded");
    assert.equal(escPayload.alert_key, "budget:workload:wx-v9-budget:exceeded");
    // A third dispatch right away is suppressed.
    const quiet = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(quiet.json.attempted, 0);
    assert.ok(quiet.json.skipped >= 1);

    // Managed-infra degradation: healthy does not alert; unhealthy does.
    const mg = await call(h.base, "POST", "/api/fleet/v1/managed-infra", {
      id: "wx-v9-managed", kind: "runner-fleet", display_name: "Runner v9", owner: "platform/runner",
      endpoints: { health: `${mup.base}/health` },
    });
    assert.equal(mg.status, 201, mg.text);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/managed-infra/wx-v9-managed/probe", {})).json.status, "healthy");
    const healthyDispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(healthyDispatch.json.attempted, 0, "healthy managed object must not alert");

    mup.setState("unhealthy");
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/managed-infra/wx-v9-managed/probe", {})).json.status, "unhealthy");
    const unhealthyDispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(unhealthyDispatch.status, 200, unhealthyDispatch.text);
    assert.equal(unhealthyDispatch.json.attempted, 2, "both hooks subscribe to managed_infra");
    assert.equal(unhealthyDispatch.json.delivered, 2);
    const lastTwo = target.requests.slice(-2);
    assert.ok(lastTwo.every((r) => r.headers["x-wanxing-event"] === "managed_infra"));
    const infraPayloads = lastTwo.map((r) => JSON.parse(r.raw));
    assert.ok(infraPayloads.every((p) => p.alert_key === "managed_infra:wx-v9-managed:unhealthy"));
    assert.ok(infraPayloads.every((p) => p.level === "warning" && p.alert.scope === "managed_infra" && p.alert.owner === "platform/runner" && p.alert.status_reason === "simulated outage"));
    // Signature checks for both hooks.
    for (const req of lastTwo) {
      const p = JSON.parse(req.raw);
      const secret = req.headers["x-wanxing-signature"] === signAlertPayload(hookA.secret, req.raw) ? hookA.secret : hookB.secret;
      assert.equal(req.headers["x-wanxing-signature"], signAlertPayload(secret, req.raw));
    }
    const bDeliveries = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hookB.id}`);
    assert.equal(bDeliveries.json.deliveries.length, 1);
    assert.equal(bDeliveries.json.deliveries[0].event, "managed_infra");
    assert.equal(bDeliveries.json.deliveries[0].alert_key, "managed_infra:wx-v9-managed:unhealthy");

    // Status change unhealthy -> unreachable has a new key and goes out at once.
    mup.setState("unreachable");
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/managed-infra/wx-v9-managed/probe", {})).json.status, "unreachable");
    const unreachableDispatch = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(unreachableDispatch.json.attempted, 2);
    assert.equal(unreachableDispatch.json.delivered, 2);
    assert.ok(JSON.parse(target.requests.at(-1).raw).alert_key === "managed_infra:wx-v9-managed:unreachable");

    // Test send bypasses cooldown/filter and is recorded every time.
    const beforeTest = target.requests.length;
    const test1 = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hookB.id}/test`, {});
    assert.equal(test1.status, 200, test1.text);
    assert.equal(test1.json.delivery.status, "delivered");
    assert.equal(test1.json.delivery.event, "test");
    assert.equal(test1.json.delivery.level, "info");
    assert.equal(test1.json.delivery.alert_key, `test:${hookB.id}`);
    assert.equal(test1.json.delivery.payload.event, "test");
    const test2 = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hookB.id}/test`, {});
    assert.equal(test2.status, 200, test2.text);
    assert.equal(target.requests.length, beforeTest + 2);
    const testReq = target.requests.at(-1);
    assert.equal(testReq.headers["x-wanxing-event"], "test");
    assert.equal(testReq.headers["x-wanxing-signature"], signAlertPayload(hookB.secret, testReq.raw));
    const testMissing = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/wxwh_missing/test", {});
    assert.equal(testMissing.status, 404);
    assert.equal(testMissing.json.error.code, "ALERT_WEBHOOK_NOT_FOUND");

    // Removing the webhook stops deliveries but keeps the delivery log.
    const removed = await call(h.base, "DELETE", `/api/fleet/v1/alert-webhooks/${hookB.id}`);
    assert.equal(removed.status, 200, removed.text);
    assert.equal(removed.json.removed, true);
    const removedAgain = await call(h.base, "DELETE", `/api/fleet/v1/alert-webhooks/${hookB.id}`);
    assert.equal(removedAgain.status, 404);
    const remaining = await call(h.base, "GET", "/api/fleet/v1/alert-webhooks");
    assert.deepEqual(remaining.json.webhooks.map((w) => w.id), [hookA.id]);
    const keptLog = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hookB.id}`);
    assert.ok(keptLog.json.deliveries.length >= 3, "delivery log survives webhook removal");
    const probeAfterRemove = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hookB.id}/test`, {});
    assert.equal(probeAfterRemove.status, 404);
  } finally {
    await h.close();
    await target.close();
    await mup.close();
    await up.close();
  }
});