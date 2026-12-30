// ── stats store (add-stats-plane-v1) ─────────────────────────────────────────
//
// The stats plane's own persistence: a SISTER database beside fleet-events.db
// (same data root, same isolation rule). The observation store keeps its 14d
// retention untouched; this store keeps turn-level usage detail for 13 months
// (rolling) and daily rollups forever. Every number carries (source, basis) —
// the API layer refuses to emit merged figures across calibers.

import Database from "better-sqlite3";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PgSyncDatabase } from "../../lib/pg-sync.js";
import { resolveStoreBackend } from "../../lib/pg-env.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATS_DDL = readFileSync(path.join(HERE, "..", "..", "scripts", "sql", "fleet-stats.sql"), "utf8");

export const DETAIL_RETENTION_MONTHS = 13;

// agent slugs are "packs-<packId>-<agentName>" with base62 pack ids (no "-"
// inside packId); degrade to agent-as-pack when the shape doesn't match.
export function packOfAgent(agent) {
  if (typeof agent !== "string") return "";
  if (!agent.startsWith("packs-")) return "";
  const rest = agent.slice("packs-".length);
  const i = rest.indexOf("-");
  return i > 0 ? rest.slice(0, i) : rest;
}

function openSqliteStatsDb(file) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_rows (
      id TEXT PRIMARY KEY,
      ts INTEGER NOT NULL,
      agent TEXT NOT NULL,
      pack TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      session TEXT,
      harness TEXT,
      source TEXT NOT NULL,
      basis TEXT NOT NULL,
      turn_kind TEXT,
      outcome TEXT,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      cache_read INTEGER NOT NULL DEFAULT 0,
      cache_write INTEGER NOT NULL DEFAULT 0,
      -- record-model-on-turn-records: a turn whose model is known but whose
      -- token count was never reported (ACP usage gap) still lands as a row
      -- so per-model accounting can attribute it. tokens_known=0 means the
      -- 0 counts are "unknown", never a real zero-consumption turn.
      tokens_known INTEGER NOT NULL DEFAULT 1,
      duration_ms INTEGER,
      -- Capacity reader fields (fleet-capacity-readers D1/D2): all nullable.
      -- NULL is "not measured"; a 0 would claim a real instant and is refused.
      lease_id TEXT,
      attempt INTEGER,
      credential_lane TEXT,
      queue_ms INTEGER,
      spawn_ms INTEGER,
      first_token_ms INTEGER,
      tools_ms INTEGER,
      settle_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_rows(ts);
    CREATE INDEX IF NOT EXISTS idx_usage_agent_ts ON usage_rows(agent, ts);

    CREATE TABLE IF NOT EXISTS rollup_day (
      day TEXT NOT NULL,
      agent TEXT NOT NULL,
      pack TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL,
      basis TEXT NOT NULL,
      harness TEXT NOT NULL DEFAULT 'unknown',
      turns INTEGER NOT NULL DEFAULT 0,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      -- how many of the turns carried no token report (tokens_known=0 in detail)
      tokens_unknown_turns INTEGER NOT NULL DEFAULT 0,
      cache_read INTEGER NOT NULL DEFAULT 0,
      cache_write INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, agent, pack, model, source, basis, harness)
    );

    CREATE TABLE IF NOT EXISTS sub2api_day (
      day TEXT NOT NULL,
      bucket TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'usage',
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      requests INTEGER NOT NULL DEFAULT 0,
      cost TEXT,
      currency TEXT NOT NULL DEFAULT '',
      cost_gap INTEGER NOT NULL DEFAULT 0,
      currency_unknown INTEGER NOT NULL DEFAULT 0,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (day, bucket, kind, currency)
    );

    CREATE TABLE IF NOT EXISTS collector_tokens (
      token_hash TEXT PRIMARY KEY,
      label TEXT,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER
    );

    -- Collector liveness (collector-delivery-failure-visibility): refreshed on
    -- every beat (even empty), keyed by token fingerprint prefix — never the
    -- plaintext token. Distinguishes "collector running, nothing new" from
    -- "collector missing".
    CREATE TABLE IF NOT EXISTS collector_seen (
      fingerprint TEXT PRIMARY KEY,
      last_seen_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);

  // classify-turn-failure-causes: each failed turn carries its classified
  // cause (authoritative ERROR_KINDS mapped). NULL = no failure or old row.
  if (!db.prepare(`PRAGMA table_info(usage_rows)`).all().some((c) => c.name === "error_kind")) {
    db.exec(`ALTER TABLE usage_rows ADD COLUMN error_kind TEXT`);
  }

  // record-model-on-turn-records: existing rows all had finite tokens
  // (the old ingest gate required it), so the honest default is "known".
  if (!db.prepare(`PRAGMA table_info(usage_rows)`).all().some((c) => c.name === "tokens_known")) {
    db.exec(`ALTER TABLE usage_rows ADD COLUMN tokens_known INTEGER NOT NULL DEFAULT 1`);
  }

  // fleet-capacity-readers D2: in-place, idempotent nullable columns for old
  // databases. Existing rows stay NULL (never backfilled with zeros); new
  // events write the measured values. No existing column is rewritten.
  const CAPACITY_COLUMNS = [
    ["lease_id", "TEXT"],
    ["attempt", "INTEGER"],
    ["credential_lane", "TEXT"],
    ["queue_ms", "INTEGER"],
    ["spawn_ms", "INTEGER"],
    ["first_token_ms", "INTEGER"],
    ["tools_ms", "INTEGER"],
    ["settle_ms", "INTEGER"],
  ];
  {
    const present = new Set(db.prepare(`PRAGMA table_info(usage_rows)`).all().map((c) => c.name));
    for (const [name, type] of CAPACITY_COLUMNS) {
      if (!present.has(name)) db.exec(`ALTER TABLE usage_rows ADD COLUMN ${name} ${type}`);
    }
  }

  // Currency entered the key (fix-fleet-observer-cost-currency): rebuild a
  // pre-change table whose PK ignored it. Idempotent — a table already carrying
  // the 4-column PK is left alone. Old NULL currencies become the unknown slot.
  const s2sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='sub2api_day'").get()?.sql ?? "";
  if (!s2sql.replace(/\s+/g, "").includes("PRIMARYKEY(day,bucket,kind,currency)")) {
    db.exec(`
      ALTER TABLE sub2api_day RENAME TO sub2api_day_legacy;
      CREATE TABLE sub2api_day (
        day TEXT NOT NULL,
        bucket TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'usage',
        tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL DEFAULT 0,
        cost TEXT,
        currency TEXT NOT NULL DEFAULT '',
        cost_gap INTEGER NOT NULL DEFAULT 0,
        currency_unknown INTEGER NOT NULL DEFAULT 0,
        fetched_at INTEGER NOT NULL,
        PRIMARY KEY (day, bucket, kind, currency)
      );
      INSERT INTO sub2api_day (day, bucket, kind, tokens_in, tokens_out, requests, cost, currency, cost_gap, currency_unknown, fetched_at)
        SELECT day, bucket, kind, tokens_in, tokens_out, requests, cost, COALESCE(currency, ''), 0, 0, fetched_at FROM sub2api_day_legacy;
      DROP TABLE sub2api_day_legacy;
    `);
  }

  // observe-harness-dimension: rollup_day gains a harness dimension (PK + GROUP
  // BY). Old rows genuinely do not know their harness, so they land in the
  // 'unknown' bucket — never backfilled into a specific harness. Idempotent.
  const rdSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='rollup_day'").get()?.sql ?? "";
  if (!rdSql.replace(/\s+/g, "").includes("harness")) {
    db.exec(`
      ALTER TABLE rollup_day RENAME TO rollup_day_legacy;
      CREATE TABLE rollup_day (
        day TEXT NOT NULL,
        agent TEXT NOT NULL,
        pack TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL,
        basis TEXT NOT NULL,
        harness TEXT NOT NULL DEFAULT 'unknown',
        turns INTEGER NOT NULL DEFAULT 0,
        tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0,
        cache_read INTEGER NOT NULL DEFAULT 0,
        cache_write INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, agent, pack, model, source, basis, harness)
      );
      INSERT INTO rollup_day (day, agent, pack, model, source, basis, harness, turns, tokens_in, tokens_out, cache_read, cache_write)
        SELECT day, agent, pack, model, source, basis, 'unknown', turns, tokens_in, tokens_out, cache_read, cache_write FROM rollup_day_legacy;
      DROP TABLE rollup_day_legacy;
    `);
  }

  // Pre-existing rollups only ever carried finite-token turns; 0 is the
  // honest "no unknown turns in this bucket" default. Idempotent.
  if (!db.prepare(`PRAGMA table_info(rollup_day)`).all().some((c) => c.name === "tokens_unknown_turns")) {
    db.exec(`ALTER TABLE rollup_day ADD COLUMN tokens_unknown_turns INTEGER NOT NULL DEFAULT 0`);
  }
  return db;
}

function buildStatsStore(db, { backend = "sqlite" } = {}) {
  const dayOf = (tsMs) => new Date(tsMs).toISOString().slice(0, 10);

  // D1: a wrong type or a missing field becomes NULL. An explicit 0 is a
  // measured zero and stays 0 — only the never-measured case is null.
  const strOrNull = (v) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
  const intOrNull = (v) => {
    if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n) : null;
  };
  const attemptOrNull = (v) => {
    if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
    const n = Number(v);
    return Number.isInteger(n) ? n : null;
  };

  function recordUsage(rows) {
    const ins = db.prepare(`INSERT OR IGNORE INTO usage_rows
      (id, ts, agent, pack, model, session, harness, source, basis, turn_kind, outcome, tokens_in, tokens_out, cache_read, cache_write, tokens_known, duration_ms, error_kind,
       lease_id, attempt, credential_lane, queue_ms, spawn_ms, first_token_ms, tools_ms, settle_ms)
      VALUES (@id, @ts, @agent, @pack, @model, @session, @harness, @source, @basis, @turn_kind, @outcome, @tokens_in, @tokens_out, @cache_read, @cache_write, @tokens_known, @duration_ms, @error_kind,
       @lease_id, @attempt, @credential_lane, @queue_ms, @spawn_ms, @first_token_ms, @tools_ms, @settle_ms)`);
    const tx = db.transaction((list) => {
      for (const r of list) {
        ins.run({
          id: r.id,
          ts: Number(r.ts),
          agent: String(r.agent ?? ""),
          pack: String(r.pack ?? packOfAgent(r.agent)),
          model: String(r.model ?? ""),
          session: r.session ?? null,
          harness: r.harness ?? null,
          source: String(r.source),
          basis: String(r.basis),
          turn_kind: r.turn_kind ?? null,
          outcome: r.outcome ?? null,
          tokens_in: Number(r.tokens_in) || 0,
          tokens_out: Number(r.tokens_out) || 0,
          cache_read: Number(r.cache_read) || 0,
          cache_write: Number(r.cache_write) || 0,
          // Only an explicit 0/false means "unknown"; everything else (old
          // callers, collector rows, finite-token turns) is a known count.
          tokens_known: r.tokens_known === 0 || r.tokens_known === false ? 0 : 1,
          duration_ms: Number.isFinite(Number(r.duration_ms)) ? Number(r.duration_ms) : null,
          error_kind: r.error_kind ?? null,
          lease_id: strOrNull(r.lease_id),
          attempt: attemptOrNull(r.attempt),
          credential_lane: strOrNull(r.credential_lane),
          queue_ms: intOrNull(r.queue_ms),
          spawn_ms: intOrNull(r.spawn_ms),
          first_token_ms: intOrNull(r.first_token_ms),
          tools_ms: intOrNull(r.tools_ms),
          settle_ms: intOrNull(r.settle_ms),
        });
      }
    });
    tx(rows);
    return rows.length;
  }

  // Idempotent per-day recompute from detail (details are the truth; rollups
  // are derived and rebuildable — same discipline as the memory plane's OKF).
  function rollupDay(day) {
    const s = Date.parse(day + "T00:00:00Z");
    const e = s + 86_400_000;
    const grouped = db.prepare(`SELECT agent, pack, model, source, basis, harness,
        COUNT(*) AS turns, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out,
        SUM(CASE WHEN tokens_known = 0 THEN 1 ELSE 0 END) AS tokens_unknown_turns,
        SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write
      FROM usage_rows WHERE ts >= ? AND ts < ? GROUP BY agent, pack, model, source, basis, harness`).all(s, e);
    const tx = db.transaction(() => {
      db.prepare("DELETE FROM rollup_day WHERE day = ?").run(day);
      const ins = db.prepare(`INSERT INTO rollup_day
        (day, agent, pack, model, source, basis, harness, turns, tokens_in, tokens_out, tokens_unknown_turns, cache_read, cache_write)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const g of grouped) {
        ins.run(day, g.agent, g.pack, g.model, g.source, g.basis, g.harness ?? "unknown", g.turns,
          g.tokens_in ?? 0, g.tokens_out ?? 0, g.tokens_unknown_turns ?? 0, g.cache_read ?? 0, g.cache_write ?? 0);
      }
    });
    tx();
    return grouped.length;
  }

  function pruneDetail(nowMs = Date.now()) {
    const cutoff = nowMs - DETAIL_RETENTION_MONTHS * 30 * 86_400_000;
    const res = db.prepare("DELETE FROM usage_rows WHERE ts < ?").run(cutoff);
    return res.changes;
  }

  function recordSub2apiDay(rows, fetchedAt) {
    const tx = db.transaction(() => {
      const ins = db.prepare(`INSERT INTO sub2api_day (day, bucket, kind, tokens_in, tokens_out, requests, cost, currency, cost_gap, currency_unknown, fetched_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(day, bucket, kind, currency) DO UPDATE SET tokens_in=excluded.tokens_in,
          tokens_out=excluded.tokens_out, requests=excluded.requests, cost=excluded.cost,
          cost_gap=excluded.cost_gap, currency_unknown=excluded.currency_unknown, fetched_at=excluded.fetched_at`);
      for (const r of rows) {
        ins.run(String(r.day), String(r.bucket ?? ""), String(r.kind ?? "usage"),
          Number(r.tokens_in) || 0, Number(r.tokens_out) || 0, Number(r.requests) || 0,
          r.cost != null ? String(r.cost) : null, String(r.currency ?? ""),
          r.cost_gap ? 1 : 0, r.currency_unknown ? 1 : 0, fetchedAt);
      }
      setMeta("sub2api_last_success", String(fetchedAt));
    });
    tx();
  }

  function setMeta(key, value) {
    db.prepare("INSERT INTO meta (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  }
  const getMeta = (key) => {
    const r = db.prepare("SELECT value FROM meta WHERE key=?").get(key);
    return r ? r.value : null;
  };

  // Query faces: every figure grouped by (source, basis); no merged totals.
  // by='agent' → rows keyed agent (+pack, per-pack granularity); by='model' → keyed model.
  function grouped(sinceMs, by /* 'agent' | 'model' */) {
    if (by === "model") {
      const rows = db.prepare(`SELECT model, source, basis,
          COUNT(*) AS turns, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out,
          SUM(CASE WHEN tokens_known = 0 THEN 1 ELSE 0 END) AS tokens_unknown,
          SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write
        FROM usage_rows WHERE ts >= ? GROUP BY model, source, basis ORDER BY turns DESC`).all(sinceMs);
      return rows.map(norm);
    }
    const rows = db.prepare(`SELECT agent, pack, source, basis,
        COUNT(*) AS turns, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out,
        SUM(CASE WHEN tokens_known = 0 THEN 1 ELSE 0 END) AS tokens_unknown,
        SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write
      FROM usage_rows WHERE ts >= ? GROUP BY agent, pack, source, basis ORDER BY turns DESC`).all(sinceMs);
    return rows.map(norm);
  }
  const norm = (r) => ({ ...r, tokens_in: r.tokens_in ?? 0, tokens_out: r.tokens_out ?? 0, tokens_unknown: r.tokens_unknown ?? 0, cache_read: r.cache_read ?? 0, cache_write: r.cache_write ?? 0 });

  function daily(sinceMs) {
    // SQLite has no Date.parse — filter in JS (rollup_day is small)
    return db.prepare(`SELECT day, source, basis, SUM(turns) AS turns,
        SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out,
        SUM(tokens_unknown_turns) AS tokens_unknown_turns
      FROM rollup_day GROUP BY day, source, basis ORDER BY day`).all()
      .filter((r) => Date.parse(r.day + "T00:00:00Z") >= sinceMs)
      .map((r) => ({ ...r, turns: r.turns ?? 0, tokens_in: r.tokens_in ?? 0, tokens_out: r.tokens_out ?? 0, tokens_unknown_turns: r.tokens_unknown_turns ?? 0 }));
  }

  // observe-harness-dimension: one row per harness — turns / tokens / success
  // rate over the window. 'unknown' is the honest bucket for pre-harness rows.
  function byHarness(sinceMs) {
    return db.prepare(`SELECT harness,
        COUNT(*) AS turns,
        SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out,
        SUM(CASE WHEN tokens_known = 0 THEN 1 ELSE 0 END) AS tokens_unknown,
        SUM(CASE WHEN outcome = 'ok' THEN 1 ELSE 0 END) AS ok_turns,
        SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END) AS error_turns
      FROM usage_rows WHERE ts >= ?
      GROUP BY harness ORDER BY turns DESC`).all(sinceMs)
      .map((r) => ({ ...r, tokens_in: r.tokens_in ?? 0, tokens_out: r.tokens_out ?? 0, tokens_unknown: r.tokens_unknown ?? 0, ok_turns: r.ok_turns ?? 0, error_turns: r.error_turns ?? 0 }));
  }

  // classify-turn-failure-causes: each agent's most-recent failed turn's
  // classified cause (already mapped to the authoritative ERROR_KINDS by the
  // caller), as a Map for deriveFleetHealth's causeByAgent. Agents with no
  // failure in the window are absent (the map has no entry ⇒ cause null).
  function recentErrorKindByAgent(sinceMs) {
    const out = new Map();
    const rows = db.prepare(`SELECT agent, error_kind, MAX(ts) AS ts FROM usage_rows
      WHERE ts >= ? AND outcome = 'error' AND error_kind IS NOT NULL
      GROUP BY agent, error_kind`).all(sinceMs);
    for (const r of rows) out.set(String(r.agent), String(r.error_kind));
    return out;
  }

  // Lease coverage (fleet-capacity-readers D4): the share of turns that
  // carried a lease_id. Zero measured leases is indistinguishable from "the
  // lease lane is not wired yet" — both answer null, never 0.
  function leaseCoverage(sinceMs) {
    const r = db.prepare(`SELECT COUNT(*) AS total,
        SUM(CASE WHEN lease_id IS NOT NULL AND lease_id <> '' THEN 1 ELSE 0 END) AS leased
      FROM usage_rows WHERE ts >= ?`).get(Number(sinceMs) || 0);
    const total = Number(r?.total) || 0;
    const leased = Number(r?.leased) || 0;
    if (total === 0 || leased === 0) return null;
    return { total, leased, ratio: leased / total };
  }

  // wanxing-capacity-columns: latency segments and a reconstructed queue
  // depth over usage_rows (the fleet-capacity-readers nullable columns).
  // Every segment averages REPORTED values only: no reported turn → null
  // (unknown), never 0; an explicit 0 is a measurement and stays 0.
  // queue_depth is the peak number of overlapping queue waits rebuilt from
  // (ts, duration_ms, queue_ms): a turn with queue_ms > 0 queued from
  // `ts - duration_ms - queue_ms` until `ts - duration_ms` (ts when duration
  // is unknown). No row reported queue_ms → null.
  function capacitySegments(sinceMs) {
    const since = Number(sinceMs) || 0;
    const a = db.prepare(`SELECT COUNT(*) AS turns,
        COUNT(queue_ms) AS queue_reported, AVG(queue_ms) AS queue_avg,
        COUNT(spawn_ms) AS spawn_reported, AVG(spawn_ms) AS spawn_avg,
        COUNT(first_token_ms) AS first_token_reported, AVG(first_token_ms) AS first_token_avg,
        COUNT(tools_ms) AS tools_reported, AVG(tools_ms) AS tools_avg,
        COUNT(settle_ms) AS settle_reported, AVG(settle_ms) AS settle_avg,
        SUM(CASE WHEN queue_ms > 0 THEN 1 ELSE 0 END) AS queued_turns
      FROM usage_rows WHERE ts >= ?`).get(since) ?? {};
    const segment = (reported, avg) => (Number(reported) > 0 && avg != null ? Math.round(Number(avg)) : null);
    const latency_ms = {
      queue_ms: segment(a.queue_reported, a.queue_avg),
      spawn_ms: segment(a.spawn_reported, a.spawn_avg),
      first_token_ms: segment(a.first_token_reported, a.first_token_avg),
      tools_ms: segment(a.tools_reported, a.tools_avg),
      settle_ms: segment(a.settle_reported, a.settle_avg),
    };
    const reported = {
      queue_ms: Number(a.queue_reported) || 0,
      spawn_ms: Number(a.spawn_reported) || 0,
      first_token_ms: Number(a.first_token_reported) || 0,
      tools_ms: Number(a.tools_reported) || 0,
      settle_ms: Number(a.settle_reported) || 0,
    };
    const qRows = db.prepare(`SELECT ts, duration_ms, queue_ms FROM usage_rows WHERE ts >= ? AND queue_ms IS NOT NULL`).all(since);
    let queueDepth = null;
    if (qRows.length > 0) {
      const marks = [];
      for (const r of qRows) {
        const q = Number(r.queue_ms);
        if (!Number.isFinite(q) || q <= 0) continue;
        const ts = Number(r.ts);
        const dur = Number(r.duration_ms);
        const end = Number.isFinite(dur) && dur >= 0 ? ts - dur : ts;
        marks.push([end - q, 1], [end, -1]);
      }
      queueDepth = 0;
      // Ends (-1) sort before starts (+1) at the same instant: half-open
      // intervals that merely touch must not count as overlapping.
      marks.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
      let cur = 0;
      for (const [, delta] of marks) {
        cur += delta;
        if (cur > queueDepth) queueDepth = cur;
      }
    }
    return { turns: Number(a.turns) || 0, latency_ms, reported, queued_turns: Number(a.queued_turns) || 0, queue_depth: queueDepth };
  }

  function sub2apiDaily(sinceMs) {    return db.prepare("SELECT day, bucket, kind, tokens_in, tokens_out, requests, cost, currency, cost_gap, currency_unknown, fetched_at FROM sub2api_day ORDER BY day")
      .all()
      .filter((r) => Date.parse(r.day + "T00:00:00Z") >= sinceMs)
      .map((r) => ({
        ...r,
        currency: r.currency || null, // '' is the DB's "unknown" slot
        cost_gap: r.cost_gap === 1,
        currency_unknown: r.currency_unknown === 1,
      }));
  }

  function overview(sinceMs) {
    const by = {};
    for (const r of grouped(sinceMs, "agent")) {
      const k = `${r.source}:${r.basis}`;
      by[k] ??= { source: r.source, basis: r.basis, turns: 0, tokens_in: 0, tokens_out: 0, tokens_unknown: 0, agents: new Set() };
      by[k].turns += r.turns;
      by[k].tokens_in += r.tokens_in;
      by[k].tokens_out += r.tokens_out;
      by[k].tokens_unknown += r.tokens_unknown;
      by[k].agents.add(r.agent);
    }
    const fleet = Object.values(by).map((v) => ({ source: v.source, basis: v.basis, turns: v.turns, tokens_in: v.tokens_in, tokens_out: v.tokens_out, tokens_unknown: v.tokens_unknown, agents: v.agents.size }));
    let sub2api = null;
    const s2rows = sub2apiDaily(sinceMs);
    if (s2rows.length) {
      sub2api = { source: "sub2api", basis: "billed", rows: s2rows.length,
        tokens_in: s2rows.reduce((a, r) => a + r.tokens_in, 0),
        tokens_out: s2rows.reduce((a, r) => a + r.tokens_out, 0),
        requests: s2rows.reduce((a, r) => a + r.requests, 0) };
    }
    return { fleet, sub2api, sub2api_stale_since: Number(getMeta("sub2api_last_success")) || null };
  }

  // Collector tokens (fsc_ family, hashed at rest).
  function provisionCollectorToken(token, label) {
    const hash = createHash("sha256").update(String(token)).digest("hex");
    db.prepare("INSERT INTO collector_tokens (token_hash, label, created_at) VALUES (?,?,?)")
      .run(hash, label ?? null, Date.now());
  }
  function verifyCollectorToken(token) {
    if (typeof token !== "string" || !token.startsWith("fsc_")) return false;
    const hash = createHash("sha256").update(token).digest("hex");
    const r = db.prepare("SELECT revoked_at FROM collector_tokens WHERE token_hash=?").get(hash);
    return Boolean(r && !r.revoked_at);
  }
  function mintCollectorToken(label) {
    const token = "fsc_" + randomBytes(24).toString("hex");
    provisionCollectorToken(token, label);
    return token;
  }

  // Collector liveness (collector-delivery-failure-visibility): refresh or
  // insert the last-seen moment per token-fingerprint prefix, and read back.
  function recordCollectorSeen(fingerprint, at) {
    db.prepare(`INSERT INTO collector_seen (fingerprint, last_seen_at) VALUES (?, ?)
      ON CONFLICT(fingerprint) DO UPDATE SET last_seen_at = excluded.last_seen_at`)
      .run(String(fingerprint), Number(at) || Date.now());
  }
  function collectorLastSeen({ sinceMs = 0 } = {}) {
    return db.prepare(`SELECT fingerprint, last_seen_at FROM collector_seen WHERE last_seen_at >= ? ORDER BY last_seen_at DESC`)
      .all(Number(sinceMs) || 0);
  }

  return {
    db,
    backend,
    // Deploy-plane readiness probe (pkt-001): cheap reachability ping. The
    // PG schema/DDL runs on every successful open (openInner), so this only
    // answers whether the database behind this store is reachable right now.
    ping() {
      try {
        db.prepare("SELECT 1 AS ok").get();
        return { ok: true, backend };
      } catch (e) {
        return { ok: false, backend, error: String(e?.message ?? e) };
      }
    },
    recordUsage,
    rollupDay,
    pruneDetail,
    recordSub2apiDay,
    overview,
    grouped,
    daily,
    byHarness,
    recentErrorKindByAgent,
    leaseCoverage,
    capacitySegments,
    sub2apiDaily,
    provisionCollectorToken,
    verifyCollectorToken,
    mintCollectorToken,
    recordCollectorSeen,
    collectorLastSeen,
    close: () => db.close(),
    status: () => ({
      backend,
      state: "ok",
      degraded: false,
      reason: null,
      pending: 0,
      pending_breakdown: { usage: 0, sub2api: 0, collector_tokens: 0, collector_seen: 0 },
    }),
    isDegraded: () => false,
    flushPending: () => ({ flushed: 0, pending: 0, state: "ok", reason: null }),
  };
}

// ── PG availability + degraded pending-write queue ──────────────────────────
//
// 统计面在 PG 模式下必须能诚实面对"数据库不可用"：
//   1) 启动不崩：第一次连接/DDL 失败转入 degraded，而不是抛错让进程起不来；
//   2) 读面不撒谎：degraded 时所有读方法与写后派生操作抛
//      StatsStoreDegradedError（API 层返回 503 + degraded 原因），绝不返回
//      空数组/0 冒充"没有消耗"；
//   3) 写面不丢事件：recordUsage / recordSub2apiDay / collector token/seen
//      进入有界待写入队列（pending-write queue），status() 明确报告；
//   4) 恢复回放：flushPending() 重连成功后按序回放，幂等写入（usage 主键
//      忽略重复，sub2api upsert），失败保留剩余队列继续 degraded。

export class StatsStoreDegradedError extends Error {
  constructor(reason, { pending = 0, breakdown = null } = {}) {
    super(reason ? `stats backend degraded: ${reason}` : "stats backend degraded");
    this.name = "StatsStoreDegradedError";
    this.code = "STATS_STORE_DEGRADED";
    this.reason = reason ?? null;
    this.pending = pending;
    this.breakdown = breakdown;
  }
}

export const isStatsStoreDegradedError = (e) => e?.code === "STATS_STORE_DEGRADED";

/** Failures that mean the PG backend itself is unreachable/unusable. */
export function isStatsBackendUnavailableError(e) {
  if (isStatsStoreDegradedError(e)) return true;
  const msg = String(e?.message ?? e ?? "");
  return /pg-sync worker died|pg-sync timeout|pg-sync bad state|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|Connection terminated|connection to server|Client has encountered a connection error|not connected|terminating connection|server closed the connection|too many clients|password authentication failed/i
    .test(msg);
}

const isUniqueViolation = (e) => /duplicate key value violates unique constraint|UNIQUE constraint failed/i.test(String(e?.message ?? e ?? ""));

function createResilientPgStatsStore(url, openInner, { pendingFile = null } = {}) {
  let inner = null;
  let healthy = false;
  let reason = null;
  let lastFailureAt = null;
  let lastFlushAt = null;
  let flushFailures = 0;
  let overflow = 0;
  let spoolError = null;
  const MAX_PENDING_ROWS = 200_000;
  const pending = { usage: [], usageIds: new Set(), sub2api: [], tokens: [], seen: [] };

  // The pending-write queue is kept in memory and, when a data root file is
  // available, mirrored to `<stats.db>.pending.json` so a rolling restart
  // during a PG outage does not lose queued stats writes. Best-effort: a
  // read-only data root never blocks ingest — spool_error is reported instead.
  function persistPending() {
    if (!pendingFile) return;
    try {
      if (pendingCount() === 0) {
        rmSync(pendingFile, { force: true });
      } else {
        mkdirSync(dirname(pendingFile), { recursive: true });
        const payload = JSON.stringify({
          schema: "wanxing-stats-pending/1",
          saved_at: Date.now(),
          usage: pending.usage,
          sub2api: pending.sub2api,
          tokens: pending.tokens,
          seen: pending.seen,
        });
        const tmp = `${pendingFile}.${process.pid}.tmp`;
        writeFileSync(tmp, payload);
        renameSync(tmp, pendingFile);
      }
      spoolError = null;
    } catch (e) {
      spoolError = String(e?.message ?? e);
    }
  }

  function loadPending() {
    if (!pendingFile || !existsSync(pendingFile)) return;
    try {
      const data = JSON.parse(readFileSync(pendingFile, "utf8"));
      if (Array.isArray(data?.usage)) {
        for (const r of data.usage) {
          if (pending.usage.length >= MAX_PENDING_ROWS) { overflow += 1; continue; }
          pending.usage.push(r);
          if (r?.id != null) pending.usageIds.add(String(r.id));
        }
      }
      if (Array.isArray(data?.sub2api)) pending.sub2api.push(...data.sub2api);
      if (Array.isArray(data?.tokens)) pending.tokens.push(...data.tokens);
      if (Array.isArray(data?.seen)) pending.seen.push(...data.seen);
    } catch (e) {
      spoolError = `unreadable pending spool: ${String(e?.message ?? e)}`;
    }
  }

  const breakdown = () => ({
    usage: pending.usage.length,
    sub2api: pending.sub2api.length,
    collector_tokens: pending.tokens.length,
    collector_seen: pending.seen.length,
  });
  const pendingCount = () => pending.usage.length + pending.sub2api.length + pending.tokens.length + pending.seen.length;

  const status = () => ({
    backend: "pg",
    state: healthy ? "ok" : "degraded",
    degraded: !healthy,
    reason: healthy ? null : reason,
    pending: pendingCount(),
    pending_breakdown: breakdown(),
    overflow,
    pending_spool: pendingFile ? pendingFile : null,
    spool_error: spoolError,
    last_failure_at: lastFailureAt,
    last_flush_at: lastFlushAt,
    flush_failures: flushFailures,
  });

  const degradedError = () => new StatsStoreDegradedError(reason ?? "stats backend unavailable", {
    pending: pendingCount(),
    breakdown: breakdown(),
  });

  function degrade(e) {
    reason = String(e?.message ?? e ?? "unknown error");
    lastFailureAt = Date.now();
    healthy = false;
    if (inner) { try { inner.close?.(); } catch { /* already gone */ } inner = null; }
    return degradedError();
  }

  function openNow() {
    try {
      const next = openInner();
      if (!next || typeof next.recordUsage !== "function") throw new Error("stats backend opener returned no store");
      inner = next;
      healthy = true;
      reason = null;
      lastFlushAt = Date.now();
      return true;
    } catch (e) {
      reason = String(e?.message ?? e ?? "unknown error");
      lastFailureAt = Date.now();
      healthy = false;
      inner = null;
      flushFailures += 1;
      return false;
    }
  }

  // First open attempt happens at construction time: an unreachable PG turns
  // the store into degraded mode instead of throwing out of createObserver().
  // A spool left by a previous degraded run is loaded first and, if PG is now
  // reachable, replayed immediately.
  loadPending();
  if (openNow() && pendingCount() > 0) flushPending();

  function queueUsage(rows) {
    for (const r of Array.isArray(rows) ? rows : []) {
      if (pending.usage.length >= MAX_PENDING_ROWS) { overflow += 1; continue; }
      const id = r?.id != null ? String(r.id) : null;
      if (id && pending.usageIds.has(id)) continue;
      pending.usage.push(r);
      if (id) pending.usageIds.add(id);
    }
  }

  function recordUsage(rows) {
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) return 0;
    if (healthy) {
      try { return inner.recordUsage(list); }
      catch (e) {
        if (!isStatsBackendUnavailableError(e)) throw e;
        degrade(e);
      }
    }
    queueUsage(list);
    persistPending();
    return 0; // nothing persisted yet — queued rows are reported via status().pending
  }

  function recordSub2apiDay(rows, fetchedAt) {
    if (healthy) {
      try { return inner.recordSub2apiDay(rows, fetchedAt); }
      catch (e) {
        if (!isStatsBackendUnavailableError(e)) throw e;
        degrade(e);
      }
    }
    pending.sub2api.push({ rows, fetchedAt });
    persistPending();
  }

  function provisionCollectorToken(token, label) {
    if (healthy) {
      try { return inner.provisionCollectorToken(token, label); }
      catch (e) {
        if (!isStatsBackendUnavailableError(e)) throw e;
        degrade(e);
      }
    }
    pending.tokens.push({ token, label });
    persistPending();
  }

  function recordCollectorSeen(fingerprint, at) {
    if (healthy) {
      try { return inner.recordCollectorSeen(fingerprint, at); }
      catch (e) {
        if (!isStatsBackendUnavailableError(e)) throw e;
        degrade(e);
      }
    }
    pending.seen.push({ fingerprint, at });
    persistPending();
  }

  function mintCollectorToken(label) {
    if (healthy) {
      try { return inner.mintCollectorToken(label); }
      catch (e) {
        if (!isStatsBackendUnavailableError(e)) throw e;
        degrade(e);
      }
    }
    const token = "fsc_" + randomBytes(24).toString("hex");
    pending.tokens.push({ token, label: label ?? null });
    persistPending();
    return token;
  }

  function read(name, args) {
    if (!healthy) throw degradedError();
    try { return inner[name](...args); }
    catch (e) {
      if (isStatsBackendUnavailableError(e)) throw degrade(e);
      throw e;
    }
  }

  function writeDerived(name, args) {
    if (!healthy) throw degradedError();
    try { return inner[name](...args); }
    catch (e) {
      if (isStatsBackendUnavailableError(e)) throw degrade(e);
      throw e;
    }
  }

  function flushPending() {
    if (!healthy && !openNow()) {
      return { flushed: 0, pending: pendingCount(), state: "degraded", reason };
    }
    let flushed = 0;
    try {
      while (pending.tokens.length) {
        const t = pending.tokens[0];
        try { inner.provisionCollectorToken(t.token, t.label); }
        catch (e) { if (!isUniqueViolation(e)) throw e; }
        pending.tokens.shift();
        flushed += 1;
      }
      while (pending.seen.length) {
        const seen = pending.seen[0];
        inner.recordCollectorSeen(seen.fingerprint, seen.at);
        pending.seen.shift();
        flushed += 1;
      }
      while (pending.sub2api.length) {
        const batch = pending.sub2api[0];
        inner.recordSub2apiDay(batch.rows, batch.fetchedAt);
        pending.sub2api.shift();
        flushed += 1;
      }
      while (pending.usage.length) {
        const batch = pending.usage.slice(0, 500);
        inner.recordUsage(batch);
        for (const r of batch) {
          if (r?.id != null) pending.usageIds.delete(String(r.id));
        }
        pending.usage.splice(0, batch.length);
        flushed += batch.length;
      }
      lastFlushAt = Date.now();
      persistPending();
      return { flushed, pending: pendingCount(), state: healthy ? "ok" : "degraded", reason: healthy ? null : reason };
    } catch (e) {
      degrade(e);
      persistPending();
      return { flushed, pending: pendingCount(), state: "degraded", reason };
    }
  }

  return {
    get db() { return healthy && inner ? inner.db : null; },
    backend: "pg",
    recordUsage,
    recordSub2apiDay,
    provisionCollectorToken,
    recordCollectorSeen,
    mintCollectorToken,
    verifyCollectorToken: (token) => read("verifyCollectorToken", [token]),
    collectorLastSeen: (opts) => read("collectorLastSeen", [opts]),
    overview: (sinceMs) => read("overview", [sinceMs]),
    grouped: (sinceMs, by) => read("grouped", [sinceMs, by]),
    daily: (sinceMs) => read("daily", [sinceMs]),
    byHarness: (sinceMs) => read("byHarness", [sinceMs]),
    recentErrorKindByAgent: (sinceMs) => read("recentErrorKindByAgent", [sinceMs]),
    leaseCoverage: (sinceMs) => read("leaseCoverage", [sinceMs]),
    capacitySegments: (sinceMs) => read("capacitySegments", [sinceMs]),
    sub2apiDaily: (sinceMs) => read("sub2apiDaily", [sinceMs]),
    rollupDay: (day) => writeDerived("rollupDay", [day]),
    pruneDetail: (nowMs) => writeDerived("pruneDetail", [nowMs]),
    close() {
      if (inner) { try { inner.close?.(); } catch { /* already gone */ } }
      inner = null;
      healthy = false;
    },
    // Deploy-plane readiness probe (pkt-001): honest reachability of the PG
    // backend. While degraded it reports the recorded reason (never a fake ok
    // from a local fallback); while healthy it probes the actual inner store
    // (SELECT 1) so a PostgreSQL outage AFTER boot flips /readyz to 503 instead
    // of trusting the last successful open. Recovery to ok stays with
    // flushPending() / maintenancePass(), which reopens PG and replays the
    // pending queue.
    ping() {
      if (!healthy || !inner) return { ok: false, backend: "postgres", error: reason ?? "stats backend unavailable" };
      try {
        const r = typeof inner.ping === "function" ? inner.ping() : { ok: true };
        if (r?.ok === false) {
          degrade(new Error(String(r?.error || r?.reason || "stats backend unavailable")));
          return { ok: false, backend: "postgres", error: reason };
        }
        return { ok: true, backend: "postgres" };
      } catch (e) {
        if (isStatsBackendUnavailableError(e)) {
          degrade(e);
          return { ok: false, backend: "postgres", error: reason };
        }
        return { ok: false, backend: "postgres", error: String(e?.message ?? e) };
      }
    },
    status,
    isDegraded: () => !healthy,
    flushPending,
  };
}

export function createStatsStore({ file, pgUri, openPg } = {}) {
  const backend = resolveStoreBackend({ file, pgUri });
  if (backend.kind !== "pg") {
    return buildStatsStore(openSqliteStatsDb(file), { backend: "sqlite" });
  }
  const openInner = () => {
    if (typeof openPg === "function") {
      const custom = openPg(backend.url);
      if (!custom || typeof custom.recordUsage !== "function") {
        throw new Error("openPg test seam returned no stats store");
      }
      return custom;
    }
    // PG 终态结构由 scripts/sql/fleet-stats.sql 幂等落地；SQLite 分支保留
    // 原来的 CREATE IF NOT EXISTS、幂等 ALTER 与 sqlite_master 重建迁移。
    const db = new PgSyncDatabase(backend.url);
    db.exec(STATS_DDL);
    return buildStatsStore(db, { backend: "pg" });
  };
  return createResilientPgStatsStore(backend.url, openInner, {
    pendingFile: file ? `${file}.pending.json` : null,
  });
}
