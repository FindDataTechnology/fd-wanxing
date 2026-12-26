#!/usr/bin/env node
// ── runtime plane v21 tests: alert delivery filters + stats + CSV export ─────
//
//   node --test scripts/test-runtime-v21.mjs
//
// Covers v21 against real observer apps (SQLite fixtures) and local HTTP fakes:
//   - delivery list: webhook/event/state/time filters, validation, ordering,
//     derived state applied before limit, contract surface.
//   - delivery stats: trailing window defaults/bounds, summary delivery_rate,
//     by_event / by_webhook grouping and sorting, removed webhook label,
//     webhook filter, inclusive window boundary, invalid queries.
//   - delivery export: fixed 18 columns, BOM, RFC4180 quoting, formula guard,
//     filename/count headers, filter reuse, limit clamp, invalid queries.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v21-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v21-token";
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

function decl(id, entryUrl, extra = {}) {
  return {
    id,
    kind: "agent-service",
    display_name: `Demo ${id}`,
    owner: "platform",
    tenant: "tenant-v21",
    entry_url: entryUrl,
    requirements: { health_url: "/health", timeout_ms: 5000, concurrency: 8, replicas: 1 },
    ...extra,
  };
}

async function upstreamServer() {
  const srv = http.createServer((req, res) => {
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

async function alertTarget(initialStatus = 200) {
  let status = initialStatus;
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

async function createHook(base, body) {
  const r = await call(base, "POST", "/api/fleet/v1/alert-webhooks", body);
  assert.equal(r.status, 201, r.text);
  return r.json;
}

// Seed six deliveries across five webhooks and four derived states:
//   +0s  ok-hook      test    delivered
//   +1s  fail-hook    test    dead_letter
//   +2s  retry-hook   test    retrying
//   +3s  budget-hook  budget  delivered
//   +4s  retry2-hook  test    first attempt (later superseded)
//   +5s  retry2-hook  test    retry exhausted -> dead_letter (previous superseded)
async function seedScenario() {
  const clock = makeClock();
  const up = await upstreamServer();
  const okTarget = await alertTarget(200);
  const failTarget = await alertTarget(500);
  const h = await harness({ clock });
  try {
    const hooks = {};
    hooks.ok = await createHook(h.base, {
      label: "ok-hook", url: okTarget.url, events: ["managed_infra"], cooldown_secs: 0, max_attempts: 1,
    });
    const testOk = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hooks.ok.id}/test`, {});
    assert.equal(testOk.status, 200, testOk.text);
    assert.equal(testOk.json.delivery.state, "delivered");
    clock.advance(1000);

    hooks.fail = await createHook(h.base, {
      label: "fail-hook", url: failTarget.url, events: ["managed_infra"], cooldown_secs: 0, max_attempts: 1,
    });
    const testDead = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hooks.fail.id}/test`, {});
    assert.equal(testDead.status, 200, testDead.text);
    assert.equal(testDead.json.delivery.state, "dead_letter");
    clock.advance(1000);

    hooks.retry = await createHook(h.base, {
      label: "retry-hook", url: failTarget.url, events: ["managed_infra"], cooldown_secs: 0, max_attempts: 4, retry_base_secs: 60,
    });
    const testRetry = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hooks.retry.id}/test`, {});
    assert.equal(testRetry.status, 200, testRetry.text);
    assert.equal(testRetry.json.delivery.state, "retrying");
    clock.advance(1000);

    hooks.budget = await createHook(h.base, {
      label: "budget-hook", url: okTarget.url, events: ["budget"], cooldown_secs: 300, max_attempts: 1,
    });
    const declared = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v21-budget", up.base, { unit_price_usd: 0.002 }));
    assert.equal(declared.status, 201, declared.text);
    const budget = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-v21-budget/budget", {
      limit_usd: 0.004, period: "daily", alert_percent: 50,
    });
    assert.equal(budget.status, 200, budget.text);
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/workloads/wx-v21-budget/entry")).status, 200);
    const dispatch1 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch1.status, 200, dispatch1.text);
    assert.equal(dispatch1.json.delivered, 1, dispatch1.text);
    clock.advance(1000);

    hooks.retry2 = await createHook(h.base, {
      label: "retry2-hook", url: failTarget.url, events: ["managed_infra"], cooldown_secs: 0, max_attempts: 2, retry_base_secs: 1,
    });
    const testRetry2 = await call(h.base, "POST", `/api/fleet/v1/alert-webhooks/${hooks.retry2.id}/test`, {});
    assert.equal(testRetry2.status, 200, testRetry2.text);
    assert.equal(testRetry2.json.delivery.state, "retrying");
    clock.advance(1000);
    const dispatch2 = await call(h.base, "POST", "/api/fleet/v1/alert-webhooks/dispatch", {});
    assert.equal(dispatch2.status, 200, dispatch2.text);
    assert.equal(dispatch2.json.retried, 1, dispatch2.text);
    assert.equal(dispatch2.json.dead_lettered, 1, dispatch2.text);
    return { h, clock, up, okTarget, failTarget, hooks };
  } catch (e) {
    await h.close();
    await up.close();
    await okTarget.close();
    await failTarget.close();
    throw e;
  }
}

async function closeScenario(s) {
  await s.h.close();
  await s.up.close();
  await s.okTarget.close();
  await s.failTarget.close();
}

// ── 1. filtered delivery list + contract ──────────────────────────────────────

test("runtime plane v21: delivery list filters by webhook/event/state/time, validates queries, and exposes contract", async () => {
  const s = await seedScenario();
  try {
    const contract = await call(s.h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.equal(contract.status, 200, contract.text);
    const ob = contract.json.alerts?.delivery_observability;
    assert.ok(ob, "contract.alerts.delivery_observability missing");
    assert.equal(ob.list_endpoint, "GET /api/fleet/v1/alert-deliveries");
    assert.equal(ob.stats_endpoint, "GET /api/fleet/v1/alert-deliveries/stats");
    assert.equal(ob.console_stats_endpoint, "GET /api/wanxing/v1/console/alert-deliveries/stats");
    assert.equal(ob.export_endpoint, "GET /api/fleet/v1/alert-deliveries/export");
    assert.equal(ob.console_export_endpoint, "GET /api/wanxing/v1/console/alert-deliveries/export");
    assert.deepEqual(ob.stats_window_hours_range, [1, 720]);
    assert.equal(ob.stats_window_hours_default, 24);
    assert.equal(ob.export_columns.length, 18);
    assert.deepEqual(ob.filters.states, ["delivered", "retrying", "dead_letter", "superseded"]);
    assert.ok(ob.filters.events.includes("test"));
    assert.ok(ob.filters.events.includes("caller_error_rate"));

    const all = await call(s.h.base, "GET", "/api/fleet/v1/alert-deliveries");
    assert.equal(all.status, 200, all.text);
    assert.equal(all.json.deliveries.length, 6);
    assert.deepEqual(all.json.summary, { total: 6, delivered: 2, retrying: 1, dead_letter: 2, superseded: 1 });
    assert.deepEqual(all.json.filters, { webhook_id: null, event: null, state: null, since: null, until: null, limit: 50 });
    // newest first by attempted_at desc
    const times = all.json.deliveries.map((d) => d.attempted_at);
    assert.deepEqual(times, [...times].sort((a, b) => b - a));
    assert.equal(all.json.deliveries[0].attempted_at, START + 5000);

    const byEvent = await call(s.h.base, "GET", "/api/fleet/v1/alert-deliveries?event=budget");
    assert.equal(byEvent.status, 200, byEvent.text);
    assert.equal(byEvent.json.deliveries.length, 1);
    assert.equal(byEvent.json.deliveries[0].webhook_id, s.hooks.budget.id);
    assert.equal(byEvent.json.filters.event, "budget");

    const byState = await call(s.h.base, "GET", "/api/fleet/v1/alert-deliveries?state=superseded");
    assert.equal(byState.status, 200, byState.text);
    assert.equal(byState.json.deliveries.length, 1);
    assert.equal(byState.json.deliveries[0].attempt_number, 1);
    assert.equal(byState.json.deliveries[0].job_id, byState.json.deliveries[0].id);
    assert.equal(byState.json.summary.superseded, 1);

    // State is applied before limit: the newest dead_letter test row wins over older rows.
    const deadFirst = await call(s.h.base, "GET", "/api/fleet/v1/alert-deliveries?event=test&state=dead_letter&limit=1");
    assert.equal(deadFirst.status, 200, deadFirst.text);
    assert.equal(deadFirst.json.deliveries.length, 1);
    assert.equal(deadFirst.json.deliveries[0].attempted_at, START + 5000);
    assert.equal(deadFirst.json.filters.limit, 1);

    const byWebhook = await call(s.h.base, "GET", `/api/fleet/v1/alert-deliveries?webhook_id=${s.hooks.retry2.id}`);
    assert.equal(byWebhook.status, 200, byWebhook.text);
    assert.equal(byWebhook.json.deliveries.length, 2);
    assert.deepEqual(byWebhook.json.deliveries.map((d) => d.state), ["dead_letter", "superseded"]);

    const window = await call(
      s.h.base,
      "GET",
      `/api/fleet/v1/alert-deliveries?since=${encodeURIComponent(new Date(START + 3000).toISOString())}&until=${START + 4000}`,
    );
    assert.equal(window.status, 200, window.text);
    assert.equal(window.json.deliveries.length, 2);
    assert.deepEqual(window.json.deliveries.map((d) => d.attempted_at), [START + 4000, START + 3000]);

    const empty = await call(s.h.base, "GET", "/api/fleet/v1/alert-deliveries?event=test&state=delivered&since=" + (START + 1));
    assert.equal(empty.status, 200, empty.text);
    assert.equal(empty.json.deliveries.length, 0);
    assert.equal(empty.json.summary.total, 0);

    for (const q of [
      "event=bogus",
      "state=bogus",
      "since=nope",
      "since=" + (START + 1000) + "&until=" + START,
      "webhook_id=" + "x".repeat(101),
    ]) {
      const bad = await call(s.h.base, "GET", `/api/fleet/v1/alert-deliveries?${q}`);
      assert.equal(bad.status, 400, q);
      assert.equal(errCode(bad), "INVALID_QUERY", q);
    }

    const unauth = await call(s.h.base, "GET", "/api/fleet/v1/alert-deliveries", undefined, { token: null });
    assert.equal(unauth.status, 401);

    const off = await harness({ disabledCapabilities: "alert_webhooks" });
    try {
      const offList = await call(off.base, "GET", "/api/fleet/v1/alert-deliveries?state=delivered");
      assert.equal(offList.status, 501);
      assert.equal(errCode(offList), "CAPABILITY_NOT_AVAILABLE");
      const offStats = await call(off.base, "GET", "/api/fleet/v1/alert-deliveries/stats");
      assert.equal(offStats.status, 501);
      const offExport = await call(off.base, "GET", "/api/fleet/v1/alert-deliveries/export");
      assert.equal(offExport.status, 501);
    } finally {
      await off.close();
    }
  } finally {
    await closeScenario(s);
  }
});

// ── 2. delivery health stats ──────────────────────────────────────────────────

test("runtime plane v21: delivery stats aggregates trailing window by state/event/webhook with validation", async () => {
  const s = await seedScenario();
  try {
    const stats = await call(s.h.base, "GET", "/api/fleet/v1/alert-deliveries/stats");
    assert.equal(stats.status, 200, stats.text);
    assert.equal(stats.json.contract, "wanxing-runtime.v1");
    assert.equal(stats.json.window_hours, 24);
    assert.equal(stats.json.window.until, START + 5000);
    assert.equal(stats.json.window.since, START + 5000 - 24 * 3_600_000);
    assert.deepEqual(stats.json.filters, { webhook_id: null });
    assert.deepEqual(stats.json.summary, {
      total: 6, delivered: 2, retrying: 1, dead_letter: 2, superseded: 1, delivery_rate: 0.3333,
    });
    assert.equal(stats.json.by_event_total, 2);
    assert.equal(stats.json.by_event.length, 2);
    const evTest = stats.json.by_event[0];
    assert.equal(evTest.event, "test");
    assert.equal(evTest.total, 5);
    assert.equal(evTest.delivered, 1);
    assert.equal(evTest.retrying, 1);
    assert.equal(evTest.dead_letter, 2);
    assert.equal(evTest.superseded, 1);
    assert.equal(evTest.delivery_rate, 0.2);
    const evBudget = stats.json.by_event[1];
    assert.equal(evBudget.event, "budget");
    assert.equal(evBudget.total, 1);
    assert.equal(evBudget.delivered, 1);
    assert.equal(evBudget.delivery_rate, 1);

    assert.equal(stats.json.by_webhook_total, 5);
    assert.equal(stats.json.by_webhook[0].webhook_id, s.hooks.retry2.id);
    assert.equal(stats.json.by_webhook[0].label, "retry2-hook");
    assert.equal(stats.json.by_webhook[0].total, 2);
    assert.equal(stats.json.by_webhook[0].dead_letter, 1);
    assert.equal(stats.json.by_webhook[0].superseded, 1);
    for (let i = 1; i < stats.json.by_webhook.length; i += 1) {
      const prev = stats.json.by_webhook[i - 1];
      const cur = stats.json.by_webhook[i];
      assert.ok(prev.total > cur.total || (prev.total === cur.total && prev.webhook_id.localeCompare(cur.webhook_id) <= 0));
    }
    const budgetGroup = stats.json.by_webhook.find((w) => w.webhook_id === s.hooks.budget.id);
    assert.equal(budgetGroup.label, "budget-hook");
    assert.equal(budgetGroup.total, 1);

    const filtered = await call(s.h.base, "GET", `/api/fleet/v1/alert-deliveries/stats?window_hours=24&webhook_id=${s.hooks.retry2.id}`);
    assert.equal(filtered.status, 200, filtered.text);
    assert.equal(filtered.json.summary.total, 2);
    assert.equal(filtered.json.summary.delivery_rate, 0);
    assert.equal(filtered.json.by_event_total, 1);
    assert.equal(filtered.json.by_event[0].event, "test");
    assert.equal(filtered.json.by_webhook_total, 1);
    assert.deepEqual(filtered.json.filters, { webhook_id: s.hooks.retry2.id });

    // After the webhook is removed, historical deliveries remain aggregate-able
    // under label=null.
    const delHook = await call(s.h.base, "DELETE", `/api/fleet/v1/alert-webhooks/${s.hooks.budget.id}`);
    assert.equal(delHook.status, 200, delHook.text);
    const removed = await call(s.h.base, "GET", "/api/fleet/v1/alert-deliveries/stats");
    assert.equal(removed.status, 200, removed.text);
    const removedGroup = removed.json.by_webhook.find((w) => w.webhook_id === s.hooks.budget.id);
    assert.equal(removedGroup.label, null);
    assert.equal(removedGroup.total, 1);

    // Window boundary: rows at exactly now-window_hours are included; older rows excluded.
    s.clock.advance(2 * 3_600_000);
    const oneHour = await call(s.h.base, "GET", "/api/fleet/v1/alert-deliveries/stats?window_hours=1");
    assert.equal(oneHour.status, 200, oneHour.text);
    assert.equal(oneHour.json.summary.total, 0);
    assert.equal(oneHour.json.summary.delivery_rate, 0);
    assert.equal(oneHour.json.by_event_total, 0);
    assert.deepEqual(oneHour.json.by_event, []);
    const twoHours = await call(s.h.base, "GET", "/api/fleet/v1/alert-deliveries/stats?window_hours=2");
    assert.equal(twoHours.status, 200, twoHours.text);
    assert.equal(twoHours.json.window.since, START + 5000);
    assert.equal(twoHours.json.summary.total, 1);
    assert.equal(twoHours.json.summary.dead_letter, 1);
    const maxWindow = await call(s.h.base, "GET", "/api/fleet/v1/alert-deliveries/stats?window_hours=720");
    assert.equal(maxWindow.status, 200, maxWindow.text);
    assert.equal(maxWindow.json.summary.total, 6);

    for (const q of ["window_hours=0", "window_hours=721", "window_hours=abc", "window_hours=1.5", "webhook_id=" + "x".repeat(101)]) {
      const bad = await call(s.h.base, "GET", `/api/fleet/v1/alert-deliveries/stats?${q}`);
      assert.equal(bad.status, 400, q);
      assert.equal(errCode(bad), "INVALID_QUERY", q);
    }
    const unauth = await call(s.h.base, "GET", "/api/fleet/v1/alert-deliveries/stats", undefined, { token: null });
    assert.equal(unauth.status, 401);
  } finally {
    await closeScenario(s);
  }
});

// ── 3. delivery CSV export ────────────────────────────────────────────────────

test("runtime plane v21: delivery CSV export uses fixed columns, BOM, RFC4180 quoting, formula guard and count headers", async () => {
  const s = await seedScenario();
  try {
    const expectedHeader = "id,webhook_id,event,alert_key,level,state,status,http_status,error,attempted_at,duration_ms,attempt_number,max_attempts,retry_state,next_attempt_at,dead_lettered_at,replay_of,job_id";
    const rawRes = await fetch(`${s.h.base}/api/fleet/v1/alert-deliveries/export?limit=2`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(rawRes.status, 200);
    assert.equal(rawRes.headers.get("content-type"), "text/csv; charset=utf-8");
    assert.match(rawRes.headers.get("content-disposition"), /^attachment; filename="wanxing-alert-deliveries-\d+\.csv"$/);
    assert.equal(rawRes.headers.get("x-wanxing-alert-deliveries-total"), "6");
    assert.equal(rawRes.headers.get("x-wanxing-alert-deliveries-shown"), "2");
    assert.equal(rawRes.headers.get("x-wanxing-alert-deliveries-limit"), "2");
    const buf = Buffer.from(await rawRes.arrayBuffer());
    assert.equal(buf[0], 0xef);
    assert.equal(buf[1], 0xbb);
    assert.equal(buf[2], 0xbf);
    const text = buf.toString("utf8");
    assert.ok(text.startsWith("\ufeff"));
    const lines = text.split("\r\n");
    assert.equal(lines[0], `\ufeff${expectedHeader}`);
    assert.equal(lines.filter(Boolean).length, 3, "header + 2 rows");
    assert.equal(lines[1].split(",").length, 18);
    // Newest first: the +5s retry2 dead_letter row, then the +4s superseded row.
    assert.ok(lines[1].includes(`${s.hooks.retry2.id},test,`));
    assert.ok(lines[1].includes(",dead_letter,failed,"));
    assert.ok(lines[2].includes(",superseded,failed,"));
    assert.equal(text.includes("payload"), false, "CSV columns stay fixed and exclude payload");

    const budgetCsv = await call(s.h.base, "GET", "/api/fleet/v1/alert-deliveries/export?event=budget");
    assert.equal(budgetCsv.status, 200, budgetCsv.text);
    assert.equal(budgetCsv.headers.get("x-wanxing-alert-deliveries-total"), "1");
    assert.equal(budgetCsv.headers.get("x-wanxing-alert-deliveries-shown"), "1");
    const budgetLines = budgetCsv.text.replace(/^\ufeff/, "").trimEnd().split("\r\n");
    assert.equal(budgetLines.length, 2);
    assert.equal(budgetLines[0], expectedHeader);
    const budgetCols = budgetLines[1].split(",");
    assert.equal(budgetCols[1], s.hooks.budget.id);
    assert.equal(budgetCols[2], "budget");
    assert.equal(budgetCols[5], "delivered");
    assert.equal(budgetCols[6], "delivered");
    assert.equal(new Date(budgetCols[9]).toISOString(), new Date(START + 3000).toISOString());

    const deadCsv = await call(s.h.base, "GET", "/api/fleet/v1/alert-deliveries/export?event=test&state=dead_letter");
    assert.equal(deadCsv.status, 200, deadCsv.text);
    assert.equal(deadCsv.headers.get("x-wanxing-alert-deliveries-total"), "2");
    const deadLines = deadCsv.text.replace(/^\ufeff/, "").trimEnd().split("\r\n");
    assert.equal(deadLines.length, 3);
    assert.ok(deadLines[1].includes(",dead_letter,failed,"));
    assert.ok(deadLines[2].includes(",dead_letter,failed,"));

    const clamped = await call(s.h.base, "GET", "/api/fleet/v1/alert-deliveries/export?limit=9999");
    assert.equal(clamped.status, 200, clamped.text);
    assert.equal(clamped.headers.get("x-wanxing-alert-deliveries-limit"), "5000");
    assert.equal(clamped.headers.get("x-wanxing-alert-deliveries-total"), "6");

    // A row whose alert_key / error start with spreadsheet formula markers is
    // prefixed with an apostrophe and RFC4180-quoted.
    s.h.obs.store.runtimeAlertDeliveryAdd({
      id: "wxad_v21_formula",
      webhook_id: s.hooks.budget.id,
      event: "test",
      alert_key: "=SUM(1,2)",
      level: "warning",
      status: "failed",
      http_status: 500,
      error: "=cmd|'!A0, \"x\"",
      attempted_at: START + 6000,
      duration_ms: 12,
      payload_json: "{}",
      job_id: "wxad_v21_formula",
      attempt_number: 1,
      max_attempts: 1,
      retry_state: "dead_letter",
      next_attempt_at: null,
      dead_lettered_at: START + 6000,
      replay_of: null,
    });
    const formulaCsv = await call(s.h.base, "GET", `/api/fleet/v1/alert-deliveries/export?webhook_id=${s.hooks.budget.id}&event=test`);
    assert.equal(formulaCsv.status, 200, formulaCsv.text);
    assert.equal(formulaCsv.headers.get("x-wanxing-alert-deliveries-total"), "1");
    const formulaText = formulaCsv.text;
    assert.ok(formulaText.includes(`"'=SUM(1,2)"`), "formula alert_key must be apostrophe-prefixed and quoted");
    assert.ok(formulaText.includes(`"'=cmd|'!A0, ""x"""`), "formula+comma+quote error must be guarded and escaped");
    assert.equal(formulaText.replace(/^\ufeff/, "").trimEnd().split("\r\n").length, 2);

    for (const q of ["event=bogus", "state=bogus", "since=nope", "since=10&until=5", "webhook_id=" + "x".repeat(101)]) {
      const bad = await call(s.h.base, "GET", `/api/fleet/v1/alert-deliveries/export?${q}`);
      assert.equal(bad.status, 400, q);
      assert.equal(errCode(bad), "INVALID_QUERY", q);
      assert.equal(bad.headers.get("content-type"), "application/json; charset=utf-8");
    }
    const unauth = await call(s.h.base, "GET", "/api/fleet/v1/alert-deliveries/export", undefined, { token: null });
    assert.equal(unauth.status, 401);
  } finally {
    await closeScenario(s);
  }
});