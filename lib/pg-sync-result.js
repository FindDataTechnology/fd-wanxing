// Shape pg query results into the better-sqlite3-ish values the wanxing stores expect.
// Ported from the platform shared bridge (paas lib/pg-sync-result.js).

export function normalizeRow(row) {
  // PG returns json/jsonb as objects; the stores' SQLite readers expect the
  // original TEXT JSON and call JSON.parse() themselves.
  for (const [key, value] of Object.entries(row)) {
    if (value && typeof value === "object" && !Buffer.isBuffer(value) && !(value instanceof Date)) {
      row[key] = JSON.stringify(value);
    } else if (typeof value === "string" && /^-?\d{1,16}$/.test(value)) {
      // SUM/COUNT over integer columns come back as numeric strings; coerce
      // short integers back to Number (matches SQLite's integer return).
      // >16-digit strings stay string (BIGINT precision guard).
      row[key] = Number(value);
    }
  }
  return row;
}

export function shapeResult(r, mode) {
  if (Array.isArray(r)) {
    const rows = r.flatMap((x) => x.rows ?? []);
    if (mode === "run") {
      return {
        changes: r.reduce((n, x) => n + (x.rowCount ?? 0), 0),
        lastInsertRowid: rows[0]?.id ?? rows[0]?.last_insert_rowid ?? null,
        rows,
      };
    }
    return rows.map((row) => normalizeRow(row));
  }
  if (mode === "run") {
    return {
      changes: r.rowCount,
      lastInsertRowid: r.rows[0]?.id ?? r.rows[0]?.last_insert_rowid ?? null,
      rows: r.rows,
    };
  }
  return r.rows.map((row) => normalizeRow(row));
}
