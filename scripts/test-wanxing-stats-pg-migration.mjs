#!/usr/bin/env node
// ── SQLite → PostgreSQL migration + restart-stable reads (us-wxd-stats-to-pg A1) ──
//
// A1: Given 一份既有 SQLite 统计库；When 执行迁移并以 PG 模式启动；Then 历史小时
// 汇总可读且数值一致，重启后读数不回退。
//
// Runs only when an admin PG URI is provided (creates a disposable database and
// drops it afterwards, never touches the shared/prod databases):
//
//   WANXING_PG_TEST_ADMIN_URI=postgresql://user@127.0.0.1:5432/postgres \
//     node --test scripts/test-wanxing-stats-pg-migration.mjs
//
// Without the env var the test is skipped so CI (which has no PG) stays green.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import pg from "pg";

import { createObserver } from "../services/fleet-observer/observer.js";
import { createStatsStore } from "../services/fleet-observer/stats-store.js";
import { createEventStore } from "../services/fleet-observer/store.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const adminUri = process.env.WANXING_PG_TEST_ADMIN_URI || null;

const statsSnapshot = (s, since) => ({
  overview: s.overview(since),
  daily: s.daily(since),
  byAgent: s.grouped(since, "agent"),
  byModel: s.grouped(since, "model"),
  byHarness: s.byHarness(since),
  sub2api: s.sub2apiDaily(since),
  errorKinds: [...s.recentErrorKindByAgent(since)],
  leaseCoverage: s.leaseCoverage(since),
  collectorSeen: s.collectorLastSeen({ sinceMs: since }),
});

test("A1: SQLite stats/event history migrates to PG and reads stay identical across restart", { skip: !adminUri }, async () => {
  const dbName = `wanxing_pkt002_mig_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6)}`;
  const admin = new pg.Client({ connectionString: adminUri });
  await admin.connect();
  let statsPg = null;
  let eventsPg = null;
  const dir = mkdtempSync(path.join(tmpdir(), "pkt002-pg-mig-"));
  try {
    await admin.query(`CREATE DATABASE ${dbName}`);
    const testUri = (() => {
      const u = new URL(adminUri);
      u.pathname = `/${dbName}`;
      return u.toString();
    })();

    // ── Build an "existing" SQLite stats database with historical data ──────
    const SINCE = Date.parse("2026-12-01T00:00:00Z");
    const DAY1 = "2026-12-20";
    const DAY2 = "2026-12-21";
    const t = (iso) => Date.parse(iso);
    const sSqlite = createStatsStore({ file: path.join(dir, "stats.db") });
    sSqlite.recordUsage([
      { id: "mig-1", ts: t("2026-12-20T10:00:00Z"), agent: "packs-P1-alpha", pack: "packs-P1-alpha", model: "m1", session: "s1", harness: "acp-claude-code", source: "fleet", basis: "estimated", turn_kind: "unit", outcome: "ok", tokens_in: 100, tokens_out: 200, cache_read: 5, cache_write: 2, duration_ms: 1200 },
      { id: "mig-2", ts: t("2026-12-20T11:00:00Z"), agent: "packs-P1-alpha", pack: "packs-P1-alpha", model: "m1", session: "s1", harness: "acp-claude-code", source: "fleet", basis: "estimated", turn_kind: "unit", outcome: "error", error_kind: "timeout", tokens_in: 50, tokens_out: 75, duration_ms: 900 },
      { id: "mig-3", ts: t("2026-12-21T09:00:00Z"), agent: "local:claude-code", pack: "local", model: "m2", session: "s2", harness: "claude-code", source: "local", basis: "estimated", turn_kind: "unit", outcome: "ok", tokens_in: 10, tokens_out: 20, duration_ms: 300 },
    ]);
    assert.equal(sSqlite.rollupDay(DAY1), 1);
    assert.equal(sSqlite.rollupDay(DAY2), 1);
    sSqlite.recordSub2apiDay([{
      day: DAY1, bucket: "k1:m1", kind: "usage", tokens_in: 300, tokens_out: 400,
      requests: 3, cost: "1.20", currency: "USD", cost_gap: 0, currency_unknown: 0,
    }], t("2026-12-20T23:00:00Z"));
    const collectorToken = sSqlite.mintCollectorToken("mig-label");
    sSqlite.recordCollectorSeen("fp-mig", t("2026-12-20T22:00:00Z"));
    const expectStats = statsSnapshot(sSqlite, SINCE);
    assert.equal(sSqlite.verifyCollectorToken(collectorToken), true);
    assert.equal(expectStats.daily.length, 2);
    assert.ok(expectStats.overview.sub2api.rows === 1);
    sSqlite.close();

    // ── Build an "existing" SQLite event store with an hourly rollup ────────
    const HOUR = "2026-12-20T10:00";
    const hourStart = t("2026-12-20T10:00:00Z");
    const eSqlite = createEventStore({ file: path.join(dir, "fleet-events.db") });
    eSqlite.insertMany([
      { id: "mig-ev-1", source: "runner:r1", agent: "packs-P1-alpha", runner: "r1", kind: "turn_started", ts: hourStart + 1000, ingested_at: hourStart + 2000, payload: { wake_ms: 120 } },
      { id: "mig-ev-2", source: "runner:r1", agent: "packs-P1-alpha", runner: "r1", kind: "turn_ended", ts: hourStart + 5000, ingested_at: hourStart + 6000, payload: { tokens: 30, outcome: "ok", duration_ms: 800, model: "m1", harness: "acp-claude-code" } },
      { id: "mig-ev-3", source: "runner:r1", agent: "packs-P1-alpha", runner: "r1", kind: "turn_ended", ts: hourStart + 9000, ingested_at: hourStart + 10000, payload: { tokens: 40, outcome: "error", duration_ms: 900, model: "m1", harness: "acp-claude-code" } },
    ], hourStart + 11000);
    assert.ok(eSqlite.rollupHour(HOUR, hourStart, hourStart + 3_600_000) >= 1);
    const expectHourly = eSqlite.rollupRows([HOUR]);
    assert.equal(expectHourly.length, 1);
    const expectEvents = eSqlite.kindSince(["turn_ended"], 0);
    assert.equal(expectEvents.length, 2);
    eSqlite.close();

    // ── Offline migration: run the real import CLI into a fresh PG database ─
    const childEnv = {
      ...process.env,
      WANXING_PG_URI: testUri,
      WANXING_ALLOW_PG_IN_TESTS: "1",
      WANXING_BACKEND: "",
    };
    const importOut = execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts/import-wanxing-pg.mjs"), "--sqlite-dir", dir], {
      cwd: REPO_ROOT, env: childEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
    });
    assert.match(importOut, /stats\.usage_rows/);
    assert.match(importOut, /observer\.rollup_agent_hour/);
    const verifyOut = execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts/verify-wanxing-pg.mjs"), "--sqlite-dir", dir], {
      cwd: REPO_ROOT, env: childEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
    });
    assert.match(verifyOut, /全部行数一致/);

    // ── PG mode startup: every historical reading must equal SQLite ─────────
    statsPg = createStatsStore({ pgUri: testUri });
    assert.equal(statsPg.status().state, "ok");
    assert.deepEqual(statsSnapshot(statsPg, SINCE), expectStats);
    assert.equal(statsPg.verifyCollectorToken(collectorToken), true);
    statsPg.close();
    statsPg = null;

    eventsPg = createEventStore({ pgUri: testUri });
    assert.equal(eventsPg.status().state, "ok");
    assert.deepEqual(eventsPg.rollupRows([HOUR]), expectHourly);
    assert.deepEqual(eventsPg.kindSince(["turn_ended"], 0), expectEvents);
    eventsPg.close();
    eventsPg = null;

    // ── "Restart": re-open PG stores and confirm readings do not regress ────
    statsPg = createStatsStore({ pgUri: testUri });
    eventsPg = createEventStore({ pgUri: testUri });
    assert.equal(statsPg.status().state, "ok");
    assert.equal(eventsPg.status().state, "ok");
    assert.deepEqual(statsSnapshot(statsPg, SINCE), expectStats);
    assert.deepEqual(eventsPg.rollupRows([HOUR]), expectHourly);
    assert.deepEqual(eventsPg.kindSince(["turn_ended"], 0), expectEvents);
    statsPg.close(); statsPg = null;
    eventsPg.close(); eventsPg = null;

    // ── PG-mode service startup + restart through the real observer HTTP API ─
    // dataRoot must stay outside OS temp dirs: temporary paths intentionally
    // force the SQLite backend in resolveStoreBackend().
    mkdirSync(path.join(homedir(), ".cache"), { recursive: true });
    const obsDir = mkdtempSync(path.join(homedir(), ".cache", "pkt002-mig-obs-"));
    const prevUri = process.env.WANXING_PG_URI;
    const prevAllow = process.env.WANXING_ALLOW_PG_IN_TESTS;
    try {
      const bootObserver = async () => {
        process.env.WANXING_PG_URI = testUri;
        process.env.WANXING_ALLOW_PG_IN_TESTS = "1";
        let obs;
        try {
          obs = createObserver({ dataRoot: path.join(obsDir, "data"), ingestToken: "mig-token", now: () => Date.parse("2026-12-30T00:00:00Z") });
        } finally {
          if (prevUri === undefined) delete process.env.WANXING_PG_URI; else process.env.WANXING_PG_URI = prevUri;
          if (prevAllow === undefined) delete process.env.WANXING_ALLOW_PG_IN_TESTS; else process.env.WANXING_ALLOW_PG_IN_TESTS = prevAllow;
        }
        const srv = http.createServer(obs.app);
        await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
        return { obs, srv, base: `http://127.0.0.1:${srv.address().port}` };
      };
      const readDaily = async (base) => {
        const r = await fetch(`${base}/api/fleet/v1/stats/daily?days=60`, { headers: { authorization: "Bearer mig-token" } });
        assert.equal(r.status, 200);
        return r.json();
      };

      const first = await bootObserver();
      try {
        assert.equal(first.obs.statsStore.status().backend, "pg");
        assert.equal(first.obs.statsStore.status().state, "ok");
        assert.equal(first.obs.store.status().backend, "pg");
        const d1 = await readDaily(first.base);
        assert.deepEqual(d1.fleet, expectStats.daily, "PG-mode service daily readings equal the SQLite history");
        assert.deepEqual(d1.sub2api.rows, expectStats.sub2api, "billed sub2api history equal after migration");
      } finally {
        first.srv.close();
        first.obs.close();
      }

      // Restart the service in PG mode and re-read: history must not regress.
      const second = await bootObserver();
      try {
        const d2 = await readDaily(second.base);
        assert.deepEqual(d2.fleet, expectStats.daily, "readings unchanged after restart");
        assert.deepEqual(d2.sub2api.rows, expectStats.sub2api, "billed readings unchanged after restart");
      } finally {
        second.srv.close();
        second.obs.close();
      }
    } finally {
      rmSync(obsDir, { recursive: true, force: true });
    }
  } finally {
    try { statsPg?.close(); } catch { /* ignore */ }
    try { eventsPg?.close(); } catch { /* ignore */ }
    try {
      await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [dbName]);
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } catch { /* best-effort cleanup */ }
    await admin.end().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
