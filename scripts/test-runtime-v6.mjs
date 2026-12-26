#!/usr/bin/env node
// ── runtime plane v6 tests: deploy-serve, listing review, playground, retire ─
//
//   node --test scripts/test-runtime-v6.mjs
//
// Covers the four remaining blueprint draft stories end-to-end against a real
// observer app (SQLite fixture) and a deterministic upstream:
//   - us-wx-deploy-serve / us-wx-listing-review: a declared workload is not in
//     the catalog until listing submission + operator approval; rejection is
//     visible to the provider; approved fields match the submission; the
//     catalog carries pricing/calling method/auth and the entry is guarded.
//   - us-wx-playground-before-buy: catalog playground returns the real
//     upstream response, never bills or consumes tenant quota, and refuses
//     missing listing/playground/credentials by name (never fakes success).
//   - us-wx-retire-service: retirement removes the catalog row, callers get a
//     structured 410 with migration advice, active subscribers are listed as
//     notified, and historical usage/settlements stay readable.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v6-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v6-token";

function makeClock(start = 1_800_600_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; return t; } };
}

async function harness({ clock = makeClock() } = {}) {
  const obs = createObserver({
    dataRoot: path.join(tmp, `d-${Math.random().toString(36).slice(2)}`),
    ingestToken: TOKEN,
    now: clock.now,
    leaseSweepIntervalMs: 25,
    workloadHealthIntervalMs: 3_600_000,
    managedInfraIntervalMs: 3_600_000,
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

async function upstream(clock) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
      const u = new URL(req.url, "http://local");
      hits.push({
        method: req.method,
        url: req.url,
        body,
        headers: { ...req.headers },
      });
      if (u.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: true }));
      }
      if (u.pathname.includes("fail")) {
        res.writeHead(500, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: false, path: u.pathname }));
      }
      const advance = Number(u.searchParams.get("clock") || 0);
      if (advance > 0) clock.advance(advance);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        method: req.method,
        path: u.pathname,
        echo: body,
        saw_playground: req.headers["x-wanxing-playground"] || null,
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

const LISTING = {
  description: "可试调的回声服务：返回真实请求与方法",
  category: "mcp-tool",
  calling_method: "POST /api/fleet/v1/workloads/wx-v6-sell/entry（Bearer 调用方凭据）",
  playground_enabled: true,
  playground_path: "/echo",
  playground_method: "POST",
};

async function publish(h, base, id, { listing = LISTING, extra = {} } = {}) {
  const declared = await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, base, {
    unit_price_usd: 0.002, sla_target: 0.99, ...extra,
  }));
  assert.equal(declared.status, 201);
  const submitted = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/listing/submit`, listing);
  assert.equal(submitted.status, 200, submitted.text);
  const approved = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/listing/approve`, {});
  assert.equal(approved.status, 200, approved.text);
  return approved.json.workload;
}

test("runtime plane v6: listing review gates the catalog; rejected is invisible + reason visible; approved fields match and entry needs auth", async () => {
  const clock = makeClock();
  const up = await upstream(clock);
  const h = await harness({ clock });
  try {
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v6-sell", up.base, {
      unit_price_usd: 0.002, sla_target: 0.99,
    }))).status, 201);

    // Declared but unlisted: workload view shows the listing state; catalog hides it.
    const before = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v6-sell");
    assert.equal(before.status, 200);
    assert.equal(before.json.listing.status, "unlisted");
    assert.equal(before.json.listing.listed, false);
    assert.equal(before.json.listing.pricing.unit_price_usd, 0.002);
    assert.equal(before.json.listing.pricing.currency, "USD");
    assert.equal(before.json.listing.pricing.basis, "calls");
    assert.equal(before.json.retirement.migration_advice, null);

    const emptyCatalog = await call(h.base, "GET", "/api/fleet/v1/catalog/workloads");
    assert.equal(emptyCatalog.status, 200);
    assert.equal(emptyCatalog.json.contract, "wanxing-runtime.v1");
    assert.deepEqual(emptyCatalog.json.workloads, []);
    const hidden = await call(h.base, "GET", "/api/fleet/v1/catalog/workloads/wx-v6-sell");
    assert.equal(hidden.status, 404);
    assert.equal(hidden.json.error.code, "CATALOG_WORKLOAD_NOT_FOUND");

    // Invalid declarations are rejected with per-field details.
    const bad = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-sell/listing/submit", {});
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.code, "INVALID_LISTING_REQUEST");
    assert.ok(bad.json.error.details.some((d) => d.includes("description")));
    assert.ok(bad.json.error.details.some((d) => d.includes("category")));
    assert.ok(bad.json.error.details.some((d) => d.includes("calling_method")));
    const badField = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-sell/listing/submit", {
      ...LISTING, extra: true,
    });
    assert.equal(badField.status, 400);
    assert.ok(badField.json.error.details.includes('unsupported field "extra"'));

    // Submit → pending: still not in the public catalog.
    const submitted = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-sell/listing/submit", LISTING);
    assert.equal(submitted.status, 200);
    assert.equal(submitted.json.listing.status, "pending");
    assert.equal(submitted.json.listing.description, LISTING.description);
    assert.equal(submitted.json.listing.category, LISTING.category);
    assert.equal(submitted.json.listing.calling_method, LISTING.calling_method);
    assert.equal(submitted.json.listing.playground.enabled, true);
    assert.equal(submitted.json.listing.playground.path, "/echo");
    assert.equal(submitted.json.listing.playground.method, "POST");
    assert.ok(submitted.json.listing.submitted_at > 0);
    assert.deepEqual((await call(h.base, "GET", "/api/fleet/v1/catalog/workloads")).json.workloads, []);

    // Pending queue is visible to operators.
    const queue = await call(h.base, "GET", "/api/fleet/v1/listings?status=pending");
    assert.equal(queue.status, 200);
    assert.equal(queue.json.listings.length, 1);
    assert.equal(queue.json.listings[0].workload_id, "wx-v6-sell");
    assert.equal(queue.json.listings[0].listing.status, "pending");
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/listings?status=bogus")).status, 400);

    // Reject requires a reason; rejection reason is visible on the provider view.
    const noReason = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-sell/listing/reject", {});
    assert.equal(noReason.status, 400);
    assert.equal(noReason.json.error.code, "INVALID_LISTING_REVIEW");
    const rejected = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-sell/listing/reject", {
      reason: "缺少调用示例与 SLA 说明",
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.json.listing.status, "rejected");
    assert.equal(rejected.json.listing.rejection_reason, "缺少调用示例与 SLA 说明");
    const providerView = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v6-sell");
    assert.equal(providerView.json.listing.status, "rejected");
    assert.equal(providerView.json.listing.rejection_reason, "缺少调用示例与 SLA 说明");
    assert.equal(providerView.json.listing.reviewed_by, "service");
    assert.deepEqual((await call(h.base, "GET", "/api/fleet/v1/catalog/workloads")).json.workloads, []);

    // Resubmit + approve → appears in the catalog with the submitted fields.
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-sell/listing/submit", LISTING)).status, 200);
    const approved = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-sell/listing/approve", {});
    assert.equal(approved.status, 200);
    assert.equal(approved.json.changed, true);
    assert.equal(approved.json.listing.status, "approved");
    assert.equal(approved.json.listing.listed, true);
    assert.equal(approved.json.listing.rejection_reason, null);
    const approvedAgain = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-sell/listing/approve", {});
    assert.equal(approvedAgain.status, 200);
    assert.equal(approvedAgain.json.changed, false);

    const catalog = await call(h.base, "GET", "/api/fleet/v1/catalog/workloads");
    assert.equal(catalog.status, 200);
    assert.equal(catalog.json.workloads.length, 1);
    const item = catalog.json.workloads[0];
    assert.equal(item.id, "wx-v6-sell");
    assert.equal(item.display_name, "Demo wx-v6-sell");
    assert.equal(item.description, LISTING.description);
    assert.equal(item.category, LISTING.category);
    assert.equal(item.calling_method, LISTING.calling_method);
    assert.equal(item.active_version, "v1");
    assert.deepEqual(item.pricing, { currency: "USD", unit_price_usd: 0.002, priced: true, basis: "calls" });
    assert.deepEqual(item.playground, { enabled: true, path: "/echo", method: "POST" });
    assert.equal(item.entry.stable_path, "/api/fleet/v1/workloads/wx-v6-sell/entry");
    assert.deepEqual(item.entry.auth, { required: true, scheme: "Bearer", credential: "workload-key" });
    assert.equal(item.sla_window.calls, 0);
    assert.equal(item.sla_window.availability, null);
    assert.equal(item.sla_window.latency_ms.p50_ms, null);
    assert.equal(item.listing.status, "approved");
    assert.ok(item.listing.reviewed_at > 0);

    const detail = await call(h.base, "GET", "/api/fleet/v1/catalog/workloads/wx-v6-sell");
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.json.workload, item);

    // Deploy-serve: the service is callable through the stable entry only with
    // credentials; anonymous calls are rejected and traced.
    const anon = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v6-sell/entry/echo", undefined, { token: null });
    assert.equal(anon.status, 401);
    assert.equal(anon.json.error.code, "AUTH_REQUIRED");
    const keyIssued = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-sell/keys", { label: "consumer-a" });
    assert.equal(keyIssued.status, 201);
    const viaKey = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-sell/entry/echo", { hello: "v6" }, {
      token: keyIssued.json.key, headers: { "x-wanxing-holder": "spoofed" },
    });
    assert.equal(viaKey.status, 200);
    assert.equal(viaKey.json.echo.hello, "v6");

    const afterCall = await call(h.base, "GET", "/api/fleet/v1/catalog/workloads");
    assert.equal(afterCall.json.workloads[0].sla_window.calls, 1);
    assert.equal(afterCall.json.workloads[0].sla_window.availability, 1);
    assert.equal(afterCall.json.workloads[0].sla_window.latency_ms.samples, 1);
  } finally {
    await h.close();
    await up.close();
  }
});

test("runtime plane v6: catalog playground returns the real response, bills zero, and names what is missing", async () => {
  const clock = makeClock();
  const up = await upstream(clock);
  const h = await harness({ clock });
  try {
    // A pending (not approved) workload cannot be trialed: explicit missing listing.
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-pg-pending", up.base, {
      unit_price_usd: 0.005,
    }))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-pg-pending/listing/submit", LISTING)).status, 200);
    const pendingPlay = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-pg-pending/playground", {});
    assert.equal(pendingPlay.status, 409);
    assert.equal(pendingPlay.json.error.code, "PLAYGROUND_NOT_OPEN");
    assert.deepEqual(pendingPlay.json.error.missing, ["listing"]);
    assert.ok(pendingPlay.json.error.message.includes("尚未通过上架审核"));
    assert.equal(up.hits.length, 0, "refused playground must not call the upstream");

    // Approved + playground enabled: real upstream body, zero billing/quota.
    await call(h.base, "POST", "/api/fleet/v1/workloads/wx-pg-pending/listing/approve", {});
    const beforeQuota = await call(h.base, "GET", "/api/fleet/v1/tenants/tenant-a/quota");
    const beforeBoard = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-pg-pending");
    const trial = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-pg-pending/playground", {
      payload: { hello: "world", n: 7 },
    });
    assert.equal(trial.status, 200, trial.text);
    assert.equal(trial.json.contract, "wanxing-runtime.v1");
    assert.equal(trial.json.trial, true);
    assert.equal(trial.json.workload_id, "wx-pg-pending");
    assert.deepEqual(trial.json.request, { method: "POST", path: "/echo" });
    assert.equal(trial.json.upstream_status, 200);
    assert.equal(trial.json.ok, true);
    assert.equal(trial.json.body.ok, true);
    assert.equal(trial.json.body.method, "POST");
    assert.equal(trial.json.body.path, "/echo");
    assert.deepEqual(trial.json.body.echo, { hello: "world", n: 7 });
    assert.equal(trial.json.body.saw_playground, "1");
    assert.equal(trial.json.billing.charged, false);
    assert.equal(trial.json.billing.amount_usd, 0);
    assert.equal(trial.json.billing.quota_deducted, false);
    assert.ok(trial.json.billing.note.includes("试调不扣额度"));
    assert.equal(trial.json.billing.unit_price_usd, 0.005);
    assert.equal(up.hits.length, 1);
    assert.equal(up.hits[0].headers["x-wanxing-playground"], "1");
    assert.equal(up.hits[0].headers["x-wanxing-workload"], "wx-pg-pending");

    // Playground is NOT a paid invocation: usage/SLA/quota/settlements untouched.
    const afterBoard = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-pg-pending");
    assert.equal(afterBoard.json.usage.calls_total, 0);
    assert.equal(afterBoard.json.usage.calls_ok, 0);
    assert.equal(afterBoard.json.sla_window.calls, 0);
    assert.equal(afterBoard.json.sla_window.availability, null);
    const afterQuota = await call(h.base, "GET", "/api/fleet/v1/tenants/tenant-a/quota");
    assert.equal(afterQuota.status, 200);
    assert.equal(afterQuota.json.max_calls_per_minute, 240);
    assert.equal(afterBoard.json.quota.calls_last_minute, 0);
    assert.equal(afterBoard.json.quota.active_leases, 0);
    const noSettlement = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-pg-pending/settlements", {});
    assert.equal(noSettlement.status, 400);
    assert.equal(noSettlement.json.error.code, "NO_BILLABLE_CALLS");
    const events = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-pg-pending/events");
    assert.ok(events.json.events.some((e) => e.action === "playground_called"));
    assert.ok(events.json.events.some((e) => e.action === "playground_refused"));

    // GET override path works and returns the real upstream response.
    const getTrial = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-pg-pending/playground", {
      method: "GET", path: "/health",
    });
    assert.equal(getTrial.status, 200);
    assert.equal(getTrial.json.ok, true);
    assert.deepEqual(getTrial.json.body, { ok: true });

    // Upstream failure is returned as a real failure, not a fake success.
    const failedTrial = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-pg-pending/playground", {
      method: "GET", path: "/fail",
    });
    assert.equal(failedTrial.status, 200);
    assert.equal(failedTrial.json.ok, false);
    assert.equal(failedTrial.json.upstream_status, 500);
    assert.equal(failedTrial.json.body.ok, false);

    // Bad requests are rejected explicitly.
    for (const body of [
      { method: "DELETE" },
      { path: "http://evil.test/x" },
      { path: "//evil.test/x" },
      { method: "GET", payload: { nope: true } },
      { method: "GET", unexpected: 1 },
    ]) {
      const bad = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-pg-pending/playground", body);
      assert.equal(bad.status, 400, JSON.stringify(body));
      assert.equal(bad.json.error.code, "INVALID_PLAYGROUND_REQUEST");
    }
    const unknown = await call(h.base, "POST", "/api/fleet/v1/workloads/no-such-workload/playground", {});
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.error.code, "WORKLOAD_NOT_FOUND");

    // Missing credential: declaration has the credential, then it disappears at
    // runtime — playground names the missing credential and returns no fake body.
    process.env.WX_V6_PLAYGROUND_CRED = "present-at-declare";
    try {
      const credListing = { ...LISTING, playground_path: "/echo", playground_method: "POST" };
      assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-pg-cred", up.base, {
        unit_price_usd: 0.001,
        requirements: {
          health_url: "/health", timeout_ms: 5000, concurrency: 4, replicas: 1,
          credentials: ["WX_V6_PLAYGROUND_CRED"],
        },
      }))).status, 201);
      assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-pg-cred/listing/submit", credListing)).status, 200);
      assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-pg-cred/listing/approve", {})).status, 200);
      delete process.env.WX_V6_PLAYGROUND_CRED;
      const hitsBefore = up.hits.length;
      const missingCred = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-pg-cred/playground", {});
      assert.equal(missingCred.status, 409);
      assert.equal(missingCred.json.error.code, "PLAYGROUND_CREDENTIAL_MISSING");
      assert.deepEqual(missingCred.json.error.missing, ["credentials:WX_V6_PLAYGROUND_CRED"]);
      assert.deepEqual(missingCred.json.error.credential_names, ["WX_V6_PLAYGROUND_CRED"]);
      assert.ok(missingCred.json.error.message.includes("WX_V6_PLAYGROUND_CRED"));
      assert.equal(up.hits.length, hitsBefore, "missing credential must not reach upstream");
    } finally {
      delete process.env.WX_V6_PLAYGROUND_CRED;
    }

    // Playground not opened by provider: explicit "未开通" refusal.
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-pg-off", up.base, {
      unit_price_usd: 0.001,
    }))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-pg-off/listing/submit", {
      ...LISTING, playground_enabled: false,
    })).status, 200);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-pg-off/listing/approve", {})).status, 200);
    const offCatalog = await call(h.base, "GET", "/api/fleet/v1/catalog/workloads/wx-pg-off");
    assert.equal(offCatalog.json.workload.playground.enabled, false);
    const offTrial = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-pg-off/playground", {});
    assert.equal(offTrial.status, 409);
    assert.equal(offTrial.json.error.code, "PLAYGROUND_NOT_OPEN");
    assert.deepEqual(offTrial.json.error.missing, ["playground"]);
    assert.ok(offTrial.json.error.message.includes("未开启试调"));
  } finally {
    await h.close();
    await up.close();
  }
});

test("runtime plane v6: retirement removes the catalog row, returns 410 + migration advice, and keeps history readable", async () => {
  const clock = makeClock();
  const up = await upstream(clock);
  const h = await harness({ clock });
  try {
    await publish(h, up.base, "wx-v6-retire", {
      listing: { ...LISTING, calling_method: "ANY /api/fleet/v1/workloads/wx-v6-retire/entry" },
      extra: { unit_price_usd: 0.01, sla_target: 0.99 },
    });
    const key = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-retire/keys", { label: "team-legacy" });
    assert.equal(key.status, 201);
    const rawKey = key.json.key;

    // Two paid calls (platform + caller key) and a settlement before retirement.
    const c1 = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-retire/entry/echo", { n: 1 });
    assert.equal(c1.status, 200);
    const c2 = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v6-retire/entry/echo?clock=25", undefined, { token: rawKey });
    assert.equal(c2.status, 200);
    const stl = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-retire/settlements", { note: "pre-retire" });
    assert.equal(stl.status, 201);
    assert.equal(stl.json.settlement.calls_count, 2);
    assert.equal(stl.json.settlement.amount_usd, 0.02);
    assert.equal(stl.json.reconciliation.matches_amount, true);
    const settlementId = stl.json.settlement.id;

    assert.equal((await call(h.base, "GET", "/api/fleet/v1/catalog/workloads")).json.workloads.length, 1);

    // Invalid migration advice is rejected; retirement then records notice + subscribers.
    const badRetire = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-retire/retire", {
      reason: "sunset", migration_advice: "",
    });
    assert.equal(badRetire.status, 400);
    assert.equal(badRetire.json.error.code, "INVALID_RETIREMENT");
    const advice = "请迁移到 wx-v6-sell（同契约入口）；旧入口保留只读历史至 2027-01-31";
    const retired = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-retire/retire", {
      reason: "sunset", migration_advice: advice,
    });
    assert.equal(retired.status, 200);
    assert.equal(retired.json.status, "retired");
    assert.ok(retired.json.retirement.retired_at > 0);
    assert.equal(retired.json.retirement.reason, "sunset");
    assert.equal(retired.json.retirement.migration_advice, advice);
    assert.equal(retired.json.retirement.notice, advice);
    assert.equal(retired.json.retirement.subscribers_notified.length, 1);
    assert.equal(retired.json.retirement.subscribers_notified[0].label, "team-legacy");
    assert.equal(retired.json.retirement.subscribers_notified[0].key_prefix, key.json.key_prefix);

    // Catalog no longer lists the service; direct catalog lookup 404s.
    assert.deepEqual((await call(h.base, "GET", "/api/fleet/v1/catalog/workloads")).json.workloads, []);
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/catalog/workloads/wx-v6-retire")).status, 404);

    // Calls after retirement: structured 410 with 已下架 + migration advice, traced as rejected.
    const hitsBefore = up.hits.length;
    for (const token of [TOKEN, rawKey]) {
      const gone = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v6-retire/entry/echo", undefined, { token });
      assert.equal(gone.status, 410, gone.text);
      assert.equal(gone.json.error.code, "WORKLOAD_RETIRED");
      assert.equal(gone.json.error.migration_advice, advice);
      assert.deepEqual(gone.json.error.migration, {
        advice, reason: "sunset", retired_at: retired.json.retirement.retired_at,
      });
      assert.ok(gone.json.error.message.includes("服务已下架"));
      assert.ok(gone.json.error.message.includes(advice));
    }
    assert.equal(up.hits.length, hitsBefore, "retired entry must not reach upstream");
    const retireLease = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-v6-retire" });
    assert.equal(retireLease.status, 410);
    assert.equal(retireLease.json.error.code, "WORKLOAD_RETIRED");
    assert.equal(retireLease.json.error.migration_advice, advice);

    // Re-retiring with a new notice updates the notice (idempotent otherwise).
    const idem = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-retire/retire", {});
    assert.equal(idem.status, 200);
    assert.equal(idem.json.changed, undefined);
    assert.equal(idem.json.workload?.status ?? idem.json.status, "retired");
    const newerAdvice = "请迁移到 wx-v6-sell；旧入口只读历史保留至 2027-02-28";
    const updated = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v6-retire/retire", {
      migration_advice: newerAdvice,
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.retirement.migration_advice, newerAdvice);
    assert.ok(updated.json.events.some((e) => e.action === "retire_notice_updated"));

    // Historical usage and settlements remain readable after retirement.
    const inv = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v6-retire/invocations?limit=50");
    assert.equal(inv.status, 200);
    const okCalls = inv.json.invocations.filter((i) => i.outcome === "ok");
    const rejected = inv.json.invocations.filter((i) => i.outcome === "rejected" && i.error_code === "WORKLOAD_RETIRED");
    assert.equal(okCalls.length, 2, "pre-retirement billable calls stay in history");
    assert.equal(rejected.length, 2, "post-retirement entry calls are traced rejections");
    assert.equal(inv.json.pricing.unit_price_usd, 0.01);
    assert.equal(inv.json.summary.ok, 2);

    const stlList = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v6-retire/settlements");
    assert.equal(stlList.status, 200);
    assert.equal(stlList.json.settlements.length, 1);
    assert.equal(stlList.json.settlements[0].id, settlementId);
    assert.equal(stlList.json.settlements[0].amount_usd, 0.02);
    const stlDetail = await call(h.base, "GET", `/api/fleet/v1/workloads/wx-v6-retire/settlements/${settlementId}`);
    assert.equal(stlDetail.status, 200);
    assert.equal(stlDetail.json.settlement.amount_usd, 0.02);
    assert.equal(stlDetail.json.reconciliation.matches_amount, true);
    assert.equal(stlDetail.json.invocations.length, 2);

    const sla = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v6-retire/sla?window_hours=24");
    assert.equal(sla.status, 200);
    assert.equal(sla.json.sla_window.calls, 2);
    assert.equal(sla.json.sla_window.availability, 1);
    const view = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v6-retire");
    assert.equal(view.json.status, "retired");
    assert.equal(view.json.usage.calls_total, 2);
    assert.equal(view.json.usage.calls_rejected, 2);
    assert.equal(view.json.cost.usd, 0.02);
    assert.equal(view.json.listing.listed, false);
  } finally {
    await h.close();
    await up.close();
  }
});