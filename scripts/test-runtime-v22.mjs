#!/usr/bin/env node
// ── runtime plane v22 tests: tenant overview + tenant audit CSV + settlement CSV ──
//
//   node --test scripts/test-runtime-v22.mjs
//
// Covers v22 against real observer apps (SQLite fixtures) and local HTTP fakes:
//   - tenant overview: quota/budget/workload+health counts/active leases/
//     trailing-window call summary, window boundary, unknown/invalid tenant,
//     validation, capability gate, contract surface.
//   - tenant audit export: filters/time validation, fixed 6 columns, BOM,
//     RFC4180 quoting, formula guard, count headers, limit clamp, gate.
//   - settlement export: immutable snapshot cost + live dispute status, fixed
//     19 columns, BOM, timestamps, count headers, limit clamp, 404s, gate.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v22-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v22-token";
const START = Date.UTC(2027, 11, 20, 9, 0, 0);

function makeClock(start = START) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; return t; } };
}

async function harness({ clock = makeClock(), disabledCapabilities = "" } = {}) {
  const obs = createObserver({
    dataRoot: path.join(tmp, `d-${Math.random().toString(36).slice(2)}`),
    ingestToken: TOKEN,
    now: clock.now,
    disabledCapabilities,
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

async function rawFetch(base, p, opts = {}) {
  const headers = { ...(opts.token === null ? {} : { authorization: `Bearer ${opts.token ?? TOKEN}` }), ...(opts.headers ?? {}) };
  const res = await fetch(`${base}${p}`, { headers });
  const buf = Buffer.from(await res.arrayBuffer());
  return { res, buf, text: buf.toString("utf8") };
}

function decl(id, entryUrl, extra = {}) {
  return {
    id,
    kind: "agent-service",
    display_name: `Demo ${id}`,
    owner: "platform",
    tenant: "tenant-v22-a",
    entry_url: entryUrl,
    requirements: { health_url: "/health", timeout_ms: 5000, concurrency: 8, replicas: 1 },
    ...extra,
  };
}

async function upstreamServer() {
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url.includes("/fail")) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, path: req.url }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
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

function errCode(res) {
  return res.json?.error?.code ?? res.json?.code ?? null;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 1; }
        else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else if (ch === "\n") {
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell.length > 0 || row.length > 0) { row.push(cell); rows.push(row); }
  return rows;
}

const round4 = (n) => Math.round(n * 10000) / 10000;

// ── 1. tenant overview ────────────────────────────────────────────────────────

test("runtime plane v22: tenant overview aggregates quota, budget, workload/health counts, leases and windowed calls", async () => {
  const clock = makeClock();
  const up = await upstreamServer();
  const h = await harness({ clock });
  try {
    const a = "tenant-v22-a";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v22-a", up.base, { tenant: a, unit_price_usd: 0.002 }))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v22-unprobed", up.base, { tenant: a }))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v22-paused", up.base, { tenant: a }))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v22-retired", up.base, { tenant: a }))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v22-b", up.base, { tenant: "tenant-v22-b" }))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v22-a/probe", {})).status, 200);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v22-paused/probe", {})).status, 200);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v22-paused/pause", {})).status, 200);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v22-retired/retire", {})).status, 200);

    assert.equal((await call(h.base, "PUT", `/api/fleet/v1/tenants/${a}/quota`, { max_concurrent_leases: 12, max_calls_per_minute: 300 })).status, 200);
    assert.equal((await call(h.base, "PUT", `/api/fleet/v1/tenants/${a}/budget`, { limit_usd: 5, period: "monthly", alert_percent: 75 })).status, 200);

    const ah = { "x-wanxing-tenant": a, "x-wanxing-holder": "runner-a" };
    // t0: one ok call (will fall out of the 1h window later)
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v22-a/entry/ok", undefined, { headers: ah })).status, 200);
    const other = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v22-b/entry/ok", undefined, { headers: { "x-wanxing-tenant": "tenant-v22-b" } });
    assert.equal(other.status, 200);
    clock.advance(2 * 3600 * 1000);
    // t2: one ok, one failed (upstream 500), one rejected (invalid key with tenant header)
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v22-a/entry/ok", undefined, { headers: ah })).status, 200);
    const failed = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v22-a/entry/fail", undefined, { headers: ah });
    assert.ok([500, 502].includes(failed.status), failed.text);
    const rejected = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v22-a/entry/ok", undefined, { token: "wxk_invalid", headers: { "x-wanxing-tenant": a } });
    assert.equal(rejected.status, 401);
    const lease = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-v22-a", tenant: a, holder: "runner-a", ttl_ms: 60000 });
    assert.equal(lease.status, 201, lease.text);

    const NOW = clock.now();
    const ov = await call(h.base, "GET", `/api/fleet/v1/tenants/${a}/overview`);
    assert.equal(ov.status, 200, ov.text);
    assert.equal(ov.json.contract, "wanxing-runtime.v1");
    assert.equal(ov.json.generated_at, NOW);
    assert.equal(ov.json.tenant, a);
    assert.equal(ov.json.known, true);
    assert.equal(ov.json.window_hours, 24);
    assert.equal(ov.json.window.since, NOW - 24 * 3600 * 1000);
    assert.equal(ov.json.window.until, NOW);
    assert.equal(ov.json.quota.source, "configured");
    assert.equal(ov.json.quota.max_concurrent_leases, 12);
    assert.equal(ov.json.quota.max_calls_per_minute, 300);
    assert.equal(ov.json.budget.configured, true);
    assert.equal(ov.json.budget.limit_usd, 5);
    assert.equal(ov.json.budget.period, "monthly");
    assert.equal(ov.json.budget.alert.percent_used, 0.12);
    assert.equal(ov.json.budget.calls_in_period, 3);
    assert.equal(ov.json.budget.spent_usd, 0.006);
    assert.deepEqual(ov.json.workloads, { total: 4, online: 2, paused: 1, retired: 1 });
    assert.deepEqual(ov.json.health, { healthy: 2, unhealthy: 0, unreachable: 0, unknown: 0, no_data: 1 });
    assert.deepEqual(ov.json.leases, { active: 1 });
    assert.deepEqual(ov.json.calls, { total: 4, accepted: 3, ok: 2, failed: 1, pending: 0, rejected: 1, availability: round4(2 / 3) });

    const oneHour = await call(h.base, "GET", `/api/fleet/v1/tenants/${a}/overview?window_hours=1`);
    assert.equal(oneHour.status, 200, oneHour.text);
    assert.equal(oneHour.json.window_hours, 1);
    assert.equal(oneHour.json.window.since, NOW - 3600 * 1000);
    assert.deepEqual(oneHour.json.calls, { total: 3, accepted: 2, ok: 1, failed: 1, pending: 0, rejected: 1, availability: 0.5 });
    const maxWindow = await call(h.base, "GET", `/api/fleet/v1/tenants/${a}/overview?window_hours=720`);
    assert.equal(maxWindow.status, 200, maxWindow.text);
    assert.equal(maxWindow.json.window_hours, 720);
    assert.equal(maxWindow.json.window.since, NOW - 720 * 3600 * 1000);

    const unknown = await call(h.base, "GET", "/api/fleet/v1/tenants/tenant-v22-unknown/overview");
    assert.equal(unknown.status, 200, unknown.text);
    assert.equal(unknown.json.known, false);
    assert.deepEqual(unknown.json.workloads, { total: 0, online: 0, paused: 0, retired: 0 });
    assert.deepEqual(unknown.json.health, { healthy: 0, unhealthy: 0, unreachable: 0, unknown: 0, no_data: 0 });
    assert.deepEqual(unknown.json.leases, { active: 0 });
    assert.deepEqual(unknown.json.calls, { total: 0, accepted: 0, ok: 0, failed: 0, pending: 0, rejected: 0, availability: null });
    assert.equal(unknown.json.quota.source, "default");
    assert.equal(unknown.json.budget.configured, false);

    for (const q of ["window_hours=0", "window_hours=721", "window_hours=abc", "window_hours=1.5", "window_hours=-1"]) {
      const bad = await call(h.base, "GET", `/api/fleet/v1/tenants/${a}/overview?${q}`);
      assert.equal(bad.status, 400, `${q}: ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_QUERY");
    }
    for (const badTenant of ["bad%20tenant", "-bad", "bad~t"]) {
      const bad = await call(h.base, "GET", `/api/fleet/v1/tenants/${badTenant}/overview`);
      assert.equal(bad.status, 400, `${badTenant}: ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_QUERY");
    }
    assert.equal((await call(h.base, "GET", `/api/fleet/v1/tenants/${a}/overview`, undefined, { token: null })).status, 401);

    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.equal(contract.status, 200, contract.text);
    const co = contract.json.tenant_overview;
    assert.equal(co.endpoint, "GET /api/fleet/v1/tenants/:tenant/overview");
    assert.equal(co.console_endpoint, "GET /api/wanxing/v1/console/tenants/:tenant/overview");
    assert.equal(co.window_hours_default, 24);
    assert.equal(co.window_hours_min, 1);
    assert.equal(co.window_hours_max, 720);
    assert.ok(co.fields.includes("calls"));
    assert.ok(co.health_statuses.includes("no_data"));
  } finally {
    await h.close();
    await up.close();
  }

  const off = await harness({ disabledCapabilities: "workloads" });
  try {
    const res = await call(off.base, "GET", "/api/fleet/v1/tenants/tenant-v22-a/overview");
    assert.equal(res.status, 501);
    assert.equal(errCode(res), "CAPABILITY_NOT_AVAILABLE");
  } finally {
    await off.close();
  }
});

// ── 2. tenant audit CSV export ────────────────────────────────────────────────

test("runtime plane v22: tenant audit export reuses filters, writes 6-column BOM CSV with formula guard and count headers", async () => {
  const clock = makeClock();
  const h = await harness({ clock });
  try {
    const a = "tenant-v22-a";
    const formulaActor = `=SUM(1,2),"ops"`;
    let r = await call(h.base, "PUT", `/api/fleet/v1/tenants/${a}/quota`, { max_concurrent_leases: 10, max_calls_per_minute: 120 }, { headers: { "x-wanxing-actor": formulaActor } });
    assert.equal(r.status, 200, r.text);
    clock.advance(1000);
    r = await call(h.base, "PUT", `/api/fleet/v1/tenants/${a}/budget`, { limit_usd: 2, period: "daily", alert_percent: 70 }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(r.status, 200, r.text);
    clock.advance(1000);
    r = await call(h.base, "DELETE", `/api/fleet/v1/tenants/${a}/quota`, undefined, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(r.status, 200, r.text);
    clock.advance(1000);
    r = await call(h.base, "PUT", "/api/fleet/v1/tenants/tenant-v22-b/budget", { limit_usd: 3, period: "monthly" }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(r.status, 200, r.text);

    const all = await rawFetch(h.base, "/api/fleet/v1/tenant-audit/export");
    assert.equal(all.res.status, 200);
    assert.match(all.res.headers.get("content-type") || "", /^text\/csv;\s*charset=utf-8/i);
    assert.match(all.res.headers.get("content-disposition") || "", /^attachment; filename="wanxing-tenant-audit-\d+\.csv"$/);
    assert.equal(all.res.headers.get("x-wanxing-tenant-audit-total"), "4");
    assert.equal(all.res.headers.get("x-wanxing-tenant-audit-shown"), "4");
    assert.equal(all.res.headers.get("x-wanxing-tenant-audit-limit"), "1000");
    assert.deepEqual([...all.buf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const rows = parseCsv(all.text.replace(/^\ufeff/, ""));
    assert.equal(rows.length, 5);
    assert.deepEqual(rows[0], ["id", "at", "tenant", "action", "actor", "reason"]);
    assert.equal(rows[1][2], "tenant-v22-b");
    assert.equal(rows[1][3], "tenant_budget_set");
    assert.match(rows[1][1], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const quotaSetRow = rows.find((row) => row[3] === "quota_set");
    assert.ok(quotaSetRow, "quota_set row present");
    assert.equal(quotaSetRow[4], `'=SUM(1,2),"ops"`, "formula actor prefixed with apostrophe and quoted/RFC4180 decoded");
    assert.ok(all.text.includes(`"'=SUM(1,2),""ops"""`), "raw formula+comma+quote cell is RFC4180 quoted");

    const byTenant = await rawFetch(h.base, `/api/fleet/v1/tenant-audit/export?tenant=${a}`);
    assert.equal(byTenant.res.status, 200);
    assert.equal(byTenant.res.headers.get("x-wanxing-tenant-audit-total"), "3");
    assert.equal(byTenant.res.headers.get("x-wanxing-tenant-audit-shown"), "3");
    const byTenantRows = parseCsv(byTenant.text.replace(/^\ufeff/, ""));
    assert.equal(byTenantRows.length, 4);
    assert.ok(byTenantRows.slice(1).every((row) => row[2] === a));

    const byAction = await rawFetch(h.base, "/api/fleet/v1/tenant-audit/export?action=quota_reset");
    assert.equal(byAction.res.status, 200);
    assert.equal(byAction.res.headers.get("x-wanxing-tenant-audit-total"), "1");
    const actionRows = parseCsv(byAction.text.replace(/^\ufeff/, ""));
    assert.equal(actionRows[1][3], "quota_reset");

    const since = START + 1000;
    const until = START + 2000;
    const windowed = await rawFetch(h.base, `/api/fleet/v1/tenant-audit/export?since=${since}&until=${encodeURIComponent(new Date(until).toISOString())}`);
    assert.equal(windowed.res.status, 200);
    assert.equal(windowed.res.headers.get("x-wanxing-tenant-audit-total"), "2");
    assert.equal(windowed.res.headers.get("x-wanxing-tenant-audit-shown"), "2");

    const limited = await rawFetch(h.base, "/api/fleet/v1/tenant-audit/export?limit=2");
    assert.equal(limited.res.status, 200);
    assert.equal(limited.res.headers.get("x-wanxing-tenant-audit-total"), "4");
    assert.equal(limited.res.headers.get("x-wanxing-tenant-audit-shown"), "2");
    assert.equal(limited.res.headers.get("x-wanxing-tenant-audit-limit"), "2");
    assert.equal(parseCsv(limited.text.replace(/^\ufeff/, "")).length, 3);

    const clamped = await rawFetch(h.base, "/api/fleet/v1/tenant-audit/export?limit=9999");
    assert.equal(clamped.res.status, 200);
    assert.equal(clamped.res.headers.get("x-wanxing-tenant-audit-limit"), "5000");
    const fallback = await rawFetch(h.base, "/api/fleet/v1/tenant-audit/export?limit=abc");
    assert.equal(fallback.res.status, 200);
    assert.equal(fallback.res.headers.get("x-wanxing-tenant-audit-limit"), "1000");

    for (const q of ["since=nope", "until=2027-13-99", `since=${START + 5000}&until=${START}`]) {
      const bad = await call(h.base, "GET", `/api/fleet/v1/tenant-audit/export?${q}`);
      assert.equal(bad.status, 400, `${q}: ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_QUERY");
    }
    const noAuth = await fetch(`${h.base}/api/fleet/v1/tenant-audit/export`);
    assert.equal(noAuth.status, 401);

    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    const ce = contract.json.tenant_audit_export;
    assert.equal(ce.endpoint, "GET /api/fleet/v1/tenant-audit/export");
    assert.equal(ce.console_endpoint, "GET /api/wanxing/v1/console/tenant-audit/export");
    assert.equal(ce.limit_default, 1000);
    assert.equal(ce.limit_max, 5000);
    assert.deepEqual(ce.columns, ["id", "at", "tenant", "action", "actor", "reason"]);
  } finally {
    await h.close();
  }

  const off = await harness({ disabledCapabilities: "workloads" });
  try {
    const res = await call(off.base, "GET", "/api/fleet/v1/tenant-audit/export");
    assert.equal(res.status, 501);
    assert.equal(errCode(res), "CAPABILITY_NOT_AVAILABLE");
  } finally {
    await off.close();
  }
});

// ── 3. settlement detail CSV export ───────────────────────────────────────────

test("runtime plane v22: settlement export writes 19-column BOM CSV with snapshot cost, live dispute status, count headers and 404s", async () => {
  const clock = makeClock();
  const up = await upstreamServer();
  const h = await harness({ clock });
  try {
    const id = "wx-v22-settle";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, up.base, { unit_price_usd: 0.002 }))).status, 201);
    const ah = { "x-wanxing-tenant": "tenant-v22-a", "x-wanxing-holder": "runner-s" };
    assert.equal((await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry/ok`, undefined, { headers: ah })).status, 200);
    clock.advance(1000);
    assert.equal((await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry/ok`, undefined, { headers: ah })).status, 200);
    clock.advance(1000);
    const fail = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry/fail`, undefined, { headers: ah });
    assert.ok([500, 502].includes(fail.status), fail.text);
    clock.advance(1000);

    const created = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/settlements`, { note: "v22 snapshot" });
    assert.equal(created.status, 201, created.text);
    const stl = created.json.settlement;
    assert.equal(stl.calls_count, 3);
    assert.equal(stl.amount_usd, 0.006);
    const invs = created.json.invocations;
    assert.equal(invs.length, 3);
    const target = invs[1];
    const disputed = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/invocations/${target.id}/dispute`, { reason: "check" }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(disputed.status, 200, disputed.text);

    const all = await rawFetch(h.base, `/api/fleet/v1/workloads/${id}/settlements/${stl.id}/export`);
    assert.equal(all.res.status, 200);
    assert.match(all.res.headers.get("content-type") || "", /^text\/csv;\s*charset=utf-8/i);
    assert.match(all.res.headers.get("content-disposition") || "", new RegExp(`^attachment; filename="wanxing-settlement-${stl.id}-\\d+\\.csv"$`));
    assert.equal(all.res.headers.get("x-wanxing-settlement-items-total"), "3");
    assert.equal(all.res.headers.get("x-wanxing-settlement-items-shown"), "3");
    assert.equal(all.res.headers.get("x-wanxing-settlement-items-limit"), "1000");
    assert.deepEqual([...all.buf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const rows = parseCsv(all.text.replace(/^\ufeff/, ""));
    assert.equal(rows.length, 4);
    assert.deepEqual(rows[0], [
      "settlement_id", "invocation_id", "workload_id", "tenant", "started_at", "ended_at",
      "outcome", "http_status", "error_code", "caller", "caller_kind", "key_id", "version",
      "holder", "method", "path", "duration_ms", "cost_usd", "dispute_status",
    ]);
    const byId = Object.fromEntries(rows.slice(1).map((r) => [r[1], r]));
    assert.deepEqual(Object.keys(byId).sort(), invs.map((i) => i.id).sort());
    for (const row of rows.slice(1)) {
      assert.equal(row[0], stl.id);
      assert.equal(row[2], id);
      assert.equal(row[3], "tenant-v22-a");
      assert.equal(row[17], "0.002");
      assert.match(row[4], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.match(row[5], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.equal(row[13], "runner-s");
    }
    assert.equal(byId[target.id][18], "disputed");
    const others = rows.slice(1).filter((r) => r[1] !== target.id);
    assert.equal(others.length, 2);
    assert.ok(others.every((r) => r[18] === "none"));
    const failedRow = rows.slice(1).find((r) => r[1] !== target.id && r[6] === "failed");
    assert.ok(failedRow, "failed invocation row present");
    assert.equal(failedRow[17], "0.002");
    assert.equal(failedRow[8], "http_500");

    const limited = await rawFetch(h.base, `/api/fleet/v1/workloads/${id}/settlements/${stl.id}/export?limit=2`);
    assert.equal(limited.res.status, 200);
    assert.equal(limited.res.headers.get("x-wanxing-settlement-items-total"), "3");
    assert.equal(limited.res.headers.get("x-wanxing-settlement-items-shown"), "2");
    assert.equal(limited.res.headers.get("x-wanxing-settlement-items-limit"), "2");
    assert.equal(parseCsv(limited.text.replace(/^\ufeff/, "")).length, 3);

    const clamped = await rawFetch(h.base, `/api/fleet/v1/workloads/${id}/settlements/${stl.id}/export?limit=9999`);
    assert.equal(clamped.res.status, 200);
    assert.equal(clamped.res.headers.get("x-wanxing-settlement-items-limit"), "5000");
    const fallback = await rawFetch(h.base, `/api/fleet/v1/workloads/${id}/settlements/${stl.id}/export?limit=abc`);
    assert.equal(fallback.res.status, 200);
    assert.equal(fallback.res.headers.get("x-wanxing-settlement-items-limit"), "1000");

    const badWl = await call(h.base, "GET", `/api/fleet/v1/workloads/wx-nope/settlements/${stl.id}/export`);
    assert.equal(badWl.status, 404);
    assert.equal(errCode(badWl), "WORKLOAD_NOT_FOUND");
    const badStl = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/settlements/stl_nope/export`);
    assert.equal(badStl.status, 404);
    assert.equal(errCode(badStl), "SETTLEMENT_NOT_FOUND");
    assert.equal((await fetch(`${h.base}/api/fleet/v1/workloads/${id}/settlements/${stl.id}/export`)).status, 401);

    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    const se = contract.json.settlement_export;
    assert.equal(se.endpoint, "GET /api/fleet/v1/workloads/:id/settlements/:settlementId/export");
    assert.equal(se.console_endpoint, "GET /api/wanxing/v1/console/workloads/:id/settlements/:settlementId/export");
    assert.equal(se.limit_default, 1000);
    assert.equal(se.limit_max, 5000);
    assert.equal(se.columns.length, 19);
  } finally {
    await h.close();
    await up.close();
  }

  const off = await harness({ disabledCapabilities: "workloads" });
  try {
    const res = await call(off.base, "GET", "/api/fleet/v1/workloads/wx-v22-settle/settlements/stl_x/export");
    assert.equal(res.status, 501);
    assert.equal(errCode(res), "CAPABILITY_NOT_AVAILABLE");
  } finally {
    await off.close();
  }
});