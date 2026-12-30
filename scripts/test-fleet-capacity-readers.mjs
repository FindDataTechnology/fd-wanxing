#!/usr/bin/env node
// ── fleet-capacity-readers tests ────────────────────────────────────────────
//
//   node --test scripts/test-fleet-capacity-readers.mjs
//
// Covers: nullable in-place schema upgrade, ingest normalisation (unknown ≠ 0),
// rollup avg/cold/warm/error_kinds + harness table, capacity API nulls and
// unknowns, and capacity-report exit codes 0/2/1.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { test } from "node:test";

const ROOT = new URL("..", import.meta.url).pathname;
const { createStatsStore } = await import("../services/fleet-observer/stats-store.js");
const { createObserver } = await import("../services/fleet-observer/observer.js");
const { createEventStore, wakeClassOf } = await import("../services/fleet-observer/store.js");
const { ulid } = await import("../services/fleet-observer/ulid.js");

const tmp = mkdtempSync(path.join(tmpdir(), "fleet-capacity-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "capacity-token";
let clock = 1_800_001_234_567;
const now = () => clock;

const COLUMNS = ["lease_id", "attempt", "credential_lane", "queue_ms", "spawn_ms", "first_token_ms", "tools_ms", "settle_ms"];

test("schema: nullable capacity columns are added in place, old rows stay NULL", () => {
  const file = path.join(tmp, `old-${Math.random()}.db`);
  const s = createStatsStore({ file });
  assert.deepEqual(COLUMNS.filter((c) => s.db.prepare("PRAGMA table_info(usage_rows)").all().every((x) => x.name !== c)), []);
  s.db.exec(`INSERT INTO usage_rows (id,ts,agent,pack,model,session,harness,source,basis,turn_kind,outcome,tokens_in,tokens_out,cache_read,cache_write,duration_ms)
    VALUES ('legacy', 1, 'packs-p1-a1', 'p1', 'legacy-model', 's', 'dsh', 'fleet', 'estimated', 'conversation', 'ok', 0, 3, 0, 0, 1000)`);
  // Simulate a pre-change database, then reopen through the store.
  for (const c of COLUMNS) s.db.exec(`ALTER TABLE usage_rows DROP COLUMN ${c}`);
  s.close();
  const reopened = createStatsStore({ file });
  try {
    const names = reopened.db.prepare("PRAGMA table_info(usage_rows)").all().map((c) => c.name);
    for (const c of COLUMNS) assert.ok(names.includes(c), `${c} re-added`);
    const row = reopened.db.prepare("SELECT * FROM usage_rows WHERE id = 'legacy'").get();
    assert.equal(row.model, "legacy-model", "old row value preserved");
    assert.equal(row.duration_ms, 1000, "old duration preserved");
    for (const c of COLUMNS) assert.equal(row[c], null, `${c} stays NULL on the old row`);
  } finally { reopened.close(); }
});

test("ingest: lease/attempt/lane/latency are normalised; missing stays NULL, zero stays 0", async () => {
  const dir = path.join(tmp, `ing-${Math.random()}`);
  const obs = createObserver({ dataRoot: dir, ingestToken: TOKEN, now });
  const srv = http.createServer(obs.app);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (events) => fetch(`${base}/ingest`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ events }) });
  try {
    const t = now();
    const e = (o) => ({ id: ulid(t), source: "runner:cheap1", agent: "packs-p1-a1", runner: "cheap1", ts: t, kind: "turn_ended", payload: {}, ...o });
    assert.equal((await post([
      e({ payload: { session: "s1", harness: "dsh", model: "m", tokens: 3, outcome: "ok", duration_ms: 2000, lease_id: "lease-1", attempt: 2, credential_lane: "dsh", latency: { queue_ms: 0, spawn_ms: 5, first_token_ms: 20, tools_ms: null, settle_ms: null } } }),
      e({ payload: { session: "s2", harness: "acp-claude-code", model: "m", tokens: 3, outcome: "error", error_kind: "timeout", duration_ms: 10000, attempt: "bad", credential_lane: 42, latency: { queue_ms: "bad" } } }),
    ])).status, 200);
    await obs.rollupPass(8);
    const db = new Database(path.join(dir, "stats.db"), { readonly: true });
    try {
      const rows = db.prepare("SELECT * FROM usage_rows ORDER BY session").all();
      assert.equal(rows.length, 2);
      const r1 = rows.find((r) => r.session === "s1");
      assert.equal(r1.lease_id, "lease-1");
      assert.equal(r1.attempt, 2);
      assert.equal(r1.credential_lane, "dsh");
      assert.equal(r1.queue_ms, 0, "explicit 0 is measured");
      assert.equal(r1.spawn_ms, 5);
      assert.equal(r1.first_token_ms, 20);
      assert.equal(r1.tools_ms, null);
      assert.equal(r1.settle_ms, null);
      const r2 = rows.find((r) => r.session === "s2");
      assert.equal(r2.attempt, null, "wrong type is unknown");
      assert.equal(r2.credential_lane, null);
      assert.equal(r2.queue_ms, null);
      assert.equal(r2.spawn_ms, null);
    } finally { db.close(); }

    const cap = obs.capacitySnapshot(now(), 2 * 3600_000);
    assert.equal(cap.turns, 2);
    assert.equal(cap.avg_turn_ms, 6000);
    assert.equal(cap.qps, 0.0003);
    assert.equal(cap.cold_wakes, 1, "spawn_ms=5 is a recorded cold wake");
    assert.equal(cap.warm_wakes, 0);
    assert.equal(cap.cold_wake_ratio, 1);
    assert.deepEqual(cap.lease_coverage, { total: 2, leased: 1, ratio: 0.5 });
  } finally { obs.close(); srv.close(); }
});

test("rollup: avg/cold/warm/error_kinds and rollup_harness_hour (wake=0 warm, absent unknown)", async () => {
  const dir = path.join(tmp, `roll-${Math.random()}`);
  const obs = createObserver({ dataRoot: dir, ingestToken: TOKEN, now });
  const srv = http.createServer(obs.app);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (events) => fetch(`${base}/ingest`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ events }) });
  try {
    const t = now();
    const e = (kind, ts, payload) => ({ id: ulid(ts), source: "runner:cheap1", agent: "packs-p1-a1", runner: "cheap1", ts, kind, payload });
    await post([
      e("turn_started", t - 1000, { session: "warm", harness: "dsh", wake_ms: 0 }),
      e("turn_ended", t - 500, { session: "warm", harness: "dsh", outcome: "ok", duration_ms: 2000, model: "m", tokens: 1 }),
      e("turn_started", t - 900, { session: "cold", harness: "acp-claude-code", wake_ms: 50 }),
      e("turn_ended", t - 400, { session: "cold", harness: "acp-claude-code", outcome: "error", error_kind: "timeout", duration_ms: 10000, model: "m", tokens: 1 }),
      e("turn_ended", t - 300, { session: "unknown", harness: "acp-claude-code", outcome: "ok", duration_ms: 4000, model: "m", tokens: 1 }),
    ]);
    await obs.rollupPass(8);
    const key = new Date(t).toISOString().slice(0, 13) + ":00";
    const row = obs.store.rollupRows([key]).find((r) => r.agent === "packs-p1-a1");
    assert.equal(row.avg_turn_ms, 5333);
    assert.equal(row.cold_wakes, 1);
    assert.equal(row.warm_wakes, 1);
    assert.equal(row.error_kinds_json, JSON.stringify({ timeout: 1 }));
    const h = obs.store.rollupHarnessRows([key]);
    const dsh = h.find((r) => r.harness === "dsh");
    const acp = h.find((r) => r.harness === "acp-claude-code");
    assert.equal(dsh.turns, 1); assert.equal(dsh.p50_ms, 2000); assert.equal(dsh.warm_wakes, 1);
    assert.equal(acp.turns, 2); assert.equal(acp.errors, 1); assert.equal(acp.cold_wakes, 1); assert.equal(acp.warm_wakes, 0);
    assert.deepEqual(wakeClassOf({ wake_ms: 0 }), "warm");
    assert.deepEqual(wakeClassOf({ wake_ms: 7 }), "cold");
    assert.deepEqual(wakeClassOf({}), null);
  } finally { obs.close(); srv.close(); }
});

test("api: board carries capacity; nulls stay null and are named in unknowns", async () => {
  const obs = createObserver({ dataRoot: path.join(tmp, `api-${Math.random()}`), ingestToken: TOKEN, now });
  const srv = http.createServer(obs.app);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const cap = obs.capacitySnapshot(now(), 2 * 3600_000);
    for (const k of ["window", "window_seconds", "generated_at", "agents", "turns", "qps", "avg_turn_ms", "errors", "cold_wakes", "warm_wakes", "cold_wake_ratio", "by_harness", "lease_coverage", "queue_depth", "unknowns"]) assert.ok(k in cap, `capacity.${k}`);
    assert.equal(cap.turns, 0);
    assert.equal(cap.qps, null);
    assert.equal(cap.cold_wakes, null);
    assert.ok(cap.unknowns.includes("qps"));
    assert.ok(cap.unknowns.includes("cold_wake_ratio"));
    assert.ok(cap.unknowns.includes("queue_depth"));
    const board = await (await fetch(`${base}/api/fleet/v1/board`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.ok("capacity" in board);
    assert.equal(board.capacity.queue_depth, null);
    const route = await (await fetch(`${base}/api/fleet/v1/capacity`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(route.window, "2h");
  } finally { obs.close(); srv.close(); }
});

// ── capacity-report exit codes ──────────────────────────────────────────────
function rollupDb({ turns, avg, cold = null, warm = null }) {
  const file = path.join(tmp, `cap-${Math.random()}.db`);
  const db = new Database(file);
  db.exec(`CREATE TABLE rollup_agent_hour (hour TEXT, agent TEXT, turns INTEGER, errors INTEGER, avg_turn_ms INTEGER, cold_wakes INTEGER, warm_wakes INTEGER);
    CREATE TABLE rollup_harness_hour (hour TEXT, harness TEXT, turns INTEGER, errors INTEGER, p50_ms INTEGER, p95_ms INTEGER, cold_wakes INTEGER, warm_wakes INTEGER);`);
  const key = new Date(Number(process.env.CAPACITY_NOW_MS ?? clock)).toISOString().slice(0, 13) + ":00";
  db.prepare("INSERT INTO rollup_agent_hour VALUES (?,?,?,?,?,?,?)").run(key, "packs-p1-a1", turns, 0, avg, cold, warm);
  db.close();
  return file;
}
const report = (db, extra = []) => spawnSync(process.execPath, [`${ROOT}/scripts/capacity-report.mjs`, "--db", db, "--out-dir", path.join(tmp, `out-${Math.random()}`), "--json-only", ...extra], { env: { ...process.env, CAPACITY_NOW_MS: String(clock) }, encoding: "utf8" });

test("report: exit 2 on no turns / no average", () => {
  const r = report(rollupDb({ turns: 0, avg: null }));
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stdout, /no turns in the window/);
});

test("report: exit 0 below threshold, exit 1 above (real formula, both computed)", () => {
  const low = report(rollupDb({ turns: 100, avg: 10_000 }), ["--sessions-per-process", "4", "--warn-processes", "8"]);
  assert.equal(low.status, 0, low.stderr);
  const lowDoc = JSON.parse(low.stdout);
  assert.equal(lowDoc.processes_needed, 1);
  assert.ok(lowDoc.outputs.json && existsSync(lowDoc.outputs.json), "JSON report exists");
  assert.ok(lowDoc.outputs.markdown && existsSync(lowDoc.outputs.markdown), "Markdown report exists");
  const high = report(rollupDb({ turns: 7200, avg: 10_000 }), ["--sessions-per-process", "1", "--warn-processes", "8"]);
  assert.equal(high.status, 1, high.stderr);
  assert.equal(JSON.parse(high.stdout).processes_needed, 10);
});
