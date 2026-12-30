#!/usr/bin/env node
// ── capacity-report (fleet-capacity-readers D5) ─────────────────────────────
//
//   node scripts/capacity-report.mjs [--db data/fleet-events.db] [--window 2h]
//                                    [--sessions-per-process 4]
//                                    [--warn-processes 8] [--warn-cold-ratio 0.5]
//                                    [--out-dir data/capacity] [--json-only]
//                                    [--stats-db stats.db] [--input snap.json]
//                                    [--replay sample.json]
//
// Formula (the only place the fleet's process count is estimated):
//
//   processes ≈ ceil( QPS × average turn duration (s) / sessions per process )
//
// --replay replays a fixed sample of turn records (scripts/fixtures/
// capacity-replay-sample.json) and calibrates the estimate against the
// sample's measured concurrency: peak overlapping in-flight turns, rebuilt
// from [ts - duration_ms, ts). Deviation = |estimated - ceil(peak / sessions)|
// / ceil(peak / sessions); over 20% is a warning (exit 1).
//
// Exit codes:
//   0  computed, below thresholds
//   2  insufficient data (no turns / no average duration / bad sessions value)
//   1  computed, above at least one warning threshold (incl. calibration)
//
// Reads the hourly rollup by default (`rollup_agent_hour` +
// `rollup_harness_hour`). `--stats-db` reads the stats plane for a real
// window; `--input` consumes an offline snapshot with the same shape;
// `--replay` replays a fixed sample. A null input stays null (unknown); this
// script never replaces it with 0.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const HOUR = 3600_000;
const fail = (message) => { const e = new Error(message); e.code = "BAD_INPUT"; throw e; };
const SEGMENTS = ["queue_ms", "spawn_ms", "first_token_ms", "tools_ms", "settle_ms"];

function parseArgs(argv) {
  const args = { window: "2h", sessions: null, warnProcesses: null, warnColdRatio: null, jsonOnly: false, outDir: null, db: null, statsDb: null, input: null, replay: null, dataRoot: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { const v = argv[++i]; if (v == null) fail(`missing value for ${a}`); return v; };
    if (a === "--window") args.window = next();
    else if (a === "--sessions-per-process") args.sessions = next();
    else if (a === "--warn-processes") args.warnProcesses = next();
    else if (a === "--warn-cold-ratio") args.warnColdRatio = next();
    else if (a === "--out-dir") args.outDir = next();
    else if (a === "--db") args.db = next();
    else if (a === "--stats-db") args.statsDb = next();
    else if (a === "--input") args.input = next();
    else if (a === "--replay") args.replay = next();
    else if (a === "--data-root") args.dataRoot = next();
    else if (a === "--json-only") args.jsonOnly = true;
    else if (a === "--help" || a === "-h") { console.log("capacity-report: see header for usage"); process.exit(0); }
    else fail(`unknown argument ${a}`);
  }
  return args;
}

function parseWindow(s) {
  const m = /^(\d+)(h|m|s)$/.exec(String(s).trim().toLowerCase());
  if (!m) fail(`bad --window '${s}' (use 2h / 30m / 300s)`);
  const n = Number(m[1]);
  if (!n) fail("window must be > 0");
  return n * ({ h: HOUR, m: 60_000, s: 1000 }[m[2]]);
}

const hourKeyOf = (ts) => new Date(ts).toISOString().slice(0, 13) + ":00";
const finite = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const numOrNull = (v) => { if (v == null || v === "") return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const ratio = (n, d) => (d > 0 ? Number((n / d).toFixed(4)) : null);

// Peak overlap of half-open intervals [start, end). Ends (-1) sort before
// starts (+1) at the same instant so touching intervals do not overlap.
function peakOverlap(intervals) {
  const marks = [];
  for (const [s, e] of intervals) if (e > s) marks.push([s, 1], [e, -1]);
  marks.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let cur = 0;
  let peak = 0;
  for (const [, delta] of marks) {
    cur += delta;
    if (cur > peak) peak = cur;
  }
  return peak;
}

function p50p95(durations) {
  if (!durations.length) return { p50: null, p95: null };
  const s = durations.slice().sort((a, b) => a - b);
  return {
    p50: Math.round(s[Math.min(s.length - 1, Math.floor(s.length * 0.5))]),
    p95: Math.round(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]),
  };
}

// --replay: replay a fixed sample of turn records (ts, duration_ms, latency,
// lease_id, harness, outcome). Everything is derived from the sample itself:
// latency segments (reported values only), cold/warm wake ratio (spawn_ms),
// lease coverage, reconstructed queue depth, and "measured concurrency" = the
// peak number of turns in flight (overlapping [ts - duration_ms, ts)).
function fromReplay({ file, windowMs, nowOverride }) {
  const doc = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(doc.turns)) fail(`replay sample ${file} has no turns[]`);
  const tsOf = (t) => Number(t?.ts);
  const anchor = Number.isFinite(Number(doc.anchor_ts))
    ? Number(doc.anchor_ts)
    : doc.turns.reduce((m, t) => Math.max(m, tsOf(t) || 0), 0);
  const now = nowOverride ?? anchor;
  const since = now - windowMs;
  const turnsIn = doc.turns.filter((t) => Number.isFinite(tsOf(t)) && tsOf(t) >= since && tsOf(t) <= now);

  const sum = Object.fromEntries(SEGMENTS.map((k) => [k, 0]));
  const reported = Object.fromEntries(SEGMENTS.map((k) => [k, 0]));
  let durSum = 0;
  let durCount = 0;
  let errors = 0;
  let cold = 0;
  let warm = 0;
  let coldKnown = false;
  let leased = 0;
  const inFlight = [];
  const queueWaits = [];
  const byHarness = new Map();

  for (const t of turnsIn) {
    const isErr = t.outcome === "error";
    if (isErr) errors += 1;
    const dur = Number(t.duration_ms);
    const durOk = typeof t.duration_ms === "number" && Number.isFinite(dur) && dur >= 0;
    if (durOk) { durSum += dur; durCount += 1; }
    const lat = t.latency && typeof t.latency === "object" ? t.latency : {};
    for (const k of SEGMENTS) {
      const v = lat[k];
      if (typeof v === "number" && Number.isFinite(v)) { sum[k] += v; reported[k] += 1; }
    }
    const spawn = lat.spawn_ms;
    if (typeof spawn === "number" && Number.isFinite(spawn)) {
      coldKnown = true;
      if (spawn > 0) cold += 1; else warm += 1;
    }
    if (typeof t.lease_id === "string" && t.lease_id) leased += 1;
    // In-flight: [ts - duration, ts). A turn with no duration cannot be placed.
    if (durOk) inFlight.push([tsOf(t) - dur, tsOf(t)]);
    // Queue wait: [end - queue_ms, end) where end = ts - duration (ts if unknown).
    const q = lat.queue_ms;
    if (typeof q === "number" && Number.isFinite(q) && q > 0) {
      const end = durOk ? tsOf(t) - dur : tsOf(t);
      queueWaits.push([end - q, end]);
    }
    const h = String(t.harness ?? "unknown");
    const b = byHarness.get(h) ?? { turns: 0, errors: 0, durations: [] };
    b.turns += 1;
    if (isErr) b.errors += 1;
    if (durOk) b.durations.push(dur);
    byHarness.set(h, b);
  }

  const latency_ms = Object.fromEntries(SEGMENTS.map((k) => [k, reported[k] > 0 ? Math.round(sum[k] / reported[k]) : null]));
  return {
    now,
    data: {
      source: "replay",
      db: file,
      turns: turnsIn.length,
      errors,
      avg_turn_ms: durCount > 0 ? Math.round(durSum / durCount) : null,
      cold_wakes: coldKnown ? cold : null,
      warm_wakes: coldKnown ? warm : null,
      cold_wake_ratio: coldKnown && cold + warm > 0 ? Number((cold / (cold + warm)).toFixed(4)) : null,
      lease_coverage: turnsIn.length > 0 && leased > 0 ? { total: turnsIn.length, leased, ratio: Number((leased / turnsIn.length).toFixed(4)) } : null,
      latency_ms,
      queue_depth: reported.queue_ms > 0 ? peakOverlap(queueWaits) : null,
      measured_concurrency: durCount > 0 ? peakOverlap(inFlight) : null,
      by_harness: [...byHarness.entries()].map(([harness, b]) => {
        const { p50, p95 } = p50p95(b.durations);
        return { hour: null, harness, turns: b.turns, errors: b.errors, p50_ms: p50, p95_ms: p95, cold_wakes: null, warm_wakes: null };
      }),
    },
  };
}

function fromRollup({ dbFile, windowMs, now }) {
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  try {
    const hours = Math.max(1, Math.round(windowMs / HOUR));
    const keys = [];
    for (let i = 0; i < hours; i++) keys.push(hourKeyOf(now - i * HOUR));
    const rows = db.prepare(`SELECT * FROM rollup_agent_hour WHERE hour IN (${keys.map(() => "?").join(",")})`).all(...keys);
    const hRows = db.prepare(`SELECT * FROM rollup_harness_hour WHERE hour IN (${keys.map(() => "?").join(",")})`).all(...keys);
    let turns = 0, errors = 0, durWeight = 0, durSum = 0, cold = 0, warm = 0, coldKnown = false;
    for (const r of rows) {
      turns += Number(r.turns) || 0;
      errors += Number(r.errors) || 0;
      if (r.avg_turn_ms != null && Number(r.turns) > 0) { durWeight += Number(r.turns); durSum += Number(r.avg_turn_ms) * Number(r.turns); }
      if (r.cold_wakes != null || r.warm_wakes != null) { coldKnown = true; cold += Number(r.cold_wakes) || 0; warm += Number(r.warm_wakes) || 0; }
    }
    return {
      source: "rollup",
      db: dbFile,
      turns,
      errors,
      avg_turn_ms: durWeight > 0 ? Math.round(durSum / durWeight) : null,
      cold_wakes: coldKnown ? cold : null,
      warm_wakes: coldKnown ? warm : null,
      cold_wake_ratio: coldKnown && cold + warm > 0 ? Number((cold / (cold + warm)).toFixed(4)) : null,
      lease_coverage: null,
      by_harness: hRows.map((r) => ({ hour: r.hour, harness: r.harness, turns: Number(r.turns) || 0, errors: Number(r.errors) || 0, p50_ms: r.p50_ms ?? null, p95_ms: r.p95_ms ?? null, cold_wakes: r.cold_wakes ?? null, warm_wakes: r.warm_wakes ?? null })),
    };
  } finally { db.close(); }
}

function fromStats({ dbFile, windowMs, now }) {
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  try {
    const since = now - windowMs;
    const cols = new Set(db.prepare("PRAGMA table_info(usage_rows)").all().map((c) => c.name));
    const agg = db.prepare(`SELECT COUNT(*) AS turns, SUM(duration_ms) AS dur_sum, COUNT(duration_ms) AS dur_count FROM usage_rows WHERE ts >= ?`).get(since);
    const turns = Number(agg?.turns) || 0;
    const byHarness = db.prepare(`SELECT harness, COUNT(*) AS turns, SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END) AS errors,
        AVG(duration_ms) AS avg_ms FROM usage_rows WHERE ts >= ? GROUP BY harness ORDER BY harness`).all(since)
      .map((r) => ({ hour: null, harness: r.harness, turns: Number(r.turns) || 0, errors: Number(r.errors) || 0, p50_ms: null, p95_ms: null, cold_wakes: null, warm_wakes: null, avg_ms: r.avg_ms == null ? null : Math.round(Number(r.avg_ms)) }));
    // A pre-change stats plane has no lease_id column at all — that is
    // "unknown", not a query failure and not a 0.
    let lease = null;
    if (cols.has("lease_id")) {
      const l = db.prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN lease_id IS NOT NULL AND lease_id <> '' THEN 1 ELSE 0 END) AS leased FROM usage_rows WHERE ts >= ?`).get(since);
      const leased = Number(l?.leased) || 0;
      const total = Number(l?.total) || 0;
      if (total > 0 && leased > 0) lease = { total, leased, ratio: Number((leased / total).toFixed(4)) };
    }
    // wanxing-capacity-columns: latency segments, reconstructed queue depth
    // and cold/warm wakes straight from usage_rows (the nullable columns a
    // pre-change stats plane does not have: missing column = unknown).
    const latency_ms = Object.fromEntries(SEGMENTS.map((k) => [k, null]));
    let queueDepth = null;
    let cold = null;
    let warm = null;
    let coldRatio = null;
    if (cols.has("queue_ms")) {
      const parts = SEGMENTS.filter((k) => cols.has(k)).flatMap((k) => [`COUNT(${k}) AS ${k}_n`, `AVG(${k}) AS ${k}_avg`]);
      const a = db.prepare(`SELECT ${parts.join(", ")} FROM usage_rows WHERE ts >= ?`).get(since) ?? {};
      for (const k of SEGMENTS) {
        if (!cols.has(k)) continue;
        const n = Number(a[`${k}_n`]) || 0;
        latency_ms[k] = n > 0 && a[`${k}_avg`] != null ? Math.round(Number(a[`${k}_avg`])) : null;
      }
      const qRows = db.prepare(`SELECT ts, duration_ms, queue_ms FROM usage_rows WHERE ts >= ? AND queue_ms IS NOT NULL`).all(since);
      if (qRows.length > 0) {
        const waits = [];
        for (const r of qRows) {
          const q = Number(r.queue_ms);
          if (!Number.isFinite(q) || q <= 0) continue;
          const ts = Number(r.ts);
          const dur = Number(r.duration_ms);
          const end = Number.isFinite(dur) && dur >= 0 ? ts - dur : ts;
          waits.push([end - q, end]);
        }
        queueDepth = peakOverlap(waits);
      }
    }
    if (cols.has("spawn_ms")) {
      const c = db.prepare(`SELECT COUNT(spawn_ms) AS n, SUM(CASE WHEN spawn_ms > 0 THEN 1 ELSE 0 END) AS cold,
          SUM(CASE WHEN spawn_ms = 0 THEN 1 ELSE 0 END) AS warm FROM usage_rows WHERE ts >= ?`).get(since) ?? {};
      if (Number(c.n) > 0) {
        cold = Number(c.cold) || 0;
        warm = Number(c.warm) || 0;
        coldRatio = cold + warm > 0 ? Number((cold / (cold + warm)).toFixed(4)) : null;
      }
    }
    return {
      source: "stats-db",
      db: dbFile,
      turns,
      errors: byHarness.reduce((n, r) => n + r.errors, 0),
      avg_turn_ms: turns > 0 && Number(agg?.dur_count) > 0 ? Math.round(Number(agg.dur_sum) / Number(agg.dur_count)) : null,
      cold_wakes: cold,
      warm_wakes: warm,
      cold_wake_ratio: coldRatio,
      lease_coverage: lease,
      latency_ms,
      queue_depth: queueDepth,
      measured_concurrency: null,
      by_harness: byHarness,
    };
  } finally { db.close(); }
}

function fromInput({ file }) {
  const doc = JSON.parse(readFileSync(file, "utf8"));
  return {
    source: "input",
    db: file,
    turns: numOrNull(doc.turns) ?? 0,
    errors: numOrNull(doc.errors) ?? 0,
    avg_turn_ms: numOrNull(doc.avg_turn_ms),
    cold_wakes: numOrNull(doc.cold_wakes),
    warm_wakes: numOrNull(doc.warm_wakes),
    cold_wake_ratio: numOrNull(doc.cold_wake_ratio),
    lease_coverage: doc.lease_coverage ?? null,
    latency_ms: doc.latency_ms ?? null,
    queue_depth: numOrNull(doc.queue_depth),
    measured_concurrency: numOrNull(doc.measured_concurrency),
    by_harness: Array.isArray(doc.by_harness) ? doc.by_harness : [],
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const windowMs = parseWindow(args.window);
  const nowEnv = process.env.CAPACITY_NOW_MS != null ? Number(process.env.CAPACITY_NOW_MS) : null;
  let now = nowEnv ?? Date.now();
  const dataRoot = args.dataRoot ?? process.env.CAPACITY_DATA_ROOT ?? "data";
  const dbFile = args.db ?? path.join(dataRoot, "fleet-events.db");
  const sessionsRaw = args.sessions ?? process.env.CAPACITY_SESSIONS_PER_PROCESS ?? "4";
  const sessions = Number(sessionsRaw);
  const warnProcesses = args.warnProcesses != null ? Number(args.warnProcesses) : Number(process.env.CAPACITY_WARN_PROCESSES ?? 8);
  const warnColdRatio = args.warnColdRatio != null ? Number(args.warnColdRatio) : Number(process.env.CAPACITY_WARN_COLD_RATIO ?? 0.5);
  const outDir = args.outDir ?? process.env.CAPACITY_OUT_DIR ?? path.join(dataRoot, "capacity");

  let data;
  let insufficient = null;
  try {
    if (args.replay) {
      const r = fromReplay({ file: args.replay, windowMs, nowOverride: nowEnv });
      data = r.data;
      now = r.now;
    } else if (args.input) data = fromInput({ file: args.input });
    else if (args.statsDb) data = fromStats({ dbFile: args.statsDb, windowMs, now });
    else data = fromRollup({ dbFile, windowMs, now });
  } catch (e) {
    if (e.code === "BAD_INPUT") throw e;
    insufficient = `data source unreadable: ${e.message}`;
    data = { source: args.replay ? "replay" : args.statsDb ? "stats-db" : "rollup", db: args.replay ?? args.statsDb ?? dbFile, turns: 0, errors: 0, avg_turn_ms: null, cold_wakes: null, warm_wakes: null, cold_wake_ratio: null, lease_coverage: null, latency_ms: null, queue_depth: null, measured_concurrency: null, by_harness: [] };
  }

  const turns = data.turns;
  const qps = turns > 0 ? turns / (windowMs / 1000) : null;
  const avgMs = data.avg_turn_ms;
  if (insufficient == null) {
    if (turns === 0) insufficient = "no turns in the window";
    else if (avgMs == null) insufficient = "average turn duration is unknown";
    else if (!Number.isFinite(sessions) || sessions <= 0) insufficient = `sessions per process must be > 0 (got ${sessionsRaw})`;
  }
  const processesNeeded = insufficient == null && qps != null && avgMs != null
    ? Math.ceil((qps * (avgMs / 1000)) / sessions)
    : null;
  const processesOver = processesNeeded != null && Number.isFinite(warnProcesses) && processesNeeded > warnProcesses;
  const coldOver = data.cold_wake_ratio != null && Number.isFinite(warnColdRatio) && data.cold_wake_ratio > warnColdRatio;

  const latencyMs = {};
  for (const k of SEGMENTS) latencyMs[k] = numOrNull(data.latency_ms?.[k]);
  const queueDepth = numOrNull(data.queue_depth);

  // Fixed-sample replay calibration (wanxing-capacity-columns A2): compare
  // the estimate with the processes needed for the measured peak concurrency.
  const measuredConcurrency = numOrNull(data.measured_concurrency);
  let calibration = null;
  if (measuredConcurrency != null) {
    const measuredProcesses = measuredConcurrency > 0 && Number.isFinite(sessions) && sessions > 0
      ? Math.ceil(measuredConcurrency / sessions)
      : null;
    const deviation = processesNeeded != null && measuredProcesses != null && measuredProcesses > 0
      ? Number((Math.abs(processesNeeded - measuredProcesses) / measuredProcesses).toFixed(4))
      : null;
    calibration = {
      sample: data.db,
      measured_concurrency: measuredConcurrency,
      measured_processes: measuredProcesses,
      estimated_processes: processesNeeded,
      deviation,
      tolerance: 0.2,
      within_tolerance: deviation == null ? null : deviation <= 0.2,
    };
  }
  const calibrationOut = calibration?.within_tolerance === false;

  const unknowns = [];
  if (qps == null) unknowns.push("qps");
  if (avgMs == null) unknowns.push("avg_turn_ms");
  if (data.cold_wakes == null && data.warm_wakes == null) unknowns.push("cold_wakes", "warm_wakes", "cold_wake_ratio");
  if (data.lease_coverage == null) unknowns.push("lease_coverage");
  for (const k of SEGMENTS) if (latencyMs[k] == null) unknowns.push(`latency.${k}`);
  if (queueDepth == null) unknowns.push("queue_depth");
  if (!data.by_harness?.length) unknowns.push("by_harness");

  const exitCode = insufficient != null ? 2 : (processesOver || coldOver || calibrationOut ? 1 : 0);
  const report = {
    window: args.window,
    window_seconds: Math.round(windowMs / 1000),
    generated_at: now,
    source: data.source,
    db: data.db,
    formula: "processes ≈ ceil(QPS × avg_turn_s / sessions_per_process)",
    turns,
    qps: qps == null ? null : Number(qps.toFixed(4)),
    avg_turn_ms: avgMs,
    avg_turn_s: avgMs == null ? null : Number((avgMs / 1000).toFixed(3)),
    sessions_per_process: Number.isFinite(sessions) ? sessions : null,
    processes_needed: processesNeeded,
    thresholds: { warn_processes: Number.isFinite(warnProcesses) ? warnProcesses : null, warn_cold_ratio: Number.isFinite(warnColdRatio) ? warnColdRatio : null },
    warnings: {
      insufficient_data: insufficient,
      processes_over_warn: processesOver,
      cold_ratio_over_warn: coldOver,
      calibration_out_of_tolerance: calibrationOut,
    },
    errors: data.errors,
    cold_wakes: data.cold_wakes,
    warm_wakes: data.warm_wakes,
    cold_wake_ratio: data.cold_wake_ratio,
    lease_coverage: data.lease_coverage,
    latency_ms: latencyMs,
    queue_depth: queueDepth,
    calibration,
    by_harness: data.by_harness ?? [],
    unknowns,
    exit_code: exitCode,
  };

  const jsonName = `capacity-${now}.json`;
  const mdName = `capacity-${now}.md`;
  try {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(outDir, jsonName), JSON.stringify(report, null, 2) + "\n");
    writeFileSync(path.join(outDir, mdName), renderMarkdown(report) + "\n");
    report.outputs = { json: path.join(outDir, jsonName), markdown: path.join(outDir, mdName) };
  } catch (e) {
    report.outputs = { error: `cannot write ${outDir}: ${e.message}` };
  }

  if (args.jsonOnly) console.log(JSON.stringify(report, null, 2));
  else console.log(renderMarkdown(report));
  process.exit(exitCode);
}

function renderMarkdown(r) {
  const fmt = (v) => (v == null ? "unknown" : String(v));
  const lm = r.latency_ms ?? {};
  const lines = [
    `# Capacity report (${r.window})`,
    "",
    `- Generated: ${new Date(r.generated_at).toISOString()}`,
    `- Source: ${r.source} (${r.db})`,
    `- Turns: ${fmt(r.turns)}; QPS: ${fmt(r.qps)}; avg turn: ${fmt(r.avg_turn_ms)} ms`,
    `- Sessions/process: ${fmt(r.sessions_per_process)}; **processes needed ≈ ${fmt(r.processes_needed)}**`,
    `- Cold/warm: ${fmt(r.cold_wakes)} / ${fmt(r.warm_wakes)} (cold ratio ${fmt(r.cold_wake_ratio)})`,
    `- Lease coverage: ${r.lease_coverage == null ? "unknown (never reported)" : `${r.lease_coverage.leased}/${r.lease_coverage.total} (${r.lease_coverage.ratio})`}`,
    `- Latency ms (avg): queue=${fmt(lm.queue_ms)} spawn=${fmt(lm.spawn_ms)} first_token=${fmt(lm.first_token_ms)} tools=${fmt(lm.tools_ms)} settle=${fmt(lm.settle_ms)}`,
    `- Queue depth (peak reconstructed): ${fmt(r.queue_depth)}`,
    `- Unknowns: ${r.unknowns.join(", ") || "none"}`,
  ];
  if (r.calibration) {
    const c = r.calibration;
    lines.push(`- Replay calibration: measured concurrency ${fmt(c.measured_concurrency)} → measured processes ${fmt(c.measured_processes)}; estimated ${fmt(c.estimated_processes)}; deviation ${fmt(c.deviation)} (tolerance ${c.tolerance}, within=${fmt(c.within_tolerance)})`);
  }
  lines.push(
    "",
    "## Formula",
    "",
    "`processes ≈ ceil(QPS × avg_turn_s / sessions_per_process)`",
    "",
    `Warnings: insufficient=${r.warnings.insufficient_data ?? "no"}, processes_over=${r.warnings.processes_over_warn}, cold_ratio_over=${r.warnings.cold_ratio_over_warn}, calibration_out_of_tolerance=${r.warnings.calibration_out_of_tolerance ?? false}`,
    `Exit: ${r.exit_code} (0 ok / 2 insufficient / 1 over threshold)`,
  );
  if (r.by_harness.length) {
    lines.push("", "## By harness", "", "| harness | turns | errors | p50 ms | p95 ms | cold | warm |", "|---|---|---|---|---|---|---|");
    for (const h of r.by_harness) lines.push(`| ${h.harness} | ${h.turns} | ${h.errors} | ${fmt(h.p50_ms)} | ${fmt(h.p95_ms)} | ${fmt(h.cold_wakes)} | ${fmt(h.warm_wakes)} |`);
  }
  return lines.join("\n");
}

main();
