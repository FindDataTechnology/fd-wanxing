#!/usr/bin/env node
// ── runtime plane v17 tests: SLA target adjust + lease admin reclaim + audit CSV export ──
//
//   node --test scripts/test-runtime-v17.mjs
//
// Covers v17 against a real observer app (SQLite fixture) and local HTTP fakes:
//   - SLA target online adjust: validation/audit/no-op/retired behavior,
//     immediate effect on alertSignals + sla_breach alert dispatch + /sla
//     readout, clearing to null, contract surface.
//   - lease administrator reclaim: active lease -> reclaimed, quota immediately
//     freed, lease_reclaimed workload audit, non-active 409, unknown 404,
//     status filter + summary counts including reclaimed/total, contract.
//   - audit CSV export: auth/query validation, UTF-8 BOM + RFC 4180 quoting +
//     formula-injection guard, filters/limit clamp/count headers, contract.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v17-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v17-token";
const START = Date.UTC(2027, 7, 20, 9, 0, 0);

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

// ── 1. SLA target online adjustment ──────────────────────────────────────────

test("runtime plane v17: SLA target online adjust validates, audits, updates alertSignals/sla_breach/readout immediately, clears, and rejects retired", async () => {
  const clock = makeClock();
  const up = await upstreamServer("sla");
  const hookTarget = await alertTarget();
  const h = await harness({ clock });
  try {
    const id = "wx-v17-sla";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, up.base, { sla_target: 0.99 }))).status, 201);
    assert.equal((await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry/ok`)).status, 200);
    assert.equal((await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry/fail`)).status, 500);

    // unauthenticated / unknown / invalid bodies
    assert.equal((await fetch(`${h.base}/api/fleet/v1/workloads/${id}/sla-target`, { method: "POST" })).status, 401);
    const unknown = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-nope/sla-target", { sla_target: 0.5 });
    assert.equal(unknown.status, 404);
    assert.equal(errCode(unknown), "WORKLOAD_NOT_FOUND");
    for (const body of [
      {}, [], { sla_target: 0 }, { sla_target: -0.1 }, { sla_target: 1.01 },
      { sla_target: "0.9" }, { sla_target: true }, { sla_target: 0.5, bogus: 1 },
      { sla_target: 0.5, reason: "line1\nline2" }, { sla_target: 0.5, reason: "x".repeat(501) },
    ]) {
      const bad = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/sla-target`, body);
      assert.equal(bad.status, 400, `${JSON.stringify(body)} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_SLA_TARGET");
    }

    // unchanged -> changed=false, no audit
    const beforeNoop = await call(h.base, "GET", `/api/fleet/v1/audit?workload_id=${id}&action=sla_target_updated`);
    const noop = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/sla-target`, { sla_target: 0.99, reason: "same" });
    assert.equal(noop.status, 200, noop.text);
    assert.equal(noop.json.changed, false);
    assert.equal(noop.json.sla_target, 0.99);
    const afterNoop = await call(h.base, "GET", `/api/fleet/v1/audit?workload_id=${id}&action=sla_target_updated`);
    assert.equal(afterNoop.json.total, beforeNoop.json.total, "unchanged SLA target must not write audit");

    // 0.99 target with 1 ok / 1 failed call -> sla_breach delivers
    const hook1 = (await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "sla-1", url: hookTarget.url, events: ["sla_breach"], cooldown_secs: 10,
    })).json;
    const d1 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(d1.status, 200, d1.text);
    assert.ok(d1.json.delivered >= 1);
    assert.equal(hookTarget.requests.length, 1);
    const del1 = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hook1.id}`);
    assert.deepEqual(del1.json.deliveries.map((d) => d.event), ["sla_breach"]);

    // adjust to 0.6 (availability 0.5 still below target) -> audit + immediate signal/readout
    const adj = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/sla-target`,
      { sla_target: 0.6, reason: "raise commitment" }, { headers: { "x-wanxing-actor": "ops@example.com" } });
    assert.equal(adj.status, 200, adj.text);
    assert.equal(adj.json.changed, true);
    assert.equal(adj.json.sla_target, 0.6);
    assert.equal(adj.json.workload.sla_target, 0.6);
    const events = await call(h.base, "GET", `/api/fleet/v1/audit?workload_id=${id}&action=sla_target_updated`);
    assert.equal(events.json.total, 1);
    assert.equal(events.json.events[0].action, "sla_target_updated");
    assert.equal(events.json.events[0].actor, "ops@example.com");
    assert.match(events.json.events[0].reason, /0\.99/);
    assert.match(events.json.events[0].reason, /0\.6/);
    assert.match(events.json.events[0].reason, /raise commitment/);
    const sig1 = h.obs.workloadPlane.alertSignals().workloads.find((w) => w.id === id);
    assert.equal(sig1.sla_target, 0.6);
    assert.equal(sig1.sla_window.target, 0.6);
    const sla1 = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/sla?window_hours=24`);
    assert.equal(sla1.json.sla_window.target, 0.6);

    // fresh webhook (no cooldown) still sees sla_breach at 0.6
    const hook2 = (await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "sla-2", url: hookTarget.url, events: ["sla_breach"], cooldown_secs: 10,
    })).json;
    const d2 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(d2.status, 200, d2.text);
    assert.ok(d2.json.delivered >= 1);

    // lower to 0.4 -> availability 0.5 meets target, fresh webhook sees no sla_breach
    const lower = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/sla-target`, { sla_target: 0.4 });
    assert.equal(lower.status, 200, lower.text);
    assert.equal(lower.json.changed, true);
    const hook3 = (await call(h.base, "POST", "/api/fleet/v1/alert-webhooks", {
      label: "sla-3", url: hookTarget.url, events: ["sla_breach"], cooldown_secs: 10,
    })).json;
    const hitsBefore = hookTarget.requests.length;
    const d3 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(d3.status, 200, d3.text);
    assert.equal(d3.json.evaluated, 0, "no fresh alerts when availability meets lowered target");
    assert.equal(hookTarget.requests.length, hitsBefore);
    const del3 = await call(h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${hook3.id}`);
    assert.equal(del3.json.deliveries.length, 0);
    assert.ok(hook1.id && hook2.id && hook3.id);

    // clear -> null, unchanged null -> changed=false
    const cleared = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/sla-target`, { sla_target: null, reason: "no promise" });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(cleared.json.changed, true);
    assert.equal(cleared.json.sla_target, null);
    assert.equal(cleared.json.workload.sla_target, null);
    const sig2 = h.obs.workloadPlane.alertSignals().workloads.find((w) => w.id === id);
    assert.equal(sig2.sla_target, null);
    assert.equal(sig2.sla_window.target, null);
    const clearNoop = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/sla-target`, { sla_target: null });
    assert.equal(clearNoop.status, 200);
    assert.equal(clearNoop.json.changed, false);

    // retired workload cannot change SLA target
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/retire`, { reason: "done" })).status, 200);
    const retired = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/sla-target`, { sla_target: 0.9 });
    assert.equal(retired.status, 409, retired.text);
    assert.equal(errCode(retired), "WORKLOAD_RETIRED");

    // contract
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.equal(contract.json.workload_sla_target.endpoint, "POST /api/fleet/v1/workloads/:id/sla-target");
    assert.equal(contract.json.workload_sla_target.console_endpoint, "POST /api/wanxing/v1/console/workloads/:id/sla-target");
    assert.ok(contract.json.error_codes.includes("INVALID_SLA_TARGET"));
  } finally {
    await h.close();
    await up.close();
    await hookTarget.close();
  }
});

// ── 2. lease administrator reclaim ───────────────────────────────────────────

test("runtime plane v17: reclaim active lease frees quota immediately, audits lease_reclaimed, enforces non-active/unknown errors and summary/total counts", async () => {
  const clock = makeClock();
  const up = await upstreamServer("lease");
  const h = await harness({ clock });
  try {
    const id = "wx-v17-lease";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, up.base))).status, 201);
    assert.equal((await call(h.base, "PUT", `/api/fleet/v1/workloads/${id}/limits`, { max_concurrent_leases: 1, max_calls_per_minute: null })).status, 200);

    // auth + invalid/unknown
    assert.equal((await fetch(`${h.base}/api/fleet/v1/leases/ls_nope/reclaim`, { method: "POST" })).status, 401);
    for (const body of [{ reason: 5 }, { reason: "x".repeat(201) }, { reason: "a\nb" }, { bogus: 1 }, []]) {
      const bad = await call(h.base, "POST", "/api/fleet/v1/leases/ls_nope/reclaim", body);
      assert.equal(bad.status, 400, `${JSON.stringify(body)} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_LEASE_RECLAIM");
    }
    const unknown = await call(h.base, "POST", "/api/fleet/v1/leases/ls_nope/reclaim", {});
    assert.equal(unknown.status, 404);
    assert.equal(errCode(unknown), "LEASE_NOT_FOUND");

    // acquire lease1 (fills workload limit 1); second lease rejected by workload quota
    const l1r = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: id, tenant: "tenant-a", holder: "h1", ttl_ms: 60000 });
    assert.equal(l1r.status, 201, l1r.text);
    const l1 = l1r.json;
    const quotaHit = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: id, tenant: "tenant-a", holder: "h2", ttl_ms: 60000 });
    assert.equal(quotaHit.status, 429);
    assert.equal(errCode(quotaHit), "WORKLOAD_QUOTA_EXCEEDED");

    // reclaim active lease with actor+reason
    const rec = await call(h.base, "POST", `/api/fleet/v1/leases/${l1.lease_id}/reclaim`, { reason: "stuck holder" }, { headers: { "x-wanxing-actor": "ops@example.com" } });
    assert.equal(rec.status, 200, rec.text);
    assert.equal(rec.json.lease.lease_id, l1.lease_id);
    assert.equal(rec.json.lease.status, "reclaimed");
    assert.equal(typeof rec.json.lease.reclaimed_at, "number");
    assert.equal(typeof rec.json.lease.released_at, "number");
    assert.ok(rec.json.workload.events.some((e) => e.action === "lease_reclaimed"));
    const audit = await call(h.base, "GET", `/api/fleet/v1/audit?workload_id=${id}&action=lease_reclaimed`);
    assert.equal(audit.json.total, 1);
    assert.equal(audit.json.events[0].actor, "ops@example.com");
    assert.match(audit.json.events[0].reason, new RegExp(l1.lease_id));
    assert.match(audit.json.events[0].reason, /h1/);
    assert.match(audit.json.events[0].reason, /stuck holder/);

    // reclaim again -> 409; status filter reclaimed + counts
    const recAgain = await call(h.base, "POST", `/api/fleet/v1/leases/${l1.lease_id}/reclaim`, {});
    assert.equal(recAgain.status, 409);
    assert.equal(errCode(recAgain), "LEASE_NOT_ACTIVE");
    assert.equal(recAgain.json.error.lease.status, "reclaimed");
    const reclaimedList = await call(h.base, "GET", "/api/fleet/v1/leases?status=reclaimed");
    assert.equal(reclaimedList.status, 200);
    assert.equal(reclaimedList.json.leases.length, 1);
    assert.equal(reclaimedList.json.leases[0].lease_id, l1.lease_id);
    assert.equal(reclaimedList.json.summary.reclaimed, 1);
    assert.equal(reclaimedList.json.summary.active, 0);
    assert.equal(reclaimedList.json.summary.total, 1);

    // quota was freed immediately: new lease succeeds
    const l2r = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: id, tenant: "tenant-a", holder: "h2", ttl_ms: 60000 });
    assert.equal(l2r.status, 201, l2r.text);
    const l2 = l2r.json;
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/leases/${l2.lease_id}/release`, {})).status, 200);
    const relRec = await call(h.base, "POST", `/api/fleet/v1/leases/${l2.lease_id}/reclaim`, {});
    assert.equal(relRec.status, 409);
    assert.equal(errCode(relRec), "LEASE_NOT_ACTIVE");
    assert.equal(relRec.json.error.lease.status, "released");

    // expired lease cannot be reclaimed (sweep runs first)
    const l3r = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: id, tenant: "tenant-a", holder: "h3", ttl_ms: 1000 });
    assert.equal(l3r.status, 201, l3r.text);
    clock.advance(5000);
    const expRec = await call(h.base, "POST", `/api/fleet/v1/leases/${l3r.json.lease_id}/reclaim`, {});
    assert.equal(expRec.status, 409);
    assert.equal(errCode(expRec), "LEASE_NOT_ACTIVE");
    assert.equal(expRec.json.error.lease.status, "expired");

    const all = await call(h.base, "GET", "/api/fleet/v1/leases?status=all");
    assert.equal(all.json.summary.active, 0);
    assert.equal(all.json.summary.released, 1);
    assert.equal(all.json.summary.expired, 1);
    assert.equal(all.json.summary.reclaimed, 1);
    assert.equal(all.json.summary.total, 3);
    assert.equal(all.json.summary.leaked_active, 0);
    assert.ok(all.json.contract);

    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.equal(contract.json.lease_control.reclaim_endpoint, "POST /api/fleet/v1/leases/:id/reclaim");
    assert.ok(contract.json.lease_control.statuses.includes("reclaimed"));
    assert.ok(contract.json.status.lease.includes("reclaimed"));
    assert.ok(contract.json.error_codes.includes("LEASE_NOT_FOUND"));
    assert.ok(contract.json.error_codes.includes("INVALID_LEASE_RECLAIM"));
  } finally {
    await h.close();
    await up.close();
  }
});

// ── 3. audit CSV export ──────────────────────────────────────────────────────

test("runtime plane v17: audit CSV export validates query, emits BOM/RFC4180 quoting, guards formula injection, honors filters/limit cap and count headers", async () => {
  const clock = makeClock();
  const up = await upstreamServer("audit");
  const h = await harness({ clock });
  try {
    const id = "wx-v17-audit";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, up.base), { headers: { "x-wanxing-actor": "=cmd|'!A0" } })).status, 201);
    const adj = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/sla-target`,
      { sla_target: 0.9, reason: 'quarter "target", reviewed' }, { headers: { "x-wanxing-actor": "ops@example.com" } });
    assert.equal(adj.status, 200, adj.text);

    // auth + invalid filters
    assert.equal((await fetch(`${h.base}/api/fleet/v1/audit/export`)).status, 401);
    for (const qs of ["since=nope", "until=nope", `since=${START + 1000}&until=${START}`]) {
      const bad = await call(h.base, "GET", `/api/fleet/v1/audit/export?${qs}`);
      assert.equal(bad.status, 400, `${qs} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_QUERY");
    }

    // full export (read raw bytes: Response.text() strips the UTF-8 BOM)
    const rawExp = await fetch(`${h.base}/api/fleet/v1/audit/export?workload_id=${id}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const rawBuf = Buffer.from(await rawExp.arrayBuffer());
    assert.deepEqual([...rawBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf], "starts with UTF-8 BOM");
    const exp = { status: rawExp.status, headers: rawExp.headers, text: rawBuf.subarray(3).toString("utf8") };
    assert.equal(exp.status, 200, exp.text);
    assert.match(exp.headers.get("content-type") || "", /^text\/csv;\s*charset=utf-8/i);
    assert.match(exp.headers.get("content-disposition") || "", /^attachment; filename="wanxing-audit-\d+\.csv"$/);
    assert.ok(Number(exp.headers.get("x-wanxing-audit-total")) >= 2);
    assert.equal(Number(exp.headers.get("x-wanxing-audit-shown")), Number(exp.headers.get("x-wanxing-audit-total")));
    assert.equal(exp.headers.get("x-wanxing-audit-limit"), "1000");
    const lines = exp.text.split("\r\n").filter(Boolean);
    assert.equal(lines[0], "id,at,workload_id,action,actor,reason");
    assert.ok(exp.text.includes('"set sla_target=0.9 (was none) — quarter ""target"", reviewed"'), "reason quoted with doubled quotes");
    assert.ok(lines.every((l) => l.split(",")[2] === id || l.startsWith("id,at,")), "all rows belong to the filtered workload");
    assert.ok(lines.length === Number(exp.headers.get("x-wanxing-audit-total")) + 1);

    // formula guard exact: actor cell starts with apostrophe
    const declareRow = lines.find((l) => l.includes("workload_declared") || l.includes("declare") || l.includes("declared"));
    assert.ok(declareRow, "declaration row present");
    assert.ok(declareRow.includes("'=cmd|'!A0"), `actor prefixed with apostrophe: ${declareRow}`);

    // action filter + limit 1
    const one = await call(h.base, "GET", `/api/fleet/v1/audit/export?workload_id=${id}&action=sla_target_updated&limit=1`);
    assert.equal(one.status, 200, one.text);
    assert.equal(one.headers.get("x-wanxing-audit-limit"), "1");
    assert.equal(one.headers.get("x-wanxing-audit-shown"), "1");
    assert.equal(Number(one.headers.get("x-wanxing-audit-total")), 1);
    const oneLines = one.text.split("\r\n").filter(Boolean);
    assert.equal(oneLines.length, 2);
    assert.ok(oneLines[1].includes("sla_target_updated"));

    // limit clamp 5000
    const clamped = await call(h.base, "GET", "/api/fleet/v1/audit/export?limit=9999");
    assert.equal(clamped.status, 200);
    assert.equal(clamped.headers.get("x-wanxing-audit-limit"), "5000");

    // until before all events -> header-only CSV, zero counts
    const zero = await call(h.base, "GET", `/api/fleet/v1/audit/export?until=${START - 1}`);
    assert.equal(zero.status, 200);
    assert.equal(zero.headers.get("x-wanxing-audit-total"), "0");
    assert.equal(zero.headers.get("x-wanxing-audit-shown"), "0");
    assert.equal(zero.text, "id,at,workload_id,action,actor,reason\r\n");

    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.equal(contract.json.audit_export.endpoint, "GET /api/fleet/v1/audit/export");
    assert.equal(contract.json.audit_export.limit_max, 5000);
  } finally {
    await h.close();
    await up.close();
  }
});