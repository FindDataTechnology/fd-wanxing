#!/usr/bin/env node
// ── fleet-observer tests (add-fleet-event-backbone 1.x, 2.x, 4.1, 5.x) ──────
//
// In-process suite against createObserver with a tmp data root: ingest auth
// and idempotency, retention, rollup idempotence and buckets, board fields
// (five-state synthesis, dual runner, wake percentiles, lag bases, settled
// pending), timeline, and the bookkeeper's registry diff (baseline,
// deploy/undeploy/upgrade/pause, empty-flap guard).
//
//   node --test scripts/test-fleet-observer.mjs

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");
const { ulid } = await import("../services/fleet-observer/ulid.js");
const { diffRows } = await import("../services/fleet-observer/bookkeeper.js");

const tmp = mkdtempSync(path.join(tmpdir(), "fleet-observer-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "test-token";
let clockMs = 1_800_001_234_567; // mid-hour base (events "before now" stay in the same rollup hour)
const now = () => clockMs;

function harness({ registry = null, ...extra } = {}) {
  const obs = createObserver({
    dataRoot: path.join(tmp, `d-${Math.random().toString(36).slice(2)}`),
    ingestToken: TOKEN,
    now,
    ...(registry ? { registryUrl: "https://reg.test", registryToken: "rt", fetchImpl: registry, pollIntervalMs: 10 ** 9 } : {}),
    ...extra,
  });
  const srv = http.createServer(obs.app);
  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => resolve({ obs, srv, base: `http://127.0.0.1:${srv.address().port}` }));
  });
}

const ev = (over = {}) => ({
  id: ulid(now()), source: "runner:cheap1", agent: "packs-p1-deployments-a1",
  runner: "cheap1", kind: "turn_started", ts: now(), payload: {}, ...over,
});

async function post(base, body, token = TOKEN) {
  return fetch(`${base}/ingest`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: token ? `Bearer ${token}` : "" },
    body: JSON.stringify(body),
  });
}

test("ingest: auth gate, batch validation, idempotent replay", async () => {
  const { obs, srv, base } = await harness();
  try {
    assert.equal((await post(base, { events: [ev()] }, "")).status, 401);
    assert.equal((await post(base, { events: [ev()] }, "wrong")).status, 401);
    assert.equal((await post(base, {})).status, 400);
    assert.equal((await post(base, { events: [{ id: "x", source: "s", agent: "a", kind: "nope", ts: 1 }] })).status, 400);

    const e1 = ev();
    const e2 = ev();
    const r1 = await post(base, { events: [e1, e2] });
    assert.deepEqual(await r1.json(), { accepted: 2, duplicates: 0 });
    // at-least-once replay of the SAME batch → zero new rows
    const r2 = await post(base, { events: [e1, e2] });
    const j2 = await r2.json();
    assert.equal(j2.accepted + j2.duplicates, 2);
    assert.equal(j2.accepted, 0);
  } finally {
    obs.close(); srv.close();
  }
});

test("rollup: buckets exact and recompute idempotent; retention keeps rollups", async () => {
  const { obs, srv, base } = await harness();
  try {
    const t0 = now();
    await post(base, { events: [
      ev({ kind: "turn_started", ts: t0 - 1000, payload: { wake_ms: 100 } }),
      ev({ kind: "turn_started", ts: t0 - 900, payload: { wake_ms: 900 } }),
      ev({ kind: "turn_started", ts: t0 - 950, payload: { wake_ms: 500 } }),
      ev({ kind: "turn_ended", ts: t0 - 500, payload: { outcome: "ok", duration_ms: 500 } }),
      ev({ kind: "turn_ended", ts: t0 - 400, payload: { outcome: "error", duration_ms: 100 } }),
      ev({ kind: "settled", ts: t0 - 300, payload: { minutes_billed: 1, usd: 0.5, settlement_status: "settled" } }),
      ev({ kind: "budget_killed", ts: t0 - 200, payload: {} }),
      ev({ kind: "paused", ts: t0 - 660_000 }),
      ev({ kind: "resumed", ts: t0 - 60_000 }),
      ev({ kind: "reaped", ts: t0 - 10, payload: { reason: "budget" } }),
    ] });
    const pass1 = await obs.rollupPass(48);
    assert.ok(pass1.agents >= 1);
    const key = new Date(t0).toISOString().slice(0, 13) + ":00";
    const rows1 = obs.store.rollupRows([key]);
    const r = rows1.find((x) => x.agent === "packs-p1-deployments-a1");
    assert.deepEqual(
      { turns: r.turns, errors: r.errors, kills: r.budget_kills },
      { turns: 2, errors: 1, kills: 1 },
    );
    assert.equal(r.wake_p50_ms, 500);
    assert.equal(r.wake_p95_ms, 900);
    assert.ok(r.paused_minutes > 9 && r.paused_minutes <= 10.5, `paused_minutes=${r.paused_minutes}`);
    // idempotent recompute: same values, not doubled
    await obs.rollupPass(48);
    const r2 = obs.store.rollupRows([key]).find((x) => x.agent === "packs-p1-deployments-a1");
    assert.equal(r2.turns, r.turns);
    // retention removes old raw rows but keeps rollups
    clockMs += 20 * 24 * 3600_000;
    const deleted = obs.store.retain(now(), 14 * 24 * 3600_000);
    assert.ok(deleted >= 10);
    assert.ok(obs.store.rollupRows([key]).length > 0);
  } finally {
    obs.close(); srv.close(); clockMs = 1_800_001_234_567;
  }
});

test("board: short-TTL cache + single-flight collapses concurrent polls", async () => {
  const { obs, srv, base } = await harness({ boardCacheMs: 60_000 });
  try {
    await post(base, { events: [ev({ kind: "state_changed", payload: { to: "serving" } })] });
    const call = () => fetch(`${base}/api/fleet/v1/board`, { headers: { authorization: `Bearer ${TOKEN}` } }).then((r) => r.json());
    const [a, b, c] = await Promise.all([call(), call(), call()]);
    assert.equal(a.agents_total, 1);
    const genAt = (x) => x.capacity.generated_at;
    assert.equal(genAt(a), genAt(b), "concurrent polls share one snapshot");
    assert.equal(genAt(b), genAt(c));

    clockMs += 100;
    await post(base, { events: [ev({ agent: "packs-new-agent", kind: "state_changed", payload: { to: "serving" } })] });
    const cached = await call();
    assert.equal(genAt(cached), genAt(a), "within TTL the cached snapshot is served");
    assert.equal(cached.agents_total, 1);

    clockMs += 60_000;
    // Stale-while-revalidate: the first read past TTL returns the last good
    // snapshot immediately and refreshes in the background.
    const stale = await call();
    assert.equal(genAt(stale), genAt(a), "past TTL the poll is served the stale snapshot without waiting");
    assert.equal(stale.agents_total, 1);
    let fresh = stale;
    for (let i = 0; i < 200 && genAt(fresh) <= genAt(a); i++) {
      await new Promise((r) => setTimeout(r, 20));
      fresh = await call();
    }
    assert.ok(genAt(fresh) > genAt(a), "the background refresh replaces the snapshot");
    assert.equal(fresh.agents_total, 2);
  } finally { obs.close(); srv.close(); }
});

test("board: five-state synthesis, dual runner, wake, lag bases, settled pending", async () => {
  const { obs, srv, base } = await harness();
  try {
    const t0 = now();
    const mk = (agent, over = {}) => ev({ agent, runner: over.runner ?? "cheap1", ...over });
    await post(base, { events: [
      mk("packs-a-deployments-agent", { kind: "deployed", ts: t0 - 700 }), // agent A exists
      mk("packs-a-deployments-agent", { kind: "state_changed", ts: t0 - 500, payload: { from: "starting", to: "resident" } }),
      mk("packs-b-deployments-agent", { kind: "state_changed", ts: t0 - 500, payload: { from: "warm", to: "paused" } }),
      mk("packs-c-deployments-agent", { kind: "turn_started", ts: t0 - 400, payload: { wake_ms: 700 } }),
      mk("packs-d-deployments-agent", { kind: "settled", ts: t0 - 300, payload: { settlement_status: "pending", usd: 1.25, minutes_billed: 2 } }),
      mk("packs-a-deployments-agent", { kind: "runner_stats", ts: t0 - 100, runner: "cheap1", payload: { budget_mb: 300, budget_mb_limit: 512, children: 2 } }),
      mk("packs-a-deployments-agent", { kind: "runner_stats", ts: t0 - 90, runner: "cheap2", payload: { budget_mb: 100, budget_mb_limit: 512, children: 1 } }),
    ] });
    const board = await (await fetch(`${base}/api/fleet/v1/board`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(board.agents_total, 4);
    assert.deepEqual(
      { serving: board.states.serving, resident: board.states.resident, paused: board.states.paused },
      { serving: 1, resident: 1, paused: 1 },
    );
    assert.equal(board.wake_ms.p50, 700);
    assert.equal(board.settled_pending.count, 1);
    assert.equal(board.settled_pending.usd, 1.25);
    // dual runner: both stats present, grouped by runner identity
    assert.ok(board.runners.cheap1 && board.runners.cheap2);
    assert.equal(board.runners.cheap2.children, 1);
    // lag: both bases present; arrival age uses the observer clock
    const lag = board.ingest_lag.find((l) => l.source === "runner:cheap1");
    assert.ok(lag && lag.event_age_ms > 0 && lag.arrival_age_ms >= 0);
    // board without token → 401
    assert.equal((await fetch(`${base}/api/fleet/v1/board`)).status, 401);
  } finally {
    obs.close(); srv.close();
  }
});

test("timeline: agent-scoped, desc, since/limit honored", async () => {
  const { obs, srv, base } = await harness();
  try {
    const t0 = now();
    await post(base, { events: [
      ev({ kind: "deployed", ts: t0 - 3000 }),
      ev({ kind: "woken", ts: t0 - 2000 }),
      ev({ kind: "turn_started", ts: t0 - 1000, trace_id: "tr-1" }),
      ev({ kind: "turn_ended", ts: t0 - 500, trace_id: "tr-1", payload: { duration_ms: 500, outcome: "ok" } }),
      ev({ agent: "packs-other-deployments-agent", kind: "deployed", ts: t0 - 400 }),
    ] });
    const tl = await (await fetch(`${base}/api/fleet/v1/agents/packs-p1-deployments-a1/timeline?limit=2`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(tl.events.length, 2);
    assert.ok(tl.events[0].ts >= tl.events[1].ts);
    assert.ok(tl.events.every((e) => e.agent === "packs-p1-deployments-a1"));
    const since = await (await fetch(`${base}/api/fleet/v1/agents/packs-p1-deployments-a1/timeline?since=${t0 - 1500}`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.ok(since.events.every((e) => e.ts >= t0 - 1500));
    // turn events carry the trace_id reference, never turn content
    assert.equal(since.events.find((e) => e.kind === "turn_started")?.trace_id, "tr-1");
  } finally {
    obs.close(); srv.close();
  }
});

// ── bookkeeper: registry-list diff synthesis ─────────────────────────────────

const entry = (id, over = {}) => ({
  path: `/packs/${id}/deployments/agent`,
  name: `A ${id}`,
  is_enabled: true,
  supported_protocol: "a2a",
  metadata: { packId: id, packVersion: "1", ...(over.metadata ?? {}) },
  ...over,
});

function regServer() {
  let doc = { agents: [] };
  const impl = async (url) => {
    if (!String(url).includes("/api/agents")) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(doc), { status: 200 });
  };
  return { impl, set: (agents) => (doc = { agents }) };
}

test("bookkeeper: baseline silent, then deploy/upgrade/pause/undeploy; empty-flap guarded", async () => {
  const reg = regServer();
  const { obs, srv, base } = await harness({ registry: reg.impl });
  try {
    // first poll = baseline, emits nothing
    reg.set([entry("p1")]);
    await obs.bookkeeper.poll();
    assert.equal(obs.store.rawSince(0).length, 0);

    // deploy p2, pause p1 → 3 events (deployed + paused + nothing for p1 identity)
    reg.set([entry("p1", { metadata: { packId: "p1", packVersion: "1", paused: true } }), entry("p2")]);
    await obs.bookkeeper.poll();
    let evs = obs.store.rawSince(0).map((e) => `${e.kind}:${e.agent}`);
    assert.ok(evs.includes("deployed:packs-p2-deployments-agent"));
    assert.ok(evs.includes("paused:packs-p1-deployments-agent"));

    // upgrade p2 (version bump) + resume p1
    reg.set([entry("p1"), entry("p2", { metadata: { packId: "p2", packVersion: "2" } })]);
    await obs.bookkeeper.poll();
    evs = obs.store.rawSince(0).map((e) => `${e.kind}:${e.agent}`);
    assert.ok(evs.includes("resumed:packs-p1-deployments-agent"));
    const up = evs.filter((x) => x.startsWith("deployed:packs-p2")).length;
    assert.equal(up, 2); // initial deploy + upgrade re-announce

    // empty registry list after a healthy snapshot: flap, no mass undeploy
    reg.set([]);
    await obs.bookkeeper.poll();
    assert.ok(!obs.store.rawSince(0).some((e) => e.kind === "undeployed"));

    // confirmed removal (non-empty next read without p2): undeployed fires
    reg.set([entry("p1")]);
    await obs.bookkeeper.poll();
    assert.ok(obs.store.rawSince(0).some((e) => e.kind === "undeployed" && e.agent === "packs-p2-deployments-agent"));
    assert.equal(obs.bookkeeper.knownSet().size, 1);
  } finally {
    obs.close(); srv.close();
  }
});

test("diffRows: buckets + canonical compare (shared copy of paas logic)", () => {
  const d = diffRows(
    [{ path: "/a", v: 1 }, { path: "/b", v: 2 }],
    [{ path: "/a", v: 1 }, { v: 2, path: "/b" }, { path: "/c", v: 3 }],
    (r) => r.path,
  );
  assert.equal(d.added.length, 1);
  assert.equal(d.removed.length, 0);
  assert.equal(d.changed.length, 0);
});

// ── add-mission-board: mission events ingest + board synthesis ───────────────

test("add-mission-board: mission transitions ingest and synthesize onto the board", async () => {
  const { obs, srv, base } = await harness();
  try {
    const msn = (kind, over = {}) => ev({ kind, ...over });
    // The pre-change reject surface: unknown mission kinds still refuse.
    assert.equal((await post(base, { events: [msn("mission.unknown")] })).status, 400);
    const ok = await post(base, { events: [
      msn("mission.submitted", { id: ulid(now()), payload: { mission: "msn_a", owner: "o@x.y" } }),
      msn("mission.planning", { id: ulid(now()), payload: { mission: "msn_a", owner: "o@x.y" } }),
      msn("mission.executing", { id: ulid(now()), payload: { mission: "msn_a", owner: "o@x.y" } }),
      msn("mission.reported", { id: ulid(now()), payload: { mission: "msn_a", owner: "o@x.y", spent: 5 } }),
    ] });
    assert.equal(ok.status, 200);
    const r = await fetch(`${base}/api/fleet/v1/board`, { headers: { authorization: `Bearer ${TOKEN}` } });
    const board = await r.json();
    assert.equal(board.missions.length, 1);
    const m = board.missions[0];
    assert.equal(m.id, "msn_a");
    assert.equal(m.status, "reported");
    assert.equal(m.spent, 5);
    assert.deepEqual(m.trail, ["submitted", "planning", "executing", "reported"]);
  } finally {
    obs.close(); srv.close();
  }
});

test("add-mission-board: an empty window keeps the missions segment present", async () => {
  const { obs, srv, base } = await harness();
  try {
    const r = await fetch(`${base}/api/fleet/v1/board`, { headers: { authorization: `Bearer ${TOKEN}` } });
    const board = await r.json();
    assert.deepEqual(board.missions, []);
  } finally {
    obs.close(); srv.close();
  }
});

// ── add-fleet-cell-views: cell short-term telemetry on the board ────────────

test("add-fleet-cell-views: cell_stats ingest and synthesize cells/shortterm", async () => {
  const { obs, srv, base } = await harness();
  try {
    // A resident-agent turn keeps the legacy scopes alive alongside the new kind.
    await post(base, { events: [ev()] });
    await post(base, {
      events: [
        ev({ id: ulid(now()), source: "cell-sampler", agent: "cell:a@x.test", runner: null, kind: "cell_stats", payload: { jobs: 3, executions: { running: 1, queued: 2 }, workers: { cap: 4, busy: 1, idle: 3 }, recent: { done: 5, failed: 1, interrupted: 0 }, agentBusy: true } }),
        ev({ id: ulid(now()), source: "cell-sampler", agent: "cell:b@x.test", runner: null, kind: "cell_stats", payload: { jobs: 0, executions: { running: 0, queued: 1 }, workers: { cap: 0, busy: 0, idle: 0 }, recent: { done: 0, failed: 0, interrupted: 0 }, agentBusy: false } }),
        // fresher snapshot for the SAME cell wins (latest-wins watermark)
        ev({ id: ulid(now()), source: "cell-sampler", agent: "cell:a@x.test", runner: null, kind: "cell_stats", ts: now() + 1000, payload: { jobs: 3, executions: { running: 0, queued: 0 }, workers: { cap: 4, busy: 0, idle: 3 }, recent: { done: 6, failed: 1, interrupted: 0 }, agentBusy: false } }),
      ],
    });
    const r = await fetch(`${base}/api/fleet/v1/board`, { headers: { authorization: `Bearer ${TOKEN}` } });
    const b = await r.json();
    assert.deepEqual(Object.keys(b.cells).sort(), ["cell:a@x.test", "cell:b@x.test"]);
    assert.equal(b.cells["cell:a@x.test"].jobs, 3); // freshest payload
    assert.equal(b.cells["cell:a@x.test"].executions.running, 0);
    assert.deepEqual(b.shortterm, { cells: 2, running: 0, queued: 1, workers_busy: 0, workers_idle: 3, workers_cap: 4 });
    // Resident scopes stay clean: the two cell identities never count as agents.
    assert.equal(b.agents_total, 1);
    assert.equal(b.states.unknown + b.states.serving + b.states.resident, 1);
  } finally {
    obs.shutdown?.();
    srv.close();
  }
});

test("add-fleet-cell-views: empty window keeps segments present and zero", async () => {
  const { obs, srv, base } = await harness();
  try {
    const r = await fetch(`${base}/api/fleet/v1/board`, { headers: { authorization: `Bearer ${TOKEN}` } });
    const b = await r.json();
    assert.deepEqual(b.cells, {});
    assert.deepEqual(b.shortterm, { cells: 0, running: 0, queued: 0, workers_busy: 0, workers_idle: 0, workers_cap: 0 });
  } finally {
    obs.shutdown?.();
    srv.close();
  }
});

test("add-fleet-cell-views: unknown kinds still refused (whitelist stays enumerated)", async () => {
  const { obs, srv, base } = await harness();
  try {
    const r = await post(base, { events: [ev({ kind: "cell_stat" })] }); // near-miss kind
    assert.equal(r.status, 400);
  } finally {
    obs.shutdown?.();
    srv.close();
  }
});

// ── add-fleet-cockpit-projection: cell_fleets kind + cell-fleets read face ──

test("projection: cell_fleets ingests, is synthesized latest-wins per cell, staleness flag; unknown kinds still 400", async () => {
  const { obs, srv, base } = await harness();
  try {
    // Unknown kind still refuses (whitelist enumerable).
    const bad = await post(base, { events: [ev({ kind: "cell_fleetz" })] });
    assert.equal(bad.status, 400);

    const snap = (cell, tag, ts, sampledAt = ts) => ev({
      id: ulid(ts) + tag, source: "cell-sampler", agent: cell, runner: null, kind: "cell_fleets", ts,
      payload: { v: 1, sampledAt, fleets: [{ id: `f-${cell}-${tag}`, name: "甲队", state: "active", counts: { onDuty: 2, total: 3 }, openDecisions: { count: 1, top: [{ question: "拍我吗", severity: "high", expiresAt: ts + 3600_000, memberTitle: "CEO" }] }, stream: [{ title: "CEO", status: "on_duty", at: sampledAt, source: "self", metrics: {}, summarySnip: "x" }] }] },
    });
    await post(base, {
      events: [
        snap("cell:a@x.test", "old", now() - 120_000),
        snap("cell:a@x.test", "new", now() - 10_000),
        snap("cell:b@x.test", "stale", now() - 2 * 3600_000),
      ],
    });

    const anon = await fetch(`${base}/api/fleet/v1/cell-fleets`);
    assert.equal(anon.status, 401);

    const r = await fetch(`${base}/api/fleet/v1/cell-fleets`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.deepEqual(Object.keys(b.cells).sort(), ["cell:a@x.test", "cell:b@x.test"]);

    const a = b.cells["cell:a@x.test"];
    assert.equal(a.fleets[0].id.endsWith("new"), true, "latest snapshot wins");
    assert.equal(a.stale, false);
    assert.equal(a.fleets[0].openDecisions.top[0].question, "拍我吗", "payload verbatim");

    const c = b.cells["cell:b@x.test"];
    assert.equal(c.stale, true, ">3×tick sample age reads stale");
    assert.ok(c.ageMs >= 2 * 3600_000);
  } finally {
    obs.shutdown?.();
    srv.close();
  }
});

// ── storage-longevity 1.1: progress-driven rollup catch-up ──────────────────
test("rollup progress: a rewound progress row heals the hole in one pass; kill+rerun does not double", async () => {
  const { obs, srv } = await harness();
  try {
    const t0 = now();
    // Two turns in DIFFERENT hours, 72h apart.
    const oldHour = t0 - 72 * 3600_000 - 60_000;
    obs.store.insertMany([
      { id: "old-1", source: "runner:cheap1", agent: "packs-p1-deployments-a1", kind: "turn_ended", ts: oldHour, ingested_at: t0, payload: JSON.stringify({ outcome: "ok" }) },
      { id: "now-1", source: "runner:cheap1", agent: "packs-p1-deployments-a1", kind: "turn_ended", ts: t0 - 500, ingested_at: t0, payload: JSON.stringify({ outcome: "ok" }) },
    ], t0);
    // Simulate 72h of observer downtime: progress froze at the hour of the
    // old event. Everything after it is a hole the pass must heal.
    const progressHour = new Date(oldHour).toISOString().slice(0, 13) + ":00";
    obs.store.metaSet("rollup_progress_hour", progressHour);
    const before = obs.store.rollupRows([new Date(oldHour).toISOString().slice(0, 13) + ":00"]);
    assert.equal(before.length, 0, "hole exists before the pass");

    const pass = await obs.rollupPass();
    assert.ok(pass.catchUp >= 2, `catch-up walked the gap (${pass.catchUp})`);
    const healed = obs.store.rollupRows([new Date(oldHour).toISOString().slice(0, 13) + ":00"]);
    assert.equal(healed.length, 1, "72h-old bucket healed");
    assert.equal(healed[0].turns, 1);

    // Kill+rerun: idempotent overwrite, no doubling.
    const pass2 = await obs.rollupPass();
    const healed2 = obs.store.rollupRows([new Date(oldHour).toISOString().slice(0, 13) + ":00"]);
    assert.equal(healed2[0].turns, 1);
    assert.equal(pass2.catchUp, 0, "second pass is fully caught up");
    assert.equal(obs.store.metaGet("rollup_progress_hour"), new Date(now() - 3600_000).toISOString().slice(0, 13) + ":00");
  } finally { obs.close(); srv.close(); }
});

test("rollup progress: first run on a fresh store is retention-bounded and completes", async () => {
  const { obs, srv } = await harness();
  try {
  const pass = await obs.rollupPass();
  // 336 buckets + current = the whole window walked once, no rescan loop
  assert.ok(pass.catchUp > 300 && pass.catchUp <= 337, `bounded first walk (${pass.catchUp})`);
  const pass2 = await obs.rollupPass();
  assert.equal(pass2.catchUp, 0, "second pass caught up");
  } finally { obs.close(); srv.close(); }
});

test("rollup catch-up yields to the event loop between hour buckets", async () => {
  const { obs, srv } = await harness();
  try {
    const t0 = now();
    const oldHour = t0 - 72 * 3600_000;
    obs.store.insertMany([
      { id: "yield-1", source: "runner:cheap1", agent: "packs-p1-deployments-a1", kind: "turn_ended", ts: oldHour, ingested_at: t0, payload: JSON.stringify({ outcome: "ok" }) },
    ], t0);
    obs.store.metaSet("rollup_progress_hour", new Date(oldHour).toISOString().slice(0, 13) + ":00");
    const order = [];
    const p = obs.rollupPass();
    setImmediate(() => order.push("tick"));
    const res = await p;
    order.push("pass-done");
    assert.ok(res.catchUp >= 2, `catch-up walked the gap (${res.catchUp})`);
    assert.equal(order[0], "tick", "a queued callback ran while catch-up was still walking buckets");
    assert.equal(order[1], "pass-done");
  } finally { obs.close(); srv.close(); }
});

test("rollup fast path: current hour every pass, trailing 2h repair once per full interval", async () => {
  const { obs, srv } = await harness({ rollupFullEveryMs: 300_000 });
  try {
    const t0 = now();
    obs.store.insertMany([
      { id: "fp-1", source: "runner:cheap1", agent: "packs-p1-deployments-a1", kind: "turn_ended", ts: t0 - 1000, ingested_at: t0, payload: JSON.stringify({ outcome: "ok" }) },
    ], t0);
    // caught up + no full pass yet → the first fast pass is a full one
    obs.store.metaSet("rollup_progress_hour", new Date(t0 - 3600_000).toISOString().slice(0, 13) + ":00");
    const first = await obs.rollupPass();
    assert.equal(first.full, true, "first fast pass runs the full 3-bucket window");
    assert.equal(first.hours, 3);

    clockMs += 60_000; // next pass, within the full interval
    const second = await obs.rollupPass();
    assert.equal(second.full, false);
    assert.equal(second.hours, 1, "only the current hour is recomputed between full passes");

    clockMs += 300_000; // full interval elapsed
    const third = await obs.rollupPass();
    assert.equal(third.full, true);
    assert.equal(third.hours, 3, "trailing 2h repair runs again after the full interval");
  } finally { obs.close(); srv.close(); clockMs = 1_800_001_234_567; }
});

test("board: compute yields between projection stages (event loop stays answerable)", async () => {
  const { obs, srv, base } = await harness();
  try {
    await post(base, { events: [ev({ kind: "state_changed", payload: { to: "serving" } })] });
    const order = [];
    const p = fetch(`${base}/api/fleet/v1/board`, { headers: { authorization: `Bearer ${TOKEN}` } }).then((r) => r.json());
    setImmediate(() => order.push("tick"));
    const board = await p;
    order.push("board-done");
    assert.equal(board.agents_total, 1);
    assert.equal(order[0], "tick", "queued callbacks run while the board projection is still computing");
    assert.equal(order[1], "board-done");
  } finally { obs.close(); srv.close(); }
});

// ── ingest 白名单必须覆盖 facade 实际发出的每个 kind（跨进程契约）────────────
//
// 2026-11-10 生产事故：facade 的嵌入车道开始发 `kind:"minted"`，而这里没同步
// 加进 EVENT_KINDS。ingest 遇到未知 kind 是**整批 400**，于是每次 flush 都带着
// 一条 minted 被全批拒掉 —— facade 的 spool 从 138 涨到 340 行，日志只有
// "flush refused (400)"（响应体被丢弃，看不到原因）。
//
// 这条测试静态扫 facade 的源码，把每个 `note("<kind>")` 字面量都对白名单核一遍：
// 发端新增 kind 而收端没跟，CI 立刻红，不再等到 spool 涨满才被人发现。
test("contract: every kind the facade emits is accepted by ingest", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const dir = new URL("../services/wanxing-facade/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".js"));
  const emitted = new Map(); // kind -> [file:line]
  for (const f of files) {
    const src = readFileSync(new URL(f, dir), "utf8");
    src.split("\n").forEach((line, i) => {
      // The facade's only event emitter is the `note(kind, agent, payload)` helper
      // (chat.js / a2a.js / cluster.js all wrap the same reporter call).
      for (const m of line.matchAll(/note\(\s*"([a-z_.]+)"/g)) {
        if (!emitted.has(m[1])) emitted.set(m[1], []);
        emitted.get(m[1]).push(`${f}:${i + 1}`);
      }
      for (const m of line.matchAll(/kind:\s*"(runner_stats|cell_stats|cell_fleets)"/g)) {
        if (!emitted.has(m[1])) emitted.set(m[1], []);
        emitted.get(m[1]).push(`${f}:${i + 1}`);
      }
    });
  }
  assert.ok(emitted.size >= 5, `facade emitters found (${emitted.size}) — the scan itself must not go blind`);

  const { EVENT_KINDS } = await import("../services/fleet-observer/store.js");
  const allowed = new Set(EVENT_KINDS);
  const missing = [...emitted.keys()].filter((k) => !allowed.has(k) && !k.startsWith("mission."));
  assert.deepEqual(
    missing,
    [],
    `facade emits kind(s) the observer rejects with 400 (one such event blocks the whole batch):\n` +
      missing.map((k) => `  ${k} ← ${emitted.get(k).join(", ")}`).join("\n"),
  );
});

// ── The borrowed boundary: the agent-runner also emits into this whitelist ──
//
// ADR-0005 keeps the runner in paas, so the scan above (which walks this repo's
// facade sources) structurally cannot see it. Measured 2026-11-10: three
// runner-emitted kinds were absent from EVENT_KINDS, the oldest since
// 2026-10-06 — each one refuses its whole batch and wedges the runner's spool.
// This scan runs against the sibling checkout when it exists. When it does not
// exist (this repo alone in CI), the test SKIPS with that reason rather than
// passing: "did not look" must never be reported as "found nothing".
test("contract: every kind the agent-runner emits is accepted by ingest", async (t) => {
  const { existsSync, readFileSync, readdirSync } = await import("node:fs");
  const runnerDir = new URL("../../paas/agent-runner/", import.meta.url);
  if (!existsSync(runnerDir)) {
    return t.skip("paas/agent-runner not checked out beside this repo — the borrowed-boundary contract was NOT verified");
  }
  const emitted = new Map(); // kind -> [file:line]
  for (const f of readdirSync(runnerDir).filter((x) => x.endsWith(".js"))) {
    const src = readFileSync(new URL(f, runnerDir), "utf8");
    src.split("\n").forEach((line, i) => {
      for (const m of line.matchAll(/#fleetEmit\(\s*"([a-z_.]+)"/g)) {
        if (!emitted.has(m[1])) emitted.set(m[1], []);
        emitted.get(m[1]).push(`${f}:${i + 1}`);
      }
      // fleetEmitRaw's object form: #fleetEmitRaw({ kind: "orphan_home", ... })
      for (const m of line.matchAll(/#fleetEmitRaw\(\s*\{\s*kind:\s*"([a-z_.]+)"/g)) {
        if (!emitted.has(m[1])) emitted.set(m[1], []);
        emitted.get(m[1]).push(`${f}:${i + 1}`);
      }
    });
  }
  assert.ok(emitted.size >= 5, `runner emitters found (${emitted.size}) — the scan itself must not go blind`);

  const { EVENT_KINDS } = await import("../services/fleet-observer/store.js");
  const allowed = new Set(EVENT_KINDS);
  const missing = [...emitted.keys()].filter((k) => !allowed.has(k));
  assert.deepEqual(
    missing,
    [],
    `agent-runner emits kind(s) the observer rejects with 400 (one such event blocks the whole batch):\n` +
      missing.map((k) => `  ${k} ← ${emitted.get(k).join(", ")}`).join("\n"),
  );
});

test("contract: an unknown kind still 400s, and the 400 body names the offender", async () => {
  const { obs, srv, base } = await harness();
  try {
    const bad = { id: "x1", source: "facade", agent: "a", kind: "definitely_not_a_kind", ts: 1 };
    const res = await post(base, { events: [{ ...ev() }, bad] });
    assert.equal(res.status, 400, "unknown kind rejects the batch");
    const body = await res.json();
    assert.match(String(body.error), /definitely_not_a_kind/, "the response names the offending event");
  } finally {
    obs.close(); srv.close();
  }
});

// ── Retention is a PASS, not a function (add-agent-led-multi-host-lease 0.2) ──
//
// The earlier "retention keeps rollups" test calls obs.store.retain() DIRECTLY,
// so it stayed green for days while production never invoked it: the call was
// dropped when the rollup timer was rewritten (20fcb86). A test that reaches
// past the scheduler cannot tell you the scheduler calls anything — these drive
// the real beat.
test("maintenance: the scheduled pass actually expires raw events and keeps rollups", async () => {
  const { obs, srv } = await harness();
  try {
    const t0 = now();
    obs.store.insertMany([ev({ id: ulid(t0), ts: t0 })], t0);
    const key = new Date(t0).toISOString().slice(0, 13) + ":00";
    await obs.rollupPass(48);
    const rollupsBefore = obs.store.rollupRows([key]).length;
    assert.ok(rollupsBefore > 0, "rollup row exists before retention");

    // 20 days later: the raw row is past the 14-day window, the rollup is not.
    clockMs += 20 * 24 * 3600_000;
    await obs.maintenancePass();

    assert.equal(obs.store.timeline("packs-p1-deployments-a1", { limit: 100 }).length, 0, "raw row expired");
    assert.equal(obs.store.rollupRows([key]).length, rollupsBefore, "rollup rows survive retention");
    const snap = obs.retentionSnapshot();
    assert.equal(snap.state, "ok");
    assert.equal(snap.retained_at, clockMs, "the pass records when it ran");
    assert.ok(snap.retained_rows >= 1, `retained_rows=${snap.retained_rows}`);
  } finally {
    obs.close(); srv.close(); clockMs = 1_800_001_234_567;
  }
});

test("maintenance: a retention policy that never ran is distinguishable from one that found nothing", async () => {
  const { obs, srv, base } = await harness();
  try {
    // Fresh observer, timer has not fired yet: "never", NOT "ok with 0 rows".
    assert.equal(obs.retentionSnapshot().state, "never");
    const res = await fetch(`${base}/healthz`);
    assert.equal(res.status, 200, "readiness must not fail on a retention problem");
    assert.equal((await res.json()).retention.state, "never");

    await obs.maintenancePass();
    const ok = obs.retentionSnapshot();
    assert.equal(ok.state, "ok");
    assert.equal(ok.error, null);

    // A wedged DELETE must not look like a healthy empty window.
    const realRetain = obs.store.retain;
    obs.store.retain = () => { throw new Error("disk full"); };
    await obs.maintenancePass();
    const failing = obs.retentionSnapshot();
    assert.equal(failing.state, "failing");
    assert.match(String(failing.error), /disk full/);
    assert.equal((await (await fetch(`${base}/healthz`)).json()).retention.state, "failing");
    obs.store.retain = realRetain;
  } finally {
    obs.close(); srv.close();
  }
});

test("maintenance: a large retention backlog expires in batches and yields to the event loop between them", async () => {
  const { obs, srv } = await harness();
  try {
    const t0 = now();
    const rows = [];
    for (let i = 0; i < 3000; i++) rows.push(ev({ id: `ret-${i}`, ts: t0 - i, payload: {} }));
    obs.store.insertMany(rows, t0);
    assert.equal(obs.store.timeline("packs-p1-deployments-a1", { limit: 10 ** 6 }).length, 3000);

    // Spy on the real delete: it must be called in bounded batches, and the
    // event loop must get a turn (a setImmediate scheduled during the first
    // batch has to run before the second batch is issued). One unbounded
    // DELETE blocked /healthz 3.3s on prod data and got the pod killed.
    const realRetain = obs.store.retain;
    const limits = [];
    let yieldedDuringPass = false;
    let ticked = false;
    obs.store.retain = (nx, rx, opts = {}) => {
      const n = realRetain(nx, rx, opts);
      limits.push(opts.limit ?? 0);
      if (limits.length === 1 && !ticked) setImmediate(() => { ticked = true; });
      if (limits.length > 1 && ticked) yieldedDuringPass = true;
      return n;
    };

    clockMs += 20 * 24 * 3600_000;
    await obs.maintenancePass();

    assert.ok(limits.length >= 2, `retention must be split into batches, calls=${limits.length}`);
    assert.ok(limits.every((l) => l > 0 && l <= 2000), `each batch is bounded: ${limits.join(",")}`);
    assert.ok(yieldedDuringPass, "event loop was not yielded between retention batches");
    assert.equal(obs.store.timeline("packs-p1-deployments-a1", { limit: 10 ** 6 }).length, 0, "backlog fully expired");
    const snap = obs.retentionSnapshot();
    assert.equal(snap.state, "ok");
    assert.equal(snap.retained_rows, 3000);
    obs.store.retain = realRetain;
  } finally {
    obs.close(); srv.close(); clockMs = 1_800_001_234_567;
  }
});

test("observability: /healthz and /metrics expose event-loop lag and maintenance stage timings", async () => {
  const { obs, srv, base } = await harness();
  try {
    const before = await (await fetch(`${base}/healthz`)).json();
    assert.equal(before.ok, true);
    assert.equal(typeof before.event_loop.max_ms, "number", "event_loop snapshot present before any pass");
    assert.equal(before.maintenance, null, "no maintenance pass has run yet");

    await obs.maintenancePass();
    const after = await (await fetch(`${base}/healthz`)).json();
    const m = after.maintenance;
    assert.ok(m && typeof m.total_ms === "number", "maintenance timing recorded");
    for (const k of ["flush_ms", "rollup_ms", "health_ms", "stats_ms", "retention_ms"]) {
      assert.equal(typeof m[k], "number", `stage ${k} measured`);
    }
    assert.ok(m.rollup_ms >= 0 && m.total_ms >= m.rollup_ms);
    assert.equal(obs.maintenanceSnapshot().total_ms, m.total_ms);

    const metrics = await (await fetch(`${base}/metrics`)).text();
    assert.match(metrics, /wanxing_observer_event_loop_lag_ms\{quantile="0\.99"\}/, "lag quantile series present");
    assert.match(metrics, /wanxing_observer_event_loop_lag_ms\{quantile="1"\}/);
    assert.match(metrics, /wanxing_observer_maintenance_duration_ms \d/, "maintenance duration series present");
  } finally {
    obs.close(); srv.close();
  }
});

test("maintenance: a stale pass is reported as stale, not ok", async () => {
  const { obs, srv } = await harness();
  try {
    await obs.maintenancePass();
    assert.equal(obs.retentionSnapshot().state, "ok");
    // The timer owns the beat; if it stops (or the process is wedged), the
    // snapshot must say so instead of repeating the last success forever.
    clockMs += 5 * 60_000; // five 60s intervals later
    assert.equal(obs.retentionSnapshot().state, "stale");
  } finally {
    obs.close(); srv.close(); clockMs = 1_800_001_234_567;
  }
});

// ── Runner liveness is a fact, not a missing key (2.x) ───────────────────────
//
// The board used to answer "is that runner still there?" by its key vanishing
// from a 30-minute window — which is also what a quiet, healthy runner looks
// like. These pin the three states apart.
test("runner liveness: fresh / stale / lost are distinguishable, and a lost runner is still named", async () => {
  const { obs, srv } = await harness();
  try {
    const t0 = now();
    const beat = (runner, ts) => obs.store.insertMany([{
      id: ulid(ts), source: `runner:${runner}`, agent: "a", runner, kind: "runner_stats", ts, payload: {},
    }], ts);

    beat("fresh", t0);
    beat("late", t0 - 3 * 60_000);
    beat("gone", t0 - 40 * 60_000);

    const lv = obs.runnerLiveness();
    assert.equal(lv.fresh.presence, "ok");
    assert.equal(lv.late.presence, "stale");
    // The whole point: 40 quiet minutes is reported AS lost, not omitted.
    assert.ok(lv.gone, "a silent runner must still be named");
    assert.equal(lv.gone.presence, "lost");
    assert.equal(lv.gone.age_ms, 40 * 60_000);
    assert.equal(lv.gone.beats, 1, "beat count distinguishes one stale row from a steady stream");

    // A runner that never beat is absent from the map (never reported ≠ lost):
    // absent is for "we have never heard of it", lost is for "it went quiet".
    assert.equal(lv.never, undefined);
  } finally {
    obs.close(); srv.close(); clockMs = 1_800_001_234_567;
  }
});

test("runner liveness: beat count accumulates, and the board carries the section", async () => {
  const { obs, srv, base } = await harness();
  try {
    const t0 = now();
    for (let i = 0; i < 3; i++) {
      const ts = t0 - i * 30_000;
      obs.store.insertMany([{ id: ulid(ts), source: "runner:r1", agent: "a", runner: "r1", kind: "runner_stats", ts, payload: {} }], ts);
    }
    assert.equal(obs.runnerLiveness().r1.beats, 3);
    assert.equal(obs.runnerLiveness().r1.presence, "ok");

    const res = await fetch(`${base}/api/fleet/v1/board`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 200);
    const board = await res.json();
    assert.ok(board.runner_liveness?.r1, "the board carries the liveness section");
    assert.equal(board.runner_liveness.r1.presence, "ok");
    // The old snapshot face is untouched (additive change only).
    assert.ok(board.runners, "runners snapshot still present");
  } finally {
    obs.close(); srv.close(); clockMs = 1_800_001_234_567;
  }
});

// ── Lease kinds are accepted ahead of their senders (Phase 4 sequencing) ─────
//
// Adding a kind is two-sided and the observer must land FIRST (see the release
// order note in store.js). This pins that the kinds are already accepted, so a
// Phase 4 sender can ship without a coordinated release — and that an unknown
// kind still refuses its batch (the failure mode stays loud, not silent).
test("contract: lease lifecycle kinds are accepted; unknown kinds still refuse the batch", async () => {
  const { obs, srv, base } = await harness();
  try {
    const t = now();
    const res = await post(base, {
      events: ["lease.claimed", "lease.renewed", "lease.expired"].map((kind, i) => ({
        id: ulid(t + i), source: "probe", agent: "a", kind, ts: t + i,
        payload: { unit: "u1", holder: "runner:cheap1", attempt: i },
      })),
    });
    assert.equal(res.status, 200, "pre-declared lease kinds are accepted before any sender exists");
    assert.equal((await res.json()).accepted, 3);

    // The loud half: one unknown event still refuses the WHOLE batch.
    const bad = await post(base, {
      events: [{ id: ulid(t + 9), source: "probe", agent: "a", kind: "lease.unknown", ts: t + 9 }],
    });
    assert.equal(bad.status, 400);
    assert.match(String((await bad.json()).error), /lease\.unknown/);
  } finally {
    obs.close(); srv.close(); clockMs = 1_800_001_234_567;
  }
});

// ── Cell-relayed turns must not distort the stats plane (1.6 follow-through) ──
//
// The relay sends `tokens` as a total (input+output), the same field the runner
// sends, and null when the provider reported no usage. The stats double-write
// only records a row when `tokens` is finite, so an unpriced cell turn must
// leave NO row (a fabricated 0 would deflate every average) and a priced one
// must land exactly once — even when the sampler re-sends the same turn.
test("stats: cell-relayed turn_ended writes one row when priced, none when usage is absent", async () => {
  const { obs, srv, base } = await harness();
  try {
    const t = now();
    const mk = (id, tokens) => ({
      id, source: "cell-sampler", agent: "cell:u1", kind: "turn_ended", ts: t,
      payload: { turn_kind: "cron", outcome: "ok", ...(tokens == null ? {} : { tokens }) },
    });
    await post(base, { events: [mk("turn:t-priced", 15), mk("turn:t-unpriced", null)] });

    const grouped = obs.statsStore.grouped(0, "agent");
    const row = grouped.find((r) => r.agent === "cell:u1");
    assert.ok(row, "the priced turn landed");
    assert.equal(Number(row.tokens_out), 15);

    // Re-sample of the same turn (at-least-once): deterministic id → deduped.
    await post(base, { events: [mk("turn:t-priced", 15)] });
    const again = obs.statsStore.grouped(0, "agent").find((r) => r.agent === "cell:u1");
    assert.equal(Number(again.tokens_out), 15, "a re-sent turn is not counted twice");
  } finally {
    obs.close(); srv.close(); clockMs = 1_800_001_234_567;
  }
});

// ── Lease read face: empty stream ≠ healthy stream (Phase 4 read side) ────────
test("leases: no events is 'unavailable', not 'nothing expired'; latest per unit wins", async () => {
  const { obs, srv, base } = await harness();
  try {
    const t = now();
    assert.equal(obs.leaseSnapshot().available, false, "no sender yet — must not read as healthy");
    assert.equal(obs.leaseSnapshot().expired_in_window, 0);

    const ev = (unit, kind, ts, holder = "runner:cheap1") => ({
      id: ulid(ts), source: "probe", agent: "a", kind, ts, payload: { unit, holder, attempt: 1 },
    });
    await post(base, {
      events: [
        ev("u1", "lease.claimed", t - 3000),
        ev("u1", "lease.renewed", t - 2000),
        ev("u1", "lease.expired", t - 1000), // u1 ends expired
        ev("u2", "lease.claimed", t - 500),  // u2 still held
      ],
    });

    const snap = obs.leaseSnapshot();
    assert.equal(snap.available, true);
    assert.equal(snap.events, 4);
    assert.equal(snap.expired_in_window, 1, "expiry counted as an event, not inferred from silence");
    assert.equal(snap.active, 1, "only u2 is still held");
    const byUnit = Object.fromEntries(snap.units.map((u) => [u.unit, u]));
    assert.equal(byUnit.u1.state, "expired", "latest event per unit wins");
    assert.equal(byUnit.u2.state, "claimed");
    assert.equal(byUnit.u1.holder, "runner:cheap1");

    // And the board carries it, so an operator can see it without a query tool.
    const board = await (await fetch(`${base}/api/fleet/v1/board`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(board.leases.available, true);
    assert.equal(board.leases.expired_in_window, 1);
  } finally {
    obs.close(); srv.close(); clockMs = 1_800_001_234_567;
  }
});

// ── Shape, not just kind ────────────────────────────────────────────────────
//
// The scan above proves every emitted `kind` is REGISTERED. It cannot prove the
// event's SHAPE passes ingest — and that gap shipped: from 2026-11-06 the
// facade's board-stat event carried `runner`+`agent` but no `source`, so every
// batch carrying it was refused 400 (one bad event rejects the WHOLE batch).
// Because `lastStatsAt` advances even on the refused attempt, facade events did
// keep landing on the 5s retry — the event that never landed was the stat
// itself: production had no `facade` `runner_stats` row at all, so the board's
// droppedEvents/spoolRows were blind for nine days while the log repeated
// `flush refused (400) … keeping N` once a minute.
//
// So drive the REAL emitter and put every event it produces through the same
// predicate ingest uses. New fields/events are covered automatically.
test("contract: every event the facade produces passes the ingest shape gate", async () => {
  const { createFleetReporter } = await import("../services/wanxing-facade/fleet-report.js");
  const { isValidEventShape } = await import("../services/fleet-observer/store.js");
  const bodies = [];
  const rep = createFleetReporter({
    url: "http://observer.invalid",
    token: "t",
    source: "facade",
    now: () => 1_800_000_000_000,
    statsEveryMs: 0, // force the board-stat event onto the very first flush
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, text: async () => "" };
    },
  });
  rep.report({ kind: "state_changed", agent: "a1", payload: { state: "running" } });
  await rep.flush();

  assert.equal(bodies.length, 1, "one flush, one body");
  const sent = bodies[0].events;
  // Blindness guard: the stat event must actually be in the sample, or this
  // test would pass on a body that never exercised the defect.
  assert.ok(sent.some((e) => e.kind === "runner_stats"),
    `the board-stat event must ride this batch; got kinds=${sent.map((e) => e.kind).join(",")}`);
  for (const e of sent) {
    assert.ok(isValidEventShape(e), `ingest would reject this event: ${JSON.stringify(e)}`);
  }

  // Red arm: the exact historical shape must still be rejected. Without this,
  // loosening the predicate would silently re-open the hole.
  const stat = sent.find((e) => e.kind === "runner_stats");
  const { source: _drop, ...noSource } = stat;
  assert.equal(isValidEventShape(noSource), false,
    "an event without `source` must be refused (source is NOT NULL in the store)");
});

test("residency aggregates: GB-hours and GB-days, duplicate ids never double-count", async () => {
  // add-residency-resource-billing: the bill reads aggregates, and at-least-once
  // ingest must not inflate them. A duplicate raw id contributes nothing.
  const { createEventStore } = await import("../services/fleet-observer/store.js");
  const dir = mkdtempSync(path.join(tmpdir(), "res-"));
  const store = createEventStore({ file: path.join(dir, "e.db") });
  const t = Date.parse("2026-11-29T10:05:00Z");
  const ev = (id, kind, payload) => ({ id, source: "runner", agent: "a", kind, ts: t, payload });
  store.insertMany([
    ev("r1", "resident_sample", { mem_mb_ms: 200 * 60_000, cpu_ms: 1000 }),
    ev("r2", "resident_sample", { mem_mb_ms: 200 * 60_000, cpu_ms: 1000 }),
    ev("s1", "storage_sample", { bytes: 2e9 }),
  ], t);
  store.insertMany([ev("r1", "resident_sample", { mem_mb_ms: 200 * 60_000, cpu_ms: 1000 })], t); // replay
  const [r] = store.resourcesBetween(t - 3_600_000, t + 3_600_000);
  assert.equal(r.hoursWithData, 1);
  assert.equal(r.memMbMs, 2 * 200 * 60_000, "only the two first-seen ids contribute");
  assert.equal(r.cpuMs, 2000, "idle CPU aggregates too; the replay adds nothing");
  assert.equal(r.storageBytes, 2e9);
  assert.equal(r.daysWithData, 1);
  rmSync(dir, { recursive: true, force: true });
});

test("hosted workspace disk: a storage_sample carries its deployer through to the resources read", async () => {
  // openspec: meter-hosted-workspace-disk — a workspace:<id> disk is not an
  // agent, so agent→deployer bookkeeping can't attribute it; the sample carries
  // the deployer and the read surface must surface it.
  const { createEventStore } = await import("../services/fleet-observer/store.js");
  const dir = mkdtempSync(path.join(tmpdir(), "ws-storage-"));
  const store = createEventStore({ file: path.join(dir, "e.db") });
  const t = Date.parse("2026-12-01T09:00:00Z");
  store.insertMany([
    { id: "w1", source: "runner", agent: "workspace:ws-a", kind: "storage_sample", ts: t, payload: { bytes: 5e9, deployer: "Dep@T.io" } },
    { id: "s1", source: "runner", agent: "packs/x/a1", kind: "storage_sample", ts: t, payload: { bytes: 2e9 } },
  ], t);
  const rows = store.resourcesBetween(t - 3_600_000, t + 3_600_000);
  const ws = rows.find((r) => r.agent === "workspace:ws-a");
  assert.ok(ws, "workspace disk row present");
  assert.equal(ws.storageBytes, 5e9);
  assert.equal(ws.deployer, "dep@t.io", "deployer carried through (lowercased)");
  const agent = rows.find((r) => r.agent === "packs/x/a1");
  assert.equal(agent.deployer, null, "ordinary agent row has no payload deployer");
  rmSync(dir, { recursive: true, force: true });
});

test("orphan_home: an undeployed home's bytes land and are readable (reclaim-orphaned-agent-homes)", async () => {
  const { base, srv } = await harness();
  const t = Date.parse("2026-12-01T09:00:00Z");
  try {
    const events = [
      { id: ulid(t), source: "runner:cheap1", agent: "home:agent-x", kind: "orphan_home", ts: t, payload: { key: "agent-x", bytes: 3e9, age_days: 41 } },
      { id: ulid(t + 1), source: "runner:cheap1", agent: "home:agent-y", kind: "orphan_home_reclaimed", ts: t + 1, payload: { key: "agent-y", bytes: 7e9, at: "2026-12-01T09:00:01Z" } },
    ];
    const r = await post(base, { events });
    assert.equal(r.status, 200, `observer accepts orphan_home kinds (batch would 400 otherwise): ${JSON.stringify(await r.json())}`);
    const tl = await (await fetch(`${base}/api/fleet/v1/agents/home:agent-x/timeline`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    const o = tl.events.find((e) => e.kind === "orphan_home");
    assert.ok(o, "orphan home is a queryable fact (timeline read)");
    assert.equal(o.payload.bytes, 3e9);
    assert.equal(o.payload.age_days, 41);
    const rec = await (await fetch(`${base}/api/fleet/v1/agents/home:agent-y/timeline`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.ok(rec.events.some((e) => e.kind === "orphan_home_reclaimed" && e.payload.bytes === 7e9), "reclaim audit fact readable");
  } finally {
    srv.close();
  }
});

// ── 4.2 END-TO-END: runner sample → observer ingest → /resources → bill ──────
// The whole chain in one test, no deploy needed: the exact storage_sample shapes
// the runner emits (#emitStorageSample) are ingested into a REAL observer over
// HTTP, read back through the REAL /api/fleet/v1/resources, and aggregated by
// the REAL bill function. Asserts a hosted workspace disk + an agent root bill
// to the right deployers, with no new SKU.
test("4.2 e2e: hosted workspace disk + agent root flow runner→observer→resources→bill", async () => {
  const { attributeResourceUsage } = await import("../services/wanxing-facade/routes.js");
  const { base, srv } = await harness();
  const t = Date.parse("2026-12-01T10:15:00Z");
  // Exactly what the runner emits: an agent's home root (no deployer, attributed
  // by bookkeeping) and a hosted workspace disk (workspace:<id> + deployer).
  const events = [
    { id: ulid(t), source: "runner:cheap1", agent: "packs-p1-a1", kind: "storage_sample", ts: t, payload: { bytes: 2e9 } },
    { id: ulid(t), source: "runner:cheap1", agent: "workspace:ws-team-a", kind: "storage_sample", ts: t, payload: { bytes: 5e9, deployer: "Dep@Team.io" } },
  ];
  let data;
  try {
    const r = await post(base, { events });
    assert.equal(r.status, 200, "observer accepted the runner's storage samples");
    // The REAL read the bill uses.
    data = await (await fetch(`${base}/api/fleet/v1/resources?from=${t - 3_600_000}&to=${t + 86_400_000}`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
  } finally {
    srv.close();
  }

  // The REAL bill aggregation (agent→deployer bookkeeping for the agent root;
  // workspace disk attributes to its own deployer).
  const ownerOf = new Map([["packs-p1-a1", "agent-owner@t"]]);
  const byDep = attributeResourceUsage(data.agents || [], ownerOf);

  // Workspace disk: 5GB-day to its deployer.
  const dep = byDep.get("dep@team.io");
  assert.ok(dep, "workspace disk billed to its deployer (lowercased)");
  assert.equal(dep.storageGbDays, 5, "workspace disk contributes 5 GB-days");
  // Agent root: 2GB-day to the agent's deployer via bookkeeping.
  const ag = byDep.get("agent-owner@t");
  assert.ok(ag, "agent root billed to its deployer via bookkeeping");
  assert.equal(ag.storageGbDays, 2);
  // No content leaked, no third bucket, exactly two deployers.
  assert.equal(byDep.size, 2, "exactly two deployers — workspace + agent, no phantom bucket");
});

// ── fix-fleet-board-state-truth: the board must not paint paused as serving ──
test("board: a paused agent with an open turn stays paused (open turn never outranks pause)", async () => {
  const { obs, srv, base } = await harness();
  try {
    const t0 = now();
    await post(base, { events: [
      ev({ agent: "packs-p-deployments-a", kind: "state_changed", ts: t0 - 600, payload: { from: "serving", to: "paused" } }),
      ev({ agent: "packs-p-deployments-a", kind: "turn_started", ts: t0 - 400 }),
      ev({ agent: "packs-s-deployments-a", kind: "state_changed", ts: t0 - 600, payload: { from: "warm", to: "serving" } }),
      ev({ agent: "packs-s-deployments-a", kind: "turn_started", ts: t0 - 400 }),
    ] });
    const board = await (await fetch(`${base}/api/fleet/v1/board`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(board.states.paused, 1, "the paused agent counts as paused even with an open turn");
    assert.equal(board.states.serving, 1, "only the genuinely serving agent counts as serving");
    assert.equal(board.pausedWithOpenTurn, 1, "the paused-with-stuck-turn case is surfaced, not hidden");
  } finally {
    obs.close(); srv.close();
  }
});

// ── fix-fleet-board-state-truth: the mission trail keeps real time order ────
test("mission board: trailByTime preserves real order (a human approval overwritten by the planner)", async () => {
  const { obs, srv, base } = await harness();
  try {
    const t0 = now();
    const msn = (kind, ts) => ev({ kind, ts, payload: { mission: "msn_order", owner: "o@x.y" } });
    await post(base, { events: [
      msn("mission.submitted", t0 - 600),
      msn("mission.planning", t0 - 500),
      msn("mission.awaiting_approval", t0 - 400),
      msn("mission.planning", t0 - 300), // planner re-plan overwrites the waiting state
      msn("mission.auto_approved", t0 - 200),
      msn("mission.scheduled", t0 - 100),
    ] });
    const board = await (await fetch(`${base}/api/fleet/v1/board`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    const m = board.missions[0];
    assert.deepEqual(
      m.trailByTime.map((x) => x.to),
      ["submitted", "planning", "awaiting_approval", "planning", "auto_approved", "scheduled"],
      "the human-approval step and the re-plan are both visible, in time order",
    );
    assert.ok(m.trailByTime.every((x, i, a) => i === 0 || a[i - 1].at <= x.at), "timestamps ascend");
    // Legacy rank-ordered trail stays for existing readers.
    assert.deepEqual(m.trail, ["submitted", "planning", "awaiting_approval", "auto_approved", "scheduled"]);
  } finally {
    obs.close(); srv.close();
  }
});

// ── unify-wanxing-cost-truth: ledger-truth mission spend + live pending ─────

test("unify-wanxing-cost-truth: mission spent is the live settled+pending aggregate, pending carries freshness", async () => {
  const { obs, srv, base } = await harness();
  try {
    const at = now();
    const ok = await post(base, { events: [
      ev({ id: ulid(at), kind: "mission.submitted", agent: "planner", payload: { mission: "msn_c", owner: "o@x.y", spent: 1 } }),
      ev({ id: ulid(at), kind: "mission.executing", agent: "planner", payload: { mission: "msn_c", owner: "o@x.y", spent: 1 } }),
      // Ledger: settled 2 + pending 3 in the window + settled 4 OUTSIDE 24h.
      ev({ id: ulid(at), kind: "settled", agent: "planner", ts: at - 3600_000, payload: { mission_id: "msn_c", minutes_billed: 2, usd: 0.2, settlement_status: "settled" } }),
      ev({ id: ulid(at), kind: "settled", agent: "planner", ts: at - 3600_000, payload: { mission_id: "msn_c", minutes_billed: 3, usd: 0.3, settlement_status: "pending" } }),
      ev({ id: ulid(at), kind: "settled", agent: "planner", ts: at - 25 * 3600_000, payload: { mission_id: "msn_c", minutes_billed: 4, usd: 0.4, settlement_status: "settled" } }),
      // The facade's live aggregate: settled+pending, all-time, one row each.
      ev({ id: ulid(at), kind: "mission_spend", agent: "facade", ts: at - 60_000, payload: { missions: { msn_c: 9 } } }),
      ev({ id: ulid(at), kind: "settlement_pending", agent: "facade", ts: at - 60_000, payload: { count: 4, usd: 1.5, unpriced: 1 } }),
    ] });
    assert.equal(ok.status, 200, JSON.stringify(await ok.json().catch(() => null)));
    const board = await (await fetch(`${base}/api/fleet/v1/board`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(board.missions[0].spent, 9, "the live aggregate includes pending and turns older than the event window");
    assert.equal(board.missions[0].spent_source, "facade_live");
    assert.equal(board.missions[0].spent_stale, false);
    assert.deepEqual(
      { count: board.settled_pending.count, usd: board.settled_pending.usd, unpriced: board.settled_pending.unpriced, source: board.settled_pending.source },
      { count: 4, usd: 1.5, unpriced: 1, source: "facade_live" },
    );
    assert.equal(board.settled_pending.at, at - 60_000, "pending carries the report instant");
    assert.equal(board.settled_pending.stale, false);
  } finally {
    obs.close(); srv.close();
  }
});

test("unify-wanxing-cost-truth: a fresh live aggregate wins unconditionally (dedupe beats the raw window)", async () => {
  const { obs, srv, base } = await harness();
  try {
    const at = now();
    // Two settled rows that are the SAME turn retried under one idem_key
    // (2+2 in the raw stream) plus a pending 3. The facade's deduped ledger
    // total — the cap's caliber — is 5.
    await post(base, { events: [
      ev({ id: ulid(at), kind: "mission.submitted", agent: "planner", payload: { mission: "msn_d", owner: "o@x.y", spent: 1 } }),
      ev({ id: ulid(at), kind: "settled", agent: "planner", ts: at - 3000, payload: { mission_id: "msn_d", minutes_billed: 2, usd: 0.2, settlement_status: "settled" } }),
      ev({ id: ulid(at), kind: "settled", agent: "planner", ts: at - 2000, payload: { mission_id: "msn_d", minutes_billed: 2, usd: 0.2, settlement_status: "settled" } }),
      ev({ id: ulid(at), kind: "settled", agent: "planner", ts: at - 1000, payload: { mission_id: "msn_d", minutes_billed: 3, usd: 0.3, settlement_status: "pending" } }),
      ev({ id: ulid(at), kind: "mission_spend", agent: "facade", ts: at - 60_000, payload: { missions: { msn_d: 5 } } }),
    ] });
    const board = await (await fetch(`${base}/api/fleet/v1/board`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(board.missions[0].spent, 5, "the fresh live aggregate (deduped, cap caliber) beats the un-deduped window sum of 7");
    assert.equal(board.missions[0].spent_source, "facade_live");
    assert.equal(board.missions[0].spent_stale, false);
  } finally {
    obs.close(); srv.close();
  }
});

test("unify-wanxing-cost-truth: a stale facade aggregate is labeled, never passed off as live", async () => {
  const { obs, srv, base } = await harness();
  try {
    const at = now();
    await post(base, { events: [
      ev({ id: ulid(at), kind: "mission.submitted", agent: "planner", payload: { mission: "msn_s", owner: "o@x.y", spent: 1 } }),
      ev({ id: ulid(at), kind: "mission_spend", agent: "facade", ts: at - 20 * 60_000, payload: { missions: { msn_s: 9 } } }),
      ev({ id: ulid(at), kind: "settlement_pending", agent: "facade", ts: at - 20 * 60_000, payload: { count: 2, usd: 0.5 } }),
    ] });
    const board = await (await fetch(`${base}/api/fleet/v1/board`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(board.missions[0].spent, 9);
    assert.equal(board.missions[0].spent_stale, true, "an old aggregate must not read as real-time");
    assert.equal(board.settled_pending.stale, true);
    assert.equal(board.settled_pending.at, at - 20 * 60_000);
  } finally {
    obs.close(); srv.close();
  }
});
test("board-spend: rollup excludes pending settlement from usd/minutes (board-spend-excludes-pending)", async () => {
  const { obs, srv, base } = await harness();
  try {
    const t0 = now();
    await post(base, { events: [
      ev({ agent: "packs-a-deployments-agent", kind: "settled", ts: t0 - 300, payload: { minutes_billed: 1, usd: 0.5, settlement_status: "settled" } }),
      ev({ agent: "packs-a-deployments-agent", kind: "settled", ts: t0 - 200, payload: { minutes_billed: 3, usd: 0.9, settlement_status: "pending" } }),
      ev({ agent: "packs-a-deployments-agent", kind: "settled", ts: t0 - 100, payload: { minutes_billed: 0, usd: 0, settlement_status: "waived" } }),
    ] });
    await obs.rollupPass(48);
    const key = new Date(t0).toISOString().slice(0, 13) + ":00";
    const r = obs.store.rollupRows([key]).find((x) => x.agent === "packs-a-deployments-agent");
    assert.ok(r, "rollup row exists");
    // settled only counted in usd/minutes
    assert.equal(r.usd, 0.5, `usd counts only settled (${r.usd})`);
    assert.equal(r.minutes_billed, 1, `minutes counts only settled (${r.minutes_billed})`);
    // pending is a separate bucket
    assert.equal(r.pending_usd, 0.9, `pending_usd=${r.pending_usd}`);
    assert.equal(r.pending_minutes, 3, `pending_minutes=${r.pending_minutes}`);
    // board usd never includes the pending 0.9; it shows up as settled_pending instead
    const board = await (await fetch(`${base}/api/fleet/v1/board`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(board.usd, 0.5, `board usd=${board.usd}`);
    assert.equal(board.settled_pending.count, 1);
    assert.equal(board.settled_pending.usd, 0.9);
  } finally {
    obs.close(); srv.close();
  }
});
