#!/usr/bin/env node
// ── PG degraded mode for the stats plane (us-wxd-stats-to-pg A2) ─────────────
//
// A2: Given PG 连接不可用；When 服务启动并接收事件；Then 明确报告降级状态并保留
// 待写入队列，不写空值冒充成功。
//
// These tests never need a real PostgreSQL server: the store is opened against
// a closed local port (127.0.0.1:1) so the connection fails fast, and recovery
// is driven through the injectable `openPg` test seam.
//
//   node --test scripts/test-wanxing-stats-pg-degrade.mjs

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");
const { createStatsStore, isStatsStoreDegradedError } = await import("../services/fleet-observer/stats-store.js");
const { createEventStore } = await import("../services/fleet-observer/store.js");

const BAD_PG = "postgresql://pkt002:pkt002@127.0.0.1:1/none";
const TOKEN = "degrade-token";
const T = 1_800_000_000_000;

const usageRow = (id, tokensOut, over = {}) => ({
  id, ts: T, agent: "packs-P1-alpha", pack: "packs-P1-alpha", model: "m1",
  session: null, harness: "acp-claude-code", source: "fleet", basis: "estimated",
  tokens_in: 10, tokens_out: tokensOut, outcome: "ok", ...over,
});

// `isTemporaryFile()` routes /tmp fixtures to SQLite by design, so tests that
// need to exercise the PG path use a scratch directory outside the temp dirs.
function nonTmpDir(prefix) {
  const base = path.join(homedir(), ".cache");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, prefix));
}

async function startServer(app) {
  const srv = http.createServer(app);
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}

async function postJson(url, body, token = TOKEN) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}

async function getJson(url, token = TOKEN) {
  const r = await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: r.status, body: await r.json() };
}

test("stats store: unreachable PG boots degraded, queues writes, refuses to fake reads", () => {
  const started = Date.now();
  const s = createStatsStore({ pgUri: BAD_PG });
  try {
    const st0 = s.status();
    assert.equal(st0.backend, "pg");
    assert.equal(st0.state, "degraded");
    assert.equal(st0.degraded, true);
    assert.equal(st0.pending, 0);
    assert.match(String(st0.reason), /ECONNREFUSED|pg-sync/i);
    assert.ok(Date.now() - started < 10_000, "connect failure must fail fast, not hang the boot");

    // Writes go to the pending queue and are honest about not being persisted.
    assert.equal(s.recordUsage([
      usageRow("q1", 7),
      usageRow("q2", 11),
      usageRow("q1", 7), // duplicate id is coalesced in the queue
    ]), 0);
    s.recordSub2apiDay([{ day: "2026-12-20", bucket: "b:m", kind: "usage", tokens_in: 1, tokens_out: 2, requests: 1, cost: null, currency: null, cost_gap: 1, currency_unknown: 0 }], T);
    s.provisionCollectorToken("fct_degraded", "test-label");
    s.recordCollectorSeen("fp-degraded", T);
    const st1 = s.status();
    assert.equal(st1.state, "degraded");
    assert.equal(st1.pending, 5);
    assert.deepEqual(st1.pending_breakdown, { usage: 2, sub2api: 1, collector_tokens: 1, collector_seen: 1 });

    // No empty/zero readings pretending to be real data.
    for (const [name, call] of [
      ["overview", () => s.overview(0)],
      ["grouped", () => s.grouped(0, "agent")],
      ["daily", () => s.daily(0)],
      ["byHarness", () => s.byHarness(0)],
      ["sub2apiDaily", () => s.sub2apiDaily(0)],
      ["recentErrorKindByAgent", () => s.recentErrorKindByAgent(0)],
      ["leaseCoverage", () => s.leaseCoverage(0)],
      ["verifyCollectorToken", () => s.verifyCollectorToken("fct_degraded")],
      ["collectorLastSeen", () => s.collectorLastSeen({ sinceMs: 0 })],
      ["rollupDay", () => s.rollupDay("2026-12-20")],
      ["pruneDetail", () => s.pruneDetail(T)],
    ]) {
      assert.throws(call, (e) => isStatsStoreDegradedError(e) && e.code === "STATS_STORE_DEGRADED" && e.pending === 5, `${name} must throw degraded`);
    }

    // Flush attempt while PG is still down keeps the queue intact.
    const flush = s.flushPending();
    assert.equal(flush.state, "degraded");
    assert.equal(flush.flushed, 0);
    assert.equal(flush.pending, 5);
    assert.equal(s.status().pending, 5);
  } finally {
    s.close();
  }
});

test("stats store: recovery flushes queued writes in order and stays honest on later failures", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pkt002-stats-degrade-"));
  const innerFile = path.join(dir, "inner-stats.db");
  let fail = true;
  let failNextWrite = false;
  let opens = 0;
  const s = createStatsStore({
    pgUri: "postgresql://fake/pkt002",
    openPg: () => {
      opens += 1;
      if (fail) throw new Error("pg-sync worker died before answering: connect ECONNREFUSED 127.0.0.1:1");
      const base = createStatsStore({ file: innerFile });
      return {
        ...base,
        recordUsage(rows) {
          if (failNextWrite) {
            failNextWrite = false;
            throw new Error("pg-sync worker died before answering: connect ECONNREFUSED 127.0.0.1:1");
          }
          return base.recordUsage(rows);
        },
        close() { base.close(); },
      };
    },
  });
  try {
    assert.equal(s.status().state, "degraded");
    s.recordUsage([usageRow("r1", 5), usageRow("r2", 6)]);
    s.recordSub2apiDay([{ day: "2026-12-20", bucket: "k:m", kind: "usage", tokens_in: 3, tokens_out: 4, requests: 2, cost: "1.5", currency: "USD", cost_gap: 0, currency_unknown: 0 }], T);
    s.provisionCollectorToken("fsc_recover_token", "rec-label");
    s.recordCollectorSeen("fp-recover", T);
    assert.equal(s.status().pending, 5);

    fail = false;
    const flushed = s.flushPending();
    assert.equal(flushed.state, "ok");
    assert.equal(flushed.flushed, 5);
    assert.equal(flushed.pending, 0);
    const st = s.status();
    assert.equal(st.state, "ok");
    assert.equal(st.degraded, false);
    assert.equal(st.reason, null);
    assert.equal(st.pending, 0);

    // Replayed rows are really readable through the recovered store.
    const ov = s.overview(0);
    assert.equal(ov.fleet.find((f) => f.source === "fleet").turns, 2);
    assert.equal(ov.fleet.find((f) => f.source === "fleet").tokens_out, 11);
    assert.equal(s.sub2apiDaily(0).length, 1);
    assert.equal(s.sub2apiDaily(0)[0].cost, "1.5");
    assert.equal(s.verifyCollectorToken("fsc_recover_token"), true);
    assert.equal(s.collectorLastSeen({ sinceMs: 0 })[0].fingerprint, "fp-recover");

    // A write that fails at runtime degrades again and the row is queued (not lost).
    failNextWrite = true;
    assert.equal(s.recordUsage([usageRow("r3", 9)]), 0);
    assert.equal(s.status().state, "degraded");
    assert.equal(s.status().pending, 1);
    assert.throws(() => s.overview(0), (e) => isStatsStoreDegradedError(e));

    const flushed2 = s.flushPending();
    assert.equal(flushed2.state, "ok");
    assert.equal(flushed2.flushed, 1);
    assert.equal(s.status().pending, 0);
    const ov2 = s.overview(0);
    assert.equal(ov2.fleet.find((f) => f.source === "fleet").turns, 3);
    assert.equal(ov2.fleet.find((f) => f.source === "fleet").tokens_out, 20);
    assert.ok(opens >= 2);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stats store: pending-write queue survives a restart via the spool file and flushes when PG returns", () => {
  const dir = nonTmpDir("pkt002-spool-");
  const statsFile = path.join(dir, "stats.db");
  const spool = `${statsFile}.pending.json`;
  let fail = true;
  const open = () => createStatsStore({
    file: statsFile,
    pgUri: "postgresql://fake/pkt002",
    openPg: () => {
      if (fail) throw new Error("pg-sync worker died before answering: connect ECONNREFUSED 127.0.0.1:1");
      return createStatsStore({ file: path.join(dir, "inner-spool.db") });
    },
  });
  try {
    const s1 = open();
    assert.equal(s1.status().state, "degraded");
    assert.equal(s1.recordUsage([usageRow("sp-1", 33)]), 0);
    assert.equal(s1.status().pending, 1);
    assert.equal(s1.status().pending_spool, spool);
    assert.equal(existsSync(spool), true, "queued rows are mirrored to the spool file");
    s1.close();

    // Restart while PG is back: the spooled row is loaded and flushed at boot.
    fail = false;
    const s2 = open();
    try {
      assert.equal(s2.status().state, "ok");
      assert.equal(s2.status().pending, 0);
      assert.equal(existsSync(spool), false, "spool file is removed once drained");
      const fleet = s2.overview(0).fleet.find((f) => f.source === "fleet");
      assert.equal(fleet.turns, 1);
      assert.equal(fleet.tokens_out, 33);
    } finally {
      s2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("observer A2: bad PG boots, ingests with explicit degraded status + pending queue, reads 503 not empty, recovers", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pkt002-obs-degrade-"));
  let fail = true;
  const logs = [];
  const degradedStats = createStatsStore({
    pgUri: "postgresql://fake/pkt002",
    openPg: () => {
      if (fail) throw new Error("pg-sync worker died before answering: connect ECONNREFUSED 127.0.0.1:1");
      return createStatsStore({ file: path.join(dir, "recovered-stats.db") });
    },
  });
  const obs = createObserver({
    dataRoot: path.join(dir, "data"),
    ingestToken: TOKEN,
    stats: degradedStats,
    now: () => Date.now(),
    log: (m) => logs.push(m),
  });
  const { srv, base } = await startServer(obs.app);
  try {
    assert.equal(obs.statsStore.status().state, "degraded");

    const ev = {
      id: "01J000000000000000000000A1", source: "runner:r1", agent: "packs-P1-alpha",
      runner: "r1", kind: "turn_ended", ts: Date.now(),
      payload: { tokens: 42, outcome: "ok", duration_ms: 120, model: "m1" },
    };
    const ing1 = await postJson(`${base}/ingest`, { events: [ev] });
    assert.equal(ing1.status, 200);
    assert.equal(ing1.body.accepted, 1);
    assert.equal(ing1.body.duplicates, 0);
    assert.equal(ing1.body.stats.state, "degraded");
    assert.equal(ing1.body.stats.degraded, true);
    assert.equal(ing1.body.stats.pending, 1);
    assert.match(String(ing1.body.stats.reason), /ECONNREFUSED|pg-sync/i);

    const health = await getJson(`${base}/healthz`, null);
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.degraded, true);
    assert.ok(health.body.degraded_reasons.some((r) => r.startsWith("stats:")));
    assert.equal(health.body.stats.state, "degraded");
    assert.equal(health.body.stats.pending, 1);

    const status = await getJson(`${base}/api/fleet/v1/stats/status`);
    assert.equal(status.status, 200);
    assert.equal(status.body.ok, false);
    assert.equal(status.body.degraded, true);
    assert.equal(status.body.stats.state, "degraded");
    assert.equal(status.body.stats.pending, 1);

    const ovDegraded = await getJson(`${base}/api/fleet/v1/stats/overview?days=7`);
    assert.equal(ovDegraded.status, 503);
    assert.equal(ovDegraded.body.degraded, true);
    assert.equal(ovDegraded.body.error, "stats backend degraded");
    assert.equal(ovDegraded.body.pending, 1);
    assert.equal(ovDegraded.body.since, undefined, "must not return an empty stats payload");

    const dailyDegraded = await getJson(`${base}/api/fleet/v1/stats/daily?days=7`);
    assert.equal(dailyDegraded.status, 503);
    assert.equal(dailyDegraded.body.degraded, true);

    const localDegraded = await postJson(`${base}/ingest/local`, { events: [] }, "fct_any");
    assert.equal(localDegraded.status, 503);
    assert.equal(localDegraded.body.degraded, true);
    assert.equal(localDegraded.body.queued, false);

    // Maintenance pass while PG is down: stays degraded, queue is kept.
    await obs.maintenancePass();
    assert.equal(obs.statsStore.status().state, "degraded");
    assert.equal(obs.statsStore.status().pending, 1);

    // PG comes back: maintenance flushes the queue and reads return real data.
    fail = false;
    await obs.maintenancePass();
    assert.equal(obs.statsStore.status().state, "ok");
    assert.equal(obs.statsStore.status().pending, 0);
    assert.ok(logs.some((m) => String(m).includes("stats pending flush")));

    const statusOk = await getJson(`${base}/api/fleet/v1/stats/status`);
    assert.equal(statusOk.status, 200);
    assert.equal(statusOk.body.ok, true);
    assert.equal(statusOk.body.degraded, false);
    assert.equal(statusOk.body.stats.state, "ok");
    assert.equal(statusOk.body.stats.pending, 0);

    const ov = await getJson(`${base}/api/fleet/v1/stats/overview?days=7`);
    assert.equal(ov.status, 200);
    const fleet = ov.body.fleet.find((f) => f.source === "fleet");
    assert.ok(fleet, "queued usage row must be readable after recovery");
    assert.equal(fleet.turns, 1);
    assert.equal(fleet.tokens_out, 42);

    // Healthy ingest keeps the original compact response shape (no stats field).
    const ev2 = { ...ev, id: "01J000000000000000000000A2", ts: Date.now() + 1000 };
    const ing2 = await postJson(`${base}/ingest`, { events: [ev2] });
    assert.equal(ing2.status, 200);
    assert.deepEqual(ing2.body, { accepted: 1, duplicates: 0 });
    const ov2 = await getJson(`${base}/api/fleet/v1/stats/overview?days=7`);
    assert.equal(ov2.body.fleet.find((f) => f.source === "fleet").turns, 2);
    assert.equal(ov2.body.fleet.find((f) => f.source === "fleet").tokens_out, 84);
  } finally {
    srv.close();
    obs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("event store: unavailable PG falls back to an explicit local degraded spool instead of crashing", () => {
  const dir = nonTmpDir("pkt002-event-degrade-");
  const ev = createEventStore({ file: path.join(dir, "fleet-events.db"), pgUri: BAD_PG });
  try {
    const st = ev.status();
    assert.equal(st.backend, "pg");
    assert.equal(st.state, "degraded");
    assert.equal(st.degraded, true);
    assert.equal(st.fallback, "sqlite");
    assert.match(String(st.reason), /ECONNREFUSED|pg-sync/i);
    assert.equal(existsSync(path.join(dir, "fleet-events.db.degraded.db")), true, "spool file is separate from the legacy fleet-events.db");
    assert.equal(existsSync(path.join(dir, "fleet-events.db")), false);

    const id = "01J00000000000000000000B01";
    assert.equal(ev.insertMany([{
      id, source: "runner:r1", agent: "packs-P1-alpha", runner: "r1",
      kind: "turn_ended", ts: T, ingested_at: T, payload: { outcome: "ok", duration_ms: 100 },
    }], T), 1);
    const rows = ev.kindSince(["turn_ended"], 0);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, id);
  } finally {
    ev.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("observer A2: service boots with WANXING_PG_URI unreachable, ingests, and reports degraded everywhere", async () => {
  const dir = nonTmpDir("pkt002-boot-degrade-");
  const prevUri = process.env.WANXING_PG_URI;
  const prevAllow = process.env.WANXING_ALLOW_PG_IN_TESTS;
  const logs = [];
  process.env.WANXING_PG_URI = BAD_PG;
  process.env.WANXING_ALLOW_PG_IN_TESTS = "1";
  let obs;
  try {
    obs = createObserver({
      dataRoot: path.join(dir, "data"),
      ingestToken: TOKEN,
      now: () => Date.now(),
      log: (m) => logs.push(m),
    });
  } finally {
    if (prevUri === undefined) delete process.env.WANXING_PG_URI; else process.env.WANXING_PG_URI = prevUri;
    if (prevAllow === undefined) delete process.env.WANXING_ALLOW_PG_IN_TESTS; else process.env.WANXING_ALLOW_PG_IN_TESTS = prevAllow;
  }
  const { srv, base } = await startServer(obs.app);
  try {
    assert.equal(obs.statsStore.status().state, "degraded");
    assert.equal(obs.store.status().state, "degraded");
    assert.equal(obs.store.status().fallback, "sqlite");
    assert.ok(logs.some((m) => String(m).includes("stats backend degraded at startup")));
    assert.ok(logs.some((m) => String(m).includes("event store degraded at startup")));

    const ing = await postJson(`${base}/ingest`, { events: [{
      id: "01J000000000000000000000C1", source: "runner:r1", agent: "packs-P1-alpha",
      runner: "r1", kind: "turn_ended", ts: Date.now(),
      payload: { tokens: 7, outcome: "ok", duration_ms: 50 },
    }] });
    assert.equal(ing.status, 200);
    assert.equal(ing.body.accepted, 1);
    assert.equal(ing.body.stats.degraded, true);
    assert.equal(ing.body.stats.pending, 1);

    const health = await getJson(`${base}/healthz`, null);
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.degraded, true);
    assert.equal(health.body.degraded_reasons.length, 2);
    assert.equal(health.body.stats.state, "degraded");
    assert.equal(health.body.events.state, "degraded");

    const status = await getJson(`${base}/api/fleet/v1/stats/status`);
    assert.equal(status.status, 200);
    assert.equal(status.body.ok, false);
    assert.equal(status.body.stats.pending, 1);
    assert.equal(status.body.events.fallback, "sqlite");

    const ov = await getJson(`${base}/api/fleet/v1/stats/overview?days=7`);
    assert.equal(ov.status, 503);
    assert.equal(ov.body.degraded, true);
    assert.equal(ov.body.pending, 1);
  } finally {
    srv.close();
    obs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
