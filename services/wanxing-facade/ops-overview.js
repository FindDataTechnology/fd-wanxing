// ── Public sanitized ops overview (wanxing-console Facet pack v0.1) ─────────
//
// The deployer console is moving into a Facet pack. Pack-native dashboards are
// static, credential-less documents served from an opaque origin, so the read
// plane needs an anonymous, read-only, CORS-readable projection of the fleet
// board.
//
// Security boundary: this endpoint is PUBLIC. It must never forward owner,
// tenant, email, upstream URL, credential, audit row, or raw invocation
// payload fields. Only aggregate counts and sanitized workload / managed-object
// readings leave the facade. The protected console keeps every write and every
// identity-bound read.

export const OPS_OVERVIEW_PATH = "/api/wanxing/v1/ops/overview";
export const OPS_OVERVIEW_SCHEMA = "wanxing.ops-overview/v1";

const DEFAULT_PUBLIC_BASE = "https://wanxing.finddatatech.cloud";
const HEALTH_KEYS = ["healthy", "unhealthy", "unreachable", "unknown", "no_data"];
const STATE_KEYS = ["serving", "resident", "paused", "starting", "draining", "warm", "unknown"];
const READING_KEYS = ["health", "capacity", "usage", "sla", "cost"];

const text = (v) => (typeof v === "string" ? v : "");
const finite = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const count = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const timestamp = (v) => finite(v);

function countKeys(keys, source = {}) {
  return Object.fromEntries(keys.map((k) => [k, count(source?.[k])]));
}

function sanitizeWorkload(w = {}) {
  const usage = w.usage ?? {};
  const budget = w.budget ?? {};
  const maintenance = w.maintenance ?? {};
  const health = w.health ?? {};
  return {
    id: text(w.id),
    display_name: text(w.display_name) || text(w.id) || "未命名工作负载",
    kind: text(w.kind) || "unknown",
    status: text(w.status) || "unknown",
    active_version: text(w.active_version) || null,
    health: {
      status: HEALTH_KEYS.includes(health.status) ? health.status : "unknown",
      probed_at: timestamp(health.probed_at),
    },
    usage: {
      calls_total: count(usage.calls_total),
      calls_ok: count(usage.calls_ok),
      calls_failed: count(usage.calls_failed),
      calls_pending: count(usage.calls_pending),
      calls_rejected: count(usage.calls_rejected),
      last_call_at: timestamp(w.last_call_at),
    },
    cost: {
      currency: text(w.cost?.currency) || "USD",
      usd: finite(w.cost?.usd),
      priced: w.cost?.priced === true,
    },
    budget: {
      configured: budget.configured === true,
      exceeded: budget.exceeded === true,
      period: budget.period == null ? null : text(budget.period),
      limit_usd: finite(budget.limit_usd),
      spent_usd: finite(budget.spent_usd),
      percent_used: finite(budget.alert?.percent_used),
      alert_level: text(budget.alert?.level) || "none",
      resets_at: timestamp(budget.resets_at),
    },
    maintenance: {
      active: maintenance.active ? { ends_at: timestamp(maintenance.active.ends_at) } : null,
      upcoming: maintenance.upcoming
        ? { starts_at: timestamp(maintenance.upcoming.starts_at), ends_at: timestamp(maintenance.upcoming.ends_at) }
        : null,
    },
    admission_mode: text(w.admission?.mode) || "open",
    sla_target: finite(w.sla_target),
  };
}

function sanitizeManagedObject(o = {}) {
  const readings = {};
  for (const key of READING_KEYS) {
    readings[key] = text(o.readings?.[key]?.state) || "no_data";
  }
  return {
    id: text(o.id),
    kind: text(o.kind) || "other",
    display_name: text(o.display_name) || text(o.id) || "未命名被管对象",
    status: HEALTH_KEYS.includes(o.status) ? o.status : "unknown",
    probed_at: timestamp(o.probed_at),
    readings,
  };
}

function deriveAlerts({ fleet, workloads, managed }) {
  const alerts = [];
  for (const w of workloads.items) {
    if (w.status === "online" && (w.health.status === "unhealthy" || w.health.status === "unreachable")) {
      alerts.push({
        level: "critical",
        code: "WORKLOAD_HEALTH",
        subject: w.display_name,
        message: `工作负载健康状态：${w.health.status}`,
      });
    }
    if (w.budget.exceeded) {
      alerts.push({
        level: "critical",
        code: "WORKLOAD_BUDGET",
        subject: w.display_name,
        message: `预算已超限${w.budget.period ? `（${w.budget.period}）` : ""}`,
      });
    } else if (w.budget.alert_level === "warning" || w.budget.alert_level === "critical") {
      alerts.push({
        level: w.budget.alert_level === "critical" ? "critical" : "warning",
        code: "WORKLOAD_BUDGET",
        subject: w.display_name,
        message: `预算使用率${w.budget.percent_used == null ? "" : ` ${w.budget.percent_used}%`}`,
      });
    }
    if (w.maintenance.active) {
      alerts.push({
        level: "info",
        code: "WORKLOAD_MAINTENANCE",
        subject: w.display_name,
        message: "维护窗口进行中",
      });
    }
  }
  for (const o of managed.items) {
    if (o.status === "unhealthy" || o.status === "unreachable") {
      alerts.push({
        level: o.status === "unhealthy" ? "warning" : "info",
        code: "MANAGED_INFRA",
        subject: o.display_name,
        message: `被管对象状态：${o.status}`,
      });
    }
  }
  if (fleet.paused_with_open_turn > 0) {
    alerts.push({
      level: "warning",
      code: "FLEET_PAUSED_OPEN_TURN",
      subject: "机群",
      message: `${fleet.paused_with_open_turn} 个暂停 agent 仍有未收口回合`,
    });
  }
  return alerts.slice(0, 30);
}

/**
 * Turn a fleet-observer `/api/fleet/v1/board` payload into the public,
 * sanitized ops-overview projection. Pure; pinned by tests.
 */
export function buildOpsOverview(board = {}, { now = Date.now, publicBaseUrl = DEFAULT_PUBLIC_BASE } = {}) {
  const base = String(publicBaseUrl || DEFAULT_PUBLIC_BASE).replace(/\/+$/, "");
  const rawWorkloads = Array.isArray(board.workloads?.workloads) ? board.workloads.workloads : [];
  const allWorkloads = rawWorkloads.map(sanitizeWorkload);
  const liveWorkloads = allWorkloads.filter((w) => w.status !== "retired");
  const healthCounts = countKeys(HEALTH_KEYS);
  for (const w of liveWorkloads) healthCounts[w.health.status] = (healthCounts[w.health.status] ?? 0) + 1;

  const workloads = {
    summary: {
      total: allWorkloads.length,
      live: liveWorkloads.length,
      online: liveWorkloads.filter((w) => w.status === "online").length,
      paused: liveWorkloads.filter((w) => w.status === "paused").length,
      retired: allWorkloads.filter((w) => w.status === "retired").length,
      health: healthCounts,
      calls_total: liveWorkloads.reduce((n, w) => n + w.usage.calls_total, 0),
      calls_ok: liveWorkloads.reduce((n, w) => n + w.usage.calls_ok, 0),
      calls_failed: liveWorkloads.reduce((n, w) => n + w.usage.calls_failed, 0),
      calls_rejected: liveWorkloads.reduce((n, w) => n + w.usage.calls_rejected, 0),
      admission_allowlist: liveWorkloads.filter((w) => w.admission_mode === "allowlist").length,
      budgets_configured: liveWorkloads.filter((w) => w.budget.configured).length,
      budgets_exceeded: liveWorkloads.filter((w) => w.budget.exceeded).length,
      maintenance_active: liveWorkloads.filter((w) => w.maintenance.active).length,
      maintenance_upcoming: liveWorkloads.filter((w) => w.maintenance.upcoming).length,
    },
    items: liveWorkloads,
  };

  const rawManaged = Array.isArray(board.managed_infra?.objects) ? board.managed_infra.objects : [];
  const managedItems = rawManaged.map(sanitizeManagedObject);
  const managedCounts = countKeys(HEALTH_KEYS);
  for (const o of managedItems) managedCounts[o.status] = (managedCounts[o.status] ?? 0) + 1;
  const rawManagedSummary = board.managed_infra?.summary ?? {};
  const managedInfra = {
    summary: {
      total: managedItems.length,
      ...managedCounts,
      capacity_reported: count(rawManagedSummary.capacity_reported),
      usage_reported: count(rawManagedSummary.usage_reported),
      sla_reported: count(rawManagedSummary.sla_reported),
      cost_reported: count(rawManagedSummary.cost_reported),
    },
    items: managedItems,
  };

  const states = countKeys(STATE_KEYS, board.states);
  const capacity = board.capacity ?? {};
  const fleet = {
    agents_total: count(board.agents_total),
    states,
    paused_with_open_turn: count(board.pausedWithOpenTurn),
    turns_24h: count(board.turns),
    errors_24h: count(board.errors),
    minutes_billed_24h: count(board.minutes_billed),
    usd_24h: count(board.usd),
    budget_kills_24h: count(board.budget_kills),
    reaped_24h: count(board.reaped),
    wake_ms: { p50: finite(board.wake_ms?.p50), p95: finite(board.wake_ms?.p95) },
    settled_pending: {
      count: count(board.settled_pending?.count),
      usd: count(board.settled_pending?.usd),
      stale: board.settled_pending?.stale !== false,
    },
    capacity: {
      window: text(capacity.window) || "2h",
      agents: count(capacity.agents),
      turns: count(capacity.turns),
      qps: finite(capacity.qps),
      avg_turn_ms: finite(capacity.avg_turn_ms),
      errors: count(capacity.errors),
      unknowns: Array.isArray(capacity.unknowns)
        // wanxing-capacity-columns adds latency.<segment> ×5 + queue_depth:
        // the closed set is 13 names, so the bound keeps all of them visible.
        ? capacity.unknowns.filter((x) => typeof x === "string").slice(0, 16)
        : [],
    },
  };

  return {
    schema: OPS_OVERVIEW_SCHEMA,
    generated_at: count(now()),
    read_only: true,
    visibility: "public-sanitized",
    policy: {
      omitted: ["owners", "tenants", "emails", "credentials", "upstream_urls", "audit_payloads"],
    },
    upstream: {
      workloads_generated_at: timestamp(board.workloads?.generated_at),
      managed_infra_generated_at: timestamp(board.managed_infra?.generated_at),
    },
    fleet,
    workloads,
    managed_infra: managedInfra,
    alerts: deriveAlerts({ fleet, workloads, managed: managedInfra }),
    links: {
      protected_console: `${base}/#/console`,
      public_catalog: `${base}/#/catalog`,
      facet_market: "https://facet.finddatatech.cloud",
    },
  };
}

function setCorsAndCache(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

/**
 * Register the public read-only ops overview route.
 * `observerFetch(path, init)` carries the observer service credential inside
 * the facade (same seam as the protected console), so the browser never sees it.
 */
export function registerOpsOverviewRoute(
  app,
  {
    observerFetch = null,
    publicBaseUrl = DEFAULT_PUBLIC_BASE,
    now = Date.now,
    log = () => {},
    timeoutMs = 30000,
    cacheTtlMs = 60000,
  } = {},
) {
  let cachedBody = null;
  let cachedAt = 0;
  let inflight = null;

  const codedError = (status, body) => Object.assign(new Error(body.code || body.error), { opsStatus: status, opsBody: body });

  async function fetchFresh() {
    let upstream;
    try {
      const signal = typeof AbortSignal !== "undefined" && AbortSignal.timeout
        ? AbortSignal.timeout(timeoutMs)
        : undefined;
      upstream = await observerFetch("/api/fleet/v1/board", { method: "GET", signal });
    } catch (e) {
      const unconfigured = e?.status === 503;
      log(`ops overview observer fetch failed: ${e?.message ?? e}`);
      throw codedError(unconfigured ? 503 : 502, {
        error: unconfigured ? "ops_overview_unavailable" : "ops_overview_upstream_unavailable",
        code: unconfigured ? "OBSERVER_UNCONFIGURED" : (e?.name === "TimeoutError" ? "OBSERVER_TIMEOUT" : "OBSERVER_UNREACHABLE"),
      });
    }
    if (!upstream || !upstream.ok) {
      throw codedError(502, {
        error: "ops_overview_upstream_failed",
        code: "OBSERVER_HTTP_ERROR",
        upstream_status: upstream?.status ?? null,
      });
    }
    let board;
    try {
      board = await upstream.json();
    } catch (e) {
      log(`ops overview observer JSON unreadable: ${e?.message ?? e}`);
      throw codedError(502, { error: "ops_overview_upstream_failed", code: "OBSERVER_BAD_JSON" });
    }
    return buildOpsOverview(board, { now, publicBaseUrl });
  }

  function refresh() {
    if (inflight) return inflight;
    inflight = fetchFresh()
      .then((body) => {
        cachedBody = body;
        cachedAt = now();
        return body;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  // fleet-observer 的 board 聚合读全量近 24h 事件，实测 ~11s；首次请求时取数并
  // 缓存，之后后台定时刷新，避免每个 ops 请求都撞超时（此前 wanxing ops 503
  // 的根因）。不在注册时预取：console/fleet 路由本身不依赖 board，避免无谓负载。
  const warm = () => {
    refresh().catch(() => {});
  };
  let timerStarted = false;
  const ensureTimer = () => {
    if (timerStarted) return;
    timerStarted = true;
    const timer = setInterval(warm, cacheTtlMs);
    if (typeof timer.unref === "function") timer.unref();
  };

  app.options(OPS_OVERVIEW_PATH, (_req, res) => {
    setCorsAndCache(res);
    res.status(204).end();
  });

  app.get(OPS_OVERVIEW_PATH, async (_req, res) => {
    setCorsAndCache(res);
    if (typeof observerFetch !== "function") {
      return res.status(503).json({ error: "ops_overview_unavailable", code: "OBSERVER_UNCONFIGURED" });
    }
    ensureTimer();
    if (cachedBody && now() - cachedAt <= cacheTtlMs) {
      return res.status(200).json(cachedBody);
    }
    if (cachedBody) {
      // 过期但仍可用：立刻返回旧值，同时后台刷新（stale-while-revalidate）。
      if (!inflight) refresh().catch(() => {});
      return res.status(200).json(cachedBody);
    }
    try {
      const body = await refresh();
      return res.status(200).json(body);
    } catch (e) {
      return res.status(e.opsStatus || 502).json(
        e.opsBody || { error: "ops_overview_upstream_unavailable", code: "OBSERVER_UNREACHABLE" },
      );
    }
  });
}