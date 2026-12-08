#!/usr/bin/env node
// ── capacity-report (fleet-capacity-readers D5) ─────────────────────────────
//
//   node scripts/capacity-report.mjs [--db data/fleet-events.db] [--window 2h]
//                                    [--sessions-per-process 4]
//                                    [--warn-processes 8] [--warn-cold-ratio 0.5]
//                                    [--out-dir data/capacity] [--json-only]
//
// Formula (the only place the fleet's process count is estimated):
//
//   processes ≈ ceil( QPS × average turn duration (s) / sessions per process )
//
// Exit codes:
//   0  computed, below thresholds
//   2  insufficient data (no turns / no average duration / bad sessions value)
//   1  computed, above at least one warning threshold
//
// Reads the hourly rollup by default (`rollup_agent_hour` +
// `rollup_harness_hour`). `--stats-db` reads the stats plane for a real
// window; `--input` consumes an offline snapshot with the same shape.
// A null input stays null (unknown); this script never replaces it with 0.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const HOUR = 3600_000;
const fail = (message) => { const e = new Error(message); e.code = "BAD_INPUT"; throw e; };

function parseArgs(argv) {
  const args = { window: "2h", sessions: null, warnProcesses: null, warnColdRatio: null, jsonOnly: false, outDir: null, db: null, statsDb: null, input: null, dataRoot: null };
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
    return {
      source: "stats-db",
      db: dbFile,
      turns,
      errors: byHarness.reduce((n, r) => n + r.errors, 0),
      avg_turn_ms: turns > 0 && Number(agg?.dur_count) > 0 ? Math.round(Number(agg.dur_sum) / Number(agg.dur_count)) : null,
      cold_wakes: null,
      warm_wakes: null,
      cold_wake_ratio: null,
      lease_coverage: lease,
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
    by_harness: Array.isArray(doc.by_harness) ? doc.by_harness : [],
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const windowMs = parseWindow(args.window);
  const now = Number(process.env.CAPACITY_NOW_MS ?? Date.now());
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
    if (args.input) data = fromInput({ file: args.input });
    else if (args.statsDb) data = fromStats({ dbFile: args.statsDb, windowMs, now });
    else data = fromRollup({ dbFile, windowMs, now });
  } catch (e) {
    if (e.code === "BAD_INPUT") throw e;
    insufficient = `data source unreadable: ${e.message}`;
    data = { source: args.statsDb ? "stats-db" : "rollup", db: args.statsDb ?? dbFile, turns: 0, errors: 0, avg_turn_ms: null, cold_wakes: null, warm_wakes: null, cold_wake_ratio: null, lease_coverage: null, by_harness: [] };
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

  const unknowns = [];
  if (qps == null) unknowns.push("qps");
  if (avgMs == null) unknowns.push("avg_turn_ms");
  if (data.cold_wakes == null && data.warm_wakes == null) unknowns.push("cold_wakes", "warm_wakes", "cold_wake_ratio");
  if (data.lease_coverage == null) unknowns.push("lease_coverage");
  unknowns.push("queue_depth");
  if (!data.by_harness?.length) unknowns.push("by_harness");

  const exitCode = insufficient != null ? 2 : (processesOver || coldOver ? 1 : 0);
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
    },
    errors: data.errors,
    cold_wakes: data.cold_wakes,
    warm_wakes: data.warm_wakes,
    cold_wake_ratio: data.cold_wake_ratio,
    lease_coverage: data.lease_coverage,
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
  const lines = [
    `# Capacity report (${r.window})`,
    "",
    `- Generated: ${new Date(r.generated_at).toISOString()}`,
    `- Source: ${r.source} (${r.db})`,
    `- Turns: ${fmt(r.turns)}; QPS: ${fmt(r.qps)}; avg turn: ${fmt(r.avg_turn_ms)} ms`,
    `- Sessions/process: ${fmt(r.sessions_per_process)}; **processes needed ≈ ${fmt(r.processes_needed)}**`,
    `- Cold/warm: ${fmt(r.cold_wakes)} / ${fmt(r.warm_wakes)} (cold ratio ${fmt(r.cold_wake_ratio)})`,
    `- Lease coverage: ${r.lease_coverage == null ? "unknown (never reported)" : `${r.lease_coverage.leased}/${r.lease_coverage.total} (${r.lease_coverage.ratio})`}`,
    `- Unknowns: ${r.unknowns.join(", ") || "none"}`,
    "",
    "## Formula",
    "",
    "`processes ≈ ceil(QPS × avg_turn_s / sessions_per_process)`",
    "",
    `Warnings: insufficient=${r.warnings.insufficient_data ?? "no"}, processes_over=${r.warnings.processes_over_warn}, cold_ratio_over=${r.warnings.cold_ratio_over_warn}`,
    `Exit: ${r.exit_code} (0 ok / 2 insufficient / 1 over threshold)`,
  ];
  if (r.by_harness.length) {
    lines.push("", "## By harness", "", "| harness | turns | errors | p50 ms | p95 ms | cold | warm |", "|---|---|---|---|---|---|---|");
    for (const h of r.by_harness) lines.push(`| ${h.harness} | ${h.turns} | ${h.errors} | ${fmt(h.p50_ms)} | ${fmt(h.p95_ms)} | ${fmt(h.cold_wakes)} | ${fmt(h.warm_wakes)} |`);
  }
  return lines.join("\n");
}

main();
