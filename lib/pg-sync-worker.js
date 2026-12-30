// PG 同步桥 worker：从 SAB 读请求 → 异步 pg 查询 → 写回 SAB → notify。
// Ported from the platform shared bridge (paas lib/pg-sync-worker.js).
import { workerData } from "node:worker_threads";

// Slots 0..2 are the request/response handshake; slot 3 is the death flag,
// kept separate so a dying worker's signal survives the parent's next request
// write into slot 0. The error text goes to the response buffer, NUL-terminated
// (JSON cannot contain NUL), so it never collides with the length in slot 1.
const CTRL_REQ = 0, CTRL_LEN = 1, CTRL_ID = 2, CTRL_DEAD = 3;
const CTRL_REQ_RDY = 1, CTRL_RESP_RDY = 2;
const BUF_OFF = 4 * Int32Array.BYTES_PER_ELEMENT;

// workerData 只在真起 worker thread 时存在。本文件会被测试当普通模块
// import 做链接检查，顶层无条件解构会让那条测试恒红：没有 workerData
// 就什么都不做。
if (workerData) await startWorker(workerData);

async function startWorker({ sab, connectionString, searchPath }) {
  const ctrl = new Int32Array(sab, 0, 4);
  const reqBuf = Buffer.from(sab, BUF_OFF, (sab.byteLength - BUF_OFF) / 2);
  const respBuf = Buffer.from(sab, BUF_OFF + reqBuf.length, reqBuf.length);
  const ENC = new TextEncoder();

  function signalDeath(err) {
    const bytes = ENC.encode(JSON.stringify({ ok: false, error: String(err?.message ?? err) }));
    respBuf.fill(0);
    respBuf.set(bytes.subarray(0, respBuf.length - 1));
    Atomics.store(ctrl, CTRL_DEAD, 1);
    Atomics.store(ctrl, CTRL_REQ, CTRL_RESP_RDY);
    Atomics.notify(ctrl, CTRL_REQ);
  }

  let pg, shapeResult;
  try {
    ({ default: pg } = await import("pg"));
    ({ shapeResult } = await import("./pg-sync-result.js"));
  } catch (e) {
    signalDeath(e);
    throw e;
  }

  // SQLite returns INTEGER as JS number; pg returns BIGINT as string by default,
  // which makes every `new Date(row.at).toISOString()` reader fail.
  pg.defaults.parseInt8 = true;

  // Bound the connect phase: an unreachable PG must fail fast into the
  // caller's degraded/503 path instead of hanging the sync bridge for 120s.
  const connectTimeoutMs = Number(process.env.WANXING_PG_CONNECT_TIMEOUT_MS) > 0
    ? Number(process.env.WANXING_PG_CONNECT_TIMEOUT_MS)
    : 5000;
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: connectTimeoutMs });
  try {
    await client.connect();
    if (searchPath && searchPath.length) {
      await client.query(`SET search_path TO ${searchPath.map((s) => `"${s}"`).join(", ")}`);
    }
  } catch (e) {
    signalDeath(e);
    throw e;
  }

  const DEC = new TextDecoder();

  while (true) {
    // 期望值只读一次，用同一快照做判断与 Atomics.wait（TOCTOU 修复，见平台桥注释）。
    while (true) {
      const v = Atomics.load(ctrl, CTRL_REQ);
      if (v === CTRL_REQ_RDY) break;
      Atomics.wait(ctrl, CTRL_REQ, v, 1000);
    }
    const len = ctrl[CTRL_LEN], id = ctrl[CTRL_ID];
    let req;
    try { req = JSON.parse(DEC.decode(new Uint8Array(reqBuf.buffer, reqBuf.byteOffset, len))); }
    catch (e) { writeResp(id, { ok: false, error: String(e) }); continue; }

    try {
      // ? → $1,$2...（跳过字符串字面量里的 ?，本仓 SQL 的 ? 都是占位符）。
      // 命名占位符 @name 已在主线程翻译成 $n；这里不再出现 @。
      let n = 0;
      let sql = req.sql.replace(/\?/g, () => `$${++n}`);
      // better-sqlite3 run() wants lastInsertRowid; RETURNING * is table-agnostic.
      const wantId = req.mode === "run" && /^\s*INSERT\b/i.test(sql) && !/RETURNING/i.test(sql);
      if (wantId) sql += " RETURNING *";
      const r = await client.query(sql, req.params ?? []);
      writeResp(id, { ok: true, value: shapeResult(r, req.mode) });
    } catch (e) {
      writeResp(id, { ok: false, error: String(e?.message ?? e) });
    }
  }

  function writeResp(id, payload) {
    let bytes = ENC.encode(JSON.stringify(payload));
    if (bytes.length > respBuf.length) {
      bytes = ENC.encode(JSON.stringify({ ok: false, error: `pg-sync response too large: ${bytes.length}` }));
    }
    respBuf.set(bytes);
    ctrl[CTRL_LEN] = bytes.length;
    ctrl[CTRL_ID] = id;
    Atomics.store(ctrl, CTRL_REQ, CTRL_RESP_RDY);
    Atomics.notify(ctrl, CTRL_REQ);
  }
}
