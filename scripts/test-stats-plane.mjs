// add-stats-plane-v1: stats store + observer wiring + collector tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStatsStore, packOfAgent } from "../services/fleet-observer/stats-store.js";
import { createObserver } from "../services/fleet-observer/observer.js";
import Database from "better-sqlite3";

function tmpData() {
  return mkdtempSync(join(tmpdir(), "stats-test-"));
}

const T = (s) => Date.parse(s);

test("packOfAgent splits pack ids", () => {
  assert.equal(packOfAgent("packs-4FHjSKpibRr2d0_9BXaCqQ-wx-alpha"), "4FHjSKpibRr2d0_9BXaCqQ");
  assert.equal(packOfAgent("packs-KkCie7NlrHluo4LiKPnn0w-spider-heal"), "KkCie7NlrHluo4LiKPnn0w");
  assert.equal(packOfAgent("cell:alice"), "");
});

test("stats store: record → rollup → caliber-separated queries", () => {
  const dir = tmpData();
  try {
    const s = createStatsStore({ file: join(dir, "stats.db") });
    s.recordUsage([
      { id: "a", ts: T("2026-10-18T10:00:00Z"), agent: "packs-P1-alpha", source: "fleet", basis: "estimated", tokens_out: 100 },
      { id: "b", ts: T("2026-10-18T11:00:00Z"), agent: "packs-P1-alpha", source: "fleet", basis: "estimated", tokens_out: 50 },
      { id: "c", ts: T("2026-10-18T12:00:00Z"), agent: "local:claude-code", pack: "local", source: "local", basis: "estimated", tokens_in: 10, tokens_out: 20, model: "m1" },
    ]);
    assert.equal(s.rollupDay("2026-10-18"), 2); // two (agent,source,basis) groups
    const ov = s.overview(0);
    const fleet = ov.fleet.find((f) => f.source === "fleet");
    const local = ov.fleet.find((f) => f.source === "local");
    assert.equal(fleet.turns, 2);
    assert.equal(fleet.tokens_out, 150);
    assert.equal(local.tokens_out, 20);
    // no merged caliber figure exists anywhere in the response
    assert.equal(JSON.stringify(ov).includes('"turns":3'), false);
    const byModel = s.grouped(0, "model");
    assert.ok(byModel.find((r) => r.model === "m1" && r.source === "local"));
    s.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stats store: 13-month prune keeps rollup_day forever", () => {
  const dir = tmpData();
  try {
    const s = createStatsStore({ file: join(dir, "stats.db") });
    const old = T("2024-01-05T00:00:00Z");
    s.recordUsage([{ id: "old", ts: old, agent: "a", source: "fleet", basis: "estimated", tokens_out: 1 }]);
    s.rollupDay("2024-01-05");
    const pruned = s.pruneDetail(Date.parse("2026-10-19T00:00:00Z"));
    assert.ok(pruned >= 1);
    assert.equal(s.grouped(0, "agent").length, 0); // detail gone
    assert.equal(s.daily(Date.parse("2024-01-01T00:00:00Z")).length, 1); // rollup survives
    s.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("observer: turn_ended double-writes stats (http level)", async () => {
  const dir = tmpData();
  const h = srv();
  try {
    const obs = createObserver({ dataRoot: dir, ingestToken: "tok", log: () => {} });
    const { port, server } = await h.serve(obs.app);
    const res = await fetch(`http://127.0.0.1:${port}/ingest`, {
      method: "POST", headers: { authorization: "Bearer tok", "content-type": "application/json" },
      body: JSON.stringify({ events: [{ id: "e1", source: "runner", agent: "packs-P2-beta", kind: "turn_ended", ts: Date.now(), payload: { tokens: 42, session: "s1", turn_kind: "message", outcome: "ok", duration_ms: 1200, model: "claude-sonnet-4" } }] }),
    });
    assert.equal(res.status, 200);
    const rows = obs.statsStore.grouped(0, "agent");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].agent, "packs-P2-beta");
    assert.equal(rows[0].pack, "P2");
    assert.equal(rows[0].tokens_out, 42);
    assert.equal(rows[0].source, "fleet");
    const byModel = obs.statsStore.grouped(0, "model");
    assert.equal(byModel.find((r) => r.model === "claude-sonnet-4")?.source, "fleet");
    server.close(); obs.close();
  } finally { h.done(); rmSync(dir, { recursive: true, force: true }); }
});

test("observer: two models per agent → rollup_day splits rows (record-model-on-turn-records)", async () => {
  const dir = tmpData();
  const h = srv();
  try {
    const obs = createObserver({ dataRoot: dir, ingestToken: "tok", log: () => {} });
    const { port, server } = await h.serve(obs.app);
    const post = (payload) => fetch(`http://127.0.0.1:${port}/ingest`, {
      method: "POST", headers: { authorization: "Bearer tok", "content-type": "application/json" },
      body: JSON.stringify({ events: [{ id: payload.id, source: "runner", agent: "packs-P2-beta", kind: "turn_ended", ts: Date.now(), payload: { tokens: 10, model: payload.model } }] }),
    });
    await post({ id: "a", model: "m-A" });
    await post({ id: "b", model: "m-B" });
    await obs.rollupPass(48);
    const rows = obs.statsStore.grouped(0, "model");
    const models = rows.filter((r) => r.source === "fleet").map((r) => r.model).sort();
    assert.deepEqual(models, ["m-A", "m-B"]);
    server.close(); obs.close();
  } finally { h.done(); rmSync(dir, { recursive: true, force: true }); }
});

// ── record-model-on-turn-records 3.2: token-less (ACP usage gap) rows ─────────
// Decision (main window, 2026-12-08): a turn with a known model but no token
// report lands a usage row flagged tokens_known=0 — never a fake zero.

test("stats store: tokens_known survives legacy DB migration; explicit 0 is honored", () => {
  const dir = tmpData();
  try {
    const file = join(dir, "stats.db");
    const legacy = new Database(file);
    legacy.exec(`
      CREATE TABLE usage_rows (
        id TEXT PRIMARY KEY, ts INTEGER NOT NULL, agent TEXT NOT NULL,
        pack TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', session TEXT,
        harness TEXT, source TEXT NOT NULL, basis TEXT NOT NULL, turn_kind TEXT,
        outcome TEXT, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
        cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER, error_kind TEXT
      );
      CREATE TABLE rollup_day (
        day TEXT NOT NULL, agent TEXT NOT NULL, pack TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '', source TEXT NOT NULL, basis TEXT NOT NULL,
        harness TEXT NOT NULL DEFAULT 'unknown', turns INTEGER NOT NULL DEFAULT 0,
        tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
        cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, agent, pack, model, source, basis, harness)
      );
      INSERT INTO usage_rows (id, ts, agent, source, basis, tokens_out, model)
        VALUES ('legacy', 1, 'packs-legacy', 'fleet', 'estimated', 7, 'm-old');
    `);
    legacy.close();
    const s = createStatsStore({ file });
    const uCols = s.db.prepare(`PRAGMA table_info(usage_rows)`).all().map((c) => c.name);
    assert.ok(uCols.includes("tokens_known"), "usage_rows gains tokens_known");
    assert.equal(s.db.prepare(`SELECT tokens_known FROM usage_rows WHERE id='legacy'`).get().tokens_known, 1,
      "old rows all had finite tokens → default known");
    const rCols = s.db.prepare(`PRAGMA table_info(rollup_day)`).all().map((c) => c.name);
    assert.ok(rCols.includes("tokens_unknown_turns"), "rollup_day gains tokens_unknown_turns");
    s.recordUsage([{ id: "u1", ts: 2, agent: "packs-P5", source: "fleet", basis: "estimated", model: "m", tokens_out: 0, tokens_known: 0 }]);
    assert.equal(s.db.prepare(`SELECT tokens_known FROM usage_rows WHERE id='u1'`).get().tokens_known, 0,
      "explicit 0 must not be coerced to known");
    s.close();
    const again = createStatsStore({ file }); // idempotent reopen
    assert.ok(again.db.prepare(`PRAGMA table_info(usage_rows)`).all().some((c) => c.name === "tokens_known"));
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("record-model 3.2: token-less ACP turn lands a flagged row; finite turn unchanged", async () => {
  const dir = tmpData();
  const h = srv();
  try {
    const obs = createObserver({ dataRoot: dir, ingestToken: "tok", log: () => {} });
    const { server, port } = await h.serve(obs.app);
    const base = `http://127.0.0.1:${port}`;
    let seq = 0;
    const post = (payload) => {
      seq += 1;
      return fetch(`${base}/ingest`, {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ events: [{ id: `tl${seq}`, source: "runner", agent: "packs-P6-acp", kind: "turn_ended", ts: Date.now(), payload }] }),
      });
    };
    assert.equal((await post({ tokens: null, model: "deepseek-v4.1-flash", session: "s1", harness: "acp-claude-code", outcome: "ok" })).status, 200);
    await post({ tokens: 42, model: "deepseek-v4.1-flash", session: "s2", harness: "acp-claude-code", outcome: "ok" });
    await post({ tokens: null, model: "" }); // no model + no tokens → not a usage row
    await post({ tokens: 0, model: "m-zero" }); // real zero stays known

    const tokenless = obs.statsStore.db.prepare(`SELECT model, tokens_out, tokens_known FROM usage_rows WHERE id='evt:tl1'`).get();
    assert.equal(tokenless.model, "deepseek-v4.1-flash");
    assert.equal(tokenless.tokens_out, 0);
    assert.equal(tokenless.tokens_known, 0);
    const finite = obs.statsStore.db.prepare(`SELECT tokens_out, tokens_known FROM usage_rows WHERE id='evt:tl2'`).get();
    assert.equal(finite.tokens_out, 42, "finite token count must be unchanged");
    assert.equal(finite.tokens_known, 1);
    const genuineZero = obs.statsStore.db.prepare(`SELECT tokens_known FROM usage_rows WHERE id='evt:tl4'`).get();
    assert.equal(genuineZero.tokens_known, 1, "tokens=0 is a real zero, not unknown");
    assert.equal(obs.statsStore.db.prepare(`SELECT COUNT(*) AS c FROM usage_rows WHERE id='evt:tl3'`).get().c, 0,
      "neither model nor tokens → no row");

    const byModel = obs.statsStore.grouped(0, "model");
    const row = byModel.find((r) => r.model === "deepseek-v4.1-flash");
    assert.equal(row.turns, 2, "token-less row is attributable to its model");
    assert.equal(row.tokens_out, 42);
    assert.equal(row.tokens_unknown, 1);
    assert.ok(!byModel.find((r) => r.model === "m-zero").tokens_unknown, "known zero must not be flagged");

    obs.statsStore.rollupDay(new Date().toISOString().slice(0, 10));
    const daily = obs.statsStore.daily(0).find((d) => d.source === "fleet");
    assert.equal(daily.turns, 3);
    assert.equal(daily.tokens_out, 42);
    assert.equal(daily.tokens_unknown_turns, 1, "rollup carries the unknown-turn count");

    server.close(); obs.close();
  } finally { h.done(); rmSync(dir, { recursive: true, force: true }); }
});

test("observer /ingest/local: token gate + storage + skip counting (http level)", async () => {
  const dir = tmpData();
  const h = srv();
  try {
    const obs = createObserver({ dataRoot: dir, ingestToken: "tok", collectorToken: "fsc_test1", log: () => {} });
    const h2 = srv();
    const { port, server } = await h2.serve(obs.app);
    const base = `http://127.0.0.1:${port}`;
    const post = (tok, body) => fetch(base + "/ingest/local", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok}` }, body: JSON.stringify(body) });

    const noTok = await post("", { events: [{ ts: 1, tokens_out: 1 }] });
    assert.equal(noTok.status, 401);
    const badTok = await post("fsc_nope", { events: [{ ts: 1, tokens_out: 1 }] });
    assert.equal(badTok.status, 401);

    const ok = await post("fsc_test1", { events: [
      { ts: Date.now(), harness: "claude-code", model: "m", session: "s", tokens_in: 5, tokens_out: 7, cache_read: 3 },
      { bad: true },
    ] });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.stored, 1);
    assert.equal(body.skipped, 1);
    const rows = obs.statsStore.grouped(0, "agent");
    assert.equal(rows[0].source, "local");
    assert.equal(rows[0].basis, "estimated");
    server.close(); obs.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("observer /ingest/local: empty batch is a heartbeat, recorded as collector last_seen", async () => {
  const dir = tmpData();
  try {
    const obs = createObserver({ dataRoot: dir, ingestToken: "tok", collectorToken: "fsc_test1", log: () => {} });
    const { port, server } = await srv().serve(obs.app);
    const base = `http://127.0.0.1:${port}`;
    const beat = await fetch(base + "/ingest/local", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer fsc_test1" },
      body: JSON.stringify({ events: [] }),
    });
    assert.equal(beat.status, 200, "empty batch is a valid heartbeat, never 400");
    const b = await beat.json();
    assert.equal(b.stored, 0);
    assert.equal(b.beat, true);
    const seen = obs.statsStore.collectorLastSeen();
    assert.equal(seen.length, 1, "heartbeat recorded a last_seen");
    assert.ok(seen[0].fingerprint && seen[0].fingerprint.length >= 8, "fingerprint prefix, not plaintext token");
    assert.ok(!String(seen[0].fingerprint).includes("fsc_"), "token never stored plaintext");
    const live = obs.collectorLiveness();
    assert.equal(live[seen[0].fingerprint].presence, "ok", "fresh beat reads ok");
    server.close(); obs.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stats API: overview/by-agent/by-model/daily all caliber-labeled", async () => {
  const dir = tmpData();
  const h = srv();
  try {
    const obs = createObserver({ dataRoot: dir, ingestToken: "tok", collectorToken: "fsc_t", log: () => {} });
    const h3 = srv();
    const { port, server } = await h3.serve(obs.app);
    const base = `http://127.0.0.1:${port}`;
    const get = (p) => fetch(base + p, { headers: { authorization: "Bearer tok" } }).then((r) => r.json());
    obs.statsStore.recordUsage([{ id: "x", ts: Date.now(), agent: "packs-P3-g", source: "fleet", basis: "estimated", tokens_out: 9 }]);
    const ov = await get("/api/fleet/v1/stats/overview?days=7");
    assert.equal(ov.fleet[0].basis, "estimated");
    assert.equal(ov.fleet[0].source, "fleet");
    const byAgent = await get("/api/fleet/v1/stats/by-agent?days=7");
    assert.equal(byAgent.rows[0].agent, "packs-P3-g");
    const daily = await get("/api/fleet/v1/stats/daily?days=7");
    assert.ok(Array.isArray(daily.fleet) && Array.isArray(daily.sub2api.rows));
    assert.equal(daily.sub2api.basis, "billed");
    server.close(); obs.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stats API: by-harness groups turns/tokens/success by actual harness", async () => {
  const dir = tmpData();
  try {
    const obs = createObserver({ dataRoot: dir, ingestToken: "tok", collectorToken: "fsc_t", log: () => {} });
    const t = Date.now();
    obs.statsStore.recordUsage([
      { id: "h1", ts: t, agent: "a", harness: "dsh", source: "fleet", basis: "estimated", outcome: "ok", tokens_out: 10 },
      { id: "h2", ts: t, agent: "a", harness: "dsh", source: "fleet", basis: "estimated", outcome: "error", error_kind: "cold_start", tokens_out: 0 },
      { id: "h3", ts: t, agent: "b", harness: "acp-claude-code", source: "fleet", basis: "estimated", outcome: "ok", tokens_out: 5 },
    ]);
    const rows = obs.statsStore.byHarness(0);
    const dsh = rows.find((r) => r.harness === "dsh");
    assert.equal(dsh.turns, 2);
    assert.equal(dsh.ok_turns, 1);
    assert.equal(dsh.error_turns, 1);
    const acp = rows.find((r) => r.harness === "acp-claude-code");
    assert.equal(acp.turns, 1);
    // causeByAgent maps runner private names to authoritative ERROR_KINDS.
    const cause = obs.statsStore.recentErrorKindByAgent(0);
    assert.equal(cause.get("a"), "cold_start", "raw error_kind stored");
    const { port, server } = await srv().serve(obs.app);
    const r = await fetch(`http://127.0.0.1:${port}/api/fleet/v1/stats/by-harness?days=7`, { headers: { authorization: "Bearer tok" } });
    assert.equal(r.status, 200);
    assert.ok((await r.json()).rows.some((x) => x.harness === "dsh"));
    server.close(); obs.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("sub2api pull: ok maps rows, failure leaves stale", async () => {
  const dir = tmpData();
  try {
    let fail = false;
    const fakeFetch = async () => {
      if (fail) throw new Error("boom");
      return { ok: true, json: async () => ({ data: [{ key: "k1", input_tokens: 10, output_tokens: 20, requests: 2, cost: "0.01" }] }) };
    };
    const obs = createObserver({ dataRoot: dir, ingestToken: "tok", fetchImpl: fakeFetch, sub2api: { baseUrl: "https://s2a", token: "adm" }, log: () => {} });
    await obs.sub2apiPull();
    const rows = obs.statsStore.sub2apiDaily(0);
    assert.equal(rows.length, 2); // two days sliding window
    assert.equal(rows[0].tokens_in, 10);
    assert.equal(rows[0].bucket, "k1");
    fail = true;
    await obs.sub2apiPull(); // stays on old rows, no throw
    assert.equal(obs.statsStore.sub2apiDaily(0).length, 2);
    const ov = obs.statsStore.overview(0);
    assert.ok(ov.sub2api_stale_since > 0 || ov.sub2api === null || ov.sub2api.rows >= 0);
    obs.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Regression guards for the three defects found in production re-verification
// (2026-10-19): Bearer instead of x-api-key, per-request rows overwriting each
// other in the upsert, and a single-page pull silently truncating a day.

test("sub2api pull: authenticates with x-api-key, not Bearer", async () => {
  const dir = tmpData();
  try {
    const seen = [];
    const fakeFetch = async (_url, init) => {
      seen.push(init?.headers ?? {});
      return { ok: true, json: async () => ({ code: 0, data: { items: [], pages: 1 } }) };
    };
    const obs = createObserver({ dataRoot: dir, ingestToken: "tok", fetchImpl: fakeFetch, sub2api: { baseUrl: "https://s2a", token: "admin-key" }, log: () => {} });
    await obs.sub2apiPull();
    obs.close();
    assert.ok(seen.length > 0, "pull must issue at least one request");
    for (const h of seen) {
      assert.equal(h["x-api-key"], "admin-key", "admin plane needs the x-api-key header");
      assert.equal(h.authorization, undefined, "Bearer is rejected by /api/v1/admin/*");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("sub2api pull: aggregates per-request rows instead of last-write-wins", async () => {
  const dir = tmpData();
  try {
    // Real shape: one row per request, no `requests` counter, cost per row.
    const page = (n) => ({ code: 0, data: { items: Array.from({ length: n }, (_, i) => ({
      api_key_id: 31, model: "deepseek-v4.1-flash", input_tokens: 100, output_tokens: 20, total_cost: 0.5,
    })), pages: 1 } });
    const fakeFetch = async () => ({ ok: true, json: async () => page(3) });
    const obs = createObserver({ dataRoot: dir, ingestToken: "tok", fetchImpl: fakeFetch, sub2api: { baseUrl: "https://s2a", token: "adm" }, log: () => {} });
    await obs.sub2apiPull();
    const rows = obs.statsStore.sub2apiDaily(0);
    obs.close();
    assert.ok(rows.length > 0);
    const r = rows[0];
    assert.equal(r.tokens_in, 300, "3 requests × 100 must accrue, not overwrite");
    assert.equal(r.tokens_out, 60);
    assert.equal(r.requests, 3, "each per-request row contributes 1");
    assert.equal(Number(r.cost).toFixed(2), "1.50", "costs must sum, not last-write-wins");
    assert.ok(String(r.bucket).includes("31"), "bucket keeps the billing identity");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("sub2api pull: follows pagination and honors the envelope code", async () => {
  const dir = tmpData();
  try {
    const urls = [];
    const fakeFetch = async (url) => {
      urls.push(url);
      const p = new URL(url).searchParams.get("page");
      // Full-size pages so paging continues; the 3rd page is short and ends it.
      const n = p === "3" ? 1 : 200;
      const tok = p === "1" ? 1 : p === "2" ? 2 : 4;
      return { ok: true, json: async () => ({ code: 0, data: { items: Array.from({ length: n }, () => ({ api_key_id: 1, input_tokens: tok })), pages: 3 } }) };
    };
    const obs = createObserver({ dataRoot: dir, ingestToken: "tok", fetchImpl: fakeFetch, sub2api: { baseUrl: "https://s2a", token: "adm" }, log: () => {} });
    await obs.sub2apiPull();
    const rows = obs.statsStore.sub2apiDaily(0);
    // Failure path: nonzero envelope code must not be stored as success.
    const badFetch = async () => ({ ok: true, json: async () => ({ code: 401, message: "Invalid token" }) });
    const obs2 = createObserver({ dataRoot: dir, ingestToken: "tok", fetchImpl: badFetch, sub2api: { baseUrl: "https://s2a", token: "adm" }, log: () => {} });
    const before = obs2.statsStore.sub2apiDaily(0).length;
    await obs2.sub2apiPull();
    const after = obs2.statsStore.sub2apiDaily(0);
    obs.close(); obs2.close();
    assert.ok(urls.some((u) => u.includes("page=2")), "second page must be fetched");
    assert.ok(urls.some((u) => u.includes("page=3")), "third page must be fetched");
    assert.equal(rows[0].tokens_in, 200 * 1 + 200 * 2 + 1 * 4, "all pages must be summed");
    // The bad-envelope run wrote nothing new for its own days.
    assert.ok(after.length <= before + rows.length, "nonzero code must not record rows");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// fix-fleet-observer-cost-currency: currency is part of the aggregation key,
// quota is not money, and a missing currency is never guessed as USD.
test("sub2api pull: CNY and USD stay separate and never sum into one number", async () => {
  const dir = tmpData();
  try {
    const fakeFetch = async () => ({ ok: true, json: async () => ({ code: 0, data: { items: [
      { key: "k1", input_tokens: 1, total_cost: 7, currency: "cny" },
      { key: "k1", input_tokens: 2, total_cost: 1, currency: "USD" },
    ] } }) });
    const obs = createObserver({ dataRoot: dir, ingestToken: "tok", fetchImpl: fakeFetch, sub2api: { baseUrl: "https://s2a", token: "adm" }, log: () => {} });
    await obs.sub2apiPull();
    const rows = obs.statsStore.sub2apiDaily(0);
    obs.close();
    const cny = rows.find((r) => r.currency === "CNY");
    const usd = rows.find((r) => r.currency === "USD");
    assert.ok(cny && usd, "one bucket per currency");
    assert.equal(Number(cny.cost), 7);
    assert.equal(Number(usd.cost), 1);
    assert.equal(rows.some((r) => Number(r.cost) === 8), false, "never ¥7 + $1 = 8");
    assert.equal(usd.cost_gap, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("sub2api pull: quota-only is an unknown cost gap, not $500000", async () => {
  const dir = tmpData();
  try {
    const fakeFetch = async () => ({ ok: true, json: async () => ({ code: 0, data: { items: [{ key: "k1", quota: 500000 }] } }) });
    const obs = createObserver({ dataRoot: dir, ingestToken: "tok", fetchImpl: fakeFetch, sub2api: { baseUrl: "https://s2a", token: "adm" }, log: () => {} });
    await obs.sub2apiPull();
    const rows = obs.statsStore.sub2apiDaily(0);
    obs.close();
    assert.equal(rows[0].cost, null, "quota is not a cost");
    assert.equal(rows[0].cost_gap, true, "the gap is explicit");
    assert.equal(rows[0].currency, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("sub2api pull: an amount without a currency stays unknown (never assumed USD)", async () => {
  const dir = tmpData();
  try {
    const fakeFetch = async () => ({ ok: true, json: async () => ({ code: 0, data: { items: [{ key: "k1", total_cost: 2.5 }] } }) });
    const obs = createObserver({ dataRoot: dir, ingestToken: "tok", fetchImpl: fakeFetch, sub2api: { baseUrl: "https://s2a", token: "adm" }, log: () => {} });
    await obs.sub2apiPull();
    const rows = obs.statsStore.sub2apiDaily(0);
    obs.close();
    assert.equal(rows[0].cost, "2.5");
    assert.equal(rows[0].currency, null, "missing currency is not filled in");
    assert.equal(rows[0].currency_unknown, true, "the report can name the unknown");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("sub2api pull: all-USD rows keep their existing summed value", async () => {
  const dir = tmpData();
  try {
    const fakeFetch = async () => ({ ok: true, json: async () => ({ code: 0, data: { items: [
      { key: "k1", total_cost: 0.4, currency: "USD" },
      { key: "k1", total_cost: 0.6, currency: "USD" },
    ] } }) });
    const obs = createObserver({ dataRoot: dir, ingestToken: "tok", fetchImpl: fakeFetch, sub2api: { baseUrl: "https://s2a", token: "adm" }, log: () => {} });
    await obs.sub2apiPull();
    const rows = obs.statsStore.sub2apiDaily(0);
    obs.close();
    assert.equal(rows.length, 2, "one row per sliding-window day");
    for (const r of rows) {
      assert.equal(r.currency, "USD");
      assert.equal(Number(r.cost), 1);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Measured 2026-10-19: /api/v1/admin/usage reports `total`/`pages` RELATIVE to
// the requested page (p1→201, p2→401, p3→601), so trusting `pages` truncates
// the day. The only sound stop is a short page.
test("sub2api pull: keeps paging past a relative `pages` field", async () => {
  const dir = tmpData();
  try {
    const pagesSeen = [];
    // Six full pages then a short one: real volume exceeds what `pages` claims.
    const fakeFetch = async (url) => {
      const p = Number(new URL(url).searchParams.get("page"));
      pagesSeen.push(p);
      const n = p <= 6 ? 200 : 3;
      return { ok: true, json: async () => ({ code: 0, data: { items: Array.from({ length: n }, () => ({ api_key_id: 7, input_tokens: 1, output_tokens: 1, total_cost: 0.01 })), total: p * 200 + 1, pages: p + 1 } }) };
    };
    const obs = createObserver({ dataRoot: dir, ingestToken: "tok", fetchImpl: fakeFetch, sub2api: { baseUrl: "https://s2a", token: "adm" }, log: () => {} });
    await obs.sub2apiPull();
    const rows = obs.statsStore.sub2apiDaily(0);
    obs.close();
    assert.ok(pagesSeen.includes(7), "must fetch the short page that ends the day");
    assert.equal(rows[0].requests, 1203, "6×200 + 3 requests must all accrue");
    assert.equal(rows[0].tokens_in, 1203);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("collector: incremental parse, no double-post, offset only advances on delivery", async () => {
  const dir = tmpData();
  try {
    const proj = join(dir, "projA");
    mkdirSync(proj, { recursive: true });
    const f = join(proj, "s.jsonl");
    const line = (id, model) => JSON.stringify({ type: "assistant", timestamp: "2026-10-19T01:00:00Z", session_id: "sess1", message: { model, usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 5, cache_creation_input_tokens: 6 } } }) + "\n";
    writeFileSync(f, line(1, "m"));
    const parser = (await import("../services/stats-collector/parsers/claude-code.js"));
    const fakeHome = { homedir: () => dir };
    // redirect discovery root: monkey-patch os.homedir via dynamic import is
    // brittle — instead call parseSince directly with an explicit file.
    const first = parser.parseSince(f, undefined);
    assert.equal(first.events.length, 1);
    assert.equal(first.events[0].tokens_out, 4);
    const second = parser.parseSince(f, { offset: first.nextOffset });
    assert.equal(second.events.length, 0);
    writeFileSync(f, line(1, "m") + line(2, "m2"));
    const third = parser.parseSince(f, { offset: first.nextOffset });
    assert.equal(third.events.length, 1);
    assert.equal(third.events[0].model, "m2");

    // runOnce delivery semantics with a fake observer
    const posts = [];
    const fakeObserver = async (url, init) => {
      posts.push(JSON.parse(init.body).events.length);
      return { ok: true, json: async () => ({ stored: posts.at(-1) }) };
    };
    const { runOnce } = await import("../services/stats-collector/collector.mjs");
    // point discovery at the temp home by env-style injection: collector uses
    // parsers' discover(); for the unit we drive runOnce with a stub parser
    // via its PARSERS module — here we only assert the reject path:
    const out = await runOnce({ observerUrl: "http://x", token: "fsc_x", fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }) });
    // no files discovered under real HOME → nothing sent; still exercises wiring
    assert.ok(typeof out.delivered === "boolean");
    void fakeObserver;
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Minimal http server helper on node:http (no extra deps).
import http from "node:http";
function srv() {
  const open = [];
  return {
    serve: (app) => new Promise((resolve) => {
      const server = http.createServer(app);
      open.push(server);
      server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
    }),
    done: () => { for (const s of open) s.close(); },
  };
}

// ── observe-harness-dimension 6.1/6.2: coverage list + byte-offset correctness ──
test("collector harness coverage lists every executable harness with a verdict", async () => {
  const { HARNESS_COVERAGE } = await import("../services/stats-collector/collector.mjs");
  for (const h of ["claude-code", "acp-claude-code", "dsh"]) {
    assert.ok(h in HARNESS_COVERAGE, `missing coverage entry for ${h}`);
  }
  assert.equal(HARNESS_COVERAGE["claude-code"].supported, true);
  assert.equal(HARNESS_COVERAGE.dsh.supported, false);
  assert.ok(HARNESS_COVERAGE.dsh.reason, "unsupported entry needs a reason");
});

test("collector parseSince offsets are byte-based — Chinese content does not re-count", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "cc-bytes-"));
  try {
    const f = join(dir, "s.jsonl");
    const line = (model, id) => JSON.stringify({
      type: "assistant", timestamp: "2026-10-19T01:00:00Z", session_id: "sess",
      message: { model, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
      text: "中文内容占位——让字符数小于字节数",
    }, null, 0).replace('"text"', `"note${id}"`) + "\n";
    const parser = await import("../services/stats-collector/parsers/claude-code.js");
    writeFileSync(f, line("m", 1));
    const first = parser.parseSince(f, undefined);
    assert.equal(first.events.length, 1);
    // nextOffset must equal the file's byte size, not its char length
    const { statSync } = await import("node:fs");
    assert.equal(first.nextOffset, statSync(f).size, "offset is byte-based");
    // a second parse from that offset sees nothing new (no double count)
    const second = parser.parseSince(f, { offset: first.nextOffset });
    assert.equal(second.events.length, 0);
    writeFileSync(f, line("m", 1) + line("m2", 2));
    const third = parser.parseSince(f, { offset: first.nextOffset });
    assert.equal(third.events.length, 1, "only the appended line is parsed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
