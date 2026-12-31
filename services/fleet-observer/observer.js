import { slugFor } from "../wanxing-facade/identity.js";
import { createHash } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
// ── fleet-observer app (add-fleet-event-backbone) ────────────────────────────
//
// The Wanxing plane's observability service: the /ingest batch endpoint
// (service credential, ULID-idempotent), the hour×agent rollup scheduler,
// retention cleanup, the bookkeeping synthesizer, and the observation API
// (/api/fleet/v1/board, /api/fleet/v1/agents/:slug/timeline). Rollups are the
// only query face for aggregates; raw rows serve the last-24h synthesis and
// timelines only.

import http, { request as httpRequest } from "node:http";
import express from "express";
import { createEventStore, EVENT_KINDS, MISSION_EVENT_KINDS, isValidEventShape } from "./store.js";
import { createBookkeeper } from "./bookkeeper.js";
import { createStatsStore, isStatsStoreDegradedError, packOfAgent } from "./stats-store.js";
import { deriveFleetHealth, parseRhythmMs } from "./health.js";
import { ulid } from "./ulid.js";
import { createManagedInfraPlane } from "./managed-infra.js";
import { createAlertNotifier } from "./alert-webhooks.js";
import { createWorkloadPlane } from "./workload-plane.js";
import { createSandboxPlane, createSandboxStore, createKubeClient, parseSandboxConfig } from "./sandbox-plane.js";
import { renderPrometheus } from "../wanxing-facade/lib/prometheus.js";

const hourKeyOf = (tsMs) => new Date(tsMs).toISOString().slice(0, 13) + ":00";

// Registry path → rollup identity (flag-stalled-rhythm-agents D4). Bookkeeper
// keys are registry paths ("/packs/4FHjSKpibRr2d0_9BXaCqQ/wx-alpha") while
// rollup rows carry the slug ("packs-4fhjskpibrr2d0_9bxacqq-wx-alpha"); drift
// between two derivations is silent (a declaration simply never matches an
// agent, so nothing looks wrong). The rule now lives in
// services/wanxing-facade/identity.js and is pinned by
// contracts/agent-identity.fixture.json — this export stays for existing
// callers. (unify-wanxing-shared-semantics 2.3)
export const slugFromPath = slugFor;

// Collector identity,脱敏: a stable hash prefix of the collector token — the
// liveness surface needs a per-collector key without ever storing the token.
const collectorFingerprint = (token) => createHash("sha256").update(String(token)).digest("hex").slice(0, 12);

// classify-turn-failure-causes (04b1fd3 constraint): the runner's private
// turnErrorKind names must NEVER be fed into health as-is — they are not in the
// authoritative ERROR_KINDS (paas/server/fleet-events.js). Map them first.
// Mirrored authoritative set (root-copy discipline: keep in sync with paas).
// NOTE: `cold_start` is pending a paas patch adding it to ERROR_KINDS; until
// that lands the fd-wanxing side passes it through as its own kind so the
// cold-start scenario remains visible, then it is authoritative by construction.
const AUTHORITATIVE_ERROR_KINDS = new Set([
  "runtime_not_ready", "timeout", "tool_permission", "budget", "model_upstream",
  "business_refused", "context_budget", "cold_start", "other",
]);
const RUNNER_KIND_TO_ERROR_KIND = {
  llm_failed: "model_upstream",
  billing_unconfirmed: "budget",
  child_exit: "other",
  timeout: "timeout",
  cancelled: "other",
  unclassified: "other",
};
// If the kind is already authoritative (or is cold_start, pending paas), pass
// through; otherwise map the runner-private name; unknown -> other.
const toAuthoritativeErrorKind = (k) =>
  AUTHORITATIVE_ERROR_KINDS.has(k) ? k : (RUNNER_KIND_TO_ERROR_KIND[k] ?? "other");
export { toAuthoritativeErrorKind };

// fleet-capacity-readers D1: ingest-side normalisation. Wrong types are
// "not reported" (null), never coerced to 0. The stats store repeats the
// guard so the path is safe even for direct callers.
const nullableText = (v) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const nullableInt = (v) => {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
};
const nullableAttempt = (v) => {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
};
const latencyField = (p, name) => nullableInt(p?.latency?.[`${name}_ms`]);

// A yield that lets pending I/O (liveness/readiness probes, HTTP requests) run
// between maintenance chunks. setImmediate is the right primitive: it returns
// to the poll phase instead of waiting for the next timer tick.
const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

// ── 沙箱稳定入口代理（导出以便用真 express.json + 真 HTTP 上游真跑测试）─────
// 调用方只认 sandbox id；pod 换了（suspend→resume、warm 接管）路径不变。
// 两条纪律：
//   1) 观察面凭证（Bearer ingestToken）绝不透传给沙箱里的 runner；调用方要带
//      runner 自己的凭证就放 x-sandbox-authorization，这里改写成 authorization。
//   2) body 转发：observer 的 app.use(express.json()) 在本 handler 之前已经把
//      JSON 请求流读完（req.readableEnded=true）。此时再 req.pipe(upstream) 发不
//      出任何字节，而 content-length 头仍是原值 → 上游一直等那 N 个字节，直
//      到 30s 超时（fd-prod 实测：POST /entry/turn 带 JSON body → 502
//      "sandbox entry timeout"，GET /entry/health 正常）。已读完的必须把
//      req.body 重新序列化发出去并改 content-length；没被读过的（其他
//      content-type 的流式请求）仍走 pipe。
export function createSandboxEntryHandler({ getPlane, requireToken, sandboxOff, sandboxErr }) {
  return function sandboxEntryHandler(req, res) {
    if (!requireToken(req, res)) return;
    const plane = getPlane();
    if (!plane) return sandboxOff(res);
    let target;
    try { target = plane.entryTarget(req.params.id); } catch (e) { return sandboxErr(res, e); }
    const suffix = req.params[0] ? `/${String(req.params[0]).replace(/^\/+/, "")}` : "";
    const qsAt = req.url.indexOf("?");
    const upstreamPath = (suffix || "/") + (qsAt >= 0 ? req.url.slice(qsAt) : "");
    const headers = { ...req.headers, host: `${target.host}:${target.port}` };
    delete headers.authorization;
    if (headers["x-sandbox-authorization"]) {
      headers.authorization = headers["x-sandbox-authorization"];
      delete headers["x-sandbox-authorization"];
    }
    let entryBody = null;
    if (req.readableEnded) {
      entryBody = Buffer.from(req.body === undefined ? "" : JSON.stringify(req.body));
      headers["content-length"] = String(entryBody.length);
      delete headers["transfer-encoding"];
    }
    // 回合级留痕：入口的 /turn 请求写进该沙箱的 sandbox_events（turn_started → turn_ended），
    // 否则事件流里只有 pool.*/sandbox.* 生命周期事件，探针/审计无法把「这一回合」和沙箱 id 对上。
    // 留痕失败绝不影响代理本身（catch 吞掉，只做取证）。
    const isTurn = suffix === "/turn";
    // 回合是长操作（真 harness 跑一轮可能几十秒），30s 的入口预算只够探活/绑定；
    // 回合单独用 WANXING_SANDBOX_TURN_TIMEOUT_MS（默认 240s），非 /turn 保持 30s。
    const envMs = (name, fallback) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : fallback; };
    const entryTimeoutMs = isTurn
      ? envMs("WANXING_SANDBOX_TURN_TIMEOUT_MS", 240_000)
      : envMs("WANXING_SANDBOX_ENTRY_TIMEOUT_MS", 30_000);
    const turnStartedAt = Date.now();
    const emitTurn = (kind, payload) => {
      if (!isTurn || typeof plane.emit !== "function") return;
      try {
        const p = plane.emit(req.params.id, kind, payload);
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch {
        /* 留痕失败不能改代理结果 */
      }
    };
    emitTurn("turn_started", { method: req.method, path: upstreamPath });
    let turnEnded = false;
    const endTurn = (payload) => {
      if (turnEnded) return;
      turnEnded = true;
      emitTurn("turn_ended", { ...payload, duration_ms: Date.now() - turnStartedAt });
    };
    const upstream = httpRequest({
      host: target.host, port: target.port, path: upstreamPath, method: req.method, headers, timeout: entryTimeoutMs,
    }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      if (isTurn) {
        up.on("end", () => endTurn({ status: up.statusCode ?? 502 }));
        up.on("error", () => endTurn({ status: up.statusCode ?? 502, aborted: true }));
      }
      up.pipe(res);
    });
    upstream.on("timeout", () => upstream.destroy(new Error("sandbox entry timeout")));
    upstream.on("error", (e) => {
      endTurn({ status: 502, error: String(e?.message ?? e) });
      if (!res.headersSent) res.status(502).json({ error: { code: "SANDBOX_UNREACHABLE", message: String(e?.message ?? e) } });
      else res.end();
    });
    if (entryBody !== null) upstream.end(entryBody);
    else req.pipe(upstream);
  };
}

export function createObserver({
  dataRoot,
  ingestToken,
  now = Date.now,
  fetchImpl = null,
  registryUrl = "",
  registryToken = "",
  pollIntervalMs = 30_000,
  rollupIntervalMs = 60_000,
  retentionMs = 14 * 24 * 3600_000,
  // Retention deletes in bounded batches (see maintenancePass): a single
  // 135k-row DELETE measured 3.3s and blocked /healthz past the 3s liveness
  // timeout on prod data, so the pod died mid-pass and never expired anything.
  retentionBatchRows = 2000,
  // A public endpoint starts life with no beats: `never` is the honest state,
  // not "lost" and not "ok". Callers override to match the runner's real beat.
  runnerSilenceMs = 5 * 60_000,
  // Collector liveness (collector-delivery-failure-visibility): the local
  // collector runs `launchd com.finddata.stats-collector` with --once and
  // StartInterval=3600 (hourly). Thresholds are tied to that REAL cadence, not
  // copied from the runner's 5min beat: a healthy hourly beat can be up to an
  // hour old, so stale must exceed one hour and lost must exceed several.
  // The launchd `--once` form also means --once failure -> non-zero exit is the
  // primary signal; liveness is the cross-check for the silent/quiet case.
  collectorStaleMs = 1.5 * 3600_000,
  collectorLostMs = 3 * 3600_000,
  log = null,
  // Stats plane (add-stats-plane-v1): sister DB, optional sub2api pull, and an
  // env-provisioned collector token (hash lands in stats.db at boot; rotating
  // the env + rolling re-provisions).
  stats = null,
  // Deploy-plane probes (pkt-001): injectable event store so a PG-unreachable
  // store (no local SQLite fallback) can be driven through the probe routes.
  eventStore = null,
  sub2api = null,
  collectorToken = "",
  // Managed infra plane (契约纳管 v0): per-endpoint probe timeout; a hung
  // managed object must fail as `unreachable` with a reason, not stall a
  // snapshot forever. Cadence: stored health readings are refreshed on a timer
  // so the board never depends on someone opening a panel.
  managedInfraProbeTimeoutMs = 5000,
  managedInfraIntervalMs = 300_000,
  // Runtime plane (AI 运行面 v1): workload declarations / lifecycle /
  // leases+quotas / stable entry. Deployment mode + capability switches make
  // public-cloud and private deployments answer the same contract while a
  // missing capability is an explicit 501 (never a fake success).
  deploymentMode = process.env.WANXING_DEPLOYMENT_MODE || "public-cloud",
  disabledCapabilities = process.env.WANXING_DISABLED_CAPABILITIES || "",
  defaultTenantMaxConcurrent = 8,
  defaultTenantMaxCallsPerMinute = 240,
  leaseDefaultTtlMs = 15000,
  leaseSweepIntervalMs = 5000,
  workloadHealthIntervalMs = 60_000,
  workloadHealthTimeoutMs = 2500,
  // Runtime plane v9: outbound alert webhook scan + delivery timeout.
  alertWebhookIntervalMs = 60_000,
  alertWebhookTimeoutMs = 5000,
  // Metrics scrape cache (us-wxd-metrics-cache): a scrape used to run the
  // readiness probe plus three store reads every time, so a 15s Prometheus
  // interval multiplied into constant PG load. Short TTL + single flight keeps
  // the numbers fresh while collapsing concurrent scrapes into one read; 0
  // disables the cache (tests that need per-scrape reads set it).
  metricsCacheMs = Number(process.env.WANXING_METRICS_CACHE_MS ?? 1000),
  // Event-loop lag observability: a synchronous pg-sync round-trip or a big JS
  // loop blocks the event loop; until now the only symptom was the liveness
  // probe timing out past 3s. These knobs only gate LOG noise; the histogram
  // and the maintenance stage timings are always collected and exposed.
  slowRequestMs = Number(process.env.WANXING_SLOW_REQUEST_MS ?? 500),
  slowMaintenanceMs = Number(process.env.WANXING_SLOW_MAINTENANCE_MS ?? 800),
  // Board read: the 24h projection runs a dozen-plus synchronous pg-sync
  // statements (kind windows, capacity, lease/workload summaries). Polling
  // panels fired it concurrently and every call blocked the event loop for
  // seconds — /healthz starved past the 3s liveness timeout. Short TTL with
  // stale-while-revalidate + single-flight: the first read computes, every
  // later read is served from the last snapshot instantly and a refresh runs
  // in the background at most once per TTL (still bounded by single-flight).
  // 0 = off (default, tests read per call; deployment sets WANXING_BOARD_CACHE_MS).
  boardCacheMs = Number(process.env.WANXING_BOARD_CACHE_MS ?? 0),
  // Rollup cadence (board-block second pass): the fast path used to recompute
  // 3 hourly buckets on every 60s pass — at prod row sizes one bucket is a
  // ~1s+ synchronous PG stretch (SELECT events window + upsert), so a pass
  // held the event loop for seconds. The current (incomplete) hour is always
  // recomputed every pass; the trailing 2-hour late-arrival repair only runs
  // once per this interval (default 5 min). Rollups persist, so a board's 24h
  // totals stay complete — older buckets just heal late rows up to 5 min later.
  rollupFullEveryMs = Number(process.env.WANXING_ROLLUP_FULL_EVERY_MS ?? 300_000),
}) {
  const store = eventStore ?? createEventStore({ file: `${dataRoot}/fleet-events.db` });
  const say = log ?? (() => {});
  // Cumulative since start; p50/p99/max in ms. `max` never resets, so a single
  // >3s block stays visible in /healthz even after the probe recovers.
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  const eventLoopSnapshot = () => {
    const ms = (ns) => Math.round(((Number(ns) || 0) / 1e6) * 10) / 10;
    return { p50_ms: ms(loopDelay.percentile(50)), p99_ms: ms(loopDelay.percentile(99)), max_ms: ms(loopDelay.max), mean_ms: ms(loopDelay.mean) };
  };
  const statsStore = stats
    ? stats
    : createStatsStore({ file: `${dataRoot}/stats.db` });
  const statsStatus = () => (typeof statsStore.status === "function"
    ? statsStore.status()
    : { backend: "custom", state: "ok", degraded: false, reason: null, pending: 0 });
  const eventStatus = () => (typeof store.status === "function"
    ? store.status()
    : { backend: "sqlite", state: "ok", degraded: false, reason: null });
  // Degraded mode is explicit everywhere an operator looks: /healthz,
  // /api/fleet/v1/stats/status and the /ingest response all carry the reason.
  const degradedSnapshot = () => {
    const st = statsStatus();
    const ev = eventStatus();
    const reasons = [];
    if (st.state === "degraded") reasons.push(`stats: ${st.reason ?? "unavailable"}`);
    if (ev.state === "degraded") reasons.push(`events: ${ev.reason ?? "unavailable"}`);
    return { degraded: reasons.length > 0, degraded_reasons: reasons, stats: st, events: ev };
  };
  const statsDegradedBody = (e) => {
    const st = statsStatus();
    return {
      error: "stats backend degraded",
      degraded: true,
      reason: e?.reason ?? st.reason ?? null,
      pending: e?.pending ?? st.pending ?? 0,
    };
  };
  if (collectorToken) {
    try { statsStore.provisionCollectorToken(collectorToken, "env-provisioned"); } catch { /* already present */ }
  }
  if (statsStatus().state === "degraded") say(`stats backend degraded at startup: ${statsStatus().reason ?? "unavailable"}`);
  if (eventStatus().state === "degraded") say(`event store degraded at startup (local spool): ${eventStatus().reason ?? "unavailable"}`);
  let statsGaps = 0;
  // Managed infra plane (契约纳管 v0): registered external AI-native infra +
  // read-only contract probes (health/capacity/usage). Ownership stays with
  // the object's owner (ADR-0005); this is a registry of readings, not data.
  const managedInfra = createManagedInfraPlane({
    store,
    fetchImpl: fetchImpl ?? undefined,
    now,
    probeTimeoutMs: managedInfraProbeTimeoutMs,
    log: say,
  });
  // Runtime plane (AI 运行面 v1): workload declarations + lifecycle actions +
  // leases/tenant quotas + stable entry proxy, persisted in the same observer
  // store (PG in production; SQLite fixture in tests).
  const workloadPlane = createWorkloadPlane({
    store,
    fetchImpl: fetchImpl ?? undefined,
    now,
    env: process.env,
    deploymentMode,
    disabledCapabilities,
    defaultMaxConcurrentLeases: defaultTenantMaxConcurrent,
    defaultMaxCallsPerMinute: defaultTenantMaxCallsPerMinute,
    leaseTtlMs: leaseDefaultTtlMs,
    healthTimeoutMs: workloadHealthTimeoutMs,
    log: say,
  });
  // Runtime plane v9: alert webhook notifier. Reads the same budget-alert and
  // managed-infra faces; every delivery is signed and recorded.
  const alertNotifier = createAlertNotifier({
    store,
    budgetAlerts: () => workloadPlane.budgetAlerts(),
    managedInfra: () => managedInfra.summary(),
    workloads: () => workloadPlane.alertSignals(),
    fetchImpl: fetchImpl ?? undefined,
    now,
    timeoutMs: alertWebhookTimeoutMs,
    log: say,
  });
  // ── Sandbox execution plane (wanxing-sandbox-execution-plane) ────────────
  // 一会话一 pod：gVisor 用户态内核 + 每 lease 一个 PVC + warm pool + 稳定入口
  // + append-only 会话事件 + egress 审计。默认关闭：测试与本地不该碰 API server，
  // 生产靠 WANXING_SANDBOX_ENABLED=1 打开（关掉是显式 503，不是静默无沙箱）。
  const sandboxConfig = parseSandboxConfig(process.env);
  let sandboxStore = null;
  let sandboxPlane = null;
  if (sandboxConfig.enabled) {
    try {
      sandboxStore = createSandboxStore({ file: `${dataRoot}/sandbox.db`, pgUri: process.env.WANXING_PG_URI || undefined });
      const kube = createKubeClient({
        host: sandboxConfig.kube.host,
        port: sandboxConfig.kube.port,
        token: sandboxConfig.kube.token,
        ca: sandboxConfig.kube.ca,
        log: say,
      });
      sandboxPlane = createSandboxPlane({
        store: sandboxStore,
        kube,
        now,
        log: say,
        config: { ...sandboxConfig },
      });
      for (const t of sandboxConfig.templates) {
        try { sandboxPlane.registerTemplate(t); } catch (e) { say(`sandbox template ${t?.id}: ${e?.message ?? e}`); }
      }
      say(`sandbox plane enabled: ns=${sandboxConfig.namespace} templates=${sandboxPlane.listTemplates().length} warm_max=${sandboxConfig.poolMaxTotal}`);
    } catch (e) {
      say(`sandbox plane init failed: ${e?.message ?? e}`);
      sandboxPlane = null;
    }
  }

  const requireToken = (req, res) => {
    if (!ingestToken || req.headers.authorization !== `Bearer ${ingestToken}`) {
      res.status(401).json({ error: "fleet service credential required" });
      return false;
    }
    return true;
  };

  // Synthesized bookkeeping events enter through the same store, with
  // deterministic ids (stable per detection) so a retried synthesis can never
  // double-count.
  const bookEmit = (ev) => {
    store.insertMany([{ ...ev, id: ulid(), source: "bookkeeper", ingested_at: now() }], now());
  };

  // Agent health config (surface-silent-agent-failures 1.2): three INDEPENDENT
  // knobs. None is derived from a poll or rollup interval — a threshold is an
  // expression of patience, not of cadence (the two were conflated once and the
  // policy went inert).
  const healthCfg = {
    windowHours: Number(process.env.FLEET_HEALTH_WINDOW_HOURS ?? 24) || 24,
    failingMinConsecutive: Number(process.env.FLEET_HEALTH_FAILING_MIN ?? 3) || 3,
    degradedErrorRate: Number(process.env.FLEET_HEALTH_DEGRADED_RATE ?? 0.3),
    // flag-stalled-rhythm-agents: how many missed turns make "did not run" a
    // finding. Independent constant — 3 means "it should have fired at least
    // three times and fired zero".
    stallMinExpected: Number(process.env.FLEET_STALL_MIN_EXPECTED ?? 3),
  };
  // Transition memory (2.2): in-memory only — recomputed from the rollup after a
  // restart, and deduped on `since` so a restart cannot re-announce a known
  // outage. Deliberately not a table: this is derived state, not history.
  const healthMemory = new Map(); // agent → { health, since, lastErrorKind }

  // The pass itself (2.1/2.2): one computation over the rollup, emitting at most
  // one transition event per agent. It runs on the rollup cadence so a silent
  // outage is announced even when no one has a panel open; the board only reads
  // the cached result (refreshing when the cache is older than two intervals —
  // a fresh boot or a long-idle observer still answers correctly).
  let lastHealth = { at: 0, items: [] };

  // Retention observability (add-agent-led-multi-host-lease 0.3): a retention
  // policy that is NOT RUNNING must be distinguishable from one that ran and
  // found nothing to delete. `at` is the last SUCCESSFUL pass, `error` keeps the
  // last failure — otherwise a wedged DELETE looks exactly like a healthy empty
  // window, which is how the clause stayed unwired for days: the spec was right,
  // the caller was gone, and nothing anywhere said so.
  let lastRetention = { at: 0, rows: 0, error: null };

  function evaluateHealth() {
    const t = now();
    const hourKeys = [];
    for (let i = 0; i < healthCfg.windowHours; i++) hourKeys.push(hourKeyOf(t - i * 3_600_000));
    const rows = store.rollupRows(hourKeys);

    // Infrastructure identities are not agents. The rollup registers anything
    // that appears in an event stream (cell snapshots ride the same ingest), so
    // `cell:*` rows would otherwise be published as "silent agents" — pure
    // payload noise that dilutes the one list people are supposed to trust.
    const agentRows = rows.filter((r) => !String(r.agent ?? "").startsWith("cell:"));
    const pausedByAgent = new Map();
    // Billing parking counts as paused (add-agent-led-multi-host-lease 1.6): the
    // runner refuses every turn for a parked agent (`isParked`), so without this
    // it enters the rollup with zero turns and gets reported as a silent/failing
    // agent — noise invented by admitting the event, not a real outage.
    for (const e of store.kindSince(["paused", "resumed", "billing_parked", "billing_unparked"], t - healthCfg.windowHours * 3_600_000)) {
      pausedByAgent.set(e.agent, e.kind === "paused" || e.kind === "billing_parked"); // oldest→newest, last wins
    }
    // No pause/resumed record at all = never paused: a POSITIVE fact from an
    // explicit event family, not an inference from silence.
    for (const r of agentRows) if (!pausedByAgent.has(r.agent)) pausedByAgent.set(r.agent, false);

    // Declared rhythms (flag-stalled-rhythm-agents 2.2): the bookkeeper already
    // holds each registry entry, so this costs no extra request. An absent or
    // not-yet-polled bookkeeper simply means "nobody declares a rhythm" — the
    // distinction degrades to today's plain `silent`, never to a false alarm.
    //
    // fix-fleet-observer-silent-agents: the registry is also the POPULATION. An
    // agent that never fires writes zero rollup rows, so a rollup-only pass can
    // never judge it — exactly the silent/dead agent the board exists to flag.
    // Known agents missing from the rollup get a synthesized zero row, and their
    // registry pause flag is a positive fact (not "unread", which would skip).
    const rhythmMsByAgent = new Map();
    let known = null;
    try { known = bookkeeper?.knownSet?.() ?? null; } catch { known = null; }
    if (known && typeof known.forEach === "function") {
      const present = new Set(agentRows.map((r) => r.agent));
      known.forEach(({ entry, paused }, agentPath) => {
        const slug = slugFromPath(agentPath);
        if (!slug || slug.startsWith("cell:")) return;
        const ms = parseRhythmMs(entry?.metadata?.effective_rhythm);
        if (ms != null) rhythmMsByAgent.set(slug, ms);
        if (!pausedByAgent.has(slug)) pausedByAgent.set(slug, paused === true);
        if (!present.has(slug)) {
          agentRows.push({ agent: slug, hour: hourKeys[0], turns: 0, errors: 0, budget_kills: 0 });
          present.add(slug);
        }
      });
    }

    let rawCauseByAgent = new Map();
    if (statsStore && typeof statsStore.recentErrorKindByAgent === "function") {
      try { rawCauseByAgent = statsStore.recentErrorKindByAgent(t - healthCfg.windowHours * 3_600_000); }
      catch (e) { say(`health pass: stats cause read skipped (${e.message})`); }
    }
    // classify-turn-failure-causes 4.2: causeByAgent MUST map to authoritative
    // ERROR_KINDS before feeding health. Runner private names are not in the
    // authority list.
    const causeByAgent = new Map();
    for (const [agent, kind] of rawCauseByAgent) {
      causeByAgent.set(agent, toAuthoritativeErrorKind(kind));
    }
    const items = deriveFleetHealth(agentRows, {
      pausedByAgent,
      causeByAgent,
      failingMinConsecutive: healthCfg.failingMinConsecutive,
      degradedErrorRate: healthCfg.degradedErrorRate,
      now: t,
      rhythmMsByAgent,
      // The pass covers the whole window even for agents with a single
      // synthesized row (or a thin rollup); otherwise daily rhythms would be
      // read against a one-hour span and never reach the stall threshold.
      windowMs: healthCfg.windowHours * 3_600_000,
      stallMinExpected: healthCfg.stallMinExpected,
    }).map((h) => ({ ...h, window_hours: healthCfg.windowHours }));

    for (const h of items) {
      const before = healthMemory.get(h.agent);
      const wasFailing = before?.health === "failing";
      if (h.health === "failing" && !(wasFailing && before.since === h.since)) {
        store.insertMany([{
          id: ulid(), source: "observer", agent: h.agent, runner: null,
          kind: "agent_unhealthy", ts: t, ingested_at: t,
          payload: JSON.stringify({
            since: h.since, consecutive: h.consecutive,
            last_error_kind: h.lastErrorKind, window_hours: healthCfg.windowHours,
          }),
        }], t);
      } else if (h.health !== "failing" && wasFailing) {
        store.insertMany([{
          id: ulid(), source: "observer", agent: h.agent, runner: null,
          kind: "agent_healthy", ts: t, ingested_at: t,
          payload: JSON.stringify({
            since: before.since, recovered_as: h.health,
            last_error_kind: before.lastErrorKind ?? null, window_hours: healthCfg.windowHours,
          }),
        }], t);
      }
      healthMemory.set(h.agent, {
        health: h.health,
        since: h.health === "failing" ? h.since : (wasFailing ? before.since : null),
        lastErrorKind: h.lastErrorKind ?? before?.lastErrorKind ?? null,
      });
    }
    lastHealth = { at: t, items };
    return items;
  }

  // Read face: cached, refreshed when older than two rollup intervals.
  function healthSnapshot() {
    if (now() - lastHealth.at >= 2 * rollupIntervalMs) {
      try { return evaluateHealth(); } catch (e) { say(`health pass failed: ${e.message}`); }
    }
    return lastHealth.items;
  }
  // Retention snapshot: public read face for the pass below. Never throws —
  // /healthz is the readinessProbe, and a retention problem MUST NOT take the
  // pod out of the rotation. It reports the condition instead of failing on it.
  function retentionSnapshot() {
    const t = now();
    const intervalMs = Math.max(1, rollupIntervalMs);
    const ageMs = lastRetention.at ? t - lastRetention.at : null;
    const state = lastRetention.error
      ? "failing"
      : ageMs == null
        ? "never"
        : ageMs > 3 * intervalMs
          ? "stale"
          : "ok";
    return {
      state, // ok | stale | never | failing — "never" is the unwired-policy case
      retained_at: lastRetention.at || null,
      retained_rows: lastRetention.rows,
      age_ms: ageMs,
      error: lastRetention.error,
      window_ms: retentionMs,
    };
  }

  // Runner liveness (add-agent-led-multi-host-lease 2.x) ──────────────────────
  //
  // The board used to derive "a runner is gone" from its key disappearing out of
  // a 30-minute window (`kindSince(["runner_stats"], t-30m)`), which is not a
  // fact but an absence — and absence is exactly what a quiet, healthy runner
  // also produces. Consumers then rendered "no presence", the same value a
  // never-registered runner gets. This pass answers the question directly:
  // when did we last hear from it, how many beats did we get, and is that
  // silence normal or a loss.
  //
  // Thresholds are injected, not guessed from the observer's own cadence: the
  // beat belongs to the RUNNER (default 30s there), and the observer must not
  // assume its own rollup interval describes someone else's heartbeat.
  const runnerStaleMs = Math.max(1_000, Number(runnerSilenceMs) || 5 * 60_000) / 3;
  const runnerLostMs = Math.max(runnerStaleMs, Number(runnerSilenceMs) || 5 * 60_000);

  function runnerLiveness() {
    const t = now();
    // Look back over the whole retention window: a runner that died 40 minutes
    // ago must still be named as "lost", not omitted because it fell outside a
    // short window. Aggregated in SQL, so the cost is one GROUP BY.
    const rows = store.runnerLastSeen({ sinceMs: t - retentionMs });
    const out = {};
    for (const r of rows) {
      const ageMs = Math.max(0, t - Number(r.last_seen_at ?? t));
      out[r.runner] = {
        last_seen_at: Number(r.last_seen_at) || null,
        age_ms: ageMs,
        beats: Number(r.beats) || 0,
        // Three states, never two: "ok" is a fresh beat, "stale" is late but
        // inside tolerance, "lost" is silence we are willing to call a loss.
        // None of them may collapse into "absent".
        presence: ageMs <= runnerStaleMs ? "ok" : ageMs <= runnerLostMs ? "stale" : "lost",
      };
    }
    return out;
  }

  // Collector liveness (collector-delivery-failure-visibility): same three-state
  // vocabulary as the runner face, but keyed by collector fingerprint and gated
  // on the collector's own cadence (collectorSilenceMs), not the runner's 30s.
  const cs = Math.max(60_000, Number(collectorStaleMs) || 1.5 * 3600_000);
  const cl = Math.max(cs, Number(collectorLostMs) || 3 * 3600_000);
  function collectorLiveness() {
    if (!statsStore) return {};
    const t = now();
    let rows = [];
    try { rows = statsStore.collectorLastSeen({ sinceMs: t - retentionMs }); }
    catch (e) { say(`collector liveness unavailable (${e.message})`); return {}; }
    const out = {};
    for (const r of rows) {
      const ageMs = Math.max(0, t - Number(r.last_seen_at ?? t));
      out[r.fingerprint] = {
        collector: r.fingerprint,
        last_seen_at: Number(r.last_seen_at) || null,
        age_ms: ageMs,
        presence: ageMs <= cs ? "ok" : ageMs <= cl ? "stale" : "lost",
      };
    }
    return out;
  }

  // Work-lease read face (add-agent-led-multi-host-lease Phase 4) ─────────────
  //
  // The three kinds are pre-registered in store.js but NO sender exists yet, so
  // this must answer honestly on an empty stream instead of returning zeros that
  // read as "no leases are stuck". An empty stream and a healthy stream are
  // different facts and only one of them means anything.
  const LEASE_KINDS = ["lease.claimed", "lease.renewed", "lease.expired"];
  function leaseSnapshot(windowMs = 24 * 3600_000) {
    const t = now();
    const rows = store.kindSince(LEASE_KINDS, t - windowMs);
    const units = new Map(); // unit → latest event
    let expired = 0;
    for (const e of rows) {
      if (e.kind === "lease.expired") expired += 1;
      const unit = e.payload?.unit ?? e.payload?.work_unit ?? null;
      if (!unit) continue;
      const prev = units.get(unit);
      if (!prev || Number(e.ts) >= Number(prev.ts)) units.set(unit, e);
    }
    const items = [...units.values()]
      .map((e) => ({
        unit: e.payload?.unit ?? e.payload?.work_unit ?? null,
        state: e.kind.slice("lease.".length), // claimed | renewed | expired
        holder: e.payload?.holder ?? null,
        attempt: e.payload?.attempt ?? null,
        at: Number(e.ts) || null,
        age_ms: Math.max(0, t - Number(e.ts || t)),
      }))
      .sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    return {
      available: rows.length > 0, // false = no sender yet / nothing ever ran
      events: rows.length,
      expired_in_window: expired,
      active: items.filter((i) => i.state !== "expired").length,
      units: items.slice(0, 20),
      window_ms: windowMs,
    };
  }

  const bookkeeper = registryUrl
    ? createBookkeeper({ registryUrl, token: registryToken, fetchImpl, now, emit: bookEmit, log: say, intervalMs: pollIntervalMs })
    : null;

  const app = express();
  // Slow-request log: the event loop is single-threaded, so the handler that
  // arrives just after a >3s block pays the wait and shows up here. Without
  // this, "liveness timed out" is the only trace a block ever leaves.
  app.use((req, res, next) => {
    const t0 = Date.now();
    res.on("finish", () => {
      const ms = Date.now() - t0;
      if (ms >= slowRequestMs) say(`slow request ${req.method} ${req.path} ${ms}ms`);
    });
    next();
  });
  app.use(express.json({ limit: "4mb" }));

  app.post("/ingest", (req, res) => {
    if (!requireToken(req, res)) return;
    const events = req.body?.events;
    if (!Array.isArray(events) || events.length === 0 || events.length > 5000) {
      return res.status(400).json({ error: "events must be a non-empty array (≤5000)" });
    }
    for (const e of events) {
      if (!isValidEventShape(e)) {
        return res.status(400).json({ error: `invalid event: ${JSON.stringify(e)?.slice(0, 200)}` });
      }
    }
    const inserted = store.insertMany(events, now());
    // Stats double-write (add-stats-plane-v1 D2): observation stays the SLA;
    // a stats failure counts a gap and never blocks the ingest response.
    try {
      const usageRows = [];
      for (const e of events) {
        if (e.kind !== "turn_ended") continue;
        // record-model-on-turn-records: a known model with an unreported token
        // count (ACP usage gap) still lands a row — 0 counts are flagged
        // tokens_known=0, never passed off as a real zero-consumption turn.
        const model = String(e.payload?.model ?? "").trim();
        // null/undefined are "not reported" — Number(null) would be 0, which
        // must not masquerade as a real zero-token turn.
        const rawTokens = e.payload?.tokens;
        const tokensKnown = rawTokens != null && Number.isFinite(Number(rawTokens));
        const duration = Number.isFinite(Number(e.payload?.duration_ms)) ? Number(e.payload.duration_ms) : null;
        const leaseId = nullableText(e.payload?.lease_id);
        const attempt = nullableAttempt(e.payload?.attempt);
        const credentialLane = nullableText(e.payload?.credential_lane);
        const queueMs = latencyField(e.payload, "queue");
        const spawnMs = latencyField(e.payload, "spawn");
        const firstTokenMs = latencyField(e.payload, "first_token");
        const toolsMs = latencyField(e.payload, "tools");
        const settleMs = latencyField(e.payload, "settle");
        // A turn with only capacity facts (duration/lane/lease) is still a
        // real turn row even when the ACP usage block is absent.
        const hasCapacity = [duration, leaseId, attempt, credentialLane, queueMs, spawnMs, firstTokenMs, toolsMs, settleMs].some((v) => v !== null);
        if (!tokensKnown && !model && !hasCapacity) continue;
        usageRows.push({
          id: `evt:${e.id}`,
          ts: Number(e.ts),
          agent: e.agent,
          pack: packOfAgent(e.agent),
          // actual model used this turn (runner emits model; older runners → "" bucket)
          model,
          session: e.payload?.session ?? null,
          harness: String(e.payload?.harness ?? "unknown"),
          source: "fleet",
          basis: "estimated",
          turn_kind: e.payload?.turn_kind ?? null,
          outcome: e.payload?.outcome ?? null,
          tokens_in: 0,
          tokens_out: tokensKnown ? Number(rawTokens) || 0 : 0,
          tokens_known: tokensKnown ? 1 : 0,
          cache_read: 0,
          cache_write: 0,
          duration_ms: duration,
          error_kind: typeof e.payload?.error_kind === "string" ? e.payload.error_kind : null,
          // Capacity reader fields: NULL = unknown, never 0.
          lease_id: leaseId,
          attempt,
          credential_lane: credentialLane,
          queue_ms: queueMs,
          spawn_ms: spawnMs,
          first_token_ms: firstTokenMs,
          tools_ms: toolsMs,
          settle_ms: settleMs,
        });
      }
      if (usageRows.length) statsStore.recordUsage(usageRows);
    } catch (e) {
      statsGaps += 1;
      say(`stats write gap #${statsGaps}: ${e.message}`);
    }
    const body = { accepted: inserted, duplicates: events.length - inserted };
    const st = statsStatus();
    if (st.state === "degraded") {
      // Event acceptance is still real (observation store), but the stats
      // plane is queued-not-persisted and must say so instead of implying ok.
      body.stats = { state: "degraded", degraded: true, reason: st.reason ?? null, pending: st.pending ?? null };
    }
    res.json(body);
  });

  // ── Local collector ingest: fsc_ token, stats-only (never touches the
  // observation kind set). Events carry harness usage blocks, basis=estimated.
  app.post("/ingest/local", (req, res) => {
    const pre = statsStatus();
    if (pre.state === "degraded") {
      // Cannot verify collector tokens or persist rows while degraded; return
      // 503 so the collector keeps its offset and retries later (no fake ok).
      return res.status(503).json({ ...statsDegradedBody(null), queued: false });
    }
    const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    let tokenOk = false;
    try { tokenOk = statsStore.verifyCollectorToken(token); }
    catch (e) {
      if (isStatsStoreDegradedError(e)) return res.status(503).json({ ...statsDegradedBody(e), queued: false });
      return res.status(500).json({ error: "stats store failed" });
    }
    if (!tokenOk) {
      return res.status(401).json({ error: "collector token required" });
    }
    const events = req.body?.events;
    // Heartbeat: an empty batch is a valid "I'm alive, nothing new" beat —
    // never 400. We record the collector seen on every beat so "collector
    // missing" is distinguishable from "collector running with no traffic".
    if (!Array.isArray(events) || events.length > 5000) {
      return res.status(400).json({ error: "events must be an array (≤5000)" });
    }
    try { statsStore.recordCollectorSeen(collectorFingerprint(token), Date.now()); } catch { /* heartbeat must not fail the ingest */ }
    const rows = [];
    let skipped = 0;
    for (const e of events) {
      if (!e || !Number.isFinite(Number(e.ts)) || !Number.isFinite(Number(e.tokens_out ?? e.tokens_in))) { skipped += 1; continue; }
      rows.push({
        id: String(e.id ?? `loc:${e.ts}:${e.session ?? ""}:${rows.length}`),
        ts: Number(e.ts),
        agent: `local:${e.harness ?? "unknown"}`,
        pack: "local",
        model: String(e.model ?? ""),
        session: e.session ?? null,
        harness: String(e.harness ?? "unknown"),
        source: "local",
        basis: "estimated",
        turn_kind: e.turn_kind ?? null,
        outcome: e.outcome ?? null,
        tokens_in: Number(e.tokens_in) || 0,
        tokens_out: Number(e.tokens_out) || 0,
        cache_read: Number(e.cache_read) || 0,
        cache_write: Number(e.cache_write) || 0,
        duration_ms: Number.isFinite(Number(e.duration_ms)) ? Number(e.duration_ms) : null,
      });
    }
    let stored = 0;
    try { stored = statsStore.recordUsage(rows); }
    catch (e) {
      if (isStatsStoreDegradedError(e)) return res.status(503).json({ ...statsDegradedBody(e), queued: rows.length > 0 });
      return res.status(500).json({ error: "stats store failed" });
    }
    const after = statsStatus();
    if (after.state === "degraded") {
      // Rows were appended to the pending-write queue, not persisted. 503
      // keeps the collector offset un-advanced so a retry is idempotent.
      return res.status(503).json({
        ...statsDegradedBody(null),
        stored: 0,
        queued: rows.length > 0,
        queued_rows: rows.length,
        pending: after.pending ?? 0,
      });
    }
    res.json({ stored, skipped, beat: events.length === 0 });
  });

  // ── Stats API (add-stats-plane-v1): every figure carries (source, basis);
  // the server never merges calibers into one number.
  const statsSince = (req) => {
    const days = Math.min(Math.max(Number.parseInt(String(req.query.days ?? "7"), 10) || 7, 1), 400);
    return now() - days * 86_400_000;
  };
  // Degraded reads return 503 with the reason instead of an empty 200 payload
  // that would read as "zero usage".
  const statsRoute = (build) => (req, res) => {
    if (!requireToken(req, res)) return;
    try { res.json(build(req)); }
    catch (e) {
      if (isStatsStoreDegradedError(e)) return res.status(503).json(statsDegradedBody(e));
      say(`stats read failed: ${e.message}`);
      res.status(500).json({ error: "stats store failed" });
    }
  };
  app.get("/api/fleet/v1/stats/status", (req, res) => {
    if (!requireToken(req, res)) return;
    const snap = degradedSnapshot();
    res.json({ ok: !snap.degraded, ...snap });
  });
  app.get("/api/fleet/v1/stats/overview", statsRoute((req) => {
    const since = statsSince(req);
    return { since, ...statsStore.overview(since) };
  }));
  app.get("/api/fleet/v1/stats/by-agent", statsRoute((req) => {
    const since = statsSince(req);
    return { since, source_basis_rule: "figures never merged across calibers", rows: statsStore.grouped(since, "agent") };
  }));
  app.get("/api/fleet/v1/stats/by-model", statsRoute((req) => {
    const since = statsSince(req);
    return { since, rows: statsStore.grouped(since, "model") };
  }));
  app.get("/api/fleet/v1/stats/by-harness", statsRoute((req) => {
    const since = statsSince(req);
    return { since, rows: statsStore.byHarness(since) };
  }));
  app.get("/api/fleet/v1/stats/daily", statsRoute((req) => {
    const since = statsSince(req);
    return {
      since,
      fleet: statsStore.daily(since),
      sub2api: { basis: "billed", rows: statsStore.sub2apiDaily(since) },
    };
  }));

  // ── Rollup pass (wanxing-storage-longevity 1.1): PROGRESS-DRIVEN. The old
  // pass recomputed a fixed window (current hour + boot 48h), so downtime
  // beyond 48h left permanent holes. Now: start = the stored
  // `rollup_progress_hour` (missing/first-run → now − retention, naturally
  // bounded), end = the current hour; each completed bucket advances the
  // progress row INSIDE the same transaction that writes it, so a kill
  // mid-pass resumes exactly where it stopped and re-runs are idempotent
  // overwrites. The cap (≤ retention window) also bounds a corrupt/rewound
  // clock from triggering a full-history rescan.
  const ROLLUP_PROGRESS_KEY = "rollup_progress_hour";
  //
  // Async since rollout-catchup-yield: the catch-up loop walks up to the whole
  // retention window (336 hourly buckets on a 14d window) and each bucket runs
  // several PG statements through the synchronous pg driver — every statement
  // blocks the main thread. Yielding after each bucket keeps /healthz answerable
  // while a backlog is being walked (a caught-up pass yields 3 times: ~1ms each).
  let lastFullRollupAt = 0;
  async function rollupPass(bootWindowHours = 3) {
    const t = now();
    const currentHour = hourKeyOf(t);
    const prevHour = hourKeyOf(t - 3600_000);
    const stored = store.metaGet(ROLLUP_PROGRESS_KEY);
    let startHour = stored;
    if (!startHour) {
      // First run / progress lost: the retention window is the oldest data
      // that can still exist — nothing older can be recomputed anyway.
      const floor = new Date(t - retentionMs).toISOString().slice(0, 13) + ":00";
      startHour = floor;
    }
    // Fast path: fully caught up → the current (incomplete) hour every pass,
    // plus the trailing 2-hour late-arrival repair once per rollupFullEveryMs.
    // Recomputing all 3 buckets every 60s pass was the dominant sync-PG block
    // in prod (rollup_ms 2.3–3.7s per pass, one bucket ≈1s+ in a single
    // synchronous stretch inside rollupHour).
    if (startHour >= prevHour) {
      const fullDue = t - lastFullRollupAt >= rollupFullEveryMs;
      const hours = new Set([currentHour]);
      if (fullDue) {
        hours.add(prevHour);
        hours.add(hourKeyOf(t - 2 * 3600_000));
      }
      let n = 0;
      for (const hk of hours) {
        const s = Date.parse(hk.slice(0, 13) + ":00:00Z");
        n += store.rollupHour(hk, s, s + 3600_000);
        await yieldToEventLoop();
      }
      if (fullDue) lastFullRollupAt = t;
      store.metaSet(ROLLUP_PROGRESS_KEY, prevHour);
      return { hours: hours.size, agents: n, catchUp: 0, full: fullDue };
    }
    // Catch-up: walk every hour bucket from progress → prevHour, capped at
    // the retention window (a rewound clock must not trigger a rescan past
    // retained data). Each bucket's rows + the progress advance share one
    // transaction (rollupHourCommit).
    const capHours = Math.ceil(retentionMs / 3600_000);
    let s = Date.parse(startHour.slice(0, 13) + ":00:00Z");
    const end = Date.parse(prevHour.slice(0, 13) + ":00:00Z");
    let n = 0, done = 0;
    while (s <= end && done < capHours) {
      const hk = hourKeyOf(s);
      n += store.rollupHourCommit(hk, s, s + 3600_000, ROLLUP_PROGRESS_KEY, hk);
      s += 3600_000;
      done += 1;
      await yieldToEventLoop();
    }
    // The final commit above also advanced progress to prevHour; the current
    // (incomplete) hour gets its routine idempotent recompute outside progress.
    {
      const sk = Date.parse(currentHour.slice(0, 13) + ":00:00Z");
      n += store.rollupHour(currentHour, sk, sk + 3600_000);
    }
    lastFullRollupAt = t; // catch-up just rebuilt every bucket through prevHour
    if (done >= capHours && s <= end) {
      say(`rollup catch-up hit the ${capHours}h retention cap — progress advanced to ${hourKeyOf(s - 3600_000)}`);
    }
    return { hours: done + 1, agents: n, catchUp: done };
  }

  // One maintenance beat = rollup → health → stats hygiene → retention. Named
  // and exported so tests drive it by hand (same convention as `rollupPass` and
  // `evaluateHealth`): a pass that can only run on a 60s timer is a pass that
  // cannot be tested, which is how the retention call went missing.
  //
  // Async since event-loop-friendly-maintenance: retention expires the backlog
  // in bounded batches with a yield between them. A single DELETE of the 14-day
  // backlog (135k rows, measured 3.3s) blocked /healthz past the 3s liveness
  // timeout, so the pod was killed mid-pass, rolled back the DELETE, restarted
  // and was killed again — the expiry could never finish and ingest died with it.
  let maintenanceRunning = false;
  let lastMaintenance = null;
  async function maintenancePass() {
    if (maintenanceRunning) return;
    maintenanceRunning = true;
    const mt0 = Date.now();
    const stage = {};
    let a = mt0;
    try {
    // Pending stats writes queued while PG was unavailable are retried first
    // on the maintenance cadence; recovery is reported in the log and status.
    const stBefore = statsStatus();
    if (typeof statsStore.flushPending === "function"
        && (stBefore.state === "degraded" || (stBefore.pending ?? 0) > 0)) {
      try {
        const flushed = statsStore.flushPending();
        if (flushed.flushed > 0 || flushed.state === "ok") {
          say(`stats pending flush: ${flushed.flushed} write(s), state=${flushed.state}${flushed.reason ? `, reason=${flushed.reason}` : ""}`);
        }
      } catch (e) { say(`stats pending flush failed: ${e.message}`); }
    }
    stage.flush_ms = Date.now() - a; a = Date.now();
    try { await rollupPass(); } catch (e) { say(`rollup failed: ${e.message}`); }
    stage.rollup_ms = Date.now() - a; a = Date.now();
    await yieldToEventLoop();
    // Health rides the rollup cadence, NOT the board read: a silently-failing
    // agent must be announced even when nobody opens a panel. Board reads only
    // refresh it when the cached pass is older than two intervals.
    try { evaluateHealth(); } catch (e) { say(`health pass failed: ${e.message}`); }
    stage.health_ms = Date.now() - a; a = Date.now();
    await yieldToEventLoop();
    // Stats hygiene rides along: daily rollup for yesterday+today + detail prune.
    // Skipped while degraded — rollupDay/pruneDetail require the PG store.
    if (statsStatus().state !== "degraded") {
      try {
        const dayNow = new Date(now()).toISOString().slice(0, 10);
        statsStore.rollupDay(dayNow);
        await yieldToEventLoop();
        statsStore.rollupDay(new Date(now() - 86_400_000).toISOString().slice(0, 10));
        await yieldToEventLoop();
        statsStore.pruneDetail(now());
      } catch (e) { say(`stats rollup failed: ${e.message}`); }
    }
    stage.stats_ms = Date.now() - a; a = Date.now();
    await yieldToEventLoop();
    // Retention rides the same cadence (fleet-observability: raw events expire
    // after `retentionMs`, hour rollups stay forever). This call was lost when
    // the timer was rewritten in 20fcb86 — `store.retain()` survived with no
    // caller, the events table grew unbounded, and nothing looked wrong. Bound
    // it here so the pass and the policy share one clock. Batched: see above.
    try {
      let retainedRows = 0;
      for (;;) {
        const n = store.retain(now(), retentionMs, { limit: retentionBatchRows });
        retainedRows += n;
        if (n < retentionBatchRows) break;
        await yieldToEventLoop();
      }
      lastRetention = { at: now(), rows: retainedRows, error: null };
    } catch (e) {
      lastRetention = { ...lastRetention, error: e.message };
      say(`retention failed: ${e.message}`);
    }
    stage.retention_ms = Date.now() - a; a = Date.now();
    } finally {
      lastMaintenance = { at: now(), total_ms: Date.now() - mt0, ...stage };
      if (lastMaintenance.total_ms >= slowMaintenanceMs) say(`maintenance pass slow: ${JSON.stringify(lastMaintenance)}`);
      maintenanceRunning = false;
    }
  }

  const rollupTimer = setInterval(() => { maintenancePass().catch((e) => say(`maintenance pass failed: ${e?.message ?? e}`)); }, rollupIntervalMs);
  rollupTimer.unref?.();

  // ── sub2api pull (add-stats-plane-v1 D3): hourly, read-only admin API,
  // billed caliber only. Failure = stale flag, never a block.
  const sub2apiPull = async () => {
    if (!sub2api?.baseUrl || !sub2api?.token) return;
    const fetchFn = fetchImpl ?? fetch;
    const days = 2; // re-pull the sliding window (idempotent upsert)
    // The endpoint is one row PER REQUEST, and the writer upserts on
    // (day, bucket, kind) with a plain SET — so rows must be aggregated here
    // before writing, or each bucket would keep only its last request.
    const agg = new Map();
    let seen = 0;
    for (let i = 0; i < days; i++) {
      const day = new Date(now() - i * 86_400_000).toISOString().slice(0, 10);
      let page = 1;
      // Measured 2026-10-19: this endpoint reports `total`/`pages` RELATIVE to
      // the requested page (page 1 → total 201, page 2 → 401, page 3 → 601), so
      // neither field is a real total. The only sound stop condition is an
      // empty/short page; MAX_PAGES is a safety valve, not the window.
      const PAGE_SIZE = 200;
      // Measured 2026-10-19: production runs ~119k requests/day = 597 pages at
      // this page size, and the volume keeps growing. The cap is a safety valve
      // against a malformed `items` loop, not the expected window — a full
      // 2-day sweep is ~1.2k requests (~3 min) once an hour, which the local
      // admin API absorbs comfortably.
      const MAX_PAGES = 2000; // 400k requests/day ceiling
      for (; page <= MAX_PAGES; page++) {
        const url = `${sub2api.baseUrl.replace(/\/+$/, "")}/api/v1/admin/usage?start=${day}&end=${day}&page=${page}&page_size=${PAGE_SIZE}`;
        let resp;
        try {
          // sub2api authenticates /api/v1/admin/* with x-api-key (not Bearer) —
          // see wanxing-facade/lib/sub2api-admin.js; Bearer returns 401 INVALID_TOKEN.
          resp = await fetchFn(url, { headers: { "x-api-key": sub2api.token } });
        } catch (e) {
          say(`sub2api pull failed (${day}): ${e.message}`); return;
        }
        if (!resp.ok) { say(`sub2api pull ${resp.status} (${day}) — staying stale`); return; }
        let body;
        try { body = await resp.json(); } catch { say(`sub2api pull bad json (${day})`); return; }
        if (body && typeof body.code === "number" && body.code !== 0) {
          say(`sub2api pull code ${body.code} (${day}): ${body.message ?? ""} — staying stale`); return;
        }
        const items = Array.isArray(body?.data) ? body.data : Array.isArray(body?.data?.items) ? body.data.items : Array.isArray(body?.items) ? body.items : null;
        if (!items) { say(`sub2api pull unknown shape (${day}) — mapper needs a look`); return; }
        seen += items.length;
        for (const it of items) {
          const r = mapSub2apiRow(it, day);
          // Currency is part of the identity (fix-fleet-observer-cost-currency):
          // CNY and USD never sum into one number. NULL/unknown is its own slot.
          const k = `${r.day}|${r.bucket}|${r.kind}|${r.currency ?? ""}`;
          const prev = agg.get(k);
          if (!prev) { agg.set(k, { ...r }); continue; }
          prev.tokens_in += r.tokens_in;
          prev.tokens_out += r.tokens_out;
          prev.requests += r.requests;
          const c = Number(r.cost);
          if (Number.isFinite(c)) prev.cost = String((Number(prev.cost) || 0) + c);
          prev.cost_gap = prev.cost_gap || r.cost_gap;
        }
        if (items.length < PAGE_SIZE) break; // last page
      }
      if (page > MAX_PAGES) say(`sub2api pull hit the ${MAX_PAGES}-page ceiling (${day}) — daily volume exceeded the window`);
      else say(`sub2api pull ${day}: ${page - 1} page(s)`);
    }
    const rows = [...agg.values()];
    if (rows.length) {
      statsStore.recordSub2apiDay(rows, now());
      if (statsStatus().state === "degraded") say(`sub2api pull queued (stats degraded): ${rows.length} bucket(s), ${seen} request row(s)`);
      else say(`sub2api pull ok: ${rows.length} bucket(s), ${seen} request row(s)`);
    }
  };
  const managedInfraTimer = setInterval(() => {
    managedInfra.refreshAll().catch((e) => say(`managed-infra probe error: ${e?.message ?? e}`));
  }, managedInfraIntervalMs);
  managedInfraTimer.unref?.();
  // Probe once shortly after boot: readings survive restarts, but a fresh
  // deployment should not show a stale status until the first full interval.
  const bootManagedInfraProbe = setTimeout(() => {
    managedInfra.refreshAll().catch((e) => say(`managed-infra probe error: ${e?.message ?? e}`));
  }, 8_000);
  bootManagedInfraProbe.unref?.();
  // Runtime plane timers: lease expiry sweeper (so a killed runner's lease is
  // reclaimed without waiting for a read) and periodic workload health probes.
  const leaseSweepTimer = setInterval(() => {
    try {
      const n = workloadPlane.sweepLeases();
      if (n > 0) say(`runtime leases expired+reclaimed: ${n}`);
    } catch (e) {
      say(`lease sweep error: ${e?.message ?? e}`);
    }
  }, leaseSweepIntervalMs);
  leaseSweepTimer.unref?.();
  const workloadHealthTimer = setInterval(() => {
    workloadPlane.refreshHealthAll().catch((e) => say(`workload health probe error: ${e?.message ?? e}`));
  }, workloadHealthIntervalMs);
  workloadHealthTimer.unref?.();
  const bootWorkloadHealthProbe = setTimeout(() => {
    workloadPlane.refreshHealthAll().catch((e) => say(`workload health probe error: ${e?.message ?? e}`));
  }, 10_000);
  bootWorkloadHealthProbe.unref?.();
  const alertDispatchTimer = setInterval(() => {
    if (!workloadPlane.capabilityEnabled("alert_webhooks")) return;
    alertNotifier.dispatchAll()
      .then((r) => {
        if (r.attempted > 0) say(`alert webhooks: evaluated ${r.evaluated}, attempted ${r.attempted}, delivered ${r.delivered}, failed ${r.failed}, skipped ${r.skipped}`);
      })
      .catch((e) => say(`alert webhook dispatch error: ${e?.message ?? e}`));
  }, alertWebhookIntervalMs);
  alertDispatchTimer.unref?.();
  const bootAlertDispatch = setTimeout(() => {
    if (!workloadPlane.capabilityEnabled("alert_webhooks")) return;
    alertNotifier.dispatchAll().catch((e) => say(`alert webhook dispatch error: ${e?.message ?? e}`));
  }, 15_000);
  bootAlertDispatch.unref?.();
  const sub2apiTimer = setInterval(() => { sub2apiPull().catch((e) => say(`sub2api pull error: ${e.message}`)); }, 3600_000);
  sub2apiTimer.unref?.();
  // Pull once at boot: an hourly-only schedule leaves the billed caliber empty
  // for up to an hour after every rollover (observed 2026-10-19).
  const bootPull = setTimeout(() => { sub2apiPull().catch((e) => say(`sub2api pull error: ${e.message}`)); }, 5_000);
  bootPull.unref?.();
  // Sandbox 控制器循环：把 pod 真实状态抄回 lease、保温 warm pool、回收过期租约。
  // 3s 一次的节流读取（list+get）在 cheap 集群量级下无压力；真实上限由
  // WANXING_SANDBOX_TICK_SECS 控制。
  const sandboxTimer = sandboxPlane
    ? setInterval(() => {
      sandboxPlane.tick().catch((e) => say(`sandbox tick error: ${e?.message ?? e}`));
    }, sandboxConfig.tickIntervalMs)
    : null;
  sandboxTimer?.unref?.();
  const bootSandboxTick = sandboxPlane
    ? setTimeout(() => { sandboxPlane.tick().catch((e) => say(`sandbox tick error: ${e?.message ?? e}`)); }, 5_000)
    : null;
  bootSandboxTick?.unref?.();

  let booted = false;

  // ── Observation API ───────────────────────────────────────────────────────
  // Residency billing aggregate (add-residency-resource-billing): the deployer
  // bill reads HERE, never the raw 14-day stream. Missing hours/days surface as
  // counts the caller can compare against the window — never as zero usage.
  app.get("/api/fleet/v1/resources", (req, res) => {
    if (!requireToken(req, res)) return;
    const t = now();
    const to = Number(req.query.to) || t;
    const from = Number(req.query.from) || t - 30 * 86_400_000;
    const rows = store.resourcesBetween(from, to).map((r) => ({
      agent: r.agent,
      mem_gb_hours: Number((r.memMbMs / 1024 / 3_600_000).toFixed(6)),
      cpu_hours: Number((r.cpuMs / 3_600_000).toFixed(6)),
      hours_with_data: r.hoursWithData,
      shared_samples: r.sharedSamples,
      storage_gb_days: Number((r.storageBytes / 1e9).toFixed(6)),
      days_with_data: r.daysWithData,
      // Hosted-workspace storage roots carry their deployer here (they are not
      // agents, so agent→deployer bookkeeping cannot attribute them). Null for
      // ordinary agent rows, which keep using bookkeeping.
      deployer: r.deployer ?? null,
    }));
    res.json({ from, to, agents: rows });
  });
  // ── Capacity read face (fleet-capacity-readers D4 + wanxing-capacity-columns)
  // Rollup gives window turns/qps/avg/cold-wake; stats usage_rows give the
  // latched latency segments (queue/spawn/first_token/tools/settle averages)
  // and a reconstructed peak queue depth. Every field that has no measured
  // source is null AND named in `unknowns`; a null never renders as a zero.
  const capacitySnapshot = (t, windowMs = 2 * 3600_000) => {
    const windowSeconds = Math.round(windowMs / 1000);
    const hourKeys = [];
    for (let i = 0; i < Math.max(1, Math.round(windowMs / 3600_000)); i++) hourKeys.push(hourKeyOf(t - i * 3600_000));
    const rows = store.rollupRows(hourKeys);
    const hRows = store.rollupHarnessRows(hourKeys);
    const turns = rows.reduce((n, r) => n + (Number(r.turns) || 0), 0);
    const errors = rows.reduce((n, r) => n + (Number(r.errors) || 0), 0);
    const agents = new Set(rows.map((r) => r.agent)).size;
    // Weighted mean of hourly means, weighted by each hour's turns. Hours with
    // a null avg_turn_ms contribute no weight (unknown is not zero).
    let durWeight = 0;
    let durSum = 0;
    let coldKnown = false;
    let cold = 0;
    let warm = 0;
    for (const r of rows) {
      if (r.avg_turn_ms != null && Number(r.turns) > 0) {
        durWeight += Number(r.turns);
        durSum += Number(r.avg_turn_ms) * Number(r.turns);
      }
      if (r.cold_wakes != null || r.warm_wakes != null) {
        coldKnown = true;
        cold += Number(r.cold_wakes) || 0;
        warm += Number(r.warm_wakes) || 0;
      }
    }
    const avgTurnMs = durWeight > 0 ? Math.round(durSum / durWeight) : null;
    const qps = turns > 0 ? Number((turns / windowSeconds).toFixed(4)) : null;
    const coldWakes = coldKnown ? cold : null;
    const warmWakes = coldKnown ? warm : null;
    const coldWakeRatio = coldKnown && cold + warm > 0 ? Number((cold / (cold + warm)).toFixed(4)) : null;
    let lease = null;
    try { lease = statsStore.leaseCoverage(t - windowMs); }
    catch (e) { say(`capacity: lease coverage unavailable (${e.message})`); lease = null; }
    let seg = null;
    try { seg = statsStore.capacitySegments(t - windowMs); }
    catch (e) { say(`capacity: latency segments unavailable (${e.message})`); seg = null; }
    const latencySegments = ["queue_ms", "spawn_ms", "first_token_ms", "tools_ms", "settle_ms"];
    const latencyMs = {};
    for (const k of latencySegments) latencyMs[k] = seg?.latency_ms?.[k] ?? null;
    const queueDepth = seg?.queue_depth ?? null;
    const byHarness = hRows.map((r) => ({
      hour: r.hour,
      harness: r.harness,
      turns: Number(r.turns) || 0,
      errors: Number(r.errors) || 0,
      p50_ms: r.p50_ms ?? null,
      p95_ms: r.p95_ms ?? null,
      cold_wakes: r.cold_wakes ?? null,
      warm_wakes: r.warm_wakes ?? null,
    }));
    const unknowns = [];
    if (qps == null) unknowns.push("qps");
    if (avgTurnMs == null) unknowns.push("avg_turn_ms");
    if (!coldKnown) unknowns.push("cold_wakes", "warm_wakes", "cold_wake_ratio");
    if (lease == null) unknowns.push("lease_coverage");
    for (const k of latencySegments) if (latencyMs[k] == null) unknowns.push(`latency.${k}`);
    if (queueDepth == null) unknowns.push("queue_depth");
    if (!byHarness.length) unknowns.push("by_harness");
    return {
      window: "2h",
      window_seconds: windowSeconds,
      generated_at: t,
      agents,
      turns,
      qps,
      avg_turn_ms: avgTurnMs,
      errors,
      cold_wakes: coldWakes,
      warm_wakes: warmWakes,
      cold_wake_ratio: coldWakeRatio,
      by_harness: byHarness,
      lease_coverage: lease == null ? null : { total: lease.total, leased: lease.leased, ratio: Number(lease.ratio.toFixed(4)) },
      latency_ms: latencyMs,
      queue_depth: queueDepth,
      unknowns,
    };
  };

  app.get("/api/fleet/v1/capacity", (req, res) => {
    if (!requireToken(req, res)) return;
    res.json(capacitySnapshot(now(), 2 * 3600_000));
  });

  let boardCacheAt = 0, boardCacheBody = null, boardInflight = null;
  async function computeBoard() {
    const t = now();
    const since24 = t - 24 * 3600_000;
    const since2h = t - 2 * 3600_000; // live-synthesis window (turn budgets cap turns ≪ 2h)

    // Counters come from the rollup face only (24 hour keys incl. current,
    // recomputed every pass — ≤1 rollup interval stale by design); the raw
    // stream serves bounded kind windows, never a full-day scan (a sustained
    // 1M/day full-window board read measured 24s — see bench-fleet-million).
    const hourKeys = [];
    for (let i = 0; i < 24; i++) hourKeys.push(hourKeyOf(t - i * 3600_000));
    if (!booted) {
      // progress-driven catch-up runs ahead of the first board read (async since
      // rollout-catchup-yield: awaits the pass so the read sees the rolled-up rows)
      booted = true;
      try { await rollupPass(); } catch (e) { say(`rollup failed: ${e.message}`); }
    }
    const rows = store.rollupRows(hourKeys);
    const agg = { turns: 0, errors: 0, minutes_billed: 0, usd: 0, budget_kills: 0 };
    const agents = new Set();
    for (const r of rows) {
      agg.turns += r.turns; agg.errors += r.errors; agg.minutes_billed += r.minutes_billed;
      agg.usd += r.usd; agg.budget_kills += r.budget_kills;
      agents.add(r.agent);
    }
    await yieldToEventLoop();

    // Live synthesis over bounded kind windows.
    const stateRows = store.kindSince(["state_changed"], since2h);
    await yieldToEventLoop();
    const turnRows = store.kindSince(["turn_started", "turn_ended"], since2h);
    await yieldToEventLoop();
    const states = {};
    const turnOpen = new Set();
    const wake = [];
    for (const e of turnRows) {
      if (e.kind === "turn_started") {
        turnOpen.add(e.agent);
        agents.add(e.agent);
        if (Number.isFinite(Number(e.payload?.wake_ms))) wake.push(Number(e.payload.wake_ms));
      } else turnOpen.delete(e.agent);
    }
    for (let i = stateRows.length - 1; i >= 0; i--) { // newest first → first seen = current
      const e = stateRows[i];
      agents.add(e.agent);
      if (!(e.agent in states)) states[e.agent] = e.payload?.to ?? null;
    }
    // Explicit pause ledger (newest wins, same facts the health pass judges on).
    // A live turn must not paper over a pause: a paused agent with a stuck turn
    // is paused, not serving — otherwise the board hides "how many are paused".
    const pausedByAgent = new Map();
    for (const e of store.kindSince(["paused", "resumed", "billing_parked", "billing_unparked"], since24)) {
      pausedByAgent.set(e.agent, e.kind === "paused" || e.kind === "billing_parked");
      agents.add(e.agent);
    }
    const settledRows = store.kindSince(["settled"], since24);
    await yieldToEventLoop();
    // Mission spend is a LEDGER fact (unify-wanxing-cost-truth): each settled
    // report carries its mission_id + minutes, so the board tracks every
    // execution turn instead of freezing on the dispatch-time event snapshot.
    const missionMinutes = new Map();
    for (const e of settledRows) {
      const mid = e.payload?.mission_id;
      if (!mid) continue;
      missionMinutes.set(mid, (missionMinutes.get(mid) ?? 0) + (Number(e.payload?.minutes_billed) || 0));
    }
    // Spend caliber = the cap's: the facade's live settled+pending, all-time,
    // deduped ledger aggregate. The 24h event sum above stays as the fallback
    // for an older facade or the minute before the next sweep.
    const spendEv = store.kindSince(["mission_spend"], since24).at(-1);
    await yieldToEventLoop();
    const liveMissions = spendEv?.payload?.missions && typeof spendEv.payload.missions === "object"
      ? spendEv.payload.missions
      : null;
    // Pending is live, not window-bounded: prefer the facade's latest pending
    // aggregate; the window scan is the fallback for an older facade. The
    // report instant rides along so a dead facade (23h-old value) reads as
    // stale instead of real-time.
    const LIVE_FRESH_MS = 10 * 60_000;
    const pendingEv = store.kindSince(["settlement_pending"], since24).at(-1);
    await yieldToEventLoop();
    const pendingAgg = pendingEv?.payload ?? null;
    const settledPending = pendingAgg && Number.isFinite(Number(pendingAgg.count))
      ? {
          count: Number(pendingAgg.count),
          usd: Number(pendingAgg.usd) || 0,
          unpriced: Number(pendingAgg.unpriced) || 0,
          source: "facade_live",
          at: pendingEv.ts,
          stale: t - pendingEv.ts > LIVE_FRESH_MS,
        }
      : (() => {
          const agg = { count: 0, usd: 0, unpriced: 0, source: "event_window", at: null, stale: true };
          for (const e of settledRows) {
            if (e.payload?.settlement_status === "pending") {
              agg.count += 1;
              agg.usd += Number(e.payload?.usd) || 0;
              agg.at = Math.max(agg.at ?? 0, e.ts);
            }
          }
          agg.stale = agg.at == null || t - agg.at > LIVE_FRESH_MS;
          return agg;
        })();
    const reaped = store.kindSince(["reaped"], since24).length;

    // Mission overview (add-mission-board): synthesized from the bounded raw
    // window — mission events are rare (one per transition), so the rollup
    // face is the wrong home; 24h raw is both bounded and complete here.
    const missionRows = store.kindSince(MISSION_EVENT_KINDS, since24);
    await yieldToEventLoop();
    // Equal-ts rows come back in index order, not arrival order — rank every
    // event by (ts, lifecycle position) so current status and trail order are
    // robust to the storage order, not just the common distinct-ts case.
    const LIFECYCLE = ["submitted", "planning", "awaiting_approval", "auto_approved", "scheduled", "executing", "reported", "failed", "aborted"];
    const rank = (k) => LIFECYCLE.indexOf(k) >= 0 ? LIFECYCLE.indexOf(k) : LIFECYCLE.length;
    const missionsById = new Map();
    for (const e of missionRows) {
      const id = e.payload?.mission;
      if (!id) continue;
      const to = e.kind.slice("mission.".length);
      let m = missionsById.get(id);
      if (!m) { m = { id, owner: e.payload?.owner ?? null, status: null, trail: [], trailByTime: [], spent: null, at: e.ts, _rank: -1 }; missionsById.set(id, m); }
      if (!m.trail.includes(to)) m.trail.push(to);
      m.trailByTime.push({ to, at: e.ts });
      const r = rank(to);
      if (e.ts > m.at || (e.ts === m.at && r >= m._rank)) { m.status = to; m.at = e.ts; m._rank = r; }
      if (Number.isFinite(Number(e.payload?.spent))) m.spent = Number(e.payload.spent);
    }
    const missions = [...missionsById.values()]
      .map(({ _rank, ...m }) => {
        // Best available total: the live aggregate when it exists (even a
        // stale one — it still covers turns the event window dropped), else
        // the bounded ledger sum. Both are settled+pending and deduped.
        const live = liveMissions && Object.prototype.hasOwnProperty.call(liveMissions, m.id)
          ? Number(liveMissions[m.id]) || 0
          : null;
        const win = missionMinutes.has(m.id) ? missionMinutes.get(m.id) : null;
        const liveFresh = spendEv != null && t - spendEv.ts <= LIVE_FRESH_MS;
        const derived = {};
        if (live != null || win != null) {
          if (live != null && liveFresh) {
            // A FRESH aggregate is authoritative: it is idempotency-deduped
            // (a retried turn counts once) while the raw window is not, so
            // "take the larger" could over-report against the cap.
            derived.spent = live;
            derived.spent_source = "facade_live";
            derived.spent_stale = false;
          } else {
            // Stale: best available lower bound; never claim it is live.
            const useLive = live != null && live >= (win ?? -1);
            derived.spent = useLive ? live : win;
            derived.spent_source = useLive ? "facade_live" : "event_window";
            derived.spent_stale = true;
          }
        }
        return {
          ...m,
          // Legacy rank-ordered (deduped) trail stays for existing readers.
          trail: m.trail.slice().sort((x, y) => rank(x) - rank(y)),
          // Real event order: repeated states (planner overwriting a human
          // approval) survive; only same-instant same-state rows collapse.
          trailByTime: m.trailByTime
            .slice()
            .sort((a, b) => a.at - b.at)
            .filter((x, i, arr) => i === 0 || x.at !== arr[i - 1].at || x.to !== arr[i - 1].to),
          ...derived,
        };
      })
      .sort((a, b) => b.at - a.at).slice(0, 100);
    const dist = { serving: 0, resident: 0, paused: 0, starting: 0, draining: 0, warm: 0, unknown: 0 };
    let pausedWithOpenTurn = 0;
    for (const a of agents) {
      // Pause is a positive fact (explicit ledger, else the live state sample);
      // a stuck turn never outranks it.
      const paused = pausedByAgent.has(a) ? pausedByAgent.get(a) : states[a] === "paused";
      if (paused) {
        if (turnOpen.has(a)) pausedWithOpenTurn += 1;
        dist.paused += 1;
        continue;
      }
      let s = states[a];
      if (!s) s = turnOpen.has(a) ? "serving" : "unknown";
      else if (turnOpen.has(a)) s = "serving"; // a live turn outranks a stale sample
      dist[s in dist ? s : "unknown"] += 1;
    }
    const pct = (xs, q) => {
      if (!xs.length) return null;
      const s = xs.slice().sort((x, y) => x - y);
      return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * q))]);
    };
    // Per-runner stats: the freshest runner_stats per source (warm 水位).
    const statRows = store.kindSince(["runner_stats"], t - 30 * 60_000);
    await yieldToEventLoop();
    const runnerStats = {};
    for (let i = statRows.length - 1; i >= 0; i--) {
      const e = statRows[i];
      if (e.runner && !runnerStats[e.runner]) runnerStats[e.runner] = { seen_at: e.ts, ...(e.payload ?? {}) };
    }
    // Cell short-term telemetry (add-fleet-cell-views): freshest cell_stats per
    // cell identity in the same 30-min window — snapshots, not an event stream,
    // so "latest wins" is the whole aggregation. Deliberately NOT fed into the
    // agents/states scopes above: those count resident serving agents only, and
    // cell identities polluting them would blur the resident picture.
    const cellRows = store.kindSince(["cell_stats"], t - 30 * 60_000);
    await yieldToEventLoop();
    const cells = {};
    const shortterm = { cells: 0, running: 0, queued: 0, workers_busy: 0, workers_idle: 0, workers_cap: 0 };
    for (let i = cellRows.length - 1; i >= 0; i--) {
      const e = cellRows[i];
      if (!e.agent || cells[e.agent]) continue;
      cells[e.agent] = { seen_at: e.ts, ...(e.payload ?? {}) };
      shortterm.cells += 1;
      shortterm.running += Number(e.payload?.executions?.running) || 0;
      shortterm.queued += Number(e.payload?.executions?.queued) || 0;
      shortterm.workers_busy += Number(e.payload?.workers?.busy) || 0;
      shortterm.workers_idle += Number(e.payload?.workers?.idle) || 0;
      shortterm.workers_cap += Number(e.payload?.workers?.cap) || 0;
    }

    // Agent health (surface-silent-agent-failures 2.1): served from the pass the
    // observer runs on its own cadence; a stale pass (or a fresh boot) refreshes
    // on demand so a panel never reads an empty section.
    const agentHealth = healthSnapshot();
    await yieldToEventLoop();
    const capacity = capacitySnapshot(t, 2 * 3600_000);
    await yieldToEventLoop();
    // Tail projections: each helper runs its own synchronous pg-sync reads
    // (runnerLastSeen, collectorLastSeen, lease kind window, ingestLag,
    // runtimeLeaseSweepExpired + workload/lease/quota lists). They used to be
    // evaluated back-to-back inside the return literal — ~1s+ of uninterrupted
    // synchronous work in prod. Evaluate one per turn with a yield between.
    const runnerLivenessOut = runnerLiveness();
    await yieldToEventLoop();
    const collectorLivenessOut = collectorLiveness();
    await yieldToEventLoop();
    const leasesOut = leaseSnapshot();
    await yieldToEventLoop();
    const ingestLagOut = store.ingestLag(t); // arrival vs event-age bases kept apart
    await yieldToEventLoop();
    const managedInfraOut = managedInfra.summary();
    await yieldToEventLoop();
    const workloadsOut = workloadPlane.snapshot();
    await yieldToEventLoop();

    return {
      window: "24h",
      states_window: "2h",
      agents_total: agents.size,
      states: dist,
      // A paused agent whose turn is stuck open: counted in `paused` above,
      // surfaced here so the stuck turn is visible without hiding the pause.
      pausedWithOpenTurn,
      runners: runnerStats,
      // Explicit liveness beside the 30-minute snapshot: the snapshot answers
      // "what did it last say", this answers "is it still there".
      runner_liveness: runnerLivenessOut,
      // Local collectors (collector-delivery-failure-visibility): same
      // three-state vocabulary keyed by collector fingerprint.
      collector_liveness: collectorLivenessOut,
      // Work leases: present even when empty, because "no sender yet" and
      // "nothing stuck" must not render alike (`available` is the difference).
      leases: leasesOut,
      cells,
      shortterm,
      turns: agg.turns,
      errors: agg.errors,
      minutes_billed: Number(agg.minutes_billed.toFixed(2)),
      usd: Number(agg.usd.toFixed(4)),
      budget_kills: agg.budget_kills,
      reaped,
      wake_ms: { p50: pct(wake, 0.5), p95: pct(wake, 0.95) },
      settled_pending: settledPending,
      // Capacity block (fleet-capacity-readers): same projection as
      // /api/fleet/v1/capacity; unknowns stay explicit.
      capacity,
      // Additive only: existing consumers keep every field above unchanged.
      agent_health: agentHealth,
      missions,
      ingest_lag: ingestLagOut,
      // Managed infra plane (契约纳管 v0): last stored readings of the
      // external AI-native infra objects (never probes on a read).
      managed_infra: managedInfraOut,
      // Runtime plane (AI 运行面 v1): workload/lease/usage/SLA summary for
      // the board and the console panel (synchronous read, no probes).
      workloads: workloadsOut,
    };
  }

  function startBoardCompute() {
    if (!boardInflight) {
      boardInflight = computeBoard()
        .then((body) => { boardCacheBody = body; boardCacheAt = now(); return body; })
        .catch((e) => {
          // With a snapshot in hand a failed refresh must not turn the read
          // face red — keep serving the last good board and log the failure.
          if (boardCacheBody) { say(`board refresh failed: ${e?.message ?? e}`); return boardCacheBody; }
          throw e;
        })
        .finally(() => { boardInflight = null; });
    }
    return boardInflight;
  }

  app.get("/api/fleet/v1/board", async (_req, res) => {
    if (!requireToken(_req, res)) return;
    const askedAt = now();
    if (boardCacheMs > 0 && boardCacheBody) {
      // Stale-while-revalidate: past TTL serve the snapshot immediately and
      // refresh in the background (single-flight keeps it to one compute).
      // The request path never waits seconds on pg-sync again.
      if (askedAt - boardCacheAt >= boardCacheMs && !boardInflight) {
        startBoardCompute().catch((e) => say(`board background refresh failed: ${e?.message ?? e}`));
      }
      return res.json(boardCacheBody);
    }
    try { res.json(await startBoardCompute()); }
    catch (e) { say(`board read failed: ${e?.message ?? e}`); res.status(500).json({ error: "board read failed" }); }
  });

  // Fleet cockpit projection (add-fleet-cockpit-projection): freshest
  // cell_fleets snapshot per cell identity in a bounded raw window. Same
  // aggregation discipline as the board's cell_stats section — "latest
  // wins" — but a separate read face so the ops mirror's staleness reads
  // against the sampler tick, and an older observer + newer console degrade
  // as 404 (section hides), never render stale-as-live.
  app.get("/api/fleet/v1/cell-fleets", (req, res) => {
    if (!requireToken(req, res)) return;
    const t = now();
    const hours = Math.min(Math.max(Number(req.query.hours ?? "6") || 6, 1), 48);
    const rows = store.kindSince(["cell_fleets"], t - hours * 3600_000);
    const byCell = new Map();
    for (const e of rows) {
      const prev = byCell.get(e.agent);
      if (!prev || e.ts >= prev.ts) byCell.set(e.agent, e);
    }
    const staleMs = Math.max(90_000, Number(process.env.CELL_FLEETS_STALE_MS ?? 3 * 60_000));
    const cells = {};
    for (const [agent, e] of byCell) {
      const sampledAt = Number(e.payload?.sampledAt ?? e.ts);
      cells[agent] = {
        sampledAt,
        seen_at: e.ts,
        ageMs: t - sampledAt,
        stale: t - sampledAt > staleMs,
        v: e.payload?.v ?? 1,
        fleets: Array.isArray(e.payload?.fleets) ? e.payload.fleets : [],
      };
    }
    res.json({ window: `${hours}h`, cells });
  });

  app.get("/api/fleet/v1/agents/:slug/timeline", (req, res) => {
    if (!requireToken(req, res)) return;
    const limit = Math.min(Math.max(Number.parseInt(String(req.query.limit ?? "100"), 10) || 100, 1), 1000);
    const since = Number.parseInt(String(req.query.since ?? "0"), 10) || 0;
    res.json({ agent: req.params.slug, events: store.timeline(req.params.slug, { since, limit }) });
  });

  // ── Managed infra plane (契约纳管 v0) ──────────────────────────────────────
  // Registering an external AI-native infra object is a contract declaration
  // (id/kind/display_name/owner/endpoints); Wanxing then reads health /
  // capacity / usage over HTTP and keeps the last reading. It never writes to
  // the object and never changes who owns it. Re-posting the same id re-points
  // its endpoints — callers keep addressing the same id.
  const managedRefresh = (req) => req.query.refresh === "1" || req.query.refresh === "true";

  app.post("/api/fleet/v1/managed-infra", (req, res) => {
    if (!requireToken(req, res)) return;
    const result = managedInfra.register(req.body);
    if (!result.ok) {
      return res.status(400).json({ error: "invalid managed-infra declaration", details: result.errors });
    }
    res.status(result.created ? 201 : 200).json(result.object);
  });

  app.get("/api/fleet/v1/managed-infra", async (req, res) => {
    if (!requireToken(req, res)) return;
    try {
      res.json(await managedInfra.snapshot({ refresh: managedRefresh(req) }));
    } catch (e) {
      res.status(500).json({ error: `managed-infra snapshot failed: ${e?.message ?? e}` });
    }
  });

  app.get("/api/fleet/v1/managed-infra/:id", async (req, res) => {
    if (!requireToken(req, res)) return;
    try {
      const obj = await managedInfra.get(req.params.id, { refresh: managedRefresh(req) });
      if (!obj) return res.status(404).json({ error: "unknown managed-infra object" });
      res.json(obj);
    } catch (e) {
      res.status(500).json({ error: `managed-infra probe failed: ${e?.message ?? e}` });
    }
  });

  app.post("/api/fleet/v1/managed-infra/:id/probe", async (req, res) => {
    if (!requireToken(req, res)) return;
    try {
      const obj = await managedInfra.probe(req.params.id);
      if (!obj) return res.status(404).json({ error: "unknown managed-infra object" });
      res.json(obj);
    } catch (e) {
      res.status(500).json({ error: `managed-infra probe failed: ${e?.message ?? e}` });
    }
  });

  // v9: remove Wanxing's declaration + last reading. The object itself keeps
  // running under its owner; this only stops Wanxing tracking it.
  app.delete("/api/fleet/v1/managed-infra/:id", (req, res) => {
    if (!requireToken(req, res)) return;
    const result = managedInfra.remove(req.params.id);
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({ removed: result.removed, id: result.id, object: result.object });
  });

  // ── Runtime plane (AI 运行面 v1) ──────────────────────────────────────────
  // Workload declarations → stable entry / lifecycle actions / leases+quotas /
  // invocation metering. Same service credential as the rest of the observer
  // API; capability switches let a deployment say "此部署不具备 X" explicitly.
  const capabilityError = (name) => ({
    error: { code: "CAPABILITY_NOT_AVAILABLE", capability: name, message: `此部署不具备 ${name} 能力` },
  });
  const capGate = (name) => (req, res, next) => {
    if (workloadPlane.capabilityEnabled(name)) return next();
    return res.status(501).json(capabilityError(name));
  };
  const actorFrom = (req) => {
    const h = req.headers["x-wanxing-actor"];
    if (typeof h === "string" && h.trim()) return h.trim();
    if (req.body && typeof req.body.actor === "string" && req.body.actor.trim()) return req.body.actor.trim();
    return "service";
  };

  app.get("/api/fleet/v1/runtime/contract", (req, res) => {
    if (!requireToken(req, res)) return;
    res.json(workloadPlane.contract());
  });

  app.get("/api/fleet/v1/workloads", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    res.json(workloadPlane.snapshot());
  });

  app.post("/api/fleet/v1/workloads", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.declare(req.body, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json(result.workload);
  });

  // Stable entry: always addressed by workload id; re-declaring entry_url
  // re-points upstream behind the same path. Every call acquires a lease,
  // records an invocation and releases the lease on completion. Auth accepts
  // the platform service token or a workload-scoped caller key (`wxk_...`).
  const entryHandler = (req, res) => {
    const credential = workloadPlane.resolveEntryCredential(req, req.params.id, { platformToken: ingestToken });
    if (!credential.ok) {
      workloadPlane.recordEntryRejection(req, { httpStatus: credential.status, errorCode: credential.errorCode, credential });
      const message = credential.errorCode === "INVALID_CALLER_KEY"
        ? "workload credential is invalid, revoked, or belongs to another workload"
        : credential.errorCode === "CALLER_KEY_EXPIRED"
          ? "workload caller key has expired"
          : "fleet service credential required";
      res.status(credential.status).json({
        error: {
          code: credential.errorCode,
          message,
          ...(credential.errorCode === "CALLER_KEY_EXPIRED" ? { expired_at: credential.expiredAt ?? null } : {}),
        },
      });
      return;
    }
    if (!workloadPlane.capabilityEnabled("workloads")) {
      workloadPlane.recordEntryRejection(req, { httpStatus: 501, errorCode: "CAPABILITY_NOT_AVAILABLE", credential });
      return res.status(501).json(capabilityError("workloads"));
    }
    workloadPlane.handleEntry(req, res, req.params.id, credential).catch((e) => {
      if (!res.headersSent) res.status(502).json({ error: { code: "UPSTREAM_UNREACHABLE", message: String(e?.message ?? e) } });
    });
  };
  app.all("/api/fleet/v1/workloads/:id/entry", entryHandler);
  app.all("/api/fleet/v1/workloads/:id/entry/*", entryHandler);

  // ── Sandbox plane HTTP face ──────────────────────────────────────────────
  // 全部走服务凭证；沙箱自己只能用 lease 级 egress token 找 egress-proxy，
  // 拿不到这个面（沙箱 pod 不挂 SA token，见 sandbox-plane 的 pod 模板）。
  const sandboxOff = (res) => res.status(503).json({
    error: { code: "SANDBOX_PLANE_DISABLED", message: "sandbox plane is disabled on this observer (WANXING_SANDBOX_ENABLED)" },
  });
  const sandboxErr = (res, e) => res.status(e?.statusCode ?? 500).json({
    error: { code: e?.code ?? "SANDBOX_ERROR", message: String(e?.message ?? e) },
  });

  app.get("/api/fleet/v1/sandboxes/health", (_req, res) => {
    res.json({ enabled: !!sandboxPlane, namespace: sandboxConfig.namespace, templates: sandboxPlane ? sandboxPlane.listTemplates().length : 0 });
  });

  app.get("/api/fleet/v1/sandboxes/templates", (req, res) => {
    if (!requireToken(req, res)) return;
    if (!sandboxPlane) return sandboxOff(res);
    res.json({ templates: sandboxPlane.listTemplates() });
  });

  app.post("/api/fleet/v1/sandboxes/templates", (req, res) => {
    if (!requireToken(req, res)) return;
    if (!sandboxPlane) return sandboxOff(res);
    try {
      const template = sandboxPlane.registerTemplate(req.body ?? {});
      res.status(201).json({ template });
    } catch (e) { sandboxErr(res, e); }
  });

  app.get("/api/fleet/v1/sandboxes", (req, res) => {
    if (!requireToken(req, res)) return;
    if (!sandboxPlane) return sandboxOff(res);
    const q = req.query ?? {};
    res.json({
      sandboxes: sandboxPlane.list({ tenant: q.tenant ?? null, state: q.state ?? null, limit: Number(q.limit) || 200 }),
      warm: sandboxPlane.warmStatus(),
      egress: sandboxPlane.egressSummary(),
    });
  });

  app.post("/api/fleet/v1/sandboxes", async (req, res) => {
    if (!requireToken(req, res)) return;
    if (!sandboxPlane) return sandboxOff(res);
    const body = req.body ?? {};
    const template = body.template ?? body.template_id;
    if (!template) return res.status(400).json({ error: { code: "TEMPLATE_REQUIRED", message: "body.template is required" } });
    try {
      const result = await sandboxPlane.claim({
        template,
        tenant: body.tenant ?? "default",
        holder: body.holder ?? body.actor ?? "service",
        session_id: body.session_id ?? null,
        ttl_ms: body.ttl_ms ?? null,
        wait_ms: body.wait_ms ?? sandboxConfig.claimWaitMs,
      });
      const lease = result.lease;
      const t = sandboxPlane.getTemplate(lease.template_id);
      res.status(201).json({
        sandbox: { ...lease, egress_profile: t?.egress_profile ?? "default-deny", entry_path: `/api/fleet/v1/sandboxes/${lease.id}/entry` },
        from_pool: result.from_pool,
      });
    } catch (e) { sandboxErr(res, e); }
  });

  // egress 审计回传：代理与 observer 用同一个服务凭证，行级只接受四类决定。
  app.post("/api/fleet/v1/sandboxes/egress-audit", (req, res) => {
    if (!requireToken(req, res)) return;
    if (!sandboxPlane) return sandboxOff(res);
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const accepted = rows.filter((r) => ["allow", "deny", "error"].includes(String(r?.decision)));
    res.json({ accepted: sandboxPlane.recordEgress(accepted), rejected: rows.length - accepted.length });
  });

  app.get("/api/fleet/v1/sandboxes/:id", (req, res) => {
    if (!requireToken(req, res)) return;
    if (!sandboxPlane) return sandboxOff(res);
    const lease = sandboxPlane.get(req.params.id);
    if (!lease) return res.status(404).json({ error: { code: "SANDBOX_NOT_FOUND", message: "sandbox not found" } });
    const t = sandboxPlane.getTemplate(lease.template_id);
    res.json({
      sandbox: { ...lease, egress_profile: t?.egress_profile ?? "default-deny", entry_path: `/api/fleet/v1/sandboxes/${lease.id}/entry` },
      warm: sandboxPlane.warmStatus(),
    });
  });

  app.post("/api/fleet/v1/sandboxes/:id/suspend", async (req, res) => {
    if (!requireToken(req, res)) return;
    if (!sandboxPlane) return sandboxOff(res);
    try {
      const lease = await sandboxPlane.suspend(req.params.id, { reason: req.body?.reason ?? "suspend" });
      if (!lease) return res.status(404).json({ error: { code: "SANDBOX_NOT_FOUND", message: "sandbox not found" } });
      res.json({ sandbox: lease });
    } catch (e) { sandboxErr(res, e); }
  });

  app.post("/api/fleet/v1/sandboxes/:id/resume", async (req, res) => {
    if (!requireToken(req, res)) return;
    if (!sandboxPlane) return sandboxOff(res);
    try {
      const lease = await sandboxPlane.resume(req.params.id, { ttl_ms: req.body?.ttl_ms ?? null });
      if (!lease) return res.status(404).json({ error: { code: "SANDBOX_NOT_FOUND", message: "sandbox not found" } });
      res.json({ sandbox: lease });
    } catch (e) { sandboxErr(res, e); }
  });

  app.delete("/api/fleet/v1/sandboxes/:id", async (req, res) => {
    if (!requireToken(req, res)) return;
    if (!sandboxPlane) return sandboxOff(res);
    try {
      const lease = await sandboxPlane.release(req.params.id, {
        keep_workspace: req.query?.keep_workspace === "1" || req.body?.keep_workspace === true,
        reason: req.body?.reason ?? "release",
      });
      if (!lease) return res.status(404).json({ error: { code: "SANDBOX_NOT_FOUND", message: "sandbox not found" } });
      res.json({ sandbox: lease });
    } catch (e) { sandboxErr(res, e); }
  });

  // 会话事件：harness 侧 emitEvent/getEvents 的落点。读侧按 seq 切片重放，
  // 所以「wake 之后补齐错过的窗口」不需要拿到 pod 的 stdout。
  app.get("/api/fleet/v1/sandboxes/:id/events", (req, res) => {
    if (!requireToken(req, res)) return;
    if (!sandboxPlane) return sandboxOff(res);
    const events = sandboxPlane.events(req.params.id, {
      since: Number(req.query?.since) || 0,
      limit: Number(req.query?.limit) || 200,
    });
    if (!events) return res.status(404).json({ error: { code: "SANDBOX_NOT_FOUND", message: "sandbox not found" } });
    res.json({ events, next_since: events.length ? events[events.length - 1].seq : (Number(req.query?.since) || 0) });
  });

  app.post("/api/fleet/v1/sandboxes/:id/events", async (req, res) => {
    if (!requireToken(req, res)) return;
    if (!sandboxPlane) return sandboxOff(res);
    const kind = String(req.body?.kind ?? "").trim();
    if (!kind) return res.status(400).json({ error: { code: "KIND_REQUIRED", message: "body.kind is required" } });
    const event = await sandboxPlane.emit(req.params.id, kind, req.body?.payload ?? {});
    if (!event) return res.status(404).json({ error: { code: "SANDBOX_NOT_FOUND", message: "sandbox not found" } });
    res.status(201).json({ event });
  });

  app.get("/api/fleet/v1/sandboxes/:id/egress", (req, res) => {
    if (!requireToken(req, res)) return;
    if (!sandboxPlane) return sandboxOff(res);
    const rows = sandboxPlane.egress(req.params.id, { limit: Number(req.query?.limit) || 200 });
    if (!rows) return res.status(404).json({ error: { code: "SANDBOX_NOT_FOUND", message: "sandbox not found" } });
    res.json({ egress: rows });
  });

  // 稳定入口：调用方只认 sandbox id；pod 换了（suspend→resume、warm 接管）路径不变。
  const sandboxEntryHandler = createSandboxEntryHandler({
    getPlane: () => sandboxPlane,
    requireToken,
    sandboxOff,
    sandboxErr,
  });
  app.all("/api/fleet/v1/sandboxes/:id/entry", sandboxEntryHandler);
  app.all("/api/fleet/v1/sandboxes/:id/entry/*", sandboxEntryHandler);

  // Runtime plane v9: global audit read across workloads + alert webhook
  // management (register/list/test/remove/dispatch) + delivery log. The webhook
  // secret is returned only in the 201 creation response.
  app.get("/api/fleet/v1/audit", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.listAuditEvents(req.query ?? {});
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  // Runtime plane v17: CSV export of the workload audit feed with the same
  // filters as GET /audit and a larger row ceiling (default 1000, max 5000).
  app.get("/api/fleet/v1/audit/export", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.exportAuditEvents(req.query ?? {});
    if (!result.ok) return res.status(result.status).json(result.error);
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="${result.filename}"`);
    res.set("X-Wanxing-Audit-Total", String(result.total));
    res.set("X-Wanxing-Audit-Shown", String(result.shown));
    res.set("X-Wanxing-Audit-Limit", String(result.limit));
    res.send(result.csv);
  });

  app.get("/api/fleet/v1/tenant-audit/export", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.exportTenantAuditEvents(req.query ?? {});
    if (!result.ok) return res.status(result.status).json(result.error);
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="${result.filename}"`);
    res.set("X-Wanxing-Tenant-Audit-Total", String(result.total));
    res.set("X-Wanxing-Tenant-Audit-Shown", String(result.shown));
    res.set("X-Wanxing-Tenant-Audit-Limit", String(result.limit));
    res.send(result.csv);
  });

  // Runtime plane v10: tenant-level config audit (quota set/reset + tenant
  // budget set/clear), same capability and credential gate as the global audit.
  app.get("/api/fleet/v1/tenant-audit", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.listTenantAuditEvents(req.query ?? {});
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  app.get("/api/fleet/v1/alert-webhooks", capGate("alert_webhooks"), (req, res) => {
    if (!requireToken(req, res)) return;
    res.json(alertNotifier.listWebhooks());
  });

  app.post("/api/fleet/v1/alert-webhooks", capGate("alert_webhooks"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = alertNotifier.createWebhook(req.body ?? {}, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json(result.webhook);
  });

  // v14: edit subscription config (label/url/events/cooldown/enabled) and
  // rotate the HMAC signing secret (new secret shown once).
  app.patch("/api/fleet/v1/alert-webhooks/:id", capGate("alert_webhooks"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = alertNotifier.updateWebhook(req.params.id, req.body ?? {}, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({ ...result.webhook, changed: result.changed });
  });

  app.post("/api/fleet/v1/alert-webhooks/:id/rotate-secret", capGate("alert_webhooks"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = alertNotifier.rotateWebhookSecret(req.params.id, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.webhook);
  });

  app.post("/api/fleet/v1/alert-webhooks/dispatch", capGate("alert_webhooks"), async (req, res) => {
    if (!requireToken(req, res)) return;
    try {
      res.json(await alertNotifier.dispatchAll());
    } catch (e) {
      res.status(500).json({ error: { code: "ALERT_DISPATCH_FAILED", message: String(e?.message ?? e) } });
    }
  });

  app.post("/api/fleet/v1/alert-webhooks/:id/test", capGate("alert_webhooks"), async (req, res) => {
    if (!requireToken(req, res)) return;
    try {
      const result = await alertNotifier.sendTest(req.params.id);
      if (!result.ok) return res.status(result.status).json(result.error);
      res.json({ webhook_id: req.params.id, delivery: result.delivery });
    } catch (e) {
      res.status(500).json({ error: { code: "ALERT_DISPATCH_FAILED", message: String(e?.message ?? e) } });
    }
  });

  app.delete("/api/fleet/v1/alert-webhooks/:id", capGate("alert_webhooks"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = alertNotifier.removeWebhook(req.params.id);
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({ removed: result.changed, id: result.id });
  });

  app.get("/api/fleet/v1/alert-deliveries", capGate("alert_webhooks"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = alertNotifier.deliveries(req.query ?? {});
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  // Runtime plane v21: delivery health aggregation over a trailing window.
  app.get("/api/fleet/v1/alert-deliveries/stats", capGate("alert_webhooks"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = alertNotifier.deliveryStats(req.query ?? {});
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  // Runtime plane v21: filtered CSV export with BOM, RFC4180 quoting,
  // spreadsheet formula protection, and total/shown/limit headers.
  app.get("/api/fleet/v1/alert-deliveries/export", capGate("alert_webhooks"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = alertNotifier.exportDeliveriesCsv(req.query ?? {});
    if (!result.ok) return res.status(result.status).json(result.error);
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="${result.filename}"`);
    res.set("X-Wanxing-Alert-Deliveries-Total", String(result.total));
    res.set("X-Wanxing-Alert-Deliveries-Shown", String(result.shown));
    res.set("X-Wanxing-Alert-Deliveries-Limit", String(result.limit));
    res.send(result.csv);
  });

  // v12: manual replay of a dead-letter/failed delivery (delivered or still
  // retrying rows are rejected 409; replay creates a new job with replay_of).
  app.post("/api/fleet/v1/alert-deliveries/:id/replay", capGate("alert_webhooks"), async (req, res) => {
    if (!requireToken(req, res)) return;
    try {
      const result = await alertNotifier.replayDelivery(req.params.id, { actor: actorFrom(req) });
      if (!result.ok) return res.status(result.status).json(result.error);
      res.json({ replayed_from: result.replayed_from, delivery: result.delivery });
    } catch (e) {
      res.status(500).json({ error: { code: "ALERT_DISPATCH_FAILED", message: String(e?.message ?? e) } });
    }
  });

  // v13: batch replay unreplayed dead letters for one webhook (oldest first,
  // bounded by limit 1..100, default 20; rows already replayed are skipped).
  app.post("/api/fleet/v1/alert-webhooks/:id/replay-dead-letters", capGate("alert_webhooks"), async (req, res) => {
    if (!requireToken(req, res)) return;
    try {
      const result = await alertNotifier.replayDeadLetters(req.params.id, { limit: req.body?.limit, actor: actorFrom(req) });
      if (!result.ok) return res.status(result.status).json(result.error);
      res.json(result.body);
    } catch (e) {
      res.status(500).json({ error: { code: "ALERT_DISPATCH_FAILED", message: String(e?.message ?? e) } });
    }
  });

  // v11: alert silences (maintenance windows) — active silences skip matching
  // alerts at dispatch time; rows survive expiry/cancel for auditability.
  app.get("/api/fleet/v1/alert-silences", capGate("alert_webhooks"), (req, res) => {
    if (!requireToken(req, res)) return;
    const activeOnly = req.query?.active === "1" || req.query?.active === "true";
    res.json(alertNotifier.listSilences({ activeOnly }));
  });

  app.post("/api/fleet/v1/alert-silences", capGate("alert_webhooks"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = alertNotifier.createSilence(req.body ?? {}, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json(result.silence);
  });

  app.delete("/api/fleet/v1/alert-silences/:id", capGate("alert_webhooks"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = alertNotifier.cancelSilence(req.params.id, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({ cancelled: result.changed, id: result.silence.id, silence: result.silence });
  });

  app.get("/api/fleet/v1/workloads/:id/events", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const row = store.runtimeWorkloadGet(req.params.id);
    if (!row) return res.status(404).json({ error: { code: "WORKLOAD_NOT_FOUND", message: `unknown workload: ${req.params.id}` } });
    res.json({ workload_id: row.id, events: store.runtimeWorkloadEvents(row.id) });
  });

  app.get("/api/fleet/v1/workloads/:id/invocations", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.listInvocations(req.params.id, req.query);
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  // Runtime plane v19: per-caller / per-error aggregation over an explicit
  // trace window (1..168 hours) with optional tenant filter.
  app.get("/api/fleet/v1/workloads/:id/invocations/stats", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.invocationStats(req.params.id, req.query ?? {});
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  // Runtime plane v18: CSV export of one workload's invocation trace with the
  // same filters as GET /invocations and a larger row ceiling (default 1000, max 5000).
  app.get("/api/fleet/v1/workloads/:id/invocations/export", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.exportInvocationsCsv(req.params.id, req.query ?? {});
    if (!result.ok) return res.status(result.status).json(result.error);
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="${result.filename}"`);
    res.set("X-Wanxing-Invocations-Total", String(result.total));
    res.set("X-Wanxing-Invocations-Shown", String(result.shown));
    res.set("X-Wanxing-Invocations-Limit", String(result.limit));
    res.send(result.csv);
  });

  // Runtime plane v5: SLA readout (explicit window) + settlements + disputes.
  app.get("/api/fleet/v1/workloads/:id/sla", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.slaFor(req.params.id, req.query);
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  app.get("/api/fleet/v1/workloads/:id/settlements", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.listSettlements(req.params.id, req.query);
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  app.post("/api/fleet/v1/workloads/:id/settlements", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.createSettlement(req.params.id, req.body, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json(result.body);
  });

  app.get("/api/fleet/v1/workloads/:id/settlements/:settlementId", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.getSettlement(req.params.id, req.params.settlementId);
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  // Runtime plane v22: CSV export of one settlement snapshot's line items.
  app.get("/api/fleet/v1/workloads/:id/settlements/:settlementId/export", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.exportSettlementCsv(req.params.id, req.params.settlementId, req.query ?? {});
    if (!result.ok) return res.status(result.status).json(result.error);
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="${result.filename}"`);
    res.set("X-Wanxing-Settlement-Items-Total", String(result.total));
    res.set("X-Wanxing-Settlement-Items-Shown", String(result.shown));
    res.set("X-Wanxing-Settlement-Items-Limit", String(result.limit));
    res.send(result.csv);
  });

  app.post("/api/fleet/v1/workloads/:id/invocations/:invocationId/dispute", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.disputeInvocation(req.params.id, req.params.invocationId, req.body, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  // Runtime plane v6: catalog listing review gate + public catalog read +
  // zero-billing playground trial. Reviewer/provider write routes stay on the
  // service credential; the public facade reaches them through its own gate.
  app.get("/api/fleet/v1/listings", capGate("listing_review"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.listListings(req.query);
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  app.post("/api/fleet/v1/workloads/:id/listing/submit", capGate("listing_review"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.submitListing(req.params.id, req.body, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json({ workload_id: req.params.id, listing: result.listing, workload: result.workload });
  });

  app.post("/api/fleet/v1/workloads/:id/listing/approve", capGate("listing_review"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.approveListing(req.params.id, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json({ workload_id: req.params.id, changed: result.changed, listing: result.listing, workload: result.workload });
  });

  app.post("/api/fleet/v1/workloads/:id/listing/reject", capGate("listing_review"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.rejectListing(req.params.id, req.body, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json({ workload_id: req.params.id, listing: result.listing, workload: result.workload });
  });

  app.get("/api/fleet/v1/catalog/workloads", capGate("listing_review"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.catalogList();
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  app.get("/api/fleet/v1/catalog/workloads/:id", capGate("listing_review"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.catalogGet(req.params.id);
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  app.post("/api/fleet/v1/workloads/:id/playground", capGate("playground"), async (req, res) => {
    if (!requireToken(req, res)) return;
    const result = await workloadPlane.playgroundFor(req.params.id, req.body ?? {}, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json(result.body);
  });

  // Runtime plane v7: admission allowlist + spend budget guard. These are
  // provider/operator controls; enforcement happens inside acquireLease so the
  // stable entry and explicit lease paths share one gate.
  app.post("/api/fleet/v1/workloads/:id/admission", capGate("admission_budgets"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.setAdmission(req.params.id, req.body ?? {}, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json({ workload_id: req.params.id, admission: result.admission, workload: result.workload });
  });

  app.post("/api/fleet/v1/workloads/:id/budget", capGate("admission_budgets"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.setBudget(req.params.id, req.body ?? {}, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json({ workload_id: req.params.id, budget: result.budget, workload: result.workload });
  });

  app.post("/api/fleet/v1/workloads/:id/budget/clear", capGate("admission_budgets"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.clearBudget(req.params.id, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json({ workload_id: req.params.id, changed: result.changed, budget: result.budget, workload: result.workload });
  });

  // Runtime plane v14: optional per-workload capacity ceilings (concurrency
  // and trailing-minute calls). Enforced in acquireLease before tenant quotas.
  app.put("/api/fleet/v1/workloads/:id/limits", capGate("admission_budgets"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.setWorkloadLimits(req.params.id, req.body ?? {}, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({ workload_id: req.params.id, changed: result.changed, limits: result.limits, workload: result.workload });
  });

  // Runtime plane v17: adjust the SLA target of a declared workload online.
  app.post("/api/fleet/v1/workloads/:id/sla-target", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.setWorkloadSlaTarget(req.params.id, req.body, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({ workload_id: req.params.id, changed: result.changed, sla_target: result.sla_target, workload: result.workload });
  });

  // Runtime plane v15: planned maintenance windows (503 WORKLOAD_MAINTENANCE
  // while active; automatic expiry at ends_at; upcoming/active can be cancelled).
  app.get("/api/fleet/v1/workloads/:id/maintenance", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.listMaintenances(req.params.id);
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  app.post("/api/fleet/v1/workloads/:id/maintenance", capGate("admission_budgets"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.scheduleMaintenance(req.params.id, req.body ?? {}, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json({
      workload_id: req.params.id,
      maintenance: result.maintenance,
      active_maintenance: result.active_maintenance,
      workload: result.workload,
    });
  });

  app.post("/api/fleet/v1/workloads/:id/maintenance/:maintenanceId/cancel", capGate("admission_budgets"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.cancelMaintenance(req.params.id, req.params.maintenanceId, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json({
      workload_id: req.params.id,
      changed: result.changed,
      cancelled: result.cancelled,
      maintenance: result.maintenance,
      active_maintenance: result.active_maintenance,
    });
  });

  // Runtime plane v8: tenant-level spend budget (aggregate across all
  // workloads of the tenant) and the budget-alert read face. Same
  // admission_budgets capability gate as the workload budget it extends.
  app.get("/api/fleet/v1/tenant-budgets", capGate("admission_budgets"), (req, res) => {
    if (!requireToken(req, res)) return;
    res.json(workloadPlane.listTenantBudgets());
  });

  app.get("/api/fleet/v1/budget-alerts", capGate("admission_budgets"), (req, res) => {
    if (!requireToken(req, res)) return;
    res.json(workloadPlane.budgetAlerts());
  });

  // Runtime plane v22: tenant operating overview (quota + budget + workload
  // counts/health + active leases + trailing-window call summary).
  app.get("/api/fleet/v1/tenants/:tenant/overview", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.tenantOverview(req.params.tenant, req.query ?? {});
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  app.get("/api/fleet/v1/tenants/:tenant/budget", capGate("admission_budgets"), (req, res) => {
    if (!requireToken(req, res)) return;
    res.json({ tenant: req.params.tenant, budget: workloadPlane.getTenantBudget(req.params.tenant) });
  });

  app.put("/api/fleet/v1/tenants/:tenant/budget", capGate("admission_budgets"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.setTenantBudget(req.params.tenant, req.body ?? {}, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json({ tenant: req.params.tenant, budget: result.budget });
  });

  app.post("/api/fleet/v1/tenants/:tenant/budget/clear", capGate("admission_budgets"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.clearTenantBudget(req.params.tenant, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json({ tenant: req.params.tenant, changed: result.changed, budget: result.budget });
  });

  // Runtime plane v4: immutable versions + caller credentials.
  app.get("/api/fleet/v1/workloads/:id/versions", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.listVersions(req.params.id);
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  app.post("/api/fleet/v1/workloads/:id/versions", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.publishVersion(req.params.id, req.body, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json({
      workload_id: req.params.id, active_version: result.active_version,
      changed: result.changed, version: result.version, workload: result.workload,
    });
  });

  app.post("/api/fleet/v1/workloads/:id/versions/:version/retire", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const reason = req.body && typeof req.body.reason === "string" ? req.body.reason : null;
    const result = workloadPlane.retireVersion(req.params.id, req.params.version, { actor: actorFrom(req), reason });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({ workload_id: req.params.id, changed: result.changed, version: result.version, workload: result.workload });
  });

  // v11: explicit activate / rollback to a non-retired version without
  // re-posting the entry_url; idempotent when already active.
  app.post("/api/fleet/v1/workloads/:id/versions/:version/activate", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.activateVersion(req.params.id, req.params.version, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({
      workload_id: req.params.id, changed: result.changed,
      previous_version: result.previous_version, active_version: result.active_version,
      version: result.version, workload: result.workload,
    });
  });

  // v12: canary rollout — read / start weighted rollout / promote / abort.
  app.get("/api/fleet/v1/workloads/:id/rollout", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.listRollout(req.params.id);
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  app.post("/api/fleet/v1/workloads/:id/rollout", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.startRollout(req.params.id, req.body, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json({
      workload_id: req.params.id, changed: result.changed,
      rollout: result.rollout, workload: result.workload,
    });
  });

  // v16: adjust the weight of the active rollout online (no restart, immediate routing effect).
  app.post("/api/fleet/v1/workloads/:id/rollout/weight", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.adjustRolloutWeight(req.params.id, req.body, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({
      workload_id: req.params.id, changed: result.changed,
      rollout: result.rollout, workload: result.workload,
    });
  });

  app.post("/api/fleet/v1/workloads/:id/rollout/promote", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const reason = req.body && typeof req.body.reason === "string" ? req.body.reason : null;
    const result = workloadPlane.promoteRollout(req.params.id, { actor: actorFrom(req), reason });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({
      workload_id: req.params.id, changed: result.changed,
      previous_version: result.previous_version, active_version: result.active_version,
      rollout: result.rollout, workload: result.workload,
    });
  });

  app.post("/api/fleet/v1/workloads/:id/rollout/abort", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const reason = req.body && typeof req.body.reason === "string" ? req.body.reason : null;
    const result = workloadPlane.abortRollout(req.params.id, { actor: actorFrom(req), reason });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({
      workload_id: req.params.id, changed: result.changed,
      rollout: result.rollout, workload: result.workload,
    });
  });

  // Runtime plane v20: active caller keys approaching expiry (read-only).
  app.get("/api/fleet/v1/workloads/:id/keys/expiring", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.listExpiringKeys(req.params.id, req.query);
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  app.get("/api/fleet/v1/workloads/:id/keys", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.listKeys(req.params.id);
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  app.post("/api/fleet/v1/workloads/:id/keys", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.createKey(req.params.id, req.body, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json(result.key);
  });

  // Runtime plane v19: bulk revoke every active caller key of one workload.
  app.post("/api/fleet/v1/workloads/:id/keys/revoke-all", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.bulkRevokeKeys(req.params.id, req.body ?? {}, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({
      workload_id: result.workload_id, changed: result.changed,
      revoked_count: result.revoked_count, key_ids: result.key_ids,
      keys: result.keys, kept_key_id: result.kept_key_id,
    });
  });

  app.post("/api/fleet/v1/workloads/:id/keys/:keyId/revoke", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.revokeKey(req.params.id, req.params.keyId, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({ workload_id: req.params.id, changed: result.changed, key: result.key });
  });

  // v14: rotate a caller credential (issue successor, optionally revoke old).
  app.post("/api/fleet/v1/workloads/:id/keys/:keyId/rotate", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.rotateKey(req.params.id, req.params.keyId, req.body ?? {}, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.status(result.status).json({
      rotated_from: result.rotated_from, revoked_old: result.revoked_old,
      grace_period_secs: result.grace_period_secs ?? null,
      grace_expires_at: result.grace_expires_at ?? null,
      key: result.key, previous_key: result.previous_key,
    });
  });

  // Runtime plane v18: online update of a caller key's non-secret policy.
  app.patch("/api/fleet/v1/workloads/:id/keys/:keyId", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.updateKey(req.params.id, req.params.keyId, req.body, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({ workload_id: req.params.id, changed: result.changed, key: result.key });
  });

  app.get("/api/fleet/v1/workloads/:id", capGate("workloads"), (req, res) => {
    if (!requireToken(req, res)) return;
    const obj = workloadPlane.get(req.params.id);
    if (!obj) return res.status(404).json({ error: { code: "WORKLOAD_NOT_FOUND", message: `unknown workload: ${req.params.id}` } });
    res.json(obj);
  });

  app.post("/api/fleet/v1/workloads/:id/probe", capGate("workloads"), async (req, res) => {
    if (!requireToken(req, res)) return;
    try {
      const obj = await workloadPlane.probeWorkload(req.params.id);
      if (!obj) return res.status(404).json({ error: { code: "WORKLOAD_NOT_FOUND", message: `unknown workload: ${req.params.id}` } });
      res.json(obj);
    } catch (e) {
      res.status(500).json({ error: { code: "PROBE_FAILED", message: String(e?.message ?? e) } });
    }
  });

  for (const action of ["pause", "resume", "retire"]) {
    app.post(`/api/fleet/v1/workloads/:id/${action}`, capGate("lifecycle_actions"), (req, res) => {
      if (!requireToken(req, res)) return;
      const reason = req.body && typeof req.body.reason === "string" ? req.body.reason : null;
      const migrationAdvice = req.body && typeof req.body.migration_advice === "string" ? req.body.migration_advice : null;
      const result = workloadPlane.act(req.params.id, action, { actor: actorFrom(req), reason, migrationAdvice });
      if (!result.ok) return res.status(result.status).json(result.error);
      res.json(result.workload);
    });
  }

  app.get("/api/fleet/v1/leases", capGate("leases"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.listLeases(req.query);
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  // Runtime plane v20: active leases whose heartbeat is stale (read-only).
  app.get("/api/fleet/v1/leases/stale", capGate("leases"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.listStaleLeases(req.query);
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.body);
  });

  app.post("/api/fleet/v1/leases", capGate("leases"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.acquireLease(req.body, { actor: actorFrom(req) });
    if (!result.ok) {
      if (result.headers) for (const [k, v] of Object.entries(result.headers)) res.set(k, v);
      return res.status(result.status).json(result.error);
    }
    res.status(201).json(result.lease);
  });

  app.post("/api/fleet/v1/leases/:id/heartbeat", capGate("leases"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.heartbeatLease(req.params.id, req.body ?? {});
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.lease);
  });

  app.post("/api/fleet/v1/leases/:id/release", capGate("leases"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.releaseLease(req.params.id);
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.lease);
  });

  // Runtime plane v17: administrative reclaim of an active lease.
  app.post("/api/fleet/v1/leases/:id/reclaim", capGate("leases"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.reclaimLease(req.params.id, req.body ?? {}, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({ lease: result.lease, workload: result.workload });
  });

  // Runtime plane v19: administrative extension of an active lease; never shortens.
  app.post("/api/fleet/v1/leases/:id/extend", capGate("leases"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.extendLease(req.params.id, req.body ?? {}, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({
      lease: result.lease, changed: result.changed,
      previous_expires_at: result.previous_expires_at,
    });
  });

  // Runtime plane v18: reclaim every active lease of one workload at once.
  app.post("/api/fleet/v1/workloads/:id/leases/reclaim", capGate("leases"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.bulkReclaimLeases(req.params.id, req.body ?? {}, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json({
      workload_id: result.workload_id, changed: result.changed,
      reclaimed_count: result.reclaimed_count, lease_ids: result.lease_ids,
      leases: result.leases, workload: result.workload,
    });
  });

  app.get("/api/fleet/v1/tenants/:tenant/quota", capGate("tenant_quotas"), (req, res) => {
    if (!requireToken(req, res)) return;
    res.json(workloadPlane.getQuota(req.params.tenant));
  });

  app.put("/api/fleet/v1/tenants/:tenant/quota", capGate("tenant_quotas"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.setQuota(req.params.tenant, req.body, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.quota);
  });

  // Runtime plane v10: delete a tenant's quota override and fall back to the
  // deployment defaults; idempotent, writes a quota_reset audit event only when
  // an override row was actually removed.
  app.delete("/api/fleet/v1/tenants/:tenant/quota", capGate("tenant_quotas"), (req, res) => {
    if (!requireToken(req, res)) return;
    const result = workloadPlane.resetQuota(req.params.tenant, { actor: actorFrom(req) });
    if (!result.ok) return res.status(result.status).json(result.error);
    res.json(result.quota);
  });

  // ── Deploy-plane probes (pkt-001: liveness / readiness split + metrics) ────
  // /healthz is liveness truth only: the process answers 200 even when a
  // dependency (PostgreSQL / registry upstream) is down, so a dependency blip
  // never gets the pod restarted. The degraded appendix (pkt-002) still rides
  // along so an operator sees which dependency is degraded and why.
  // /readyz answers whether this pod can serve right now (event store + stats
  // store reachability/degradation, plus the registry upstream when one is
  // configured) and answers 503 naming the failing checks; it returns to 200
  // once the dependency answers again (pkt-002 stats: after flushPending() /
  // maintenancePass reopens PG and replays the pending queue; a PG-degraded
  // event store reports 503 until the process restarts back onto PG).
  const READINESS_PROBE_MS = 900;
  const settleWithin = (promise, ms) => {
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), ms);
      timer.unref?.();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  };
  async function probeRegistryUpstream() {
    try {
      const url = `${String(registryUrl).replace(/\/+$/, "")}/healthz`;
      const r = await settleWithin(
        (fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(READINESS_PROBE_MS) }),
        READINESS_PROBE_MS,
      );
      if (r?.timedOut) return { ok: false, error: "probe timeout" };
      // Real HTTP answer below 500 = reachable (same rule as the facade probe).
      return r && Number(r.status) < 500 ? { ok: true } : { ok: false, error: `status ${r?.status ?? "unknown"}` };
    } catch (e) {
      return { ok: false, error: String(e?.message || e).slice(0, 200) };
    }
  }
  const normalizeBackend = (b) => (b === "pg" ? "postgres" : b);
  function probeDependencyStore(name, target) {
    try {
      // pkt-002 degraded stores keep answering (event spool / stats pending
      // queue) while their PG backend is down: readiness must read the
      // explicit degraded state, not a successful local query.
      const st = typeof target?.status === "function" ? target.status() : null;
      if (st && st.state === "degraded") {
        const check = { name, ok: false, backend: normalizeBackend(st.backend) ?? "postgres", error: String(st.reason || "degraded").slice(0, 200) };
        if (st.fallback) check.fallback = st.fallback;
        return check;
      }
      const r = typeof target?.ping === "function" ? target.ping() : { ok: true };
      const ok = r?.ok !== false;
      const check = { name, ok };
      const backend = normalizeBackend(r?.backend ?? st?.backend);
      if (backend) check.backend = backend;
      if (r?.fallback) check.fallback = r.fallback;
      if (!ok) check.error = String(r?.error || r?.reason || "unavailable").slice(0, 200);
      return check;
    } catch (e) {
      return { name, ok: false, error: String(e?.message || e).slice(0, 200) };
    }
  }
  async function readinessProbe() {
    const checks = [
      probeDependencyStore("store", store),
      probeDependencyStore("stats_store", statsStore),
    ];
    if (registryUrl) {
      checks.push({ name: "registry", ...(await probeRegistryUpstream()) });
    }
    const ok = checks.every((c) => c.ok);
    return {
      ok,
      checks,
      reasons: checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.error || "unavailable"}`),
    };
  }

  // Prometheus scrape face (text format 0.0.4). Data series come from the same
  // sources as the board/capacity read faces; a failed dependency read omits
  // that series (never a faked 0) and the readiness gauge drops to 0.
  function collectObserverMetrics(t, readyOk) {
    const series = [
      { name: "wanxing_observer_up", help: "fleet-observer liveness (1 = process alive)", type: "gauge", value: 1 },
      { name: "wanxing_observer_ready", help: "fleet-observer readiness (1 = ready, 0 = dependency unavailable)", type: "gauge", value: readyOk ? 1 : 0 },
    ];
    // Event-loop lag (since process start): the earliest signal of a sync block
    // long before the 3s liveness timeout fires.
    const lag = eventLoopSnapshot();
    series.push(
      { name: "wanxing_observer_event_loop_lag_ms", help: "Event-loop delay histogram since start (ms)", type: "gauge", value: lag.p50_ms, labels: { quantile: "0.5" } },
      { name: "wanxing_observer_event_loop_lag_ms", help: "Event-loop delay histogram since start (ms)", type: "gauge", value: lag.p99_ms, labels: { quantile: "0.99" } },
      { name: "wanxing_observer_event_loop_lag_ms", help: "Event-loop delay histogram since start (ms)", type: "gauge", value: lag.max_ms, labels: { quantile: "1" } },
    );
    if (lastMaintenance) {
      series.push({ name: "wanxing_observer_maintenance_duration_ms", help: "Last maintenance pass wall time (ms)", type: "gauge", value: lastMaintenance.total_ms });
    }
    // Data series all read the observer event store (lease table, cell/runner
    // snapshots, hourly rollups). A PG-degraded store (pkt-002) only has its
    // fresh local *.degraded.db spool — it would answer 0 for data that lives
    // in PG, so the series are omitted instead of faking a zero; up/ready
    // gauges above still tell the scraper the pod is alive but not ready.
    const storeDegraded = eventStatus().state === "degraded";
    // Active leases: runtime plane lease table, expired swept first — the
    // same numbers workloadPlane.activeLeaseCount() reports.
    if (!storeDegraded) try {
      const leases = workloadPlane.activeLeaseCount();
      series.push(
        { name: "wanxing_active_leases", help: "Active runtime leases (status=active and unexpired)", type: "gauge", value: Number(leases?.active) || 0 },
        { name: "wanxing_leases_released_total", help: "Runtime lease rows in status=released", type: "gauge", value: Number(leases?.released) || 0 },
        { name: "wanxing_leases_expired_total", help: "Runtime lease rows in status=expired", type: "gauge", value: Number(leases?.expired) || 0 },
        { name: "wanxing_leases_reclaimed_total", help: "Runtime lease rows in status=reclaimed", type: "gauge", value: Number(leases?.reclaimed) || 0 },
      );
    } catch (e) { say(`metrics: leases read failed: ${e?.message ?? e}`); }
    // Queue depth: freshest cell_stats snapshot per cell inside the 30-minute
    // window — the same "latest wins" aggregation the board publishes as
    // shortterm.queued. Runner-reported queued counts are a different layer
    // and stay a separate series (never summed into one number).
    if (!storeDegraded) try {
      const since = t - 30 * 60_000;
      const cells = store.kindSince(["cell_stats"], since);
      const seenCells = new Set();
      let queueDepth = 0;
      for (let i = cells.length - 1; i >= 0; i--) {
        const e = cells[i];
        if (!e.agent || seenCells.has(e.agent)) continue;
        seenCells.add(e.agent);
        queueDepth += Number(e.payload?.executions?.queued) || 0;
      }
      series.push({ name: "wanxing_queue_depth", help: "Queued executions across the freshest cell_stats snapshot per cell (30m window)", type: "gauge", value: queueDepth });
      const runners = store.kindSince(["runner_stats"], since);
      const seenRunners = new Set();
      let runnerQueued = 0;
      for (let i = runners.length - 1; i >= 0; i--) {
        const e = runners[i];
        if (!e.runner || seenRunners.has(e.runner)) continue;
        seenRunners.add(e.runner);
        const q = Number(e.payload?.queued);
        if (Number.isFinite(q)) runnerQueued += q;
      }
      series.push({ name: "wanxing_runner_queue_depth", help: "Queued jobs reported by the freshest runner_stats snapshot per runner (30m window)", type: "gauge", value: runnerQueued });
    } catch (e) { say(`metrics: queue depth read failed: ${e?.message ?? e}`); }
    // Cold starts: cumulative cold/warm wakes recorded by the hourly rollups.
    if (!storeDegraded) try {
      const wakes = store.rollupColdWakesTotal();
      series.push(
        { name: "wanxing_cold_wakes_total", help: "Cold-start wake count recorded in hourly rollups", type: "counter", value: Number(wakes?.cold_wakes) || 0 },
        { name: "wanxing_warm_wakes_total", help: "Warm-wake count recorded in hourly rollups", type: "counter", value: Number(wakes?.warm_wakes) || 0 },
      );
    } catch (e) { say(`metrics: cold wakes read failed: ${e?.message ?? e}`); }
    return series;
  }

  app.get("/healthz", (_req, res) => res.json({ ok: true, liveness: "alive", retention: retentionSnapshot(), event_loop: eventLoopSnapshot(), maintenance: lastMaintenance, ...degradedSnapshot() }));

  app.get("/readyz", async (_req, res) => {
    const r = await readinessProbe();
    res.status(r.ok ? 200 : 503).json({ ok: r.ok, checks: r.checks, reasons: r.reasons, checked_at: now() });
  });

  const METRICS_CACHE_MS =
    Number.isFinite(Number(metricsCacheMs)) && Number(metricsCacheMs) >= 0 ? Math.floor(Number(metricsCacheMs)) : 1000;
  let metricsCache = null; // { at, body }
  let metricsInflight = null;

  app.get("/metrics", async (_req, res) => {
    const t = now();
    res.set("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    if (METRICS_CACHE_MS > 0) {
      res.set("X-Wanxing-Metrics-Cache-Ms", String(METRICS_CACHE_MS));
      if (metricsCache && t - metricsCache.at < METRICS_CACHE_MS) {
        // Hit: same body as the scrape that produced it, with its age declared
        // so a scraper can still tell staleness from freshness.
        res.set("X-Wanxing-Metrics-Cache", "hit");
        res.set("X-Wanxing-Metrics-Age-Ms", String(t - metricsCache.at));
        return res.status(200).send(metricsCache.body);
      }
      res.set("X-Wanxing-Metrics-Cache", "miss");
      // Single flight: scrapes landing together share one dependency read
      // instead of each probing /readyz-style dependencies and store reads.
      if (metricsInflight) {
        const shared = metricsInflight;
        const body = await shared.body;
        res.set("X-Wanxing-Metrics-Coalesced", "1");
        return res.status(200).send(body);
      }
      const deferred = {};
      deferred.body = (async () => {
        const ready = await readinessProbe();
        return renderPrometheus(collectObserverMetrics(now(), ready.ok));
      })().then((body) => {
        metricsCache = { at: now(), body };
        return body;
      }).finally(() => {
        if (metricsInflight === deferred) metricsInflight = null;
      });
      metricsInflight = deferred;
      const body = await deferred.body;
      return res.status(200).send(body);
    }
    // Cache disabled: every scrape reads through (legacy behaviour).
    const ready = await readinessProbe();
    return res.status(200).send(renderPrometheus(collectObserverMetrics(t, ready.ok)));
  });

  return {
    app,
    store,
    statsStore,
    bookkeeper,
    rollupPass,
    capacitySnapshot,
    // Health is a schedulable pass like the rollup: the bootstrap owns the
    // timer, tests drive it by hand.
    evaluateHealth,
    healthSnapshot,
    retentionSnapshot,
    readinessProbe,
    runnerLiveness,
    collectorLiveness,
    leaseSnapshot,
    managedInfra,
    workloadPlane,
    alertNotifier,
    // The maintenance beat, for tests: timer-owned in production, hand-driven
    // in tests (a pass reachable only from a 60s interval is untestable).
    maintenancePass,
    maintenanceSnapshot: () => lastMaintenance,
    sandboxPlane,
    eventLoopSnapshot,
    sub2apiPull,
    // Schedulers are explicit: the bootstrap (index.js) starts them; tests
    // drive polls/passes by hand.
    start() { bookkeeper?.start(); },
    close() {
      if (rollupTimer) clearInterval(rollupTimer);
      if (sub2apiTimer) clearInterval(sub2apiTimer);
      if (bootPull) clearTimeout(bootPull);
      if (managedInfraTimer) clearInterval(managedInfraTimer);
      if (bootManagedInfraProbe) clearTimeout(bootManagedInfraProbe);
      if (leaseSweepTimer) clearInterval(leaseSweepTimer);
      if (workloadHealthTimer) clearInterval(workloadHealthTimer);
      if (bootWorkloadHealthProbe) clearTimeout(bootWorkloadHealthProbe);
      if (alertDispatchTimer) clearInterval(alertDispatchTimer);
      if (bootAlertDispatch) clearTimeout(bootAlertDispatch);
      if (sandboxTimer) clearInterval(sandboxTimer);
      if (bootSandboxTick) clearTimeout(bootSandboxTick);
      sandboxStore?.close?.();
      bookkeeper?.stop();
      store.close();
      statsStore.close();
    },
  };
}


// Tolerant row mapper for the sub2api admin usage endpoint. Field names vary
// across shapes; unknown-but-200 shapes are logged upstream and skipped here.
// Bucketed by api_key_id (stable billing identity) with the model appended, so
// a day's rows stay attributable; per-request rows collapse via the PK upsert.
// Cost is sub2api's own `total_cost` (billed caliber) — never recomputed here.
function mapSub2apiRow(it, day) {
  const key = it.api_key_id ?? it.key ?? it.key_label ?? it.user_id ?? "";
  const model = it.model ? String(it.model) : "";
  // Money fields only. `quota` is an allowance integer, never a cost
  // (fix-fleet-observer-cost-currency): treating it as dollars inflated the
  // board by orders of magnitude.
  const amount = it.total_cost ?? it.actual_cost ?? it.cost ?? it.amount ?? null;
  const cost = amount != null && Number.isFinite(Number(amount)) ? Number(amount) : null;
  const currency = it.currency != null && String(it.currency).trim() !== ""
    ? String(it.currency).trim().toUpperCase()
    : null; // never guessed: a missing currency stays unknown
  return {
    day,
    bucket: model ? `${key}:${model}` : String(key),
    kind: String(it.kind ?? "usage"),
    tokens_in: Number(it.input_tokens ?? it.prompt_tokens ?? it.tokens_in) || 0,
    tokens_out: Number(it.output_tokens ?? it.completion_tokens ?? it.tokens_out) || 0,
    // The admin usage endpoint is one row per request; there is no request
    // counter field, so each row contributes 1 (summed by the upsert below is
    // a plain set — the caller aggregates before writing).
    requests: Number(it.requests ?? it.count ?? it.call_count ?? 1) || 0,
    cost,
    currency,
    // Honest gap: an unmapped amount (e.g. quota-only) is not $0, it is unknown.
    cost_gap: cost == null ? 1 : 0,
    currency_unknown: cost != null && currency == null ? 1 : 0,
  };
}
