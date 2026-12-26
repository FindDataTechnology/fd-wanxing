#!/usr/bin/env node
// ── runtime plane v7 tests: admission allowlist + spend budget guard ────────
//
//   node --test scripts/test-runtime-v7.mjs
//
// Covers us-wx-admission-budget end-to-end against a real observer app (SQLite
// fixture) and a deterministic upstream:
//   - admission: default open; allowlist rejections are 403 CALLER_NOT_ALLOWED
//     with no lease/usage/cost and a rejected trace; allowlisted tenants pass;
//     workload-key bound tenants are enforced the same way; switching back to
//     open restores access; changes are audited; invalid bodies are rejected.
//   - budget: requires a positive unit price and limit >= one call; UTC daily /
//     monthly windows; spend counts accepted calls only; the call that would
//     exceed the cap is 429 WORKLOAD_BUDGET_EXCEEDED + Retry-After with no
//     lease, no cost, rejected trace; rejected calls never consume budget;
//     next period resets; clear restores access; redeclare without a price is
//     refused while a budget is configured; board summary counts guard state.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v7-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v7-token";
const START = Date.UTC(2027, 0, 10, 12, 0, 0); // 2027-01-10T12:00:00Z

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
      const u = new URL(req.url, "http://local");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: u.pathname, method: req.method }));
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

const entryPath = (id, suffix = "") => `/api/fleet/v1/workloads/${id}/entry${suffix}`;

test("runtime plane v7: admission allowlist blocks other tenants with 403 CALLER_NOT_ALLOWED (no lease/usage/cost, rejected trace kept), allows allowlisted tenants and restores open", async () => {
  const clock = makeClock();
  const up = await upstream();
  const h = await harness({ clock });
  try {
    const declared = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v7-admit", up.base));
    assert.equal(declared.status, 201, declared.text);
    assert.equal(declared.json.admission.mode, "open");
    assert.equal(declared.json.admission.source, "default");
    assert.deepEqual(declared.json.admission.allowed_tenants, []);
    assert.equal(declared.json.budget.configured, false);
    assert.equal(declared.json.budget.source, "none");

    // Default open: any tenant can call.
    const openCall = await call(h.base, "GET", entryPath("wx-v7-admit"), undefined, { headers: { "x-wanxing-tenant": "tenant-b" } });
    assert.equal(openCall.status, 200, openCall.text);

    // Validation: allowlist must list valid tenants; open must not carry tenants; unknown field rejected.
    for (const bad of [
      { mode: "allowlist", allowed_tenants: [] },
      { mode: "allowlist" },
      { mode: "allowlist", allowed_tenants: ["bad tenant!"] },
      { mode: "open", allowed_tenants: ["tenant-a"] },
      { mode: "wat" },
      { mode: "open", extra: true },
    ]) {
      const r = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v7-admit/admission", bad);
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.equal(r.json.error.code, "INVALID_ADMISSION");
      assert.ok(Array.isArray(r.json.error.details) && r.json.error.details.length > 0);
    }
    const missing = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-nope/admission", { mode: "open" });
    assert.equal(missing.status, 404);

    // Enable allowlist for tenant-a only.
    const set = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v7-admit/admission", {
      mode: "allowlist", allowed_tenants: ["tenant-a", "tenant-a"],
    }, { headers: { "x-wanxing-actor": "ops@example.com" } });
    assert.equal(set.status, 200, set.text);
    assert.equal(set.json.admission.mode, "allowlist");
    assert.deepEqual(set.json.admission.allowed_tenants, ["tenant-a"], "duplicates are removed");
    assert.equal(set.json.admission.updated_by, "ops@example.com");
    assert.equal(set.json.admission.source, "configured");
    assert.equal(set.json.workload.admission.mode, "allowlist");
    assert.ok(set.json.workload.events.some((e) => e.action === "admission_updated" && e.actor === "ops@example.com"));

    // Blocked tenant via stable entry: 403, no lease, no usage/cost, rejected trace present.
    const before = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v7-admit");
    const denied = await call(h.base, "GET", entryPath("wx-v7-admit"), undefined, { headers: { "x-wanxing-tenant": "tenant-b" } });
    assert.equal(denied.status, 403, denied.text);
    assert.equal(denied.json.error.code, "CALLER_NOT_ALLOWED");
    assert.equal(denied.json.error.tenant, "tenant-b");
    assert.equal(denied.json.error.mode, "allowlist");
    assert.equal(denied.json.error.workload_id, "wx-v7-admit");

    const after = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v7-admit");
    assert.equal(after.json.usage.calls_total, before.json.usage.calls_total, "rejected admission must not add accepted usage");
    assert.equal(after.json.usage.calls_rejected, before.json.usage.calls_rejected + 1);
    assert.equal(after.json.cost.usd, before.json.cost.usd, "rejected admission must not add cost");
    assert.equal(after.json.quota.active_leases, 0);
    const leases = await call(h.base, "GET", "/api/fleet/v1/leases?workload_id=wx-v7-admit");
    assert.equal(leases.json.summary.total, before.json.usage.calls_total, "no lease row for a rejected call");
    const inv = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v7-admit/invocations?outcome=rejected");
    const lastRejected = inv.json.invocations[0];
    assert.equal(lastRejected.outcome, "rejected");
    assert.equal(lastRejected.error_code, "CALLER_NOT_ALLOWED");
    assert.equal(lastRejected.http_status, 403);
    assert.equal(lastRejected.tenant, "tenant-b");
    assert.equal(lastRejected.cost.usd, null, "rejected call has no cost");

    // Explicit lease path enforces the same allowlist.
    const leaseDenied = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-v7-admit", tenant: "tenant-b" });
    assert.equal(leaseDenied.status, 403);
    assert.equal(leaseDenied.json.error.code, "CALLER_NOT_ALLOWED");

    // Allowlisted tenant passes both entry and lease.
    const allowed = await call(h.base, "GET", entryPath("wx-v7-admit"), undefined, { headers: { "x-wanxing-tenant": "tenant-a" } });
    assert.equal(allowed.status, 200, allowed.text);
    assert.equal(allowed.json.ok, true);
    const leaseOk = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-v7-admit", tenant: "tenant-a" });
    assert.equal(leaseOk.status, 201, leaseOk.text);
    await call(h.base, "POST", `/api/fleet/v1/leases/${leaseOk.json.lease_id}/release`, {});

    // Workload-key credential bound to tenant-b is also refused; one for tenant-a passes.
    const keyB = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v7-admit/keys", { label: "tenant-b-key", tenant: "tenant-b" });
    assert.equal(keyB.status, 201, keyB.text);
    const keyBRes = await call(h.base, "GET", entryPath("wx-v7-admit"), undefined, { token: keyB.json.key });
    assert.equal(keyBRes.status, 403, keyBRes.text);
    assert.equal(keyBRes.json.error.code, "CALLER_NOT_ALLOWED");
    const keyA = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v7-admit/keys", { label: "tenant-a-key", tenant: "tenant-a" });
    assert.equal(keyA.status, 201, keyA.text);
    const keyARes = await call(h.base, "GET", entryPath("wx-v7-admit"), undefined, { token: keyA.json.key });
    assert.equal(keyARes.status, 200, keyARes.text);

    // Back to open: previously blocked tenant-b succeeds again.
    const openAgain = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v7-admit/admission", { mode: "open" });
    assert.equal(openAgain.status, 200, openAgain.text);
    assert.equal(openAgain.json.admission.mode, "open");
    assert.deepEqual(openAgain.json.admission.allowed_tenants, []);
    const restored = await call(h.base, "GET", entryPath("wx-v7-admit"), undefined, { headers: { "x-wanxing-tenant": "tenant-b" } });
    assert.equal(restored.status, 200, restored.text);
  } finally {
    await h.close();
    await up.close();
  }
});

test("runtime plane v7: daily budget caps spend with 429 WORKLOAD_BUDGET_EXCEEDED + Retry-After, never overspends, resets next UTC day, clear restores; rejected calls do not consume budget", async () => {
  const clock = makeClock();
  const up = await upstream();
  const h = await harness({ clock });
  try {
    const declared = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v7-budget", up.base, { unit_price_usd: 0.002 }));
    assert.equal(declared.status, 201, declared.text);

    // Validation: unpriced workload cannot set a budget.
    const unpriced = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v7-unpriced", up.base, { unit_price_usd: null }));
    assert.equal(unpriced.status, 201, unpriced.text);
    const noPriceBudget = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v7-unpriced/budget", { limit_usd: 1, period: "monthly" });
    assert.equal(noPriceBudget.status, 400);
    assert.equal(noPriceBudget.json.error.code, "INVALID_BUDGET");

    for (const bad of [
      { limit_usd: 0.001, period: "daily" },  // below one call at $0.002
      { limit_usd: 0, period: "daily" },
      { limit_usd: -1, period: "daily" },
      { limit_usd: "1", period: "daily" },
      { limit_usd: 1, period: "weekly" },
      { limit_usd: 1 },
      { limit_usd: 1, period: "daily", extra: 1 },
    ]) {
      const r = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v7-budget/budget", bad);
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.equal(r.json.error.code, "INVALID_BUDGET");
    }

    // Daily budget $0.005 = at most 2 calls at $0.002 (0.004 spent; adding a 3rd would be 0.006 > 0.005).
    const set = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v7-budget/budget", { limit_usd: 0.005, period: "daily" }, { headers: { "x-wanxing-actor": "ops@example.com" } });
    assert.equal(set.status, 200, set.text);
    assert.equal(set.json.budget.configured, true);
    assert.equal(set.json.budget.period, "daily");
    assert.equal(set.json.budget.limit_usd, 0.005);
    assert.equal(set.json.budget.spent_usd, 0);
    assert.equal(set.json.budget.remaining_calls, 2);
    assert.equal(set.json.budget.exceeded, false);
    assert.equal(set.json.budget.period_start, Date.UTC(2027, 0, 10));
    assert.equal(set.json.budget.period_end, Date.UTC(2027, 0, 11));
    assert.equal(set.json.budget.resets_at, Date.UTC(2027, 0, 11));
    assert.equal(set.json.budget.updated_by, "ops@example.com");
    assert.ok(set.json.workload.events.some((e) => e.action === "budget_set"));
    assert.equal(set.json.workload.budget.configured, true);

    // Two accepted calls fit exactly in the cap.
    for (let i = 0; i < 2; i++) {
      const r = await call(h.base, "GET", entryPath("wx-v7-budget"));
      assert.equal(r.status, 200, r.text);
    }
    const atCap = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v7-budget");
    assert.equal(atCap.json.usage.calls_total, 2);
    assert.equal(atCap.json.cost.usd, 0.004);
    assert.equal(atCap.json.budget.calls_in_period, 2);
    assert.equal(atCap.json.budget.spent_usd, 0.004);
    assert.equal(atCap.json.budget.remaining_usd, 0.001);
    assert.equal(atCap.json.budget.remaining_calls, 0);
    assert.equal(atCap.json.budget.exceeded, true);
    assert.equal(atCap.json.quota.active_leases, 0);

    // Third call is blocked before any lease/invocation is created: 429 + Retry-After.
    const blocked = await call(h.base, "GET", entryPath("wx-v7-budget"));
    assert.equal(blocked.status, 429, blocked.text);
    assert.equal(blocked.json.error.code, "WORKLOAD_BUDGET_EXCEEDED");
    assert.equal(blocked.json.error.limit_usd, 0.005);
    assert.equal(blocked.json.error.spent_usd, 0.004);
    assert.equal(blocked.json.error.unit_price_usd, 0.002);
    assert.equal(blocked.json.error.calls_in_period, 2);
    assert.equal(blocked.json.error.period, "daily");
    assert.equal(blocked.json.error.resets_at, Date.UTC(2027, 0, 11));
    assert.ok(blocked.json.error.retry_after_sec >= 1);
    assert.equal(blocked.headers.get("retry-after"), String(blocked.json.error.retry_after_sec));

    const afterBlocked = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v7-budget");
    assert.equal(afterBlocked.json.usage.calls_total, 2, "blocked call is not accepted usage");
    assert.equal(afterBlocked.json.usage.calls_rejected, 1);
    assert.equal(afterBlocked.json.cost.usd, 0.004, "blocked call is not billed");
    assert.equal(afterBlocked.json.budget.spent_usd, 0.004, "blocked call does not consume budget");
    assert.equal(afterBlocked.json.quota.active_leases, 0);
    const leases = await call(h.base, "GET", "/api/fleet/v1/leases?workload_id=wx-v7-budget");
    assert.equal(leases.json.summary.total, 2, "no lease for the budget-blocked call");
    const rejected = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v7-budget/invocations?outcome=rejected");
    assert.equal(rejected.json.invocations[0].error_code, "WORKLOAD_BUDGET_EXCEEDED");
    assert.equal(rejected.json.invocations[0].http_status, 429);
    assert.equal(rejected.json.invocations[0].cost.usd, null, "rejected call has no cost");

    // Explicit lease acquisition hits the same budget gate.
    const leaseBlocked = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: "wx-v7-budget", tenant: "tenant-a" });
    assert.equal(leaseBlocked.status, 429);
    assert.equal(leaseBlocked.json.error.code, "WORKLOAD_BUDGET_EXCEEDED");

    // Admission rejection must not consume budget either.
    await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v7-budget/admission", { mode: "allowlist", allowed_tenants: ["tenant-a"] });
    const denied = await call(h.base, "GET", entryPath("wx-v7-budget"), undefined, { headers: { "x-wanxing-tenant": "tenant-b" } });
    assert.equal(denied.status, 403);
    const stillAtCap = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v7-budget");
    assert.equal(stillAtCap.json.budget.spent_usd, 0.004);
    assert.equal(stillAtCap.json.budget.calls_in_period, 2);
    await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v7-budget/admission", { mode: "open" });

    // Next UTC day: budget window resets automatically; calls succeed again.
    clock.advance(86_400_000); // 2027-01-11T12:00:00Z
    const nextDay = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v7-budget");
    assert.equal(nextDay.json.budget.calls_in_period, 0);
    assert.equal(nextDay.json.budget.spent_usd, 0);
    assert.equal(nextDay.json.budget.exceeded, false);
    assert.equal(nextDay.json.budget.period_start, Date.UTC(2027, 0, 11));
    assert.equal(nextDay.json.budget.resets_at, Date.UTC(2027, 0, 12));
    const resetCall = await call(h.base, "GET", entryPath("wx-v7-budget"));
    assert.equal(resetCall.status, 200, resetCall.text);

    // Redeclare guard: removing the price while a budget exists is refused (no silent switch-off).
    const noPriceRedeclare = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v7-budget", up.base, { unit_price_usd: null }));
    assert.equal(noPriceRedeclare.status, 400);
    assert.equal(noPriceRedeclare.json.error.code, "INVALID_DECLARATION");
    assert.ok(noPriceRedeclare.json.error.details.some((d) => d.includes("unit_price_usd")));

    // Clear the budget: blocked state disappears even in the same period.
    clock.advance(86_400_000); // 2027-01-12, still cap would have 0 spent before calls; call once then clear and call again
    assert.equal((await call(h.base, "GET", entryPath("wx-v7-budget"))).status, 200);
    assert.equal((await call(h.base, "GET", entryPath("wx-v7-budget"))).status, 200);
    assert.equal((await call(h.base, "GET", entryPath("wx-v7-budget"))).status, 429, "cap blocks the 3rd call again");
    const cleared = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v7-budget/budget/clear", {}, { headers: { "x-wanxing-actor": "ops@example.com" } });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(cleared.json.changed, true);
    assert.equal(cleared.json.budget.configured, false);
    assert.equal(cleared.json.budget.spent_usd, null);
    assert.equal(cleared.json.workload.budget.source, "none");
    assert.ok(cleared.json.workload.events.some((e) => e.action === "budget_cleared" && e.actor === "ops@example.com"));
    const afterClear = await call(h.base, "GET", entryPath("wx-v7-budget"));
    assert.equal(afterClear.status, 200, afterClear.text);
    const clearedAgain = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v7-budget/budget/clear", {});
    assert.equal(clearedAgain.status, 200);
    assert.equal(clearedAgain.json.changed, false);

    // Board summary carries guard counters.
    await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v7-budget/budget", { limit_usd: 0.002, period: "daily" });
    const board = await call(h.base, "GET", "/api/fleet/v1/board");
    assert.equal(board.status, 200);
    assert.equal(board.json.workloads.summary.budgets_configured, 1);
    assert.equal(board.json.workloads.summary.admission_allowlist, 0);

    // Retired workloads no longer serve, so their leftover guard config must not inflate the board counters.
    const retired = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v7-budget/retire", { reason: "v7 smoke cleanup" });
    assert.equal(retired.status, 200, retired.text);
    const boardAfterRetire = await call(h.base, "GET", "/api/fleet/v1/board");
    assert.equal(boardAfterRetire.status, 200);
    assert.equal(boardAfterRetire.json.workloads.summary.budgets_configured, 0);
    assert.equal(boardAfterRetire.json.workloads.summary.budgets_exceeded, 0);
    assert.equal(boardAfterRetire.json.workloads.summary.admission_allowlist, 0);
  } finally {
    await h.close();
    await up.close();
  }
});

test("runtime plane v7: monthly budget uses UTC calendar month; disabled admission_budgets capability is explicit 501 and skips enforcement", async () => {
  const clock = makeClock(Date.UTC(2027, 0, 31, 23, 0, 0));
  const up = await upstream();
  const h = await harness({ clock });
  try {
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v7-month", up.base, { unit_price_usd: 0.002 }))).status, 201);
    const set = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v7-month/budget", { limit_usd: 0.002, period: "monthly" });
    assert.equal(set.status, 200, set.text);
    assert.equal(set.json.budget.period_start, Date.UTC(2027, 0, 1));
    assert.equal(set.json.budget.period_end, Date.UTC(2027, 1, 1));
    assert.equal((await call(h.base, "GET", entryPath("wx-v7-month"))).status, 200);
    assert.equal((await call(h.base, "GET", entryPath("wx-v7-month"))).status, 429, "one-call monthly cap blocks the next call");

    // Crossing into February (two hours later) resets the monthly window.
    clock.advance(2 * 3_600_000); // 2027-02-01T01:00:00Z
    const feb = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v7-month");
    assert.equal(feb.json.budget.calls_in_period, 0);
    assert.equal(feb.json.budget.period_start, Date.UTC(2027, 1, 1));
    assert.equal(feb.json.budget.period_end, Date.UTC(2027, 2, 1));
    assert.equal((await call(h.base, "GET", entryPath("wx-v7-month"))).status, 200);
  } finally {
    await h.close();
    await up.close();
  }

  const h2 = await harness({ clock: makeClock(), disabledCapabilities: "admission_budgets" });
  const up2 = await upstream();
  try {
    const contract = await call(h2.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.equal(contract.json.deployment.capabilities.admission_budgets, false);
    assert.equal((await call(h2.base, "POST", "/api/fleet/v1/workloads", decl("wx-v7-disabled", up2.base))).status, 201);
    const denied = await call(h2.base, "POST", "/api/fleet/v1/workloads/wx-v7-disabled/admission", { mode: "open" });
    assert.equal(denied.status, 501);
    assert.equal(denied.json.error.code, "CAPABILITY_NOT_AVAILABLE");
    assert.equal(denied.json.error.capability, "admission_budgets");
    const deniedBudget = await call(h2.base, "POST", "/api/fleet/v1/workloads/wx-v7-disabled/budget", { limit_usd: 1, period: "daily" });
    assert.equal(deniedBudget.status, 501);
    assert.equal(deniedBudget.json.error.code, "CAPABILITY_NOT_AVAILABLE");
  } finally {
    await h2.close();
    await up2.close();
  }
});