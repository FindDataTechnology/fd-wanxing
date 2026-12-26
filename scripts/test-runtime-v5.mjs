#!/usr/bin/env node
// ── runtime plane v5 tests: SLA readout + settlements + billing disputes ─────
//
//   node --test scripts/test-runtime-v5.mjs
//
// Covers us-wx-sla-readout and us-wx-billing-dispute end-to-end against a real
// observer app (SQLite fixture) with a deterministic clock-driven upstream:
//   - SLA window: success rate + P50/P95/max + explicit window; zero calls =>
//     availability/latency null (暂无数据), never fabricated 100%/0ms
//   - settlement snapshot: line items = original invocations, sum == amount
//   - dispute on one invocation: record kept, settlement frozen, payable drops,
//     idempotent, rejected invocations not disputable

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v5-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v5-token";

function makeClock(start = 1_800_500_000_000) {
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

// Upstream advances the shared clock by ?clock=<ms> before answering so
// duration_ms is deterministic without wall-clock sleeps.
async function upstream(clock) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      hits.push({ method: req.method, url: req.url });
      const u = new URL(req.url, "http://local");
      if (u.pathname.startsWith("/health")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: true }));
      }
      const advance = Number(u.searchParams.get("clock") || 0);
      if (advance > 0) clock.advance(advance);
      if (u.pathname.includes("fail")) {
        res.writeHead(500, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: false }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: u.pathname }));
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

test("runtime plane v5: SLA readout is honest with no calls, windows down to 1h, and includes P50/P95/max", async () => {
  const clock = makeClock();
  const up = await upstream(clock);
  const h = await harness({ clock });
  try {
    // Unpriced? No, priced + target; no calls yet.
    const declared = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-sla", up.base, {
      unit_price_usd: 0.0025, sla_target: 0.99,
    }));
    assert.equal(declared.status, 201);
    // Declare also synthesizes v1.
    const now0 = clock.now();

    const empty = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-sla/sla?window_hours=2");
    assert.equal(empty.status, 200);
    assert.equal(empty.json.contract, "wanxing-runtime.v1");
    assert.equal(empty.json.workload_id, "wx-sla");
    const sw0 = empty.json.sla_window;
    assert.equal(sw0.window_hours, 2);
    assert.equal(sw0.window_start, now0 - 2 * 3600_000);
    assert.equal(sw0.window_end, now0);
    assert.equal(sw0.calls, 0);
    assert.equal(sw0.ok, 0);
    assert.equal(sw0.failed, 0);
    assert.equal(sw0.availability, null, "no calls must yield null, not 100%");
    assert.deepEqual(sw0.latency_ms, { samples: 0, p50_ms: null, p95_ms: null, max_ms: null });
    assert.equal(sw0.target, 0.99);

    // Board's 24h workload view carries the same honest shape.
    const board = await call(h.base, "GET", "/api/fleet/v1/board");
    assert.equal(board.status, 200);
    const w0 = board.json.workloads.workloads.find((w) => w.id === "wx-sla");
    assert.equal(w0.sla_window.window_hours, 24);
    assert.equal(w0.sla_window.calls, 0);
    assert.equal(w0.sla_window.availability, null);
    assert.equal(w0.sla_window.latency_ms.p95_ms, null);

    // Bad query parameters are rejected explicitly.
    for (const q of ["0", "169", "abc", "1.5"]) {
      const bad = await call(h.base, "GET", `/api/fleet/v1/workloads/wx-sla/sla?window_hours=${q}`);
      assert.equal(bad.status, 400, `window_hours=${q}`);
      assert.equal(bad.json.error.code, "INVALID_QUERY");
    }
    const missing = await call(h.base, "GET", "/api/fleet/v1/workloads/nope/sla");
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error.code, "WORKLOAD_NOT_FOUND");

    // Four billable calls: ok 50ms, ok 150ms, failed 300ms, ok 400ms.
    const c1 = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-sla/entry/echo?clock=50", { n: 1 });
    assert.equal(c1.status, 200);
    const c2 = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-sla/entry/echo?clock=150", { n: 2 });
    assert.equal(c2.status, 200);
    const c3 = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-sla/entry/fail?clock=300", { n: 3 });
    assert.equal(c3.status, 500);
    const c4 = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-sla/entry/echo?clock=400", { n: 4 });
    assert.equal(c4.status, 200);

    // A rejected call (unknown version) enters the trace but never SLA counts.
    const rej = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-sla/entry/echo", { n: 5 }, {
      headers: { "x-wanxing-version": "v9" },
    });
    assert.equal(rej.status, 404);
    assert.equal(rej.json.error.code, "VERSION_NOT_FOUND");

    const now1 = clock.now();
    const sla = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-sla/sla?window_hours=1");
    assert.equal(sla.status, 200);
    const sw = sla.json.sla_window;
    assert.equal(sw.window_hours, 1);
    assert.equal(sw.window_end, now1);
    assert.equal(sw.window_start, now1 - 3600_000);
    assert.equal(sw.calls, 4);
    assert.equal(sw.ok, 3);
    assert.equal(sw.failed, 1);
    assert.equal(sw.availability, 0.75);
    assert.deepEqual(sw.latency_ms, { samples: 4, p50_ms: 150, p95_ms: 400, max_ms: 400 });

    const boardAfter = await call(h.base, "GET", "/api/fleet/v1/board");
    const wAfter = boardAfter.json.workloads.workloads.find((w) => w.id === "wx-sla");
    assert.equal(wAfter.sla_window.calls, 4);
    assert.equal(wAfter.sla_window.availability, 0.75);
    assert.equal(wAfter.sla_window.latency_ms.p50_ms, 150);
    assert.equal(wAfter.sla_window.latency_ms.p95_ms, 400);
    assert.equal(wAfter.sla_window.latency_ms.max_ms, 400);

    // Explicit window really moves: after 2h the 1h window has no data again,
    // while a 3h window still sees all four calls.
    clock.advance(2 * 3600_000);
    const recent = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-sla/sla?window_hours=1");
    assert.equal(recent.status, 200);
    assert.equal(recent.json.sla_window.calls, 0);
    assert.equal(recent.json.sla_window.availability, null);
    assert.deepEqual(recent.json.sla_window.latency_ms, { samples: 0, p50_ms: null, p95_ms: null, max_ms: null });
    const wider = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-sla/sla?window_hours=3");
    assert.equal(wider.status, 200);
    assert.equal(wider.json.sla_window.calls, 4);
    assert.equal(wider.json.sla_window.availability, 0.75);
  } finally {
    await h.close();
    await up.close();
  }
});

test("runtime plane v5: settlement snapshots original invocations (sum equals amount) and a dispute freezes without deleting", async () => {
  const clock = makeClock(1_800_600_000_000);
  const up = await upstream(clock);
  const h = await harness({ clock });
  try {
    await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-bill", up.base, {
      unit_price_usd: 0.0025, sla_target: 0.99,
    }));
    await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-free", up.base));

    // Empty period: no billable calls yet -> 400 NO_BILLABLE_CALLS (not an empty $0 settlement).
    const empty = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-bill/settlements", {});
    assert.equal(empty.status, 400);
    assert.equal(empty.json.error.code, "NO_BILLABLE_CALLS");

    // Three calls; one is rejected (version) and one failed (500) so we cover both ok/failed + excluded rejected.
    const a = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-bill/entry/echo?clock=10", { n: 1 });
    assert.equal(a.status, 200);
    const b = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-bill/entry/fail?clock=20", { n: 2 });
    assert.equal(b.status, 500);
    const c = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-bill/entry/echo?clock=30", { n: 3 });
    assert.equal(c.status, 200);
    const rj = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-bill/entry/echo", { n: 4 }, {
      headers: { "x-wanxing-version": "v9" },
    });
    assert.equal(rj.status, 404);

    // Unpriced workload rejects settlement creation.
    const unpriced = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-free/settlements", {});
    assert.equal(unpriced.status, 409);
    assert.equal(unpriced.json.error.code, "WORKLOAD_NOT_PRICED");

    // Validation errors.
    const badField = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-bill/settlements", { foo: 1 });
    assert.equal(badField.status, 400);
    assert.equal(badField.json.error.code, "INVALID_SETTLEMENT");
    const badDate = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-bill/settlements", { since: "not-a-date" });
    assert.equal(badDate.status, 400);
    assert.equal(badDate.json.error.code, "INVALID_SETTLEMENT");
    const reversed = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-bill/settlements", { since: 2000, until: 1000 });
    assert.equal(reversed.status, 400);
    assert.equal(reversed.json.error.code, "INVALID_QUERY");
    const missingList = await call(h.base, "GET", "/api/fleet/v1/workloads/nope/settlements");
    assert.equal(missingList.status, 404);
    assert.equal(missingList.json.error.code, "WORKLOAD_NOT_FOUND");
    const missingOne = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-bill/settlements/stl_nope");
    assert.equal(missingOne.status, 404);
    assert.equal(missingOne.json.error.code, "SETTLEMENT_NOT_FOUND");

    // Create settlement for the last 24h (default period).
    const created = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-bill/settlements", { note: "first statement" });
    assert.equal(created.status, 201);
    const body = created.json;
    assert.match(body.settlement.id, /^stl_/);
    assert.equal(body.settlement.workload_id, "wx-bill");
    assert.equal(body.settlement.tenant, "tenant-a");
    assert.equal(body.settlement.calls_count, 3);
    assert.equal(body.settlement.amount_usd, 0.0075);
    assert.equal(body.settlement.disputed_count, 0);
    assert.equal(body.settlement.disputed_usd, 0);
    assert.equal(body.settlement.payable_usd, 0.0075);
    assert.equal(body.settlement.status, "settled");
    assert.equal(body.settlement.frozen, false);
    assert.equal(body.settlement.note, "first statement");
    const stlId = body.settlement.id;

    // Line items are the original invocations, each with cost_usd; sum == amount.
    assert.equal(body.invocations.length, 3);
    const ids = new Set(body.invocations.map((i) => i.id));
    assert.equal(ids.size, 3);
    for (const inv of body.invocations) {
      assert.match(inv.id, /^inv_/);
      assert.equal(inv.cost_usd, 0.0025);
      assert.equal(inv.dispute.status, "none");
      assert.ok(["ok", "failed"].includes(inv.outcome));
      assert.ok(inv.started_at > 0);
    }
    assert.deepEqual(body.reconciliation, {
      item_count: 3, calls_count: 3, items_total_usd: 0.0075, amount_usd: 0.0075, matches_amount: true,
    });

    // List + detail round-trip.
    const listed = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-bill/settlements?limit=10");
    assert.equal(listed.status, 200);
    assert.equal(listed.json.workload_id, "wx-bill");
    assert.equal(listed.json.settlements.length, 1);
    assert.equal(listed.json.settlements[0].id, stlId);
    assert.equal(listed.json.settlements[0].status, "settled");
    const detail = await call(h.base, "GET", `/api/fleet/v1/workloads/wx-bill/settlements/${stlId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.settlement.id, stlId);
    assert.equal(detail.json.reconciliation.matches_amount, true);
    assert.equal(detail.json.invocations.length, 3);

    const okInv = body.invocations.find((i) => i.outcome === "ok");
    const failedInv = body.invocations.find((i) => i.outcome === "failed");
    assert.ok(okInv && failedInv);

    // Dispute one invocation.
    const disputed = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-bill/invocations/${okInv.id}/dispute`, {
      reason: "upstream response mismatch",
    });
    assert.equal(disputed.status, 200);
    assert.equal(disputed.json.workload_id, "wx-bill");
    assert.equal(disputed.json.invocation.id, okInv.id);
    assert.equal(disputed.json.invocation.dispute.status, "disputed");
    assert.equal(disputed.json.invocation.dispute.reason, "upstream response mismatch");
    assert.ok(disputed.json.invocation.dispute.marked_at > 0);
    assert.ok(disputed.json.invocation.dispute.marked_by);
    assert.equal(disputed.json.affected_settlements.length, 1);
    const frozen = disputed.json.affected_settlements[0];
    assert.equal(frozen.id, stlId);
    assert.equal(frozen.status, "frozen");
    assert.equal(frozen.frozen, true);
    assert.equal(frozen.amount_usd, 0.0075, "frozen settlement keeps original amount, not deleted");
    assert.equal(frozen.disputed_count, 1);
    assert.equal(frozen.disputed_usd, 0.0025);
    assert.equal(frozen.payable_usd, 0.005);

    // Idempotent dispute: same record, still one disputed item, original timestamp kept.
    const again = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-bill/invocations/${okInv.id}/dispute`, {
      reason: "duplicate click",
    });
    assert.equal(again.status, 200);
    assert.equal(again.json.invocation.dispute.reason, "upstream response mismatch");
    assert.equal(again.json.invocation.dispute.marked_at, disputed.json.invocation.dispute.marked_at);
    assert.equal(again.json.affected_settlements[0].disputed_count, 1);
    assert.equal(again.json.affected_settlements[0].payable_usd, 0.005);

    // Re-read detail: still 3 original invocations, sum still equals amount, one dispute visible.
    const detail2 = await call(h.base, "GET", `/api/fleet/v1/workloads/wx-bill/settlements/${stlId}`);
    assert.equal(detail2.status, 200);
    assert.equal(detail2.json.settlement.status, "frozen");
    assert.equal(detail2.json.settlement.frozen, true);
    assert.equal(detail2.json.settlement.amount_usd, 0.0075);
    assert.equal(detail2.json.settlement.disputed_count, 1);
    assert.equal(detail2.json.settlement.disputed_usd, 0.0025);
    assert.equal(detail2.json.settlement.payable_usd, 0.005);
    assert.equal(detail2.json.invocations.length, 3);
    assert.equal(detail2.json.reconciliation.items_total_usd, 0.0075);
    assert.equal(detail2.json.reconciliation.matches_amount, true);
    assert.equal(detail2.json.invocations.find((i) => i.id === okInv.id).dispute.status, "disputed");
    assert.equal(detail2.json.invocations.find((i) => i.id === failedInv.id).dispute.status, "none");

    // Trace still shows the disputed invocation (record never deleted) with dispute fields.
    const trace = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-bill/invocations?limit=50");
    assert.equal(trace.status, 200);
    assert.equal(trace.json.invocations.length, 4, "3 billable + 1 rejected, none deleted");
    const traced = trace.json.invocations.find((i) => i.id === okInv.id);
    assert.equal(traced.dispute.status, "disputed");
    assert.equal(traced.dispute.reason, "upstream response mismatch");
    const tracedRejected = trace.json.invocations.find((i) => i.outcome === "rejected");
    assert.ok(tracedRejected);

    // Dispute guard rails: unknown invocation, rejected invocation, malformed body.
    const unknownInv = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-bill/invocations/inv_nope/dispute", {});
    assert.equal(unknownInv.status, 404);
    assert.equal(unknownInv.json.error.code, "INVOCATION_NOT_FOUND");
    const rejectedDispute = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-bill/invocations/${tracedRejected.id}/dispute`, {});
    assert.equal(rejectedDispute.status, 409);
    assert.equal(rejectedDispute.json.error.code, "INVOCATION_NOT_BILLABLE");
    const badBody = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-bill/invocations/${failedInv.id}/dispute`, []);
    assert.equal(badBody.status, 400);
    assert.equal(badBody.json.error.code, "INVALID_DISPUTE_REQUEST");
    const badDisputeField = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-bill/invocations/${failedInv.id}/dispute`, { extra: true });
    assert.equal(badDisputeField.status, 400);
    assert.equal(badDisputeField.json.error.code, "INVALID_DISPUTE_REQUEST");

    // Audit events recorded for both settlement creation and dispute.
    const events = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-bill/events");
    assert.equal(events.status, 200);
    const actions = (events.json.events ?? []).map((e) => e.action);
    assert.ok(actions.includes("settlement_created"));
    assert.ok(actions.includes("invocation_disputed"));

    // After >24h with no new calls, default-period settlement has no billable calls.
    clock.advance(25 * 3600_000);
    const stale = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-bill/settlements", {});
    assert.equal(stale.status, 400);
    assert.equal(stale.json.error.code, "NO_BILLABLE_CALLS");

    // Explicit period still works for old calls via since/until.
    const explicit = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-bill/settlements", {
      since: 1_800_599_000_000, until: clock.now(),
    });
    assert.equal(explicit.status, 201);
    assert.equal(explicit.json.settlement.calls_count, 3);
    assert.equal(explicit.json.settlement.status, "frozen", "new settlement also sees the disputed invocation");
    assert.equal(explicit.json.settlement.disputed_usd, 0.0025);
    assert.equal(explicit.json.settlement.payable_usd, 0.005);
    assert.equal(explicit.json.reconciliation.matches_amount, true);
  } finally {
    await h.close();
    await up.close();
  }
});