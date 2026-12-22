#!/usr/bin/env node
// ── SQLite → 共享 PG 导入（wanxing role / facade·observer·stats schema）──────
//
// 幂等：默认 --reload 先 TRUNCATE 目标表再 COPY；重跑结果一致（不追加）。
// 序列：deploy_attempts.id 为 BIGSERIAL，灌完用 setval 对齐 MAX(id)。
//
// 传输：COPY 文本流经 15432 稳定 TCP 隧道走 pg 客户端裸协议（lib/pgcopy.js），
// 不经过 kubectl websocket exec（长流易 i/o timeout）。
//
// 用法：
//   node scripts/import-wanxing-pg.mjs --sqlite-dir /tmp/wanxing-pg-import
//   node scripts/import-wanxing-pg.mjs --sqlite-dir ... --tables events,usage_rows
//   WANXING_PG_URI 来自 roles.env（离散 WANXING_PG_HOST/... 也支持）。
//
// 数据源（生产 PVC 只读导出，不碰原库）：
//   wanxing.db         → facade.*
//   fleet-events.db    → observer.*
//   stats.db           → stats.*
import Database from "better-sqlite3";
import pg from "pg";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePgUrl } from "../lib/pg-env.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DDL_FILES = [
  path.join(HERE, "sql", "wanxing-facade.sql"),
  path.join(HERE, "sql", "fleet-observer.sql"),
  path.join(HERE, "sql", "fleet-stats.sql"),
];

// 源 SQLite 文件 → PG 表清单（列序即 COPY 列序；实际列再与 SQLite pragma 取交集）。
const SOURCES = [
  {
    file: "wanxing.db",
    tables: [
      ["wanxing_mailbox", ["id", "runner_id", "agent_path", "text", "caller_email", "status", "ok", "result_text", "created_at", "delivered_at", "done_at"]],
      ["wanxing_devices", ["runner_id", "owner_email", "name", "token_hash", "created_at", "updated_at"]],
      ["wanxing_agent_callers", ["agent_slug", "sub2api_user_id", "email", "added_at"]],
      ["wanxing_requests", ["caller_id", "agent_slug", "idem_key", "state", "response", "created_at", "request_hash", "task_id", "closed_at", "context_id"]],
      ["wanxing_usage", ["id", "caller_id", "caller_email", "agent_slug", "idem_key", "started_at", "ended_at", "duration_ms", "outcome", "minutes_billed", "rate_usd", "settlement_status", "settled_at", "channel", "settler", "harness", "visitor_sub", "visitor_tier", "plan_ref", "mission_id", "cluster_turn_id", "context_id", "tokens_in", "tokens_out", "cache_read_tokens", "cache_write_tokens", "cpu_ms", "mem_mb_ms", "token_rate_usd", "cpu_rate_usd", "share_commission", "charged_usd"]],
      ["wanxing_resource_charges", ["deployer_id", "day", "usage_json", "amount_usd", "status", "settled_at", "created_at"]],
      ["wanxing_host_allowance", ["agent_slug", "limit_minutes", "updated_by", "updated_at"]],
      ["wanxing_embed_settings", ["agent_slug", "anonymous", "origins", "updated_by", "updated_at"]],
      ["wanxing_line_copilots", ["line", "agent_slug", "accent", "anonymous_intent", "updated_by", "updated_at"]],
      ["wanxing_plans", ["user_id", "plan_ref", "email", "limit_minutes", "note", "updated_by", "created_at", "updated_at"]],
      ["wanxing_plan_requests", ["ref", "user_id", "email", "limit_minutes", "note", "status", "decided_by", "decided_note", "created_at", "decided_at"]],
      ["wanxing_caller_state", ["user_id", "consecutive_failures", "suspended_reason", "updated_at"]],
      ["wanxing_caller_prefs", ["user_id", "agent_slug", "callback_url", "callback_secret", "reap_minutes", "updated_at"]],
      ["wanxing_missions", ["id", "owner_id", "owner_email", "goal", "model", "window_start", "window_end", "cost_cap_minutes", "approval", "status", "plan_json", "report_json", "history_json", "dispatch_token", "dispatch_token_at", "created_at", "updated_at"]],
      ["wanxing_mission_writebacks", ["mission_id", "idem_key", "kind", "result", "created_at"]],
      ["wanxing_deployer_earnings", ["usage_id", "deployer_user_id", "deployer_email", "agent_slug", "revenue_usd", "amount_usd", "commission", "service_revenue_usd", "token_cost_usd", "status", "created_at", "settled_at"]],
      ["wanxing_collections", ["id", "owner_email", "name", "description", "visibility", "entries", "created_at", "updated_at"]],
      ["wanxing_meta", ["key", "value", "updated_at"]],
      ["wanxing_minted_keys", ["key_id", "user_id", "created_at"]],
      ["wanxing_deploy_attempts", ["id", "email", "pack_id", "version", "at", "status", "code"]],
    ],
  },
  {
    file: "fleet-events.db",
    tables: [
      ["events", ["id", "source", "agent", "runner", "kind", "ts", "ingested_at", "trace_id", "payload"]],
      ["rollup_agent_hour", ["hour", "agent", "turns", "errors", "minutes_billed", "usd", "wake_p50_ms", "wake_p95_ms", "budget_kills", "paused_minutes", "avg_turn_ms", "cold_wakes", "warm_wakes", "error_kinds_json", "pending_usd", "pending_minutes"]],
      ["rollup_harness_hour", ["hour", "harness", "turns", "errors", "p50_ms", "p95_ms", "cold_wakes", "warm_wakes"]],
      ["kv_meta", ["key", "value"]],
      ["residency_hourly", ["hour", "agent", "mem_mb_ms", "cpu_ms", "samples", "shared_samples"]],
      ["storage_daily", ["day", "agent", "bytes", "deployer"]],
    ],
  },
  {
    file: "stats.db",
    tables: [
      ["usage_rows", ["id", "ts", "agent", "pack", "model", "session", "harness", "source", "basis", "turn_kind", "outcome", "tokens_in", "tokens_out", "cache_read", "cache_write", "tokens_known", "duration_ms", "error_kind", "lease_id", "attempt", "credential_lane", "queue_ms", "spawn_ms", "first_token_ms", "tools_ms", "settle_ms"]],
      ["rollup_day", ["day", "agent", "pack", "model", "source", "basis", "harness", "turns", "tokens_in", "tokens_out", "tokens_unknown_turns", "cache_read", "cache_write"]],
      ["sub2api_day", ["day", "bucket", "kind", "tokens_in", "tokens_out", "requests", "cost", "currency", "cost_gap", "currency_unknown", "fetched_at"]],
      ["collector_tokens", ["token_hash", "label", "created_at", "revoked_at"]],
      ["collector_seen", ["fingerprint", "last_seen_at"]],
      ["meta", ["key", "value"]],
    ],
  },
];

const SCHEMA_OF = (table) => {
  if (table.startsWith("wanxing_")) return "facade";
  if (["events", "rollup_agent_hour", "rollup_harness_hour", "kv_meta", "residency_hourly", "storage_daily"].includes(table)) return "observer";
  return "stats";
};

// 序列需要对齐的表（BIGSERIAL 主键）。
const SEQUENCE_TABLES = ["facade.wanxing_deploy_attempts"];

function parseArgs(argv) {
  const args = { sqliteDir: "/tmp/wanxing-pg-import", reload: true, tables: null, dryRun: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--sqlite-dir") args.sqliteDir = argv[++i];
    else if (a === "--tables") args.tables = new Set(argv[++i].split(",").map((t) => t.trim()));
    else if (a === "--no-reload") args.reload = false;
    else if (a === "--dry-run") args.dryRun = true;
  }
  return args;
}

// 参数化绑定：NULL 透传；Buffer 转 UTF-8；其余原值交 pg 驱动。
function norm(v) {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) return v.toString("utf8");
  return v;
}

// 分批多行 INSERT（走标准 pg 查询通道，避开裸 COPY 协议时序）；
// 整表一个事务，避免逐批 autocommit 的 fsync 开销。
const INSERT_BATCH = 500;
async function batchInsert(client, qualified, cols, rows) {
  let loaded = 0;
  await client.query("BEGIN");
  try {
    for (let i = 0; i < rows.length; i += INSERT_BATCH) {
      const slice = rows.slice(i, i + INSERT_BATCH);
      const placeholders = [];
      const params = [];
      for (const r of slice) {
        const rowPh = cols.map((_, j) => `$${params.length + j + 1}`).join(", ");
        placeholders.push(`(${rowPh})`);
        for (const c of cols) params.push(norm(r[c]));
      }
      const text = `INSERT INTO ${qualified} (${cols.map((c) => `"${c}"`).join(", ")}) VALUES ${placeholders.join(", ")}`;
      await client.query(text, params);
      loaded += slice.length;
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  }
  return loaded;
}

function sqliteColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  } catch {
    return new Set();
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const url = resolvePgUrl(process.env);
  if (!url) throw new Error("缺少 PG 连接：设 WANXING_PG_URI 或 WANXING_PG_HOST/...");

  // 1) 幂等 DDL 落地（IF NOT EXISTS + ADD COLUMN IF NOT EXISTS）。
  // DDL 走一条短连接：多语句 DDL 后的连接复用曾让后续写入挂起，故落地即关。
  const ddlClient = new pg.Client({ connectionString: url });
  await ddlClient.connect();
  let ddl = "";
  for (const file of DDL_FILES) ddl += fs.readFileSync(file, "utf8") + "\n";
  await ddlClient.query(ddl);
  await ddlClient.end();
  console.log("[ddl] 三个 schema 已确保存在");

  // 数据加载用全新连接。
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const before = Number((await client.query("SELECT pg_database_size(current_database()) AS n")).rows[0].n);
  const report = [];

  for (const source of SOURCES) {
    const dbPath = path.join(args.sqliteDir, source.file);
    if (!fs.existsSync(dbPath)) {
      console.warn(`[skip] 源文件不存在：${dbPath}`);
      continue;
    }
    console.error(`[step] open ${source.file}`);
    const sdb = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      for (const [table, columns] of source.tables) {
        if (args.tables && !args.tables.has(table)) continue;
        const schema = SCHEMA_OF(table);
        const cols = columns.filter((c) => sqliteColumns(sdb, table).has(c));
        if (cols.length === 0) {
          report.push({ table: `${schema}.${table}`, rows: 0, note: "no common columns" });
          continue;
        }
        const t0 = Date.now();
        console.error(`[step] SELECT ${schema}.${table}`);
        const rows = sdb.prepare(`SELECT ${cols.join(", ")} FROM ${table}`).all();
        console.error(`[step] ${schema}.${table} rows=${rows.length} ${Date.now() - t0}ms`);
        if (args.reload && rows.length > 0) {
          await client.query(`TRUNCATE TABLE ${schema}.${table} RESTART IDENTITY`);
        }
        if (rows.length === 0) {
          report.push({ table: `${schema}.${table}`, rows: 0 });
          continue;
        }
        if (!args.dryRun) {
          const loaded = await batchInsert(client, `${schema}.${table}`, cols, rows);
          console.error(`[load] ${schema}.${table} ${loaded} rows ${Date.now() - t0}ms`);
          report.push({ table: `${schema}.${table}`, rows: loaded });
        } else {
          report.push({ table: `${schema}.${table}`, rows: rows.length, note: "dry-run" });
        }
      }
    } finally {
      sdb.close();
    }
  }

  // 2) 序列对齐。
  for (const q of SEQUENCE_TABLES) {
    await client.query(
      `SELECT setval(pg_get_serial_sequence($1, 'id'), COALESCE(MAX(id), 1), MAX(id) IS NOT NULL) FROM ${q}`,
      [q],
    );
  }

  const after = Number((await client.query("SELECT pg_database_size(current_database()) AS n")).rows[0].n);
  console.table(report);
  console.log(`[size] PG 库 ${(before / 1024 / 1024).toFixed(1)} MB → ${(after / 1024 / 1024).toFixed(1)} MB`);
  await client.end();
}

main().catch((e) => {
  console.error("[import] 失败：", e.message);
  process.exit(1);
});
