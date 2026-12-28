// ── Managed infra plane (契约纳管 v0) ────────────────────────────────────────
//
// 萬星 v4 定位的第三条 outcome：负责 AI 的线上运行，并把其他 AI 原生基础设施
// （runner 机群、词元/模型网关、registry、记忆、共享工作区、沙箱、抓取/数据作业）
// 的线上运行纳管到同一个平面。
//
// 纪律（ADR-0005 借用契约不动）：纳管 = 契约纳管——被管对象产权与实现不变，
// 萬星只持有契约读数。接入只读 HTTP 端点（health / capacity / usage / sla / cost），不向对方
// 写入任何东西，也不改对方的归属。
//
// v0（本文件）：
//   - 声明：`{id, kind, display_name, owner, endpoints:{health, capacity?, usage?}}`
//   - 注册 / 重指向：同一 id 再 POST 即更新端点和元数据（调用方看到的 id 不变）
//   - 探测：GET 每个已声明端点；health 端点须返回 `{ok: true|false}` JSON
//   - 状态词：healthy | unhealthy | unreachable | unknown | no_data
//     （没有读数就是 no_data，绝不静默当成健康）
//
// 本文件不发起任何写请求；探测失败只记原因，不删对象。移除（v9）只删
// 萬星侧的对象声明与最近一次读数，不动对象自身，也不改它的归属。

/** 可以被纳管的 AI 原生基础设施种类（首批顺序见 wanxing.yaml 注释）。 */
export const MANAGED_INFRA_KINDS = [
  "runner-fleet",
  "model-gateway",
  "registry",
  "memory",
  "shared-workspace",
  "sandbox",
  "crawl-data",
  "other",
];

/** 契约约定的只读端点（health 必选，capacity/usage/sla/cost 可选）。 */
export const ENDPOINT_KEYS = ["health", "capacity", "usage", "sla", "cost"];

/** 对外状态词（互斥，合计 = 总数）。 */
export const MANAGED_INFRA_STATUSES = ["healthy", "unhealthy", "unreachable", "unknown", "no_data"];

/** v12 阈值告警支持的评估周期。 */
export const MANAGED_INFRA_COST_PERIODS = ["day", "month", "total"];

const ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;

function isHttpUrl(value) {
  if (typeof value !== "string" || value.trim() === "") return false;
  try {
    const u = new URL(value);
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
  } catch {
    return false;
  }
}

/**
 * Validate a managed-object declaration. Returns `{ ok, errors?, value? }`.
 * `value` is the normalised declaration (only contract fields; no extra keys
 * are stored — a stray field must not silently ride along as if it were read).
 */
export function validateDeclaration(input) {
  const errors = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["declaration must be an object"] };
  }

  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!ID_RE.test(id)) errors.push("id must match ^[a-z0-9][a-z0-9._-]{1,63}$");

  const kind = typeof input.kind === "string" ? input.kind.trim() : "";
  if (!MANAGED_INFRA_KINDS.includes(kind)) {
    errors.push(`kind must be one of: ${MANAGED_INFRA_KINDS.join(", ")}`);
  }

  const displayName = typeof input.display_name === "string" ? input.display_name.trim() : "";
  if (!displayName || displayName.length > 200) {
    errors.push("display_name must be a non-empty string (<=200)");
  }

  const owner = typeof input.owner === "string" ? input.owner.trim() : "";
  if (!owner || owner.length > 200) {
    errors.push("owner must be a non-empty string (<=200); ownership stays with the owner");
  }

  const endpoints = {};
  const ep = input.endpoints;
  if (!ep || typeof ep !== "object" || Array.isArray(ep)) {
    errors.push("endpoints must be an object with a health URL");
  } else {
    for (const key of Object.keys(ep)) {
      if (!ENDPOINT_KEYS.includes(key)) {
        errors.push(`unsupported endpoint "${key}" (allowed: ${ENDPOINT_KEYS.join(", ")})`);
      }
    }
    if (ep.health === undefined || ep.health === null || ep.health === "") {
      errors.push("endpoints.health is required");
    }
    for (const key of ENDPOINT_KEYS) {
      const v = ep[key];
      if (v === undefined || v === null) continue;
      if (!isHttpUrl(v)) {
        errors.push(`endpoints.${key} must be an http(s) URL without embedded credentials`);
      } else {
        endpoints[key] = String(v).trim();
      }
    }
  }

  // v12: optional alert thresholds. Stored with the declaration; evaluation is
  // strict — each threshold only compares against its own endpoint's ok reading
  // (sla.availability for SLA, cost.cost_usd for cost). Anything missing yields
  // no_data and never an inferred alert.
  const thresholds = {};
  const th = input.thresholds;
  if (th !== undefined && th !== null) {
    if (typeof th !== "object" || Array.isArray(th)) {
      errors.push("thresholds must be an object");
    } else {
      for (const key of Object.keys(th)) {
        if (!["sla_min_availability", "cost_max_usd", "cost_period"].includes(key)) {
          errors.push(`unsupported threshold "${key}" (allowed: sla_min_availability, cost_max_usd, cost_period)`);
        }
      }
      if (th.sla_min_availability !== undefined && th.sla_min_availability !== null) {
        const n = typeof th.sla_min_availability === "boolean" ? NaN : Number(th.sla_min_availability);
        if (!Number.isFinite(n) || n <= 0 || n > 1) {
          errors.push("thresholds.sla_min_availability must be a number in (0, 1]");
        } else {
          thresholds.sla_min_availability = n;
          if (!endpoints.sla) errors.push("thresholds.sla_min_availability requires endpoints.sla");
        }
      }
      if (th.cost_max_usd !== undefined && th.cost_max_usd !== null) {
        const n = typeof th.cost_max_usd === "boolean" ? NaN : Number(th.cost_max_usd);
        if (!Number.isFinite(n) || n <= 0) {
          errors.push("thresholds.cost_max_usd must be a positive number");
        } else {
          thresholds.cost_max_usd = n;
          if (!endpoints.cost) errors.push("thresholds.cost_max_usd requires endpoints.cost");
        }
      }
      if (th.cost_period !== undefined && th.cost_period !== null) {
        const p = typeof th.cost_period === "string" ? th.cost_period.trim() : "";
        if (!MANAGED_INFRA_COST_PERIODS.includes(p)) {
          errors.push(`thresholds.cost_period must be one of: ${MANAGED_INFRA_COST_PERIODS.join(", ")}`);
        } else if (th.cost_max_usd === undefined || th.cost_max_usd === null) {
          errors.push("thresholds.cost_period requires thresholds.cost_max_usd");
        } else {
          thresholds.cost_period = p;
        }
      }
      if (thresholds.cost_max_usd !== undefined && thresholds.cost_period === undefined) {
        thresholds.cost_period = "day";
      }
    }
  }

  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { id, kind, display_name: displayName, owner, endpoints, thresholds } };
}

/**
 * v12: evaluate declared thresholds against the stored endpoint readings.
 * Pure and explicit; never infers a value or an alert from a missing endpoint.
 */
export function evaluateThresholds(thresholds, readings) {
  const th = thresholds && typeof thresholds === "object" ? thresholds : {};
  const out = {
    sla: { declared: false, state: "not_declared" },
    cost: { declared: false, state: "not_declared" },
  };
  if (th.sla_min_availability != null) {
    const threshold = Number(th.sla_min_availability);
    const base = { declared: true, threshold, value: null, state: "no_data" };
    const reading = readings?.sla;
    if (!reading || reading.state !== "ok") {
      out.sla = { ...base, reason: reading?.reason || "endpoint_not_declared" };
    } else if (!reading.data || typeof reading.data !== "object" || Array.isArray(reading.data)
      || typeof reading.data.availability !== "number" || !Number.isFinite(reading.data.availability)
      || reading.data.availability < 0 || reading.data.availability > 1) {
      out.sla = { ...base, reason: "invalid_reading_missing_availability" };
    } else {
      const value = reading.data.availability;
      const breached = value < threshold;
      out.sla = { ...base, value, state: breached ? "breached" : "ok" };
    }
  }
  if (th.cost_max_usd != null) {
    const threshold = Number(th.cost_max_usd);
    const period = th.cost_period || "day";
    const base = { declared: true, threshold, period, value: null, state: "no_data" };
    const reading = readings?.cost;
    if (!reading || reading.state !== "ok") {
      out.cost = { ...base, reason: reading?.reason || "endpoint_not_declared" };
    } else if (!reading.data || typeof reading.data !== "object" || Array.isArray(reading.data)
      || typeof reading.data.cost_usd !== "number" || !Number.isFinite(reading.data.cost_usd)
      || reading.data.cost_usd < 0) {
      out.cost = { ...base, reason: "invalid_reading_missing_cost_usd" };
    } else if (typeof reading.data.period === "string" && reading.data.period && reading.data.period !== period) {
      out.cost = { ...base, reason: `period_mismatch:${reading.data.period}` };
    } else {
      const value = reading.data.cost_usd;
      const breached = value > threshold;
      out.cost = { ...base, value, state: breached ? "breached" : "ok" };
    }
  }
  return out;
}

function noDataReadings(reason) {
  return Object.fromEntries(ENDPOINT_KEYS.map((k) => [k, { state: "no_data", reason }]));
}

async function readEndpoint(fetchImpl, url, timeoutMs) {
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { state: "unreachable", reason: `http_${res.status}` };
    let data;
    try {
      data = await res.json();
    } catch {
      return { state: "unreachable", reason: "invalid_json" };
    }
    return { state: "ok", data };
  } catch (e) {
    const msg = String(e?.message ?? e ?? "fetch_failed");
    return { state: "unreachable", reason: msg.length > 200 ? `${msg.slice(0, 200)}…` : msg };
  }
}

/**
 * Derive the object-level status from the three readings. Health is the only
 * authority for healthy/unhealthy; an unreachable health endpoint is
 * `unreachable`; a health payload without a boolean `ok` (or an explicit
 * `status: "ok"`, the shape fd-memory / sub2api already serve) is `unknown` —
 * never assumed healthy.
 */
export function evaluateStatus(readings) {
  const h = readings?.health;
  if (!h || h.state === "no_data") return { status: "no_data", reason: h?.reason ?? "no_data" };
  if (h.state === "unreachable") return { status: "unreachable", reason: `health: ${h.reason}` };
  const data = h.data;
  if (data && data.ok === true) return { status: "healthy", reason: null };
  if (data && data.ok === false) {
    return {
      status: "unhealthy",
      reason: typeof data.reason === "string" && data.reason ? data.reason : "health reported ok=false",
    };
  }
  // Compatibility for existing managed services that report liveness as
  // `{status: "ok"}` instead of `{ok: true}`: an explicit affirmative status
  // string is still a machine-readable health verdict, not an assumption.
  if (data && data.ok === undefined && data.status === "ok") {
    return { status: "healthy", reason: null };
  }
  return { status: "unknown", reason: 'health response has no boolean "ok"' };
}

/**
 * Build the managed-infra read plane over the observer's event store.
 *
 * @param {object} deps
 * @param {object} deps.store            fleet-observer store (managedInfra* methods)
 * @param {Function} [deps.fetchImpl]    injectable fetch (tests / fakes)
 * @param {Function} [deps.now]
 * @param {number} [deps.probeTimeoutMs]
 * @param {Function} [deps.log]
 */
export function createManagedInfraPlane({ store, fetchImpl, now = Date.now, probeTimeoutMs = 5000, log = () => {} } = {}) {
  const doFetch = fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(100, Number(probeTimeoutMs) || 5000);

  function view(row, reading) {
    const readings = reading?.readings ?? noDataReadings("not_probed_yet");
    const status = reading?.status ?? "no_data";
    const reason = reading ? (reading.status_reason ?? null) : "not_probed_yet";
    return {
      id: row.id,
      kind: row.kind,
      display_name: row.display_name,
      owner: row.owner,
      endpoints: row.endpoints,
      thresholds: row.thresholds ?? {},
      // Ownership boundary: the object stays with its owner; Wanxing holds
      // contract readings only (ADR-0005 borrowed-contract discipline).
      ownership: "owner-kept",
      reads_only: true,
      registered_at: row.registered_at,
      updated_at: row.updated_at,
      probed_at: reading?.probed_at ?? null,
      status,
      status_reason: reason,
      threshold_status: evaluateThresholds(row.thresholds, readings),
      readings,
    };
  }

  function register(input) {
    const parsed = validateDeclaration(input);
    if (!parsed.ok) return { ok: false, errors: parsed.errors };
    const res = store.managedInfraUpsert(parsed.value, now());
    const reading = store.managedInfraGetReading(parsed.value.id);
    return { ok: true, created: res.created, object: view(res.row, reading) };
  }

  async function probe(id) {
    const row = store.managedInfraGet(id);
    if (!row) return null;
    const readings = {};
    for (const key of ENDPOINT_KEYS) {
      const url = row.endpoints?.[key];
      readings[key] = url
        ? await readEndpoint(doFetch, url, timeoutMs)
        : { state: "no_data", reason: "endpoint_not_declared" };
    }
    const { status, reason } = evaluateStatus(readings);
    const probedAt = now();
    store.managedInfraSaveReading(id, probedAt, status, reason, readings);
    return view(row, { probed_at: probedAt, status, status_reason: reason, readings });
  }

  async function refreshAll() {
    const rows = store.managedInfraList();
    const out = [];
    for (const row of rows) {
      try {
        out.push(await probe(row.id));
      } catch (e) {
        // A probe pass must not abort the rest of the plane because one object
        // blew up unexpectedly; the failure is logged, the stored state stays.
        log(`managed-infra probe failed for ${row.id}: ${e?.message ?? e}`);
        out.push(view(row, store.managedInfraGetReading(row.id)));
      }
    }
    return out;
  }

  function summarize(objects) {
    const summary = Object.fromEntries(MANAGED_INFRA_STATUSES.map((s) => [s, 0]));
    summary.total = objects.length;
    // v8: how many objects currently carry a last reading for the optional
    // capacity / usage endpoints (state === "ok"). v11 adds explicit sla / cost
    // readouts; absence is reported as 0, never inferred from health.
    summary.capacity_reported = 0;
    summary.usage_reported = 0;
    summary.sla_reported = 0;
    summary.cost_reported = 0;
    for (const o of objects) {
      summary[o.status] = (summary[o.status] ?? 0) + 1;
      if (o.readings?.capacity?.state === "ok") summary.capacity_reported += 1;
      if (o.readings?.usage?.state === "ok") summary.usage_reported += 1;
      if (o.readings?.sla?.state === "ok") summary.sla_reported += 1;
      if (o.readings?.cost?.state === "ok") summary.cost_reported += 1;
    }
    return summary;
  }

  async function snapshot({ refresh = false } = {}) {
    if (refresh) await refreshAll();
    const rows = store.managedInfraList();
    const readings = store.managedInfraReadings();
    const objects = rows.map((r) => view(r, readings.get(r.id)));
    return {
      generated_at: now(),
      ownership: "owner-kept",
      reads_only: true,
      objects,
      summary: summarize(objects),
    };
  }

  // Synchronous read of the last stored readings — for the board summary,
  // which must not trigger upstream probes on a read.
  function summary() {
    const rows = store.managedInfraList();
    const readings = store.managedInfraReadings();
    const objects = rows.map((r) => view(r, readings.get(r.id)));
    return {
      generated_at: now(),
      summary: summarize(objects),
      objects: objects.map((o) => ({
        id: o.id,
        kind: o.kind,
        display_name: o.display_name,
        owner: o.owner,
        status: o.status,
        status_reason: o.status_reason,
        probed_at: o.probed_at,
        thresholds: o.thresholds,
        threshold_status: o.threshold_status,
        readings: o.readings,
      })),
    };
  }

  async function get(id, { refresh = false } = {}) {
    if (refresh) return probe(id);
    const row = store.managedInfraGet(id);
    if (!row) return null;
    return view(row, store.managedInfraGetReading(id));
  }

  // v9: remove Wanxing's declaration + last reading for an object. This is a
  // registry removal only — the object keeps running and keeps its owner.
  function remove(id) {
    const key = String(id || "").trim();
    const row = store.managedInfraGet(key);
    if (!row) {
      return { ok: false, status: 404, error: { error: { code: "MANAGED_INFRA_NOT_FOUND", message: `unknown managed object: ${key}` } } };
    }
    store.managedInfraRemove(key);
    return {
      ok: true, status: 200, removed: true, id: key,
      object: { id: row.id, kind: row.kind, display_name: row.display_name, owner: row.owner },
    };
  }

  return { register, probe, refreshAll, snapshot, summary, get, remove };
}