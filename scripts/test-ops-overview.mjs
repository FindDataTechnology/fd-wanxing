#!/usr/bin/env node
// ── Public sanitized ops overview tests ─────────────────────────────────────
// Covers the wanxing-console Facet pack read plane: the projection must omit
// identity/endpoint fields, the route must be anonymous + CORS-readable, and
// registerWanxingRoutes must wire the observer service credential server-side.
//
//   node --test scripts/test-ops-overview.mjs

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import http from "node:http";
import { test } from "node:test";

import {
  OPS_OVERVIEW_PATH,
  OPS_OVERVIEW_SCHEMA,
  buildOpsOverview,
  registerOpsOverviewRoute,
} from "../services/wanxing-facade/ops-overview.js";

const tmp = mkdtempSync(path.join(tmpdir(), "wanxing-ops-overview-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

function sampleBoard() {
  return {
    agents_total: 3,
    states: { serving: 1, paused: 1, unknown: 1 },
    pausedWithOpenTurn: 1,
    turns: 17,
    errors: 2,
    minutes_billed: 9.5,
    usd: 1.25,
    budget_kills: 1,
    reaped: 0,
    wake_ms: { p50: 120, p95: 480 },
    settled_pending: { count: 1, usd: 0.5, stale: false },
    capacity: {
      window: "2h",
      agents: 3,
      turns: 17,
      qps: 0.25,
      avg_turn_ms: 900,
      errors: 2,
      unknowns: ["cold_wakes", "queue_depth"],
    },
    workloads: {
      generated_at: 1700000000000,
      workloads: [
        {
          id: "wl-online",
          display_name: "在线服务",
          kind: "agent-service",
          owner: "owner-secret@example.com",
          tenant: "tenant-secret",
          entry: { stable_path: "/secret-entry", upstream_url: "http://secret-upstream.internal" },
          active_version: "v3",
          status: "online",
          health: { status: "unhealthy", reason: "secret-health-reason", probed_at: 1700000000100 },
          usage: { calls_total: 10, calls_ok: 8, calls_failed: 2, calls_pending: 0, calls_rejected: 1 },
          last_call_at: 1700000000200,
          cost: { currency: "USD", usd: 0.5, priced: true },
          budget: {
            configured: true,
            exceeded: true,
            period: "month",
            limit_usd: 10,
            spent_usd: 11,
            alert: { level: "critical", percent_used: 110 },
            resets_at: 1700000100000,
            updated_by: "operator-secret@example.com",
          },
          maintenance: {
            active: { ends_at: 1700000200000, reason: "secret-window-reason" },
            upcoming: null,
          },
          admission: { mode: "allowlist", allowed_tenants: ["tenant-secret"] },
          sla_target: 0.99,
        },
        {
          id: "wl-paused",
          display_name: "已暂停服务",
          status: "paused",
          health: { status: "healthy" },
          budget: { configured: false, alert: { level: "none" } },
          admission: { mode: "open" },
        },
        {
          id: "wl-retired",
          display_name: "已退役服务",
          owner: "retired-owner-secret@example.com",
          status: "retired",
          health: { status: "no_data" },
        },
      ],
    },
    managed_infra: {
      generated_at: 1700000000300,
      summary: { capacity_reported: 1, usage_reported: 0, sla_reported: 2, cost_reported: 0 },
      objects: [
        {
          id: "mi-healthy",
          kind: "postgres",
          display_name: "共享数据库",
          owner: "infra-owner-secret@example.com",
          endpoints: { health: "http://secret-pg-endpoint" },
          status: "healthy",
          status_reason: "secret-status-reason",
          probed_at: 1700000000400,
          readings: { health: { state: "ok" }, capacity: { state: "ok", data: { value: "secret" } } },
        },
        {
          id: "mi-down",
          kind: "other",
          display_name: "外部依赖",
          owner: "infra-owner-secret@example.com",
          status: "unhealthy",
          status_reason: "secret-down-reason",
          readings: {},
        },
      ],
    },
  };
}

test("buildOpsOverview emits only sanitized fields, excludes retired rows and derives alerts", () => {
  const out = buildOpsOverview(sampleBoard(), { now: () => 1700000009999, publicBaseUrl: "https://wanxing.example/" });
  assert.equal(out.schema, OPS_OVERVIEW_SCHEMA);
  assert.equal(out.read_only, true);
  assert.equal(out.visibility, "public-sanitized");
  assert.equal(out.generated_at, 1700000009999);

  const dump = JSON.stringify(out);
  for (const secret of [
    "owner-secret",
    "tenant-secret",
    "secret-upstream",
    "secret-entry",
    "secret-health-reason",
    "operator-secret",
    "secret-window-reason",
    "retired-owner-secret",
    "infra-owner-secret",
    "secret-pg-endpoint",
    "secret-status-reason",
    "secret-down-reason",
    "secret",
  ]) {
    assert.equal(dump.includes(secret), false, `public projection leaked ${secret}`);
  }

  assert.deepEqual(out.workloads.items.map((w) => w.id), ["wl-online", "wl-paused"]);
  assert.equal(out.workloads.summary.total, 3);
  assert.equal(out.workloads.summary.live, 2);
  assert.equal(out.workloads.summary.online, 1);
  assert.equal(out.workloads.summary.paused, 1);
  assert.equal(out.workloads.summary.retired, 1);
  assert.equal(out.workloads.summary.calls_total, 10);
  assert.equal(out.workloads.summary.calls_failed, 2);
  assert.equal(out.workloads.summary.budgets_exceeded, 1);
  assert.equal(out.managed_infra.summary.total, 2);
  assert.equal(out.managed_infra.summary.healthy, 1);
  assert.equal(out.managed_infra.summary.unhealthy, 1);
  assert.equal(out.managed_infra.items[0].readings.health, "ok");
  assert.equal(out.managed_infra.items[0].readings.usage, "no_data");

  const codes = out.alerts.map((a) => a.code);
  assert.ok(codes.includes("WORKLOAD_HEALTH"));
  assert.ok(codes.includes("WORKLOAD_BUDGET"));
  assert.ok(codes.includes("WORKLOAD_MAINTENANCE"));
  assert.ok(codes.includes("MANAGED_INFRA"));
  assert.ok(codes.includes("FLEET_PAUSED_OPEN_TURN"));

  assert.equal(out.links.protected_console, "https://wanxing.example/#/console");
  assert.equal(out.links.public_catalog, "https://wanxing.example/#/catalog");
});

test("buildOpsOverview tolerates an empty / partial observer payload", () => {
  const out = buildOpsOverview({}, { now: () => 42 });
  assert.equal(out.workloads.summary.total, 0);
  assert.equal(out.managed_infra.summary.total, 0);
  assert.equal(out.fleet.agents_total, 0);
  assert.deepEqual(out.alerts, []);
  assert.equal(out.links.protected_console, "https://wanxing.finddatatech.cloud/#/console");
});

async function listen(app) {
  const server = http.createServer(app).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test("ops overview route is anonymous, CORS-readable and injects the observer credential server-side", async () => {
  const app = express();
  const seen = [];
  registerOpsOverviewRoute(app, {
    observerFetch: async (p, init) => {
      seen.push({ p, init });
      return new Response(JSON.stringify(sampleBoard()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
    now: () => 1700000000000,
    publicBaseUrl: "https://wanxing.test",
  });
  const { server, base } = await listen(app);
  try {
    const preflight = await fetch(`${base}${OPS_OVERVIEW_PATH}`, { method: "OPTIONS", headers: { Origin: "null" } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /GET/);

    // No Authorization header: the pack dashboard has no identity to present.
    const res = await fetch(`${base}${OPS_OVERVIEW_PATH}`, { headers: { Origin: "null" } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.equal(res.headers.get("cache-control"), "no-store, max-age=0");
    const body = await res.json();
    assert.equal(body.schema, OPS_OVERVIEW_SCHEMA);
    assert.equal(body.workloads.items.length, 2);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].p, "/api/fleet/v1/board");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("ops overview route reports honest errors with CORS: unconfigured 503, upstream 500 -> 502, throw -> 502", async () => {
  const cases = [
    { opts: {}, expectedStatus: 503, expectedCode: "OBSERVER_UNCONFIGURED" },
    {
      opts: { observerFetch: async () => new Response("{}", { status: 500 }) },
      expectedStatus: 502,
      expectedCode: "OBSERVER_HTTP_ERROR",
    },
    {
      opts: { observerFetch: async () => { throw new Error("boom at secret-host"); } },
      expectedStatus: 502,
      expectedCode: "OBSERVER_UNREACHABLE",
    },
  ];
  for (const c of cases) {
    const app = express();
    registerOpsOverviewRoute(app, { ...c.opts, log: () => {} });
    const { server, base } = await listen(app);
    try {
      const res = await fetch(`${base}${OPS_OVERVIEW_PATH}`, { headers: { Origin: "null" } });
      assert.equal(res.status, c.expectedStatus);
      assert.equal(res.headers.get("access-control-allow-origin"), "*");
      const body = await res.json();
      assert.equal(body.code, c.expectedCode);
      assert.equal(JSON.stringify(body).includes("secret-host"), false, "upstream error detail never leaks");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

test("registerWanxingRoutes wires the public overview to the observer with its service token", async () => {
  const { registerWanxingRoutes } = await import("../services/wanxing-facade/routes.js");
  const observerCalls = [];
  const fetchImpl = async (url, init = {}) => {
    if (url === "http://observer.test/api/fleet/v1/board") {
      observerCalls.push({ url, headers: init.headers });
      return new Response(JSON.stringify(sampleBoard()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 404 });
  };
  const env = {
    PACKS_INTERNAL_BASE_URL: "http://127.0.0.1:9",
    FLEET_OBSERVER_URL: "http://observer.test",
    FLEET_OBSERVER_TOKEN: "obs-service-token",
    WANXING_PUBLIC_BASE_URL: "https://wanxing.test",
  };
  const app = express();
  const wired = registerWanxingRoutes(app, { dataRoot: tmp, env, fetchImpl, log: () => {} });
  const { server, base } = await listen(app);
  try {
    const res = await fetch(`${base}${OPS_OVERVIEW_PATH}`, { headers: { Origin: "null" } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    const body = await res.json();
    assert.equal(body.workloads.summary.online, 1);
    assert.equal(body.links.protected_console, "https://wanxing.test/#/console");
    assert.equal(observerCalls.length, 1);
    assert.equal(observerCalls[0].headers.Authorization, "Bearer obs-service-token");
  } finally {
    try { wired.close?.(); } catch { /* best-effort */ }
    await new Promise((resolve) => server.close(resolve));
  }
});