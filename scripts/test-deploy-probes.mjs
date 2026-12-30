#!/usr/bin/env node
// ── deploy-plane probes: liveness / readiness split + Prometheus metrics ─────
//
//   node --test scripts/test-deploy-probes.mjs
//
// Story us-wxd-readiness-metrics (pkt-001):
//  A1 Given PostgreSQL or an upstream is unavailable, /healthz answers 200
//     (liveness) while /readyz answers 503 with a named reason, and /readyz
//     returns to 200 once the dependency answers again.
//  A2 A running observer with active leases and queueing serves /metrics in
//     Prometheus text format carrying active leases, queue depth and the
//     cold-start wake count.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");
const { createEventStore } = await import("../services/fleet-observer/store.js");
const { createStatsStore } = await import("../services/fleet-observer/stats-store.js");
const { createWanxingStore } = await import("../services/wanxing-facade/store.js");
const { registerWanxingRoutes } = await import("../services/wanxing-facade/routes.js");
const { renderPrometheus } = await import("../services/wanxing-facade/lib/prometheus.js");
const { ulid } = await import("../services/fleet-observer/ulid.js");

const tmp = mkdtempSync(path.join(tmpdir(), "deploy-probes-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "deploy-probes-token";
const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
// Port 1 is never a PostgreSQL listener: the pg-sync worker dies with ECONNREFUSED.
const DEAD_PG = "postgresql://probe:probe@127.0.0.1:1/wanxing";

const rand = () => Math.random().toString(36).slice(2);

// `isTemporaryFile()` routes tmp fixtures to SQLite by design (lib/pg-env.js),
// so cases that must exercise the PG path use a scratch dir outside tmp.
const nonTmpDirs = [];
function nonTmpDir(prefix) {
  const base = path.join(homedir(), ".cache");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, prefix));
  nonTmpDirs.push(dir);
  return dir;
}
test.after(() => { for (const d of nonTmpDirs) rmSync(d, { recursive: true, force: true }); });

function makeClock(start = 1_800_100_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; return t; } };
}

async function listen(handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    srv,
    base: `http://127.0.0.1:${srv.address().port}`,
    close: async () => {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    },
  };
}

async function observerHarness({ clock = makeClock(), dataRoot = path.join(tmp, `obs-${rand()}`), extra = {} } = {}) {
  const obs = createObserver({
    dataRoot,
    ingestToken: TOKEN,
    now: clock.now,
    leaseSweepIntervalMs: 3_600_000,
    workloadHealthIntervalMs: 3_600_000,
    managedInfraIntervalMs: 3_600_000,
    ...extra,
  });
  const srv = http.createServer(obs.app);
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  let closed = false;
  return {
    obs, srv, base, clock,
    async close() {
      if (closed) return;
      closed = true;
      obs.close();
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    },
  };
}

// ── A1: fleet-observer liveness/readiness split ──────────────────────────────

test("A1 observer: store down keeps /healthz 200, /readyz 503 with reason, then 200 on recovery", async () => {
  const dataRoot = path.join(tmp, `obs-ready-${rand()}`);
  const sqliteStore = createEventStore({ file: path.join(dataRoot, "events.db") });
  let pgUp = false;
  // A store whose readiness seam flips between unavailable and recovered —
  // the same transition a PostgreSQL blip drives through store.ping().
  const flakyStore = new Proxy(sqliteStore, {
    get(target, prop) {
      if (prop === "ping") {
        return () => (pgUp
          ? { ok: true, backend: "postgres" }
          : { ok: false, backend: "postgres", error: "pg-sync worker died before answering: connect ECONNREFUSED 127.0.0.1:1" });
      }
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const h = await observerHarness({ dataRoot, extra: { eventStore: flakyStore } });
  try {
    const liveness = await fetch(`${h.base}/healthz`);
    assert.equal(liveness.status, 200, "liveness stays 200 while PostgreSQL is unavailable");
    const liveBody = await liveness.json();
    assert.equal(liveBody.ok, true);
    assert.equal(liveBody.liveness, "alive");
    assert.ok(liveBody.retention, "the liveness body keeps the retention appendix");

    const down = await fetch(`${h.base}/readyz`);
    assert.equal(down.status, 503, "readiness answers 503 while PostgreSQL is unavailable");
    const downBody = await down.json();
    assert.equal(downBody.ok, false);
    assert.ok(downBody.reasons.some((r) => r.startsWith("store:")), `reasons name the store: ${JSON.stringify(downBody.reasons)}`);
    assert.match(downBody.reasons.join(" "), /ECONNREFUSED/);
    const storeCheck = downBody.checks.find((c) => c.name === "store");
    assert.equal(storeCheck.ok, false);
    assert.equal(storeCheck.backend, "postgres");
    assert.equal(downBody.checks.find((c) => c.name === "stats_store").ok, true);

    pgUp = true; // PostgreSQL answers again
    const recovered = await fetch(`${h.base}/readyz`);
    assert.equal(recovered.status, 200, "readiness returns to 200 once PostgreSQL answers again");
    const recoveredBody = await recovered.json();
    assert.equal(recoveredBody.ok, true);
    assert.deepEqual(recoveredBody.reasons, []);
    assert.equal(recoveredBody.checks.find((c) => c.name === "store").ok, true);
  } finally {
    await h.close();
  }
});

test("A1 observer: registry upstream down drives /readyz 503 with reason and recovers to 200", async () => {
  let registryDown = true;
  const registry = await listen((req, res) => {
    const up = req.url === "/healthz" && !registryDown;
    res.writeHead(up ? 200 : 503, { "content-type": "application/json" });
    res.end(up ? '{"ok":true}' : '{"ok":false}');
  });
  const h = await observerHarness({ extra: { registryUrl: registry.base, registryToken: "rt", pollIntervalMs: 10 ** 9 } });
  try {
    assert.equal((await fetch(`${h.base}/healthz`)).status, 200, "liveness stays 200 while the upstream is down");
    const down = await fetch(`${h.base}/readyz`);
    assert.equal(down.status, 503);
    const downBody = await down.json();
    assert.ok(downBody.reasons.includes("registry: status 503"), JSON.stringify(downBody.reasons));
    assert.equal(downBody.checks.find((c) => c.name === "registry").ok, false);

    registryDown = false;
    const up = await fetch(`${h.base}/readyz`);
    assert.equal(up.status, 200);
    assert.deepEqual((await up.json()).reasons, []);
  } finally {
    await h.close();
    await registry.close();
  }
});

test("A1 PG-dead stores: event/stats/facade stores construct without crashing and ping reports the cause", () => {
  const dir = nonTmpDir("pkt001-pg-dead-");
  const eventStore = createEventStore({ file: path.join(dir, "fleet-events.db"), pgUri: DEAD_PG });
  const cases = [
    ["event store", eventStore],
    ["stats store", createStatsStore({ pgUri: DEAD_PG })],
    ["facade store", createWanxingStore({ pgUri: DEAD_PG })],
  ];
  try {
    // Merged with us-wxd-stats-to-pg: a PG-dead event store keeps serving
    // from its explicit local degraded spool, and says so instead of crashing.
    const evStatus = eventStore.status();
    assert.equal(evStatus.state, "degraded");
    assert.equal(evStatus.fallback, "sqlite");
    for (const [label, store] of cases) {
      const ping = store.ping();
      assert.equal(ping.ok, false, `${label} ping must report the dead PostgreSQL`);
      assert.equal(ping.backend, "postgres");
      assert.match(String(ping.error), /ECONNREFUSED|connect|worker/i, `${label} error carries the cause: ${ping.error}`);
    }
  } finally {
    for (const [, s] of cases) { try { s.close(); } catch { /* already closed */ } }
  }
});

test("A1 observer: boots with PostgreSQL-backed stores unreachable (no crash), /healthz 200, /readyz 503", async () => {
  const dataRoot = path.join(tmp, `obs-pg-${rand()}`);
  const dir = nonTmpDir("pkt001-obs-pg-");
  const store = createEventStore({ file: path.join(dir, "fleet-events.db"), pgUri: DEAD_PG });
  const stats = createStatsStore({ pgUri: DEAD_PG });
  const h = await observerHarness({ dataRoot, extra: { eventStore: store, stats } });
  try {
    const live = await fetch(`${h.base}/healthz`);
    assert.equal(live.status, 200, "the process is alive even though PostgreSQL is unreachable");
    const liveBody = await live.json();
    assert.equal(liveBody.ok, true);
    assert.equal(liveBody.liveness, "alive");
    assert.equal(liveBody.degraded, true, "the degraded appendix (pkt-002) still rides on the liveness body");
    assert.ok(liveBody.degraded_reasons.some((r) => r.startsWith("stats:")));
    assert.ok(liveBody.degraded_reasons.some((r) => r.startsWith("events:")));

    const ready = await fetch(`${h.base}/readyz`);
    assert.equal(ready.status, 503);
    const body = await ready.json();
    assert.ok(body.reasons.some((r) => r.startsWith("store:") && /ECONNREFUSED/.test(r)), JSON.stringify(body.reasons));
    assert.ok(body.reasons.some((r) => r.startsWith("stats_store:") && /ECONNREFUSED/.test(r)), JSON.stringify(body.reasons));
    const storeCheck = body.checks.find((c) => c.name === "store");
    assert.equal(storeCheck.backend, "postgres");
    assert.equal(storeCheck.fallback, "sqlite");
    assert.equal(body.checks.find((c) => c.name === "stats_store").backend, "postgres");

    // /metrics still answers (scrape must not fail during a dependency outage)
    const metrics = await fetch(`${h.base}/metrics`);
    assert.equal(metrics.status, 200);
    const text = await metrics.text();
    assert.match(text, /^wanxing_observer_up 1$/m);
    assert.match(text, /^wanxing_observer_ready 0$/m);
    // A degraded event store has no rollup history back it: the cold-start
    // series is omitted rather than faked to 0.
    assert.ok(!/^wanxing_cold_wakes_total /m.test(text), "no faked cold-wake counter while the event store is degraded");
    assert.ok(!/^wanxing_queue_depth /m.test(text), "no faked queue depth while the event store is degraded");
  } finally {
    await h.close();
  }
});

test("A1 observer: PG-degraded stats store recovers through maintenancePass and /readyz returns to 200", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pkt001-stats-recover-"));
  let fail = true;
  const stats = createStatsStore({
    pgUri: "postgresql://fake/pkt001",
    openPg: () => {
      if (fail) throw new Error("pg-sync worker died before answering: connect ECONNREFUSED 127.0.0.1:1");
      return createStatsStore({ file: path.join(dir, "recovered-stats.db") });
    },
  });
  const h = await observerHarness({ extra: { stats } });
  try {
    // While PG is down the stats store is degraded (pkt-002) with a pending
    // queue; readiness names it, liveness stays 200.
    assert.equal(h.obs.statsStore.status().state, "degraded");
    const live = await fetch(`${h.base}/healthz`);
    assert.equal(live.status, 200);
    assert.equal((await live.json()).liveness, "alive");

    const down = await fetch(`${h.base}/readyz`);
    assert.equal(down.status, 503);
    const downBody = await down.json();
    assert.ok(downBody.reasons.some((r) => r.startsWith("stats_store:") && /ECONNREFUSED/.test(r)), JSON.stringify(downBody.reasons));
    const statsCheck = downBody.checks.find((c) => c.name === "stats_store");
    assert.equal(statsCheck.ok, false);
    assert.equal(statsCheck.backend, "postgres");
    assert.equal(downBody.checks.find((c) => c.name === "store").ok, true, "the healthy sqlite event store still passes");

    // PG comes back: the maintenance pass reopens + replays the queue, and
    // the very next readiness probe answers 200 without a restart.
    fail = false;
    await h.obs.maintenancePass();
    assert.equal(h.obs.statsStore.status().state, "ok");
    const recovered = await fetch(`${h.base}/readyz`);
    assert.equal(recovered.status, 200, "readiness returns to 200 once PostgreSQL answers again");
    const recoveredBody = await recovered.json();
    assert.equal(recoveredBody.ok, true);
    assert.deepEqual(recoveredBody.reasons, []);
    assert.equal(recoveredBody.checks.find((c) => c.name === "stats_store").ok, true);
  } finally {
    await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("A1 observer: stats store PG outage after boot flips /readyz 503 and recovers via maintenancePass", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pkt002-stats-runtime-"));
  let backendUp = true;
  const stats = createStatsStore({
    pgUri: "postgresql://fake/pkt002-runtime",
    openPg: () => {
      const inner = createStatsStore({ file: path.join(dir, `stats-${rand()}.db`) });
      return new Proxy(inner, {
        get(target, prop) {
          if (prop === "ping") {
            return () => (backendUp
              ? { ok: true, backend: "postgres" }
              : { ok: false, backend: "postgres", error: "connect ECONNREFUSED 127.0.0.1:1" });
          }
          const v = target[prop];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
    },
  });
  const h = await observerHarness({ extra: { stats } });
  try {
    assert.equal((await fetch(`${h.base}/readyz`)).status, 200, "ready while the stats backend answers");

    // PostgreSQL becomes unreachable after a healthy boot: the live readiness
    // probe must notice through the inner store instead of trusting the last
    // successful open; liveness stays 200.
    backendUp = false;
    assert.equal((await fetch(`${h.base}/healthz`)).status, 200);
    const down = await fetch(`${h.base}/readyz`);
    assert.equal(down.status, 503);
    const downBody = await down.json();
    assert.ok(downBody.reasons.some((r) => r.startsWith("stats_store:") && /ECONNREFUSED/.test(r)), JSON.stringify(downBody.reasons));
    assert.equal(downBody.checks.find((c) => c.name === "stats_store").ok, false);
    assert.equal(h.obs.statsStore.status().state, "degraded");

    // Recovery reopens PG through the maintenance pass; the next probe is 200.
    backendUp = true;
    await h.obs.maintenancePass();
    assert.equal(h.obs.statsStore.status().state, "ok");
    const recovered = await fetch(`${h.base}/readyz`);
    assert.equal(recovered.status, 200);
    assert.deepEqual((await recovered.json()).reasons, []);
  } finally {
    await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── A2: fleet-observer Prometheus metrics ────────────────────────────────────

test("A2 observer /metrics: Prometheus text with active leases, queue depth and cold-start wakes", async () => {
  const base = 1_800_100_000_000;
  const hourStart = Math.floor(base / 3_600_000) * 3_600_000;
  const clock = makeClock(hourStart + 20 * 60_000);
  const h = await observerHarness({ clock });
  try {
    // A declared workload plus one active lease on the runtime plane.
    const dec = await fetch(`${h.base}/api/fleet/v1/workloads`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        id: "wx-metrics", kind: "agent-service", display_name: "Metrics Demo", owner: "platform",
        tenant: "tenant-a", entry_url: "http://127.0.0.1:1/",
        requirements: { health_url: "/health", timeout_ms: 5000, concurrency: 4, replicas: 1 },
      }),
    });
    assert.equal(dec.status, 201);
    const lease = await fetch(`${h.base}/api/fleet/v1/leases`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ workload_id: "wx-metrics", tenant: "tenant-a", holder: "runner-1", ttl_ms: 60_000 }),
    });
    assert.equal(lease.status, 201);

    // Queueing: freshest cell_stats snapshot per cell inside the 30-minute
    // window; a fresher snapshot for the same cell supersedes the older one.
    // Cold/warm wakes: wake_ms > 0 is a cold wake, 0 is warm (wakeClassOf).
    const ev = (over = {}) => ({
      id: ulid(clock.now()), source: "cell-sampler", agent: "cell:a@x.test", runner: null,
      kind: "cell_stats", ts: clock.now(), payload: {}, ...over,
    });
    const ing = await fetch(`${h.base}/ingest`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        events: [
          ev({ payload: { executions: { running: 1, queued: 2 } } }),
          ev({ agent: "cell:b@x.test", payload: { executions: { running: 0, queued: 1 } } }),
          ev({ ts: clock.now() + 1000, payload: { executions: { running: 0, queued: 4 } } }),
          ev({
            id: ulid(clock.now() + 1), source: "runner:cheap1", agent: "packs-metrics-deployments-a",
            runner: "cheap1", kind: "turn_started", ts: clock.now() - 1_000, payload: { wake_ms: 700, session: "s-cold" },
          }),
          ev({
            id: ulid(clock.now() + 2), source: "runner:cheap1", agent: "packs-metrics-deployments-a",
            runner: "cheap1", kind: "turn_ended", ts: clock.now() - 900, payload: { outcome: "ok", duration_ms: 500, session: "s-cold" },
          }),
          ev({
            id: ulid(clock.now() + 3), source: "runner:cheap1", agent: "packs-metrics-deployments-a",
            runner: "cheap1", kind: "turn_started", ts: clock.now() - 800, payload: { wake_ms: 0, session: "s-warm" },
          }),
          ev({
            id: ulid(clock.now() + 4), source: "runner:cheap1", agent: "packs-metrics-deployments-a",
            runner: "cheap1", kind: "turn_ended", ts: clock.now() - 700, payload: { outcome: "ok", duration_ms: 200, session: "s-warm" },
          }),
        ],
      }),
    });
    assert.equal(ing.status, 200);
    await h.obs.rollupPass(48);

    const res = await fetch(`${h.base}/metrics`);
    assert.equal(res.status, 200);
    const contentType = res.headers.get("content-type") ?? "";
    assert.match(contentType, /text\/plain/);
    assert.match(contentType, /version=0\.0\.4/);
    const text = await res.text();
    for (const line of text.trim().split("\n")) {
      assert.ok(
        line.startsWith("#") || /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{[^}]*\})? -?[0-9.eE+-]+$/.test(line),
        `not valid Prometheus text: ${line}`,
      );
    }
    assert.match(text, /^# HELP wanxing_active_leases /m);
    assert.match(text, /^# TYPE wanxing_active_leases gauge$/m);
    assert.match(text, /^wanxing_observer_up 1$/m);
    assert.match(text, /^wanxing_observer_ready 1$/m);
    assert.match(text, /^wanxing_active_leases 1$/m);
    assert.match(text, /^wanxing_queue_depth 5$/m, "cell a's freshest snapshot (4) + cell b (1)");
    assert.match(text, /^wanxing_cold_wakes_total 1$/m);
    assert.match(text, /^wanxing_warm_wakes_total 1$/m);
  } finally {
    await h.close();
  }
});

// ── A1/A2: wanxing-facade liveness/readiness + metrics ───────────────────────

async function facadeHarness({ store = null } = {}) {
  const state = { packsDown: false, registryDown: false, subDown: false };
  const packsApp = express();
  packsApp.get("/api/packs/internal/deployments", (req, res) => {
    if (req.headers.authorization !== "Bearer svc-tok") return res.status(401).json({ error: "auth required" });
    if (state.packsDown) return res.status(503).json({ error: "packs internal unavailable" });
    res.json({ deployments: [{ packId: "Pk1", agentId: "heal", agentPath: "/packs/Pk1/heal", version: 1 }] });
  });
  const packs = await listen(packsApp);
  const registry = await listen((_req, res) => {
    if (state.registryDown) {
      res.writeHead(503, { "content-type": "application/json" });
      return res.end('{"ok":false}');
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  const sub2api = {
    degraded: () => false,
    async selfCheck() {
      return state.subDown ? { ok: false, reason: "sub2api admin self-check 503" } : { ok: true };
    },
  };
  const storeInstance = store ?? createWanxingStore({ file: path.join(tmp, `facade-${rand()}.db`) });
  const dataRoot = path.join(tmp, `facade-root-${rand()}`);
  mkdirSync(dataRoot, { recursive: true });
  const app = express();
  registerWanxingRoutes(app, {
    dataRoot,
    env: {
      PACKS_INTERNAL_BASE_URL: packs.base,
      AGENT_SERVING_REGISTRY_URL: registry.base,
      AGENT_SERVING_REGISTRY_TOKEN: "svc-tok",
      AGENT_SERVING_BACKEND_TOKEN: "back-tok",
    },
    store: storeInstance,
    sub2api,
  });
  const srv = http.createServer(app);
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  let closed = false;
  return {
    base, state,
    async close() {
      if (closed) return;
      closed = true;
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
      await packs.close();
      await registry.close();
    },
  };
}

test("A1 facade: upstream outage keeps /healthz 200, flips /readyz 503 with reason, recovers to 200", async () => {
  const h = await facadeHarness();
  try {
    const liveOk = await fetch(`${h.base}/healthz`);
    assert.equal(liveOk.status, 200);
    assert.equal((await liveOk.json()).ok, true);
    const readyOk = await fetch(`${h.base}/readyz`);
    assert.equal(readyOk.status, 200);
    assert.deepEqual((await readyOk.json()).reasons, []);

    // sub2api upstream unavailable
    h.state.subDown = true;
    assert.equal((await fetch(`${h.base}/healthz`)).status, 200, "liveness never follows a dependency outage");
    const sub503 = await fetch(`${h.base}/readyz`);
    assert.equal(sub503.status, 503);
    const subBody = await sub503.json();
    assert.equal(subBody.ok, false);
    assert.ok(subBody.reasons.some((r) => r.startsWith("sub2api:")), JSON.stringify(subBody.reasons));
    assert.equal(subBody.checks.find((c) => c.name === "sub2api").ok, false);
    h.state.subDown = false;
    assert.equal((await fetch(`${h.base}/readyz`)).status, 200, "readiness returns to 200 once sub2api answers again");

    // registry upstream unavailable
    h.state.registryDown = true;
    assert.equal((await fetch(`${h.base}/healthz`)).status, 200);
    const reg503 = await fetch(`${h.base}/readyz`);
    assert.equal(reg503.status, 503);
    assert.ok((await reg503.json()).reasons.some((r) => r.startsWith("registry:")), "reasons name the registry");
    h.state.registryDown = false;
    assert.equal((await fetch(`${h.base}/readyz`)).status, 200);

    // packs upstream unavailable (live probe reads past a warm bookkeeping cache)
    h.state.packsDown = true;
    assert.equal((await fetch(`${h.base}/healthz`)).status, 200);
    const packs503 = await fetch(`${h.base}/readyz`);
    assert.equal(packs503.status, 503);
    assert.ok((await packs503.json()).reasons.some((r) => r.startsWith("packs:")), "reasons name packs");
    h.state.packsDown = false;
    assert.equal((await fetch(`${h.base}/readyz`)).status, 200);
  } finally {
    await h.close();
  }
});

test("A1 facade: dead PostgreSQL facade store answers /healthz 200 and /readyz 503 (store reason)", async () => {
  const deadStore = createWanxingStore({ pgUri: DEAD_PG });
  const h = await facadeHarness({ store: deadStore });
  try {
    assert.equal((await fetch(`${h.base}/healthz`)).status, 200);
    const ready = await fetch(`${h.base}/readyz`);
    assert.equal(ready.status, 503);
    const body = await ready.json();
    assert.ok(body.reasons.some((r) => r.startsWith("store:") && /ECONNREFUSED/.test(r)), JSON.stringify(body.reasons));
  } finally {
    await h.close();
  }
});

test("A2 facade /metrics: Prometheus text exposes liveness, readiness and per-dependency checks", async () => {
  const h = await facadeHarness();
  try {
    const res = await fetch(`${h.base}/metrics`);
    assert.equal(res.status, 200);
    const contentType = res.headers.get("content-type") ?? "";
    assert.match(contentType, /text\/plain/);
    assert.match(contentType, /version=0\.0\.4/);
    const text = await res.text();
    assert.match(text, /^# TYPE wanxing_facade_up gauge$/m);
    assert.match(text, /^wanxing_facade_up 1$/m);
    assert.match(text, /^wanxing_facade_ready 1$/m);
    for (const check of ["store", "sub2api", "registry", "packs"]) {
      assert.match(text, new RegExp(`^wanxing_facade_check_ok\\{check="${check}"\\} 1$`, "m"));
    }

    h.state.subDown = true;
    const degraded = await (await fetch(`${h.base}/metrics`)).text();
    assert.match(degraded, /^wanxing_facade_ready 0$/m);
    assert.match(degraded, /^wanxing_facade_check_ok\{check="sub2api"\} 0$/m);
  } finally {
    await h.close();
  }
});

test("renderPrometheus: one HELP/TYPE per metric, labels escaped, non-finite values omitted", () => {
  const text = renderPrometheus([
    { name: "demo_ok", help: "A demo", type: "gauge", value: 1 },
    { name: "demo_check", help: "Check", value: 1, labels: { check: 'a"b\\c' } },
    { name: "demo_check", help: "Check", value: 0, labels: { check: "other" } },
    { name: "demo_omitted", value: Number.NaN },
  ]);
  assert.equal((text.match(/# HELP demo_check/g) ?? []).length, 1);
  assert.equal((text.match(/# TYPE demo_check/g) ?? []).length, 1);
  assert.match(text, /^demo_check\{check="a\\"b\\\\c"\} 1$/m);
  assert.match(text, /^demo_check\{check="other"\} 0$/m);
  assert.ok(!text.includes("demo_omitted"));
  assert.ok(text.endsWith("\n"));
});
// ── A3: /metrics scrape cache (short TTL + single flight) ────────────────────

test("A3 observer /metrics: short-TTL cache serves repeat scrapes, coalesces concurrent ones, and refreshes on expiry", async () => {
  const base = 1_800_200_000_000;
  const clock = makeClock(base);
  const dataRoot = path.join(tmp, `obs-metrics-cache-${rand()}`);
  const rawStore = createEventStore({ file: path.join(dataRoot, "events.db") });
  let coldWakeReads = 0;
  // Count how many times one scrape's store read actually runs: the cache is
  // supposed to collapse scrapes onto it, so the count IS the assertion.
  const countingStore = new Proxy(rawStore, {
    get(target, prop) {
      if (prop === "rollupColdWakesTotal") {
        return () => {
          coldWakeReads += 1;
          return target.rollupColdWakesTotal();
        };
      }
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const h = await observerHarness({ clock, dataRoot, extra: { eventStore: countingStore } });
  try {
    const first = await fetch(`${h.base}/metrics`);
    const firstBody = await first.text();
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("x-wanxing-metrics-cache"), "miss");
    assert.match(firstBody, /wanxing_observer_ready 1/, "a healthy observer reports ready=1");
    assert.equal(coldWakeReads, 1, "the first scrape reads through");

    // Same clock: a scraper retrying immediately gets the cached body, not a
    // second dependency probe + store read.
    const second = await fetch(`${h.base}/metrics`);
    const secondBody = await second.text();
    assert.equal(second.headers.get("x-wanxing-metrics-cache"), "hit");
    assert.equal(second.headers.get("x-wanxing-metrics-age-ms"), "0");
    assert.equal(secondBody, firstBody, "a cache hit returns the identical body");
    assert.equal(coldWakeReads, 1, "a cache hit does not touch the store");

    // Expiry: past the TTL the scrape recomputes and sees new data. A lease
    // taken inside the window must show up in the refreshed body.
    clock.advance(2_000);
    const dec = await fetch(`${h.base}/api/fleet/v1/workloads`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        id: "wx-cache", kind: "agent-service", display_name: "Cache Demo", owner: "platform",
        tenant: "tenant-a", entry_url: "http://127.0.0.1:1/",
        requirements: { health_url: "/health", timeout_ms: 5000, concurrency: 2, replicas: 1 },
      }),
    });
    assert.equal(dec.status, 201);
    const lease = await fetch(`${h.base}/api/fleet/v1/leases`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ workload_id: "wx-cache", tenant: "tenant-a", holder: "runner-cache", ttl_ms: 120_000 }),
    });
    assert.equal(lease.status, 201);
    const third = await fetch(`${h.base}/metrics`);
    const thirdBody = await third.text();
    assert.equal(third.headers.get("x-wanxing-metrics-cache"), "miss", "past the TTL the scrape reads through again");
    assert.equal(coldWakeReads, 2);
    assert.match(thirdBody, /wanxing_active_leases 1/, "the refreshed body carries the lease taken inside the window");

    // A burst inside one fence: every answer is the one cached body and the
    // store is read once, no matter how many scrapes land.
    clock.advance(5_000);
    const before = coldWakeReads;
    const burst = await Promise.all(Array.from({ length: 5 }, () => fetch(`${h.base}/metrics`)));
    const bodies = await Promise.all(burst.map((r) => r.text()));
    assert.ok(burst.every((r) => r.status === 200));
    assert.ok(new Set(bodies).size === 1, "a burst returns one identical body");
    assert.equal(coldWakeReads - before, 1, `five scrapes in one fence ran one store read (ran ${coldWakeReads - before})`);
  } finally {
    await h.close();
  }

  // Single flight proper: a scrape whose dependency probe is slow (a registry
  // upstream that takes 60ms) is still in flight when the next scrapes arrive,
  // so they ride the same read instead of starting their own.
  const clock3 = makeClock(base);
  const dataRoot3 = path.join(tmp, `obs-metrics-coalesce-${rand()}`);
  const rawStore3 = createEventStore({ file: path.join(dataRoot3, "events.db") });
  let reads3 = 0;
  const counting3 = new Proxy(rawStore3, {
    get(target, prop) {
      if (prop === "rollupColdWakesTotal") {
        return () => {
          reads3 += 1;
          return target.rollupColdWakesTotal();
        };
      }
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const slowFetch = async () => {
    await new Promise((r) => setTimeout(r, 60));
    return { ok: true, status: 200 };
  };
  const h3 = await observerHarness({
    clock: clock3,
    dataRoot: dataRoot3,
    extra: { eventStore: counting3, registryUrl: "http://registry.test", fetchImpl: slowFetch },
  });
  try {
    const burst3 = await Promise.all(Array.from({ length: 4 }, () => fetch(`${h3.base}/metrics`)));
    const bodies3 = await Promise.all(burst3.map((r) => r.text()));
    assert.ok(burst3.every((r) => r.status === 200));
    assert.ok(new Set(bodies3).size === 1, "coalesced scrapes share one body");
    const coalesced = burst3.filter((r) => r.headers.get("x-wanxing-metrics-coalesced") === "1").length;
    assert.ok(coalesced >= 1, `at least one scrape rode the in-flight read (saw ${coalesced})`);
    assert.equal(reads3, 1, `one in-flight read served the whole burst (ran ${reads3})`);
  } finally {
    await h3.close();
  }

  // Cache disabled (metricsCacheMs: 0): every scrape reads through, which is the
  // behaviour tests and debugging rely on.
  const clock2 = makeClock(base);
  const dataRoot2 = path.join(tmp, `obs-metrics-nocache-${rand()}`);
  const rawStore2 = createEventStore({ file: path.join(dataRoot2, "events.db") });
  let reads2 = 0;
  const counting2 = new Proxy(rawStore2, {
    get(target, prop) {
      if (prop === "rollupColdWakesTotal") {
        return () => {
          reads2 += 1;
          return target.rollupColdWakesTotal();
        };
      }
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const h2 = await observerHarness({ clock: clock2, dataRoot: dataRoot2, extra: { eventStore: counting2, metricsCacheMs: 0 } });
  try {
    await (await fetch(`${h2.base}/metrics`)).text();
    await (await fetch(`${h2.base}/metrics`)).text();
    assert.equal(reads2, 2, "with the cache disabled every scrape reads through");
  } finally {
    await h2.close();
  }
});
