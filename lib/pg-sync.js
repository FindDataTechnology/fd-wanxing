/**
 * Postgres → better-sqlite3 风格同步兼容层（worker + SharedArrayBuffer + Atomics）。
 * 让三个 store 的 `.prepare().get/all/run()` 与 `.transaction(fn)` 零改动跑在真
 * Postgres 上；主线程阻塞等 worker（与 better-sqlite3 同步调用等价）。
 *
 * Ported from the platform shared bridge (paas lib/pg-sync.js), with two additions:
 *   1. 命名占位符 @name 翻译（better-sqlite3 `.run({...})` 契约）；
 *   2. SQLite 方言小改写（INSERT OR IGNORE / INSERT OR REPLACE / rowid）。
 *
 * 唯一额外依赖：pg（异步驱动，跑在 worker 内）。
 */
import { Worker } from "node:worker_threads";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CTRL_REQ = 0, CTRL_LEN = 1, CTRL_ID = 2;
const CTRL_IDLE = 0, CTRL_SEND = 1, CTRL_DONE = 2;
const CTRL_DEAD_SLOT = 3;
const BUF_OFF = 4 * Int32Array.BYTES_PER_ELEMENT;
const HALF = 64 << 20; // 每方向 64MB

let globalWorker = null;
let globalSab = null;
let globalConnKey = null;
let reqSeq = 0;
const DEC = new TextDecoder(), ENC = new TextEncoder();

/** Canonical identity of a PG target (not of the spelling of its URL). */
export function pgConnectionKey(connectionString) {
  const raw = String(connectionString ?? "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    const proto = /^postgres(?:ql)?:/i.test(u.protocol) ? "pg" : u.protocol;
    const params = [...new URLSearchParams(u.search).entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join("&");
    const decode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
    return [
      proto,
      u.hostname,
      u.port || "5432",
      decode(u.pathname.replace(/^\/+/, "")),
      decode(u.username || ""),
      decode(u.password || ""),
      params,
    ].join("|");
  } catch {
    return `raw|${raw}`;
  }
}

/** True only when the cached bridge provably talks to the requested target. */
export function shouldReusePgBridge(cachedKey, requestedKey) {
  return cachedKey !== null && cachedKey !== undefined && cachedKey === requestedKey;
}

/** The bridge bound to `connectionString`'s target (process-wide singleton). */
export function pgBridgeFor(connectionString, searchPath) {
  const key = pgConnectionKey(connectionString);
  if (globalWorker && shouldReusePgBridge(globalConnKey, key)) {
    return { worker: globalWorker, sab: globalSab, reused: true };
  }
  if (globalWorker) {
    const stale = globalWorker;
    globalWorker = null;
    globalSab = null;
    globalConnKey = null;
    try { stale.terminate(); } catch { /* already gone */ }
  }
  const sab = new SharedArrayBuffer(BUF_OFF + HALF * 2);
  const worker = new Worker(path.join(HERE, "pg-sync-worker.js"), {
    workerData: { sab, connectionString, searchPath: searchPath ?? ["facade", "observer", "stats", "public"] },
    execArgv: [],
  });
  worker.on("error", (e) => {
    console.error("[pg-sync] worker error:", e.message);
    dropBridge(worker);
  });
  worker.on("exit", () => dropBridge(worker));
  worker.unref();
  globalWorker = worker;
  globalSab = sab;
  globalConnKey = key;
  return { worker, sab, reused: false };
}

function dropBridge(worker) {
  if (globalWorker !== worker) return;
  globalWorker = null;
  globalSab = null;
  globalConnKey = null;
}

/** Drop the cached bridge (host repointing; tests). */
export function pgBridgeClose() {
  const worker = globalWorker;
  globalWorker = null;
  globalSab = null;
  globalConnKey = null;
  if (worker) try { worker.terminate(); } catch { /* already gone */ }
}

export const PG_DESTRUCTIVE_SQL_REFUSED = "PG_DESTRUCTIVE_SQL_REFUSED";

/** Remove SQL comments and single-quoted literals before pattern matching. */
export function stripSqlLiteralsAndComments(sql) {
  const s = String(sql ?? "");
  let out = "";
  for (let i = 0; i < s.length;) {
    const ch = s[i];
    if (ch === "-" && s[i + 1] === "-") {
      while (i < s.length && s[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < s.length && depth > 0) {
        if (s[i] === "/" && s[i + 1] === "*") { depth++; i += 2; continue; }
        if (s[i] === "*" && s[i + 1] === "/") { depth--; i += 2; continue; }
        i++;
      }
      out += " ";
      continue;
    }
    if (ch === "'") {
      const prev = i > 0 ? s[i - 1] : "";
      const isEscapeString = (prev === "E" || prev === "e")
        && !/[A-Za-z0-9_$]/.test(i >= 2 ? s[i - 2] : "");
      i++;
      while (i < s.length) {
        if (isEscapeString && s[i] === "\\") { i += 2; continue; }
        if (s[i] === "'") {
          if (s[i + 1] === "'") { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      out += " '' ";
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < s.length) {
        if (s[i] === '"') {
          if (s[i + 1] === '"') { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      out += ' "" ';
      continue;
    }
    if (ch === "$") {
      const m = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(s.slice(i));
      if (m) {
        const tag = m[0];
        const end = s.indexOf(tag, i + tag.length);
        i = end === -1 ? s.length : end + tag.length;
        out += " '' ";
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/** True when SQL contains DROP COLUMN / DROP TABLE / TRUNCATE (outside literals). */
export function isDestructivePgSql(sql) {
  return /\b(?:DROP\s+COLUMN|DROP\s+TABLE|TRUNCATE)\b/i.test(stripSqlLiteralsAndComments(sql));
}

/** Database name from a postgres connection string ("" when unparseable). */
export function pgDatabaseNameOf(connectionString) {
  const raw = String(connectionString ?? "");
  try {
    const u = new URL(raw);
    return decodeURIComponent(u.pathname.replace(/^\/+/, ""));
  } catch {
    const m = /\/\/[^/]+\/([^?]+)/.exec(raw);
    return m ? decodeURIComponent(m[1]) : "";
  }
}

/**
 * 破坏性 DDL 护栏：DROP COLUMN / DROP TABLE / TRUNCATE 只允许在 `_test` 库上
 * 执行，或显式设 `WANXING_PG_ALLOW_DESTRUCTIVE=1` 放行；否则抛错。
 */
export function assertDestructiveSqlAllowed(sql, connectionString, env = process.env) {
  if (!isDestructivePgSql(sql)) return true;
  const dbName = pgDatabaseNameOf(connectionString);
  if (dbName.endsWith("_test")) return true;
  if (String(env?.WANXING_PG_ALLOW_DESTRUCTIVE ?? "") === "1") return true;
  const err = new Error(
    `pg-sync: 拒绝在库 "${dbName || "(unknown)"}" 上执行破坏性 SQL（DROP COLUMN / DROP TABLE / TRUNCATE）— `
    + `非 _test 库需显式设 WANXING_PG_ALLOW_DESTRUCTIVE=1；sql=${String(sql).slice(0, 160)}`,
  );
  err.code = PG_DESTRUCTIVE_SQL_REFUSED;
  throw err;
}

/** Does this worker still deliver? */
export function bridgeDead(worker, ctrl = null) {
  if (!worker) return true;
  if (ctrl && Atomics.load(ctrl, CTRL_DEAD_SLOT) !== 0) return true;
  return false;
}

/** The NUL-terminated death message the worker left in the response buffer. */
function deathMessage(respBuf) {
  const nul = respBuf.indexOf(0);
  const slice = respBuf.subarray(0, nul === -1 ? respBuf.length : nul);
  try {
    const parsed = JSON.parse(DEC.decode(slice));
    if (parsed?.error) return String(parsed.error);
  } catch { /* no message was written */ }
  return "";
}

// ── SQLite → PG 方言小改写 ──────────────────────────────────────────────────

/** Parse the column list right after `INSERT INTO t ( ... )`. */
function insertColumns(sql) {
  const m = /INSERT\s+(?:OR\s+IGNORE|OR\s+REPLACE\s+)?INTO\s+[A-Za-z_][\w.]*\s*\(([^)]*)\)/i.exec(sql);
  if (!m) return null;
  return m[1].split(",").map((c) => c.trim()).filter(Boolean);
}

/**
 * Rewrite the handful of SQLite-isms the three stores use into PG:
 *   - `INSERT OR IGNORE`  → `ON CONFLICT DO NOTHING`
 *   - `INSERT OR REPLACE` → `ON CONFLICT DO UPDATE SET col = excluded.col`
 *   - `rowid`             → `ctid`（ tiebreaker，PG 无 rowid）
 * Statements already carrying their own `ON CONFLICT` are left untouched.
 */
export function pgDialect(sql) {
  let q = String(sql);
  const hasConflict = /\bON\s+CONFLICT\b/i.test(q);

  if (/INSERT\s+OR\s+IGNORE\b/i.test(q)) {
    q = q.replace(/INSERT\s+OR\s+IGNORE\s+INTO/i, "INSERT INTO");
    if (!hasConflict) q = `${q.replace(/;\s*$/, "")} ON CONFLICT DO NOTHING`;
  } else if (/INSERT\s+OR\s+REPLACE\b/i.test(q)) {
    const cols = insertColumns(q);
    q = q.replace(/INSERT\s+OR\s+REPLACE\s+INTO/i, "INSERT INTO");
    if (!hasConflict && cols && cols.length) {
      const set = cols.map((c) => `${c} = excluded.${c}`).join(", ");
      q = `${q.replace(/;\s*$/, "")} ON CONFLICT DO UPDATE SET ${set}`;
    }
  }

  // rowid 仅用作同毫秒 tiebreaker；PG 用 ctid 等价。
  q = q.replace(/\browid\b/gi, "ctid");

  // PG 把未加引号的别名折叠成小写；SQLite 保留 camelCase。含大写的别名
  // 加双引号（SQLite 同样接受），让两侧返回同一个 JS key。
  q = q.replace(/\bAS\s+([A-Za-z_][A-Za-z0-9_]*)/g, (m, ident) => {
    if (!/[A-Z]/.test(ident)) return m;
    return `AS "${ident}"`;
  });
  return q;
}

/**
 * Translate named placeholders `@name` into `$n` and build the positional array.
 * Returns `{ sql, params }`. Positional (`?`) statements pass through untouched.
 */
function bindNamed(sql, params) {
  const named = /@([A-Za-z_][A-Za-z0-9_]*)/g;
  const names = [];
  let m;
  while ((m = named.exec(sql)) !== null) {
    if (!names.includes(m[1])) names.push(m[1]);
  }
  if (names.length === 0) return { sql, params: params ?? [] };
  if (params == null || typeof params !== "object" || Array.isArray(params)) {
    throw new Error(`pg-sync: named parameters ${names.join(", ")} require an object argument`);
  }
  const out = sql.replace(named, (_, name) => `$${names.indexOf(name) + 1}`);
  return { sql: out, params: names.map((n) => params[n] ?? null) };
}

function syncCall(connectionString, sql, params, mode, searchPath) {
  assertDestructiveSqlAllowed(sql, connectionString);
  const { sql: dialectSql, params: bound } = bindNamed(pgDialect(sql), params);
  const { worker, sab } = pgBridgeFor(connectionString, searchPath);
  const ctrl = new Int32Array(sab, 0, 4);
  const reqBuf = Buffer.from(sab, BUF_OFF, HALF);
  const respBuf = Buffer.from(sab, BUF_OFF + HALF, HALF);

  while (true) {
    const v = Atomics.load(ctrl, CTRL_REQ);
    if (v === CTRL_IDLE) break;
    if (bridgeDead(worker, ctrl)) {
      dropBridge(worker);
      const why = deathMessage(respBuf);
      throw new Error(`pg-sync worker died before answering${why ? `: ${why}` : " (no message from worker)"}`);
    }
    Atomics.wait(ctrl, CTRL_REQ, v, 100);
  }

  const id = ++reqSeq;
  const bytes = ENC.encode(JSON.stringify({ id, sql: dialectSql, params: bound, mode }));
  if (bytes.length > reqBuf.length) throw new Error(`pg-sync request too large: ${bytes.length}`);
  reqBuf.set(bytes);
  ctrl[CTRL_LEN] = bytes.length;
  ctrl[CTRL_ID] = id;
  Atomics.store(ctrl, CTRL_REQ, CTRL_SEND);
  Atomics.notify(ctrl, CTRL_REQ);

  const start = Date.now();
  for (;;) {
    Atomics.wait(ctrl, CTRL_REQ, CTRL_SEND, 100);
    if (bridgeDead(worker, ctrl)) {
      dropBridge(worker);
      const why = deathMessage(respBuf);
      throw new Error(`pg-sync worker died before answering${why ? `: ${why}` : " (no message from worker)"}`);
    }
    if (Atomics.load(ctrl, CTRL_REQ) !== CTRL_SEND) break;
    if (Date.now() - start > 120_000) {
      Atomics.store(ctrl, CTRL_REQ, CTRL_IDLE);
      Atomics.notify(ctrl, CTRL_REQ);
      if (globalWorker) {
        globalWorker.terminate();
        globalWorker = null;
        globalSab = null;
      }
      throw new Error("pg-sync timeout 120s");
    }
  }
  if (Atomics.load(ctrl, CTRL_REQ) !== CTRL_DONE) throw new Error("pg-sync bad state");
  // Slow-query trace: this call blocked the main thread for `elapsed` ms
  // (Atomics.wait above). Anything over the threshold is logged with the SQL
  // so a >3s event-loop block can be traced to the statement that caused it.
  {
    const elapsed = Date.now() - start;
    const threshold = Number(process.env.PG_SYNC_SLOW_MS ?? 300);
    if (Number.isFinite(threshold) && elapsed >= threshold) {
      const flat = String(dialectSql).replace(/\s+/g, " ").trim().slice(0, 200);
      console.warn(`[pg-sync] slow query ${elapsed}ms: ${flat}`);
    }
  }
  const len = ctrl[CTRL_LEN];
  if (len > respBuf.length) throw new Error(`pg-sync response too large: ${len}`);
  let resp;
  try { resp = JSON.parse(DEC.decode(new Uint8Array(respBuf.buffer, respBuf.byteOffset, len))); }
  finally { Atomics.store(ctrl, CTRL_REQ, CTRL_IDLE); Atomics.notify(ctrl, CTRL_REQ); }
  if (!resp.ok) throw new Error(resp.error);
  return resp.value;
}

export class PgSyncDatabase {
  constructor(connectionString, { searchPath } = {}) {
    this.connectionString = connectionString;
    this.searchPath = searchPath ?? ["facade", "observer", "stats", "public"];
    this.open = true;
    this._depth = 0;
  }
  pragma() { return []; }
  exec(sql) { return this.prepare(sql).run(); }
  prepare(sql) { return new PgSyncStatement(this, sql); }
  close() { this.open = false; }
  transaction(fn) {
    const db = this;
    const wrapper = (...args) => db._tx(fn, ...args);
    wrapper.immediate = wrapper;
    wrapper.deferred = wrapper;
    wrapper.exclusive = wrapper;
    return wrapper;
  }
  _tx(fn, ...args) {
    const nested = this._depth > 0;
    if (!nested) syncCall(this.connectionString, "BEGIN", [], "run", this.searchPath);
    this._depth++;
    try {
      const result = fn(...args);
      this._depth--;
      if (!nested) syncCall(this.connectionString, "COMMIT", [], "run", this.searchPath);
      return result;
    } catch (e) {
      this._depth--;
      if (!nested) syncCall(this.connectionString, "ROLLBACK", [], "run", this.searchPath);
      throw e;
    }
  }
}

class PgSyncStatement {
  constructor(db, sql) { this.db = db; this.sql = sql; }
  // better-sqlite3 契约：`.run(a, b)` 位置参数；`.run({ k: v })` 命名参数。
  _args(args) {
    const [p0] = args;
    const named = p0 != null && typeof p0 === "object" && !Array.isArray(p0);
    return named ? p0 : args;
  }
  get(...args) { return syncCall(this.db.connectionString, this.sql, this._args(args), "get", this.db.searchPath)[0] ?? undefined; }
  all(...args) { return syncCall(this.db.connectionString, this.sql, this._args(args), "all", this.db.searchPath); }
  run(...args) { return syncCall(this.db.connectionString, this.sql, this._args(args), "run", this.db.searchPath); }
}
