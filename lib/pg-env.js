// ── PG backend resolution for the wanxing stores (PG-first, SQLite fallback) ──
//
// 设了 PG 连接串（WANXING_PG_URI，或离散 WANXING_PG_HOST/...）就走共享 PG；
// 没设（或显式 WANXING_BACKEND=sqlite / 测试夹具 tmp 路径）保留 SQLite 路径。
// 独立成模块：不依赖 better-sqlite3，测试链接 store 时不会被原生模块拖住。

import os from "node:os";
import path from "node:path";

/** Explicit SQLite force: WANXING_BACKEND=sqlite 时一律当无 PG。 */
export function sqliteBackendForced(env = process.env) {
  return String(env?.WANXING_BACKEND ?? "").trim().toLowerCase() === "sqlite";
}

/** True when a path lives under the OS temp dir or /tmp aliases (test fixtures). */
export function isTemporaryFile(file) {
  if (!file) return false;
  const abs = path.resolve(String(file));
  const tmpDirs = [
    path.resolve(os.tmpdir()),
    path.resolve("/tmp"),
    path.resolve("/private/tmp"),
    path.resolve("/var/tmp"),
  ];
  return tmpDirs.some((dir) => abs === dir || abs.startsWith(dir + path.sep));
}

/**
 * 解析 PG 连接串；没有配置 PG 时返回 null（= 继续走 SQLite）。
 * 优先 WANXING_PG_URI；其次离散 WANXING_PG_HOST/PORT/USER/PASSWORD/DATABASE。
 */
export function resolvePgUrl(env = process.env) {
  if (sqliteBackendForced(env)) return null;
  // `node --test` 子进程会继承 PG env；测试未显式给 tmp 夹具路径时，
  // 不能让假数据写进线上 PG（与 tide 台账同纪律）。
  if (env.NODE_TEST_CONTEXT && String(env.WANXING_ALLOW_PG_IN_TESTS ?? "") !== "1") return null;

  const explicit = env.WANXING_PG_URI || env.PG_DATABASE_URL;
  if (explicit) return explicit;

  const host = env.WANXING_PG_HOST || env.PG_HOST;
  const database = env.WANXING_PG_DATABASE || (env.WANXING_PG_HOST ? null : env.PG_DATABASE);
  if (!host || !database) return null;
  const port = env.WANXING_PG_PORT || env.PG_PORT || "5432";
  const user = env.WANXING_PG_USER || env.PG_USER || "";
  const pass = env.WANXING_PG_PASSWORD || env.PG_PASSWORD || "";
  const auth = user ? `${encodeURIComponent(user)}${pass ? `:${encodeURIComponent(pass)}` : ""}@` : "";
  return `postgresql://${auth}${host}:${port}/${database}`;
}

/**
 * Decide which backend a store opens.
 * @param {{ file?: string, pgUri?: string, env?: NodeJS.ProcessEnv }} opts
 * @returns {{ kind: "pg"|"sqlite", url: string|null }}
 */
export function resolveStoreBackend({ file, pgUri, env = process.env } = {}) {
  // 显式 tmp 夹具路径压过继承来的 PG env（测试误写生产库事故纪律）。
  if (isTemporaryFile(file)) return { kind: "sqlite", url: null };
  const url = pgUri ?? resolvePgUrl(env);
  return url ? { kind: "pg", url } : { kind: "sqlite", url: null };
}
