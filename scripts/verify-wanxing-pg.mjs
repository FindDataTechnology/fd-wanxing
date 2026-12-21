#!/usr/bin/env node
// ── SQLite ↔ PG 对拍：行数 + 抽样行值 ────────────────────────────────────────
//
// 用法：
//   node scripts/verify-wanxing-pg.mjs --sqlite-dir /tmp/wanxing-pg-import
//   node scripts/verify-wanxing-pg.mjs --sample 20 --tables events,usage_rows
//
// 判定：行数必须一致；抽样行按主键取 SQLite 侧 N 行，逐列比对（JSON 文本归一
// 为解析后对象再比，避免两侧空白/键序差异误报）。
import Database from "better-sqlite3";
import pg from "pg";
import fs from "node:fs";
import path from "node:path";
import { resolvePgUrl } from "../lib/pg-env.js";

const SOURCES = [
  {
    file: "wanxing.db",
    tables: [
      ["wanxing_mailbox", "id"],
      ["wanxing_devices", "runner_id"],
      ["wanxing_agent_callers", ["agent_slug", "sub2api_user_id"]],
      ["wanxing_requests", ["caller_id", "agent_slug", "idem_key"]],
      ["wanxing_usage", "id"],
      ["wanxing_resource_charges", ["deployer_id", "day"]],
      ["wanxing_host_allowance", "agent_slug"],
      ["wanxing_embed_settings", "agent_slug"],
      ["wanxing_line_copilots", "line"],
      ["wanxing_plans", "user_id"],
      ["wanxing_plan_requests", "ref"],
      ["wanxing_caller_state", "user_id"],
      ["wanxing_caller_prefs", "user_id"],
      ["wanxing_missions", "id"],
      ["wanxing_mission_writebacks", "mission_id"],
      ["wanxing_deployer_earnings", "usage_id"],
      ["wanxing_collections", "id"],
      ["wanxing_meta", "key"],
      ["wanxing_minted_keys", "key_id"],
      ["wanxing_deploy_attempts", "id"],
    ],
  },
  {
    file: "fleet-events.db",
    tables: [
      ["events", "id"],
      ["rollup_agent_hour", ["hour", "agent"]],
      ["rollup_harness_hour", "hour"],
      ["kv_meta", "key"],
      ["residency_hourly", ["hour", "agent"]],
      ["storage_daily", ["day", "agent"]],
    ],
  },
  {
    file: "stats.db",
    tables: [
      ["usage_rows", "id"],
      ["rollup_day", ["day", "agent", "pack", "model", "source", "basis", "harness"]],
      ["sub2api_day", ["day", "bucket", "kind", "currency"]],
      ["collector_tokens", "token_hash"],
      ["collector_seen", "fingerprint"],
      ["meta", "key"],
    ],
  },
];

const SCHEMA_OF = (table) => {
  if (table.startsWith("wanxing_")) return "facade";
  if (["events", "rollup_agent_hour", "rollup_harness_hour", "kv_meta", "residency_hourly", "storage_daily"].includes(table)) return "observer";
  return "stats";
};

function parseArgs(argv) {
  const args = { sqliteDir: "/tmp/wanxing-pg-import", sample: 20, tables: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--sqlite-dir") args.sqliteDir = argv[++i];
    else if (a === "--sample") args.sample = Number(argv[++i]);
    else if (a === "--tables") args.tables = new Set(argv[++i].split(",").map((t) => t.trim()));
  }
  return args;
}

// 归一化：JSON 文本 → 解析对象；数字串 → Number；其余原样。两侧同构比较。
function norm(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return v;
  const s = String(v);
  if (/^-?\d{1,16}$/.test(s)) return Number(s);
  const t = s.trim();
  if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
    try { return JSON.parse(t); } catch { return s; }
  }
  return s;
}

function rowsEqual(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if (JSON.stringify(norm(a[k])) !== JSON.stringify(norm(b[k]))) return false;
  }
  return true;
}

async function main() {
  const args = parseArgs(process.argv);
  const url = resolvePgUrl(process.env);
  if (!url) throw new Error("缺少 PG 连接：设 WANXING_PG_URI 或 WANXING_PG_HOST/...");
  const client = new pg.Client({ connectionString: url });
  await client.connect();

  const report = [];
  let failures = 0;

  for (const source of SOURCES) {
    const dbPath = path.join(args.sqliteDir, source.file);
    if (!fs.existsSync(dbPath)) {
      console.warn(`[skip] 源文件不存在：${dbPath}`);
      continue;
    }
    const sdb = new Database(dbPath, { readonly: true, fileMustExist: true });
    const sqliteTables = new Set(sdb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((t) => t.name));
    for (const [table, pk] of source.tables) {
      if (args.tables && !args.tables.has(table)) continue;
      const schema = SCHEMA_OF(table);
      if (!sqliteTables.has(table)) {
        report.push({ table: `${schema}.${table}`, sqlite: 0, pg: 0, sample: 0, mismatches: 0, countMatch: true, note: "absent in SQLite" });
        continue;
      }
      const sqlCount = sdb.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
      const pgCount = (await client.query(`SELECT COUNT(*) AS n FROM ${schema}.${table}`)).rows[0].n;
      const row = { table: `${schema}.${table}`, sqlite: sqlCount, pg: Number(pgCount), sample: 0, mismatches: 0 };
      row.countMatch = Number(sqlCount) === Number(pgCount);

      if (row.countMatch && sqlCount > 0) {
        const sampleRows = sdb.prepare(`SELECT * FROM ${table} ORDER BY ${pk} LIMIT ?`).all(args.sample);
        for (const src of sampleRows) {
          const pkVals = Array.isArray(pk) ? pk : [pk];
          const pgRow = (await client.query(
            `SELECT * FROM ${schema}.${table} WHERE ${pkVals.map((c, i) => `${c} = $${i + 1}`).join(" AND ")} LIMIT 1`,
            pkVals.map((c) => src[c]),
          )).rows[0];
          row.sample++;
          if (!pgRow || !rowsEqual(src, pgRow)) row.mismatches++;
        }
      }
      if (!row.countMatch || row.mismatches > 0) failures++;
      report.push(row);
    }
    sdb.close();
  }

  console.table(report);
  const before = (await client.query("SELECT pg_database_size(current_database()) AS n")).rows[0].n;
  console.log(`[size] PG 库 ${(before / 1024 / 1024).toFixed(1)} MB`);
  await client.end();
  if (failures > 0) {
    console.error(`[verify] 失败：${failures} 张表行数或抽样不一致`);
    process.exit(1);
  }
  console.log("[verify] 全部行数一致，抽样比对通过");
}

main().catch((e) => { console.error("[verify] 失败：", e.message); process.exit(1); });
