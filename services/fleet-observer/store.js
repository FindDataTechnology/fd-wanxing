// ── Fleet event store (add-fleet-event-backbone 1.1) ─────────────────────────
//
// The append-only lifecycle event store: raw events (14-day retention) plus
// the hour×agent rollup that is the ONLY query face for boards. Per-concern
// SQLite at the Wanxing data root, same isolation rule as paas's wanxing.db.
// Idempotency = the id PK (ULIDs globally unique; facade rows use their
// deterministic usage-row ids) — INSERT OR IGNORE, counted.

import Database from "better-sqlite3";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PgSyncDatabase } from "../../lib/pg-sync.js";
import { resolveStoreBackend } from "../../lib/pg-env.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OBSERVER_DDL = readFileSync(path.join(HERE, "..", "..", "scripts", "sql", "fleet-observer.sql"), "utf8");

// ── Release order for new kinds (add-agent-led-multi-host-lease 0.4) ────────
//
// Adding a kind is a TWO-SIDED change and the order is not free:
//
//   1. deploy the observer (this whitelist) FIRST,
//   2. deploy the sender (facade / runner / gateway sampler) SECOND.
//
// The reverse order rejects every batch that carries the new kind with a 400
// (observer.js `POST /ingest`), so the sender's spool grows and can never
// drain until the observer catches up — measured 2026-11-10 as 340 stuck rows
// from a single unknown `minted`. Rejection is deliberate and stays: silently
// dropping an unknown kind would trade a loud, fixable failure for a quiet,
// unfixable one ("unobservable ≠ healthy").
//
// Two guards keep this honest: scripts/test-fleet-observer.mjs scans the facade
// sources for emitted kinds and fails when one is missing here, and the same
// file asserts that an unknown kind still rejects the WHOLE batch (so the
// failure mode stays the documented one, not a partial accept).
export const EVENT_KINDS = [
  "deployed", "undeployed", "paused", "resumed",
  "woken", "reaped", "budget_killed",
  "turn_started", "turn_ended", "settled",
  "admitted", "refused",
  "state_changed", "runner_stats",
  // Embed lane (add-embed-copilot-lane E1+E2) emitted `minted` from
  // wanxing-facade/chat.js:537 WITHOUT adding it here, and because ingest
  // rejects the whole batch on one unknown kind, every flush carrying a mint
  // returned 400 — the facade's spool then grew unbounded (measured
  // 2026-11-10: 340 rows stuck, 12 of them `minted`, log only ever said
  // "flush refused (400)" because the body was discarded). `ask_answered`
  // (chat.js:862) and `cluster` (cluster.js:470/479) were in the same gap,
  // just not yet present in that backlog window. scripts/test-fleet-observer.mjs
  // now scans the facade sources and fails if an emitted kind is missing here.
  "minted", "ask_answered", "cluster",
  // Mediated connector identity (paas add-served-agent-connector-access): the
  // chat face reports each turn whose scope→actor registration failed, so an
  // operator can see "the connector call would have been refused for the wrong
  // reason" instead of reading a 404 in a log nobody tails. Same class as the
  // `minted` gap above: an emitted-but-unaccepted kind rejects the WHOLE batch,
  // which is why the facade's source scan now fails the build instead of
  // letting the spool grow.
  "connector_identity_unregistered",
  // Task handle lifecycle (harden-agent-runtime-spine, a2a-task-handle): the
  // A2A face reports a caller-initiated stop. Not `turn_ended` — that event
  // says how the turn CONCLUDED, this one says a caller intervened, and the
  // two are read by different questions ("how are turns doing" vs "who is
  // cancelling what"). Added together with the emitter, which is the rule this
  // list exists to enforce — an emitted-but-unaccepted kind rejects the whole
  // ingest batch.
  "cancel",
  // Mission lifecycle (add-mission-board): the facade's dispatch face emits
  // these on every state-machine transition — enumerated, not prefix-wild,
  // so the reject surface stays enumerable.
  "mission.submitted", "mission.planning", "mission.awaiting_approval", "mission.auto_approved",
  "mission.scheduled", "mission.executing", "mission.reported", "mission.failed",
  "mission.aborted", "mission.exhausted",
  // Live pending-settlement aggregate (unify-wanxing-cost-truth): the facade
  // reports count+usd every sweep; the board reads the latest instead of
  // deriving pending from a bounded event window that silently dropped rows.
  "settlement_pending",
  // Live mission-spend aggregate (same change, review follow-up): the facade
  // reports every mission's settled+pending ledger total, all-time, so the
  // board's cost column matches the cap enforced by missionSpent() instead of
  // freezing on the dispatch snapshot or dropping turns older than 24h.
  "mission_spend",
  // Cell short-term telemetry (add-fleet-cell-views, fed by paas's gateway
  // cell sampler): periodic snapshots, one per live cell per tick — pure
  // counts, addressed as cell:<userId>.
  "cell_stats",
  // Fleet cockpit projection (fed by the same paas gateway sampler's second
  // lane, add-fleet-cockpit-projection): per live cell per tick, one bounded
  // snapshot ({v:1,sampledAt,fleets:[...]}) of every fleet the cell owner
  // runs — health counts / open-decision tops / latest report lines, stored
  // verbatim; the observer never re-derives any of it.
  "cell_fleets",
  // Per-tenant IM channel metering (self-serve-channel-onboarding 6.3, emitted
  // by paas `server/channel-billing.js`): ONE event per tenant per period, the
  // tenant's CUMULATIVE fd-bot counters. Billing usage is the delta between
  // consecutive samples of the same tenant (the first is a baseline). The id is
  // deterministic (`channel-usage:<tenant>:<period>`) so replays dedupe. These
  // rows are raw billing evidence and never enter the agent rollup.
  "channel_usage",
  // Borrowed-boundary kinds the agent-runner emits (ADR-0005: the runner lives
  // in paas, so the facade-source scan below cannot see it). Measured
  // 2026-11-10 by cross-checking `#fleetEmit("…")` in
  // paas/agent-runner/manager.js against this list: THREE were missing, and
  // the oldest had been emitting since 2026-10-06 —
  //   workspace_quota_exceeded  2026-10-06 adb89aa04
  //   billing_unparked          2026-10-21 eccae8cff
  //   billing_parked            2026-11-10 44c198cfd
  // Each one refuses its WHOLE batch (same failure as the `minted` incident),
  // so the runner's spool could not drain whenever it emitted one. The drift
  // test at the bottom of scripts/test-fleet-observer.mjs now scans the sibling
  // paas checkout when present.
  "workspace_quota_exceeded", "billing_parked", "billing_unparked",
  // Child memory guard (add-child-memory-guard): a child crossed the per-child
  // RSS hard limit. Registered before the runner emits it — the whole-batch
  // rejection rule this file documents.
  "child_mem_exceeded",
  // Residency billing (add-residency-resource-billing): the runner reports
  // per-agent resident memory and storage. Registered BEFORE the sender ships —
  // an emitted-but-unaccepted kind rejects the WHOLE ingest batch (the `minted`
  // incident). These feed residency_hourly/storage_daily, the billing source.
  "resident_sample", "storage_sample",
  // Work-lease lifecycle (add-agent-led-multi-host-lease Phase 4) — declared here
  // BEFORE any sender emits them, which is the release order this file documents
  // at the top: the observer must know a kind before a producer can send it, or
  // every batch carrying it is refused. Nothing emits these yet; `lease.expired`
  // is the one the specs require to be a visible fact (a silent drop and a
  // healthy quiet lease must not look alike).
  "lease.claimed", "lease.renewed", "lease.expired",
  // Agent health transitions (surface-silent-agent-failures 2.2): emitted by
  // THIS observer at most once per transition — never per failing turn, so a
  // 19-day outage is two rows, not thousands. Ingest rejects unknown kinds
  // with 400 (observer.js:74), so these must be enumerated in the same
  // release that starts emitting them.
  "agent_unhealthy", "agent_healthy",
  // Orphan home reclamation (reclaim-orphaned-agent-homes): the runner's
  // daily pass lists undeployed homes that storage_sample never sees
  // (orphan_home: key/bytes/age) and, when AGENT_RUNNER_ORPHAN_HOME_RETAIN_DAYS
  // > 0, deletes stale ones (orphan_home_reclaimed: key/bytes/at — the audit
  // fact). Registered BEFORE the reclaim is enabled in prod: an
  // emitted-but-unaccepted kind rejects the WHOLE batch (the `minted` incident).
  "orphan_home", "orphan_home_reclaimed",
  // Deploy credential preflight (deploy-credential-preflight): emitted BEFORE
  // the facet forward, so an accepted deploy carries its evidence. Registered
  // here in the same release as the emitter (whole-batch rejection rule above).
  "deploy_preflight",
  // Cross-repo contract (paas agent-runner → this ingest), surfaced the moment
  // the borrowed-boundary contract stopped being skipped in CI: the runner
  // emits these two and ingest rejected them with 400, which blocks the WHOLE
  // batch — exactly the `minted` / `orphan_home` class above. Registered now
  // that the emitter scan actually runs (CI sparse-checks out paas/agent-runner).
  //   tenant_quota_invalid — manager.js refuses a declared tenant quota it can
  //     never honour; without the kind the refusal was invisible to operators.
  //   subagent_turn        — a member's sub-agent turn, distinct from the
  //     member's own turn_ended (different question: "what did the sub-agent
  //     spend" vs "how did the member's turn end").
  "tenant_quota_invalid", "subagent_turn",
];

// The mission family (add-mission-board): board synthesis keys off this set.
export const MISSION_EVENT_KINDS = EVENT_KINDS.filter((k) => k.startsWith("mission."));

// The ingest gate, named once. It lived inline in observer.js `POST /ingest`,
// which meant the only guard over it (test-fleet-observer's facade-source scan)
// could check that a kind is REGISTERED but never that the shape PASSES — and
// from 2026-11-06 to 2026-11-15 the facade's board-stat event shipped without
// `source` (it sent `runner`+`agent` instead). Ingest rejects the WHOLE batch on
// one bad event, so every batch that carried the stat was refused 400 and the
// stat itself never landed — the board had no `facade` `runner_stats` row at all
// (production, 2026-11-15), i.e. the facade's own droppedEvents/spoolRows
// counters were blind and nothing said so. Predicate first, senders second.
// Accepts numeric-string ts? No: the store requires @ts as a number, and the
// gate is the one place that decides — keep it strict and let senders comply.
export function isValidEventShape(e) {
  return Boolean(e) && typeof e === "object"
    && typeof e.id === "string" && Boolean(e.id)
    && typeof e.source === "string" && Boolean(e.source)
    && typeof e.agent === "string" && Boolean(e.agent)
    && EVENT_KINDS.includes(e.kind)
    && Number.isFinite(Number(e.ts));
}

// fleet-capacity-readers D3: cold/warm follows the EXISTING wake_ms signal —
// a recorded positive wake (or a positive spawn_ms) is a cold wake; an
// explicit 0 is warm; absent/wrong type is unknown (null), never 0. No second
// threshold constant is introduced.
export function wakeClassOf(payload) {
  const spawn = payload?.latency?.spawn_ms;
  if (typeof spawn === "number" && Number.isFinite(spawn)) return spawn > 0 ? "cold" : "warm";
  const wake = payload?.wake_ms;
  if (typeof wake === "number" && Number.isFinite(wake)) return wake > 0 ? "cold" : "warm";
  return null;
}

function mapAlertWebhookRow(r) {
  let events = [];
  try { events = JSON.parse(r.events_json || "[]"); } catch { events = []; }
  let workloadIds = [];
  try {
    const parsed = JSON.parse(r.workload_ids_json || "[]");
    if (Array.isArray(parsed)) workloadIds = parsed.filter((x) => typeof x === "string");
  } catch { workloadIds = []; }
  return {
    id: r.id, label: r.label, url: r.url, secret: r.secret,
    events: Array.isArray(events) ? events : [],
    workload_ids: workloadIds,
    cooldown_secs: Number(r.cooldown_secs), enabled: Number(r.enabled) !== 0,
    created_at: Number(r.created_at), created_by: r.created_by ?? "",
    updated_at: Number(r.updated_at), updated_by: r.updated_by ?? "",
    last_attempt_at: r.last_attempt_at == null ? null : Number(r.last_attempt_at),
    last_status: r.last_status ?? null, last_error: r.last_error ?? null,
    secret_rotated_at: r.secret_rotated_at == null ? null : Number(r.secret_rotated_at),
    max_attempts: r.max_attempts == null ? 4 : Number(r.max_attempts),
    retry_base_secs: r.retry_base_secs == null ? 60 : Number(r.retry_base_secs),
  };
}

function mapAlertDeliveryRow(r) {
  let payload = null;
  try { payload = JSON.parse(r.payload_json || "null"); } catch { payload = null; }
  return {
    id: r.id, webhook_id: r.webhook_id, event: r.event, alert_key: r.alert_key,
    level: r.level, status: r.status,
    job_id: r.job_id ?? r.id,
    attempt_number: r.attempt_number == null ? 1 : Number(r.attempt_number),
    max_attempts: r.max_attempts == null ? 4 : Number(r.max_attempts),
    retry_state: r.retry_state ?? "done",
    next_attempt_at: r.next_attempt_at == null ? null : Number(r.next_attempt_at),
    dead_lettered_at: r.dead_lettered_at == null ? null : Number(r.dead_lettered_at),
    replay_of: r.replay_of ?? null,
    http_status: r.http_status == null ? null : Number(r.http_status),
    error: r.error ?? null, attempted_at: Number(r.attempted_at),
    duration_ms: r.duration_ms == null ? null : Number(r.duration_ms),
    payload,
  };
}

function mapManagedInfraRow(r) {
  let thresholds = {};
  try {
    const parsed = JSON.parse(r.thresholds_json || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) thresholds = parsed;
  } catch { thresholds = {}; }
  return {
    id: r.id, kind: r.kind, display_name: r.display_name, owner: r.owner,
    endpoints: JSON.parse(r.endpoints_json || "{}"),
    thresholds,
    registered_at: Number(r.registered_at), updated_at: Number(r.updated_at),
  };
}

function mapRolloutRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    workload_id: r.workload_id,
    stable_version: r.stable_version,
    candidate_version: r.candidate_version,
    weight_percent: Number(r.weight_percent),
    status: r.status,
    reason: r.reason ?? "",
    started_at: Number(r.started_at),
    started_by: r.started_by ?? "",
    ended_at: r.ended_at == null ? null : Number(r.ended_at),
    ended_by: r.ended_by ?? null,
    end_reason: r.end_reason ?? null,
    auto_aborted: Number(r.auto_aborted) !== 0,
    auto_promoted: Number(r.auto_promoted) !== 0,
    auto_promote_after_secs: r.auto_promote_after_secs == null ? null : Number(r.auto_promote_after_secs),
    auto_promote_min_calls: Number(r.auto_promote_min_calls ?? 1),
    candidate_health_status: r.candidate_health_status || "no_data",
    candidate_health_reason: r.candidate_health_reason ?? null,
    candidate_health_probed_at: r.candidate_health_probed_at == null ? null : Number(r.candidate_health_probed_at),
  };
}

function mapAlertSilenceRow(r) {
  return {
    id: r.id,
    event: r.event == null ? null : r.event,
    target: r.target == null ? null : r.target,
    reason: r.reason ?? "",
    created_at: Number(r.created_at),
    created_by: r.created_by ?? "",
    expires_at: Number(r.expires_at),
    cancelled_at: r.cancelled_at == null ? null : Number(r.cancelled_at),
    cancelled_by: r.cancelled_by ?? "",
  };
}

export function createEventStore({ file, pgUri } = {}) {
  const backend = resolveStoreBackend({ file, pgUri });
  const wantPg = backend.kind === "pg";
  let isPg = wantPg;
  let degraded = null;
  let db;
  if (wantPg) {
    try {
      db = new PgSyncDatabase(backend.url);
      // PG 终态结构由 scripts/sql/fleet-observer.sql 幂等落地；SQLite 分支
      // 保留原来的 CREATE IF NOT EXISTS + 幂等 ALTER 迁移探针。
      db.exec(OBSERVER_DDL);
    } catch (e) {
      // PG 不可用时不让观察面直接起不来：降级到独立的本地 spool 文件
      // （*.degraded.db，不复用 PG 切换前遗留的旧 SQLite 文件，避免读数混淆），
      // 并通过 status()/healthz 显式报告 degraded；恢复后需重启回 PG 并
      // 用 import-wanxing-pg.mjs 回放 spool。
      degraded = { reason: String(e?.message ?? e ?? "unknown error"), fallback: "sqlite" };
      isPg = false;
      const fallbackFile = file ? `${file}.degraded.db` : path.join(process.cwd(), "fleet-events.degraded.db");
      mkdirSync(path.dirname(fallbackFile), { recursive: true });
      db = new Database(fallbackFile);
    }
  } else {
    mkdirSync(path.dirname(file), { recursive: true });
    db = new Database(file);
  }
  if (!isPg) {

  db.pragma("journal_mode = WAL");
  db.exec(`CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    agent TEXT NOT NULL,
    runner TEXT,
    kind TEXT NOT NULL,
    ts INTEGER NOT NULL,
    ingested_at INTEGER NOT NULL,
    trace_id TEXT,
    payload TEXT NOT NULL DEFAULT '{}'
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_events_agent_ts ON events(agent, ts)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_events_kind_ts ON events(kind, ts)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts)`);

  db.exec(`CREATE TABLE IF NOT EXISTS rollup_agent_hour (
    hour TEXT NOT NULL,
    agent TEXT NOT NULL,
    turns INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    minutes_billed REAL NOT NULL DEFAULT 0,
    usd REAL NOT NULL DEFAULT 0,
    wake_p50_ms INTEGER,
    wake_p95_ms INTEGER,
    budget_kills INTEGER NOT NULL DEFAULT 0,
    paused_minutes REAL NOT NULL DEFAULT 0,
    avg_turn_ms INTEGER,
    cold_wakes INTEGER,
    warm_wakes INTEGER,
    error_kinds_json TEXT,
    PRIMARY KEY (hour, agent)
  )`);
  // fleet-capacity-readers D3: nullable capacity columns on an existing
  // rollup_agent_hour. NULL = not measured (e.g. the runner never emitted
  // wake_ms); no backfill, no zero default.
  for (const [col, type] of [
    ["avg_turn_ms", "INTEGER"],
    ["cold_wakes", "INTEGER"],
    ["warm_wakes", "INTEGER"],
    ["error_kinds_json", "TEXT"],
  ]) {
    if (!db.prepare(`PRAGMA table_info(rollup_agent_hour)`).all().some((c) => c.name === col)) {
      db.exec(`ALTER TABLE rollup_agent_hour ADD COLUMN ${col} ${type}`);
    }
  }
  // fleet-capacity-readers D3: hour × harness latency/capacity face. p50/p95
  // are nullable (no duration data); cold/warm nullable for the same reason.
  db.exec(`CREATE TABLE IF NOT EXISTS rollup_harness_hour (
    hour TEXT NOT NULL,
    harness TEXT NOT NULL,
    turns INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    p50_ms INTEGER,
    p95_ms INTEGER,
    cold_wakes INTEGER,
    warm_wakes INTEGER,
    PRIMARY KEY (hour, harness)
  )`);
  // board-spend-excludes-pending: rows written before this change lack the
  // pending buckets — same idempotent ALTER pattern as residency cpu_ms.
  for (const col of ["pending_usd", "pending_minutes"]) {
    if (!db.prepare(`PRAGMA table_info(rollup_agent_hour)`).all().some((c) => c.name === col)) {
      db.exec(`ALTER TABLE rollup_agent_hour ADD COLUMN ${col} REAL NOT NULL DEFAULT 0`);
    }
  }

  // Rollup progress (wanxing-storage-longevity 1.1): the last fully computed
  // hour bucket. Lives HERE (same db as rollup_agent_hour) so the progress
  // write rides the same transaction as the bucket rows it confirms — the
  // design's "stats.db" mention was a slip; the observed holes are in this
  // store's rollup face.
  db.exec(`CREATE TABLE IF NOT EXISTS kv_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`);

  // Residency billing aggregates (add-residency-resource-billing). The BILLING
  // source is these two tables, not the raw events: raw is 14-day retention,
  // aggregates are long-lived, and their size grows with agent×hour/day — not
  // with turns. A collection implementation can change (runner process sampling
  // → host/cgroup attribution) without changing this shape.
  db.exec(`CREATE TABLE IF NOT EXISTS residency_hourly (
    hour INTEGER NOT NULL,
    agent TEXT NOT NULL,
    mem_mb_ms REAL NOT NULL DEFAULT 0,
    cpu_ms REAL NOT NULL DEFAULT 0,
    samples INTEGER NOT NULL DEFAULT 0,
    shared_samples INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (hour, agent)
  )`);
  // Idle-CPU column (add-residency-resource-billing, second pass): added to an
  // existing table without a rebuild.
  if (!db.prepare(`PRAGMA table_info(residency_hourly)`).all().some((c) => c.name === "cpu_ms")) {
    db.exec(`ALTER TABLE residency_hourly ADD COLUMN cpu_ms REAL NOT NULL DEFAULT 0`);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS storage_daily (
    day TEXT NOT NULL,
    agent TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    PRIMARY KEY (day, agent)
  )`);
  // Shared-workspace storage roots (openspec: meter-hosted-workspace-disk). A
  // hosted workspace disk bills to its DEPLOYER, which is not derivable from the
  // agent→deployer bookkeeping (a workspace is not an agent). The sample carries
  // the deployer; keep the last-seen one per target. Idempotent migration.
  if (!db.prepare("PRAGMA table_info(storage_daily)").all().some((c) => c.name === "deployer")) {
    db.exec("ALTER TABLE storage_daily ADD COLUMN deployer TEXT");
  }
  // Managed infra plane (契约纳管 v0): registered objects are declarations (not
  // events — raw events prune at 14d, a registration must outlive that); the
  // readings table holds only the LAST probe snapshot per object. Both are
  // registry/readings, never the object's own data (ADR-0005: owner keeps it).
  db.exec(`CREATE TABLE IF NOT EXISTS managed_infra_objects (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    display_name TEXT NOT NULL,
    owner TEXT NOT NULL,
    endpoints_json TEXT NOT NULL,
    thresholds_json TEXT NOT NULL DEFAULT '{}',
    registered_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  if (!db.prepare("PRAGMA table_info(managed_infra_objects)").all().some((c) => c.name === "thresholds_json")) {
    db.exec("ALTER TABLE managed_infra_objects ADD COLUMN thresholds_json TEXT NOT NULL DEFAULT '{}'");
  }
  db.exec(`CREATE TABLE IF NOT EXISTS managed_infra_readings (
    id TEXT PRIMARY KEY,
    probed_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    status_reason TEXT,
    readings_json TEXT NOT NULL
  )`);
  // Runtime plane (AI 运行面 v1): workload declarations outlive raw events.
  // Leases/quotas/invocations are control-plane records; no business payload
  // of a workload is stored here (only method/path/status/duration).
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_workloads (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    kind TEXT NOT NULL,
    owner TEXT NOT NULL,
    tenant TEXT NOT NULL,
    entry_url TEXT NOT NULL,
    requirements_json TEXT NOT NULL,
    sla_target REAL,
    unit_price_usd REAL,
    status TEXT NOT NULL DEFAULT 'online',
    health_status TEXT NOT NULL DEFAULT 'no_data',
    health_reason TEXT,
    health_probed_at INTEGER,
    active_version TEXT NOT NULL DEFAULT 'v1',
    listing_status TEXT NOT NULL DEFAULT 'unlisted',
    listing_description TEXT,
    listing_category TEXT,
    listing_calling_method TEXT,
    listing_playground_enabled INTEGER NOT NULL DEFAULT 1,
    listing_playground_path TEXT NOT NULL DEFAULT '/',
    listing_playground_method TEXT NOT NULL DEFAULT 'GET',
    listing_submitted_at INTEGER,
    listing_reviewed_at INTEGER,
    listing_reviewed_by TEXT NOT NULL DEFAULT '',
    listing_rejection_reason TEXT,
    retire_reason TEXT,
    retire_migration TEXT,
    retired_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    status_changed_at INTEGER NOT NULL
  )`);
  const workloadCols = () => new Set(db.prepare("PRAGMA table_info(runtime_workloads)").all().map((c) => c.name));
  const ensureWorkloadCol = (name, ddl) => {
    if (!workloadCols().has(name)) db.exec(`ALTER TABLE runtime_workloads ADD COLUMN ${ddl}`);
  };
  ensureWorkloadCol("active_version", "active_version TEXT NOT NULL DEFAULT 'v1'");
  // Runtime plane v6: listing review gate (目录上架审核) and structured
  // retirement notice (下架 + 迁移建议). Idempotent migration for existing DBs.
  ensureWorkloadCol("listing_status", "listing_status TEXT NOT NULL DEFAULT 'unlisted'");
  ensureWorkloadCol("listing_description", "listing_description TEXT");
  ensureWorkloadCol("listing_category", "listing_category TEXT");
  ensureWorkloadCol("listing_calling_method", "listing_calling_method TEXT");
  ensureWorkloadCol("listing_playground_enabled", "listing_playground_enabled INTEGER NOT NULL DEFAULT 1");
  ensureWorkloadCol("listing_playground_path", "listing_playground_path TEXT NOT NULL DEFAULT '/'");
  ensureWorkloadCol("listing_playground_method", "listing_playground_method TEXT NOT NULL DEFAULT 'GET'");
  ensureWorkloadCol("listing_submitted_at", "listing_submitted_at INTEGER");
  ensureWorkloadCol("listing_reviewed_at", "listing_reviewed_at INTEGER");
  ensureWorkloadCol("listing_reviewed_by", "listing_reviewed_by TEXT NOT NULL DEFAULT ''");
  ensureWorkloadCol("listing_rejection_reason", "listing_rejection_reason TEXT");
  ensureWorkloadCol("retire_reason", "retire_reason TEXT");
  ensureWorkloadCol("retire_migration", "retire_migration TEXT");
  ensureWorkloadCol("retired_at", "retired_at INTEGER");
  // Runtime plane v14: optional per-workload capacity ceilings (NULL = no
  // workload-level limit; tenant quotas and budgets still apply).
  ensureWorkloadCol("max_concurrent_leases", "max_concurrent_leases INTEGER");
  ensureWorkloadCol("max_calls_per_minute", "max_calls_per_minute INTEGER");
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_workload_versions (
    workload_id TEXT NOT NULL,
    version TEXT NOT NULL,
    entry_url TEXT NOT NULL,
    requirements_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    retired_at INTEGER,
    PRIMARY KEY (workload_id, version)
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_workload_versions_wl ON runtime_workload_versions(workload_id)`);
  // Runtime plane v12: canary rollout epochs. The active row (status='active')
  // is the single source for weighted entry routing; ended rows are history.
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_workload_rollouts (
    id TEXT PRIMARY KEY,
    workload_id TEXT NOT NULL,
    stable_version TEXT NOT NULL,
    candidate_version TEXT NOT NULL,
    weight_percent INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    reason TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL,
    started_by TEXT NOT NULL DEFAULT '',
    ended_at INTEGER,
    ended_by TEXT,
    end_reason TEXT,
    auto_aborted INTEGER NOT NULL DEFAULT 0,
    auto_promoted INTEGER NOT NULL DEFAULT 0,
    auto_promote_after_secs INTEGER,
    auto_promote_min_calls INTEGER NOT NULL DEFAULT 1,
    candidate_health_status TEXT NOT NULL DEFAULT 'no_data',
    candidate_health_reason TEXT,
    candidate_health_probed_at INTEGER
  )`);
  for (const [col, ddl] of [
    ["auto_promoted", "INTEGER NOT NULL DEFAULT 0"],
    ["auto_promote_after_secs", "INTEGER"],
    ["auto_promote_min_calls", "INTEGER NOT NULL DEFAULT 1"],
  ]) {
    if (!db.prepare("PRAGMA table_info(runtime_workload_rollouts)").all().some((c) => c.name === col)) {
      db.exec(`ALTER TABLE runtime_workload_rollouts ADD COLUMN ${col} ${ddl}`);
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_workload_rollouts_wl ON runtime_workload_rollouts(workload_id, started_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_workload_rollouts_status ON runtime_workload_rollouts(workload_id, status)`);
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_workload_keys (
    key_id TEXT PRIMARY KEY,
    workload_id TEXT NOT NULL,
    label TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    tenant TEXT NOT NULL,
    pinned_version TEXT,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    revoked_at INTEGER,
    permissions_json TEXT NOT NULL DEFAULT '{}',
    expires_at INTEGER,
    rate_limit_per_minute INTEGER,
    rotated_from TEXT
  )`);
  for (const [col, ddl] of [
    ["permissions_json", "TEXT NOT NULL DEFAULT '{}'"],
    ["expires_at", "INTEGER"],
    ["rate_limit_per_minute", "INTEGER"],
    ["rotated_from", "TEXT"],
  ]) {
    if (!db.prepare("PRAGMA table_info(runtime_workload_keys)").all().some((c) => c.name === col)) {
      db.exec(`ALTER TABLE runtime_workload_keys ADD COLUMN ${col} ${ddl}`);
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_workload_keys_wl ON runtime_workload_keys(workload_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_workload_keys_hash ON runtime_workload_keys(key_hash)`);
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_workload_events (
    id TEXT PRIMARY KEY,
    workload_id TEXT NOT NULL,
    action TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT '',
    reason TEXT,
    at INTEGER NOT NULL
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_workload_events_wl ON runtime_workload_events(workload_id, at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_workload_events_at ON runtime_workload_events(at)`);
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_tenant_quotas (
    tenant TEXT PRIMARY KEY,
    max_concurrent_leases INTEGER NOT NULL,
    max_calls_per_minute INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL DEFAULT ''
  )`);
  // Runtime plane v10: append-only tenant-level config audit (quota set/reset,
  // tenant budget set/clear). Workload events stay in runtime_workload_events;
  // tenant-scoped operator changes get their own stream so nothing is inferred.
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_tenant_events (
    id TEXT PRIMARY KEY,
    tenant TEXT NOT NULL,
    action TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT '',
    reason TEXT,
    at INTEGER NOT NULL
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_tenant_events_tenant ON runtime_tenant_events(tenant, at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_tenant_events_at ON runtime_tenant_events(at)`);
  // Runtime plane v7: admission allowlist + spend budget guard, both keyed to
  // one workload. Policy/budget rows outlive raw events like the workload
  // declaration; no business payload is stored here.
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_admission_policies (
    workload_id TEXT PRIMARY KEY,
    mode TEXT NOT NULL DEFAULT 'open',
    allowed_tenants_json TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL DEFAULT ''
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_workload_budgets (
    workload_id TEXT PRIMARY KEY,
    limit_usd REAL NOT NULL,
    period TEXT NOT NULL,
    alert_percent REAL NOT NULL DEFAULT 80,
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL DEFAULT ''
  )`);
  if (!db.prepare("PRAGMA table_info(runtime_workload_budgets)").all().some((c) => c.name === "alert_percent")) {
    db.exec("ALTER TABLE runtime_workload_budgets ADD COLUMN alert_percent REAL NOT NULL DEFAULT 80");
  }
  // Runtime plane v8: tenant-level spend budget across every workload of the
  // tenant, plus a configured alert threshold on tenant and workload budgets.
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_tenant_budgets (
    tenant TEXT PRIMARY KEY,
    limit_usd REAL NOT NULL,
    period TEXT NOT NULL,
    alert_percent REAL NOT NULL DEFAULT 80,
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL DEFAULT ''
  )`);
  // Runtime plane v9: outbound alert subscriptions + delivery log. Webhooks
  // are control-plane config (never hold a managed object's own data); the
  // delivery log keeps the exact signed payload sent and the attempt outcome.
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_alert_webhooks (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    url TEXT NOT NULL,
    secret TEXT NOT NULL,
    events_json TEXT NOT NULL,
    cooldown_secs INTEGER NOT NULL DEFAULT 300,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL DEFAULT '',
    last_attempt_at INTEGER,
    last_status TEXT,
    last_error TEXT,
    secret_rotated_at INTEGER,
    max_attempts INTEGER NOT NULL DEFAULT 4,
    retry_base_secs INTEGER NOT NULL DEFAULT 60,
    workload_ids_json TEXT
  )`);
  for (const [col, ddl] of [
    ["secret_rotated_at", "INTEGER"],
    ["max_attempts", "INTEGER NOT NULL DEFAULT 4"],
    ["retry_base_secs", "INTEGER NOT NULL DEFAULT 60"],
    ["workload_ids_json", "TEXT"],
  ]) {
    if (!db.prepare("PRAGMA table_info(runtime_alert_webhooks)").all().some((c) => c.name === col)) {
      db.exec(`ALTER TABLE runtime_alert_webhooks ADD COLUMN ${col} ${ddl}`);
    }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_alert_deliveries (
    id TEXT PRIMARY KEY,
    webhook_id TEXT NOT NULL,
    event TEXT NOT NULL,
    alert_key TEXT NOT NULL,
    level TEXT NOT NULL,
    status TEXT NOT NULL,
    http_status INTEGER,
    error TEXT,
    attempted_at INTEGER NOT NULL,
    duration_ms INTEGER,
    payload_json TEXT NOT NULL,
    job_id TEXT,
    attempt_number INTEGER NOT NULL DEFAULT 1,
    max_attempts INTEGER NOT NULL DEFAULT 4,
    retry_state TEXT NOT NULL DEFAULT 'done',
    next_attempt_at INTEGER,
    dead_lettered_at INTEGER,
    replay_of TEXT
  )`);
  for (const [col, ddl] of [
    ["job_id", "TEXT"],
    ["attempt_number", "INTEGER NOT NULL DEFAULT 1"],
    ["max_attempts", "INTEGER NOT NULL DEFAULT 4"],
    ["retry_state", "TEXT NOT NULL DEFAULT 'done'"],
    ["next_attempt_at", "INTEGER"],
    ["dead_lettered_at", "INTEGER"],
    ["replay_of", "TEXT"],
  ]) {
    if (!db.prepare("PRAGMA table_info(runtime_alert_deliveries)").all().some((c) => c.name === col)) {
      db.exec(`ALTER TABLE runtime_alert_deliveries ADD COLUMN ${col} ${ddl}`);
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_alert_deliveries_webhook ON runtime_alert_deliveries(webhook_id, attempted_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_alert_deliveries_key ON runtime_alert_deliveries(webhook_id, alert_key, attempted_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_alert_deliveries_retry ON runtime_alert_deliveries(retry_state, next_attempt_at)`);
  // Runtime plane v11: alert silences (maintenance windows). A silence skips
  // matching alerts at dispatch time; rows are kept after expiry/cancel for
  // auditability, never silently deleted.
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_alert_silences (
    id TEXT PRIMARY KEY,
    event TEXT,
    target TEXT,
    reason TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    expires_at INTEGER NOT NULL,
    cancelled_at INTEGER,
    cancelled_by TEXT NOT NULL DEFAULT ''
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_alert_silences_expires ON runtime_alert_silences(expires_at)`);
  // Runtime plane v15: per-workload planned maintenance windows. Rows are kept
  // after end/cancel for auditability; state is derived from now vs starts_at/ends_at.
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_workload_maintenances (
    id TEXT PRIMARY KEY,
    workload_id TEXT NOT NULL,
    starts_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    cancelled_at INTEGER,
    cancelled_by TEXT NOT NULL DEFAULT ''
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_workload_maintenances_wl ON runtime_workload_maintenances(workload_id, starts_at, ends_at)`);
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_leases (
    lease_id TEXT PRIMARY KEY,
    workload_id TEXT NOT NULL,
    tenant TEXT NOT NULL,
    holder TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    heartbeat_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    released_at INTEGER,
    reclaimed_at INTEGER
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_leases_tenant_status ON runtime_leases(tenant, status)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_leases_wl_status ON runtime_leases(workload_id, status)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_leases_expires ON runtime_leases(status, expires_at)`);
  // Runtime plane v14: per-workload trailing-minute call rate lookups.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_leases_wl_created ON runtime_leases(workload_id, created_at)`);
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_invocations (
    id TEXT PRIMARY KEY,
    workload_id TEXT NOT NULL,
    tenant TEXT NOT NULL,
    lease_id TEXT,
    caller TEXT NOT NULL DEFAULT '',
    caller_kind TEXT NOT NULL DEFAULT '',
    key_id TEXT,
    version TEXT NOT NULL DEFAULT '',
    method TEXT NOT NULL DEFAULT '',
    path TEXT NOT NULL DEFAULT '',
    http_status INTEGER,
    outcome TEXT NOT NULL DEFAULT 'pending',
    error_code TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    duration_ms INTEGER
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_invocations_wl_started ON runtime_invocations(workload_id, started_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_invocations_tenant_started ON runtime_invocations(tenant, started_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_invocations_key_started ON runtime_invocations(key_id, started_at)`);
  if (!db.prepare("PRAGMA table_info(runtime_invocations)").all().some((c) => c.name === "caller")) {
    db.exec("ALTER TABLE runtime_invocations ADD COLUMN caller TEXT NOT NULL DEFAULT ''");
  }
  for (const [col, type] of [
    ["caller_kind", "TEXT NOT NULL DEFAULT ''"],
    ["key_id", "TEXT"],
    ["version", "TEXT NOT NULL DEFAULT ''"],
    ["dispute_status", "TEXT NOT NULL DEFAULT 'none'"],
    ["dispute_reason", "TEXT"],
    ["disputed_at", "INTEGER"],
    ["disputed_by", "TEXT NOT NULL DEFAULT ''"],
  ]) {
    if (!db.prepare("PRAGMA table_info(runtime_invocations)").all().some((c) => c.name === col)) {
      db.exec(`ALTER TABLE runtime_invocations ADD COLUMN ${col} ${type}`);
    }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_settlements (
    id TEXT PRIMARY KEY,
    workload_id TEXT NOT NULL,
    tenant TEXT NOT NULL,
    period_start INTEGER NOT NULL,
    period_end INTEGER NOT NULL,
    calls_count INTEGER NOT NULL,
    amount_usd REAL NOT NULL,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    note TEXT
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_settlements_wl_created ON runtime_settlements(workload_id, created_at)`);
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_settlement_items (
    settlement_id TEXT NOT NULL,
    invocation_id TEXT NOT NULL,
    workload_id TEXT NOT NULL,
    cost_usd REAL NOT NULL,
    PRIMARY KEY (settlement_id, invocation_id)
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_settlement_items_settlement ON runtime_settlement_items(settlement_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_settlement_items_invocation ON runtime_settlement_items(invocation_id)`);
  } // !isPg: SQLite schema + migration guards

  const insEvent = db.prepare(`INSERT OR IGNORE INTO events
    (id, source, agent, runner, kind, ts, ingested_at, trace_id, payload)
    VALUES (@id, @source, @agent, @runner, @kind, @ts, @ingested_at, @trace_id, @payload)`);
  // Aggregation rides the same transaction as the raw row: a raw event that
  // landed must have contributed to the bill (and a duplicate id does neither).
  const upResident = db.prepare(`INSERT INTO residency_hourly (hour, agent, mem_mb_ms, cpu_ms, samples, shared_samples)
    VALUES (@hour, @agent, @mem_mb_ms, @cpu_ms, 1, @shared)
    ON CONFLICT(hour, agent) DO UPDATE SET
      mem_mb_ms = residency_hourly.mem_mb_ms + excluded.mem_mb_ms,
      cpu_ms = residency_hourly.cpu_ms + excluded.cpu_ms,
      samples = residency_hourly.samples + 1,
      shared_samples = residency_hourly.shared_samples + excluded.shared_samples`);
  const upStorage = db.prepare(`INSERT INTO storage_daily (day, agent, bytes, deployer)
    VALUES (@day, @agent, @bytes, @deployer)
    ON CONFLICT(day, agent) DO UPDATE SET bytes = excluded.bytes,
      deployer = COALESCE(excluded.deployer, storage_daily.deployer)`);

  const rowToEvent = (r) => ({
    id: r.id, source: r.source, agent: r.agent, runner: r.runner, kind: r.kind,
    ts: r.ts, ingested_at: r.ingested_at, trace_id: r.trace_id,
    payload: JSON.parse(r.payload || "{}"),
  });

  const mapWorkload = (r) => r ? {
    id: r.id,
    display_name: r.display_name,
    kind: r.kind,
    owner: r.owner,
    tenant: r.tenant,
    entry_url: r.entry_url,
    requirements: JSON.parse(r.requirements_json || "{}"),
    sla_target: r.sla_target == null ? null : Number(r.sla_target),
    unit_price_usd: r.unit_price_usd == null ? null : Number(r.unit_price_usd),
    status: r.status,
    health_status: r.health_status ?? "no_data",
    health_reason: r.health_reason ?? null,
    health_probed_at: r.health_probed_at == null ? null : Number(r.health_probed_at),
    active_version: r.active_version || "v1",
    listing_status: r.listing_status || "unlisted",
    listing_description: r.listing_description ?? null,
    listing_category: r.listing_category ?? null,
    listing_calling_method: r.listing_calling_method ?? null,
    listing_playground_enabled: r.listing_playground_enabled == null ? 1 : Number(r.listing_playground_enabled),
    listing_playground_path: r.listing_playground_path || "/",
    listing_playground_method: r.listing_playground_method || "GET",
    listing_submitted_at: r.listing_submitted_at == null ? null : Number(r.listing_submitted_at),
    listing_reviewed_at: r.listing_reviewed_at == null ? null : Number(r.listing_reviewed_at),
    listing_reviewed_by: r.listing_reviewed_by ?? "",
    listing_rejection_reason: r.listing_rejection_reason ?? null,
    retire_reason: r.retire_reason ?? null,
    retire_migration: r.retire_migration ?? null,
    retired_at: r.retired_at == null ? null : Number(r.retired_at),
    max_concurrent_leases: r.max_concurrent_leases == null ? null : Number(r.max_concurrent_leases),
    max_calls_per_minute: r.max_calls_per_minute == null ? null : Number(r.max_calls_per_minute),
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
    status_changed_at: Number(r.status_changed_at),
  } : null;

  const mapVersion = (r) => r ? {
    workload_id: r.workload_id,
    version: r.version,
    entry_url: r.entry_url,
    requirements: JSON.parse(r.requirements_json || "{}"),
    status: r.status,
    created_at: Number(r.created_at),
    created_by: r.created_by ?? "",
    retired_at: r.retired_at == null ? null : Number(r.retired_at),
  } : null;

  const mapKey = (r) => r ? {
    key_id: r.key_id,
    workload_id: r.workload_id,
    label: r.label,
    key_prefix: r.key_prefix,
    key_hash: r.key_hash,
    tenant: r.tenant,
    pinned_version: r.pinned_version ?? null,
    created_at: Number(r.created_at),
    created_by: r.created_by ?? "",
    revoked_at: r.revoked_at == null ? null : Number(r.revoked_at),
    expires_at: r.expires_at == null ? null : Number(r.expires_at),
    rate_limit_per_minute: r.rate_limit_per_minute == null ? null : Number(r.rate_limit_per_minute),
    rotated_from: r.rotated_from ?? null,
    permissions: (() => {
      try {
        const parsed = JSON.parse(r.permissions_json || "{}");
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch { return {}; }
    })(),
  } : null;

  const mapLease = (r) => r ? {
    lease_id: r.lease_id,
    workload_id: r.workload_id,
    tenant: r.tenant,
    holder: r.holder ?? "",
    status: r.status,
    created_at: Number(r.created_at),
    heartbeat_at: Number(r.heartbeat_at),
    expires_at: Number(r.expires_at),
    released_at: r.released_at == null ? null : Number(r.released_at),
    reclaimed_at: r.reclaimed_at == null ? null : Number(r.reclaimed_at),
  } : null;

  const mapMaintenance = (r) => r ? {
    id: r.id,
    workload_id: r.workload_id,
    starts_at: Number(r.starts_at),
    ends_at: Number(r.ends_at),
    reason: r.reason ?? "",
    created_at: Number(r.created_at),
    created_by: r.created_by ?? "",
    cancelled_at: r.cancelled_at == null ? null : Number(r.cancelled_at),
    cancelled_by: r.cancelled_by ?? "",
  } : null;

  // Shared hourly accumulation (rollupHour / rollupHourCommit —
  // wanxing-storage-longevity 1.1): with a progress pair, the bucket rows AND
  // the progress advance land in one transaction; a killed catch-up pass
  // resumes from the last CONFIRMED bucket, and recomputes are idempotent
  // overwrites.
  const rollupHourImpl = (hourKey, windowStartMs, windowEndMs, progress) => {
    const rows = db.prepare(`SELECT agent, kind, ts, payload FROM events WHERE ts >= ? AND ts < ? ORDER BY ts`).all(windowStartMs, windowEndMs);
    const acc = new Map(); // agent → accumulators
    const wake = new Map(); // agent → [wake_ms…]
    const harness = new Map(); // harness → { turns, errors, durations[], cold, warm }
    const wakeBySession = new Map(); // agent\0session → cold|warm (from turn_started)
    const pausedAt = new Map(); // agent → open paused ts (hour-clamped)
    for (const r of rows) {
      // Cell snapshots (add-fleet-cell-views) and per-tenant channel usage
      // never enter the rollup face: they contribute to no agent metric, and
      // registering their identities here would leak them into the board's
      // resident agents_total.
      if (r.kind === "cell_stats" || r.kind === "channel_usage") continue;
      const a = acc.get(r.agent) ?? {
        turns: 0, errors: 0, minutes: 0, usd: 0, pending_usd: 0, pending_minutes: 0, kills: 0, pausedMs: 0,
        durSum: 0, durCount: 0, cold: 0, warm: 0, errorKinds: null,
      };
      const p = JSON.parse(r.payload || "{}");
      const sessionKey = `${r.agent}\u0000${p.session ?? ""}`;
      const hName = typeof p.harness === "string" && p.harness ? p.harness : "unknown";
      const hAcc = () => {
        let h = harness.get(hName);
        if (!h) {
          h = { turns: 0, errors: 0, durations: [], cold: 0, warm: 0 };
          harness.set(hName, h);
        }
        return h;
      };
      const countWake = (wc) => {
        if (!wc) return;
        const h = hAcc();
        if (wc === "cold") { a.cold += 1; h.cold += 1; } else { a.warm += 1; h.warm += 1; }
      };
      switch (r.kind) {
        case "turn_started": {
          if (Number.isFinite(Number(p.wake_ms))) {
            (wake.get(r.agent) ?? wake.set(r.agent, []).get(r.agent)).push(Number(p.wake_ms));
          }
          const wc = wakeClassOf(p);
          if (wc) wakeBySession.set(sessionKey, wc);
          break;
        }
        case "turn_ended": {
          a.turns += 1;
          const h = hAcc();
          h.turns += 1;
          if (p.outcome === "error") { a.errors += 1; h.errors += 1; }
          const dur = typeof p.duration_ms === "number" && Number.isFinite(p.duration_ms) ? p.duration_ms : null;
          if (dur != null) {
            a.durSum += dur;
            a.durCount += 1;
            h.durations.push(dur);
          }
          // One wake count per ended turn: the start's classification is the
          // truth; an end-only payload (older/other runner shapes) still
          // counts. Missing both stays unknown.
          const wc = wakeBySession.get(sessionKey) ?? wakeClassOf(p);
          wakeBySession.delete(sessionKey);
          countWake(wc);
          if (p.outcome === "error" && typeof p.error_kind === "string" && p.error_kind) {
            a.errorKinds ??= new Map();
            a.errorKinds.set(p.error_kind, (a.errorKinds.get(p.error_kind) ?? 0) + 1);
          }
          break;
        }
        case "settled": {
          // board-spend-excludes-pending: only money that was really
          // collected counts as spent. A pending settlement (settlement
          // failed / deferred to the sweeper) is not collected money — it
          // lives in pending_usd/pending_minutes so the board shows it in
          // "未结算" instead of inflating 花费. Waived bills are 0 anyway.
          if (String(p.settlement_status ?? "").toLowerCase() === "pending") {
            a.pending_usd += Number(p.usd) || 0;
            a.pending_minutes += Number(p.minutes_billed) || 0;
          } else {
            a.usd += Number(p.usd) || 0;
            a.minutes += Number(p.minutes_billed) || 0;
          }
          break;
        }
        case "budget_killed": a.kills += 1; break;
        case "paused": pausedAt.set(r.agent, Math.max(r.ts, windowStartMs)); break;
        case "resumed": {
          const from = pausedAt.get(r.agent);
          if (from != null) {
            a.pausedMs += Math.min(r.ts, windowEndMs) - from;
            pausedAt.delete(r.agent);
          }
          break;
        }
        default: break;
      }
      acc.set(r.agent, a);
    }
    const pct = (xs) => {
      if (!xs || xs.length === 0) return null;
      const s = xs.slice().sort((x, y) => x - y);
      return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * 0.5))]);
    };
    const pct95 = (xs) => {
      if (!xs || xs.length === 0) return null;
      const s = xs.slice().sort((x, y) => x - y);
      return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]);
    };
    // Batched upserts (rollup-batched-upsert): per-row round-trips through the
    // synchronous pg driver blocked the event loop on busy hours — the 23:00
    // UTC bucket with 103 agents measured as a single ~4.8s stretch at boot
    // (SELECT window + 103+ sequential prepared upserts inside one sync tx).
    // Chunked multi-row INSERT ... ON CONFLICT is one round-trip per chunk and
    // the syntax is identical on PG and SQLite.
    const ROLLUP_CHUNK = 100;
    const agentRowSql = `INSERT INTO rollup_agent_hour
      (hour, agent, turns, errors, minutes_billed, usd, wake_p50_ms, wake_p95_ms, budget_kills, paused_minutes, pending_usd, pending_minutes,
       avg_turn_ms, cold_wakes, warm_wakes, error_kinds_json)
      VALUES %VALUES%
      ON CONFLICT (hour, agent) DO UPDATE SET
        turns=excluded.turns, errors=excluded.errors, minutes_billed=excluded.minutes_billed, usd=excluded.usd,
        wake_p50_ms=excluded.wake_p50_ms, wake_p95_ms=excluded.wake_p95_ms, budget_kills=excluded.budget_kills,
        paused_minutes=excluded.paused_minutes, pending_usd=excluded.pending_usd, pending_minutes=excluded.pending_minutes,
        avg_turn_ms=excluded.avg_turn_ms, cold_wakes=excluded.cold_wakes, warm_wakes=excluded.warm_wakes,
        error_kinds_json=excluded.error_kinds_json`;
    const harnessRowSql = `INSERT INTO rollup_harness_hour
      (hour, harness, turns, errors, p50_ms, p95_ms, cold_wakes, warm_wakes)
      VALUES %VALUES%
      ON CONFLICT (hour, harness) DO UPDATE SET
        turns=excluded.turns, errors=excluded.errors, p50_ms=excluded.p50_ms, p95_ms=excluded.p95_ms,
        cold_wakes=excluded.cold_wakes, warm_wakes=excluded.warm_wakes`;
    const bindRows = (sqlTemplate, cols) => {
      const tuples = [];
      for (let i = 0; i < rowsBuf.length; i += ROLLUP_CHUNK) {
        tuples.push(rowsBuf.slice(i, i + ROLLUP_CHUNK));
      }
      for (const chunk of tuples) {
        const sql = sqlTemplate.replace("%VALUES%", chunk.map(() => `(${Array(cols).fill("?").join(", ")})`).join(", "));
        db.prepare(sql).run(...chunk.flat());
      }
    };
    let rowsBuf = [];
    const metaSet = progress
      ? db.prepare("INSERT INTO kv_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      : null;
    const tx = db.transaction(() => {
      rowsBuf = [];
      for (const [agent, a] of acc) {
        rowsBuf.push([hourKey, agent, a.turns, a.errors, a.minutes, a.usd,
          pct(wake.get(agent)), pct95(wake.get(agent)), a.kills, a.pausedMs / 60_000,
          a.pending_usd, a.pending_minutes,
          a.durCount > 0 ? Math.round(a.durSum / a.durCount) : null,
          (a.cold + a.warm) > 0 ? a.cold : null,
          (a.cold + a.warm) > 0 ? a.warm : null,
          a.errorKinds && a.errorKinds.size > 0
            ? JSON.stringify(Object.fromEntries([...a.errorKinds.entries()].sort(([x], [y]) => x.localeCompare(y))))
            : null]);
      }
      bindRows(agentRowSql, 16);
      rowsBuf = [];
      for (const [name, h] of harness) {
        if (h.turns === 0 && h.cold === 0 && h.warm === 0) continue;
        rowsBuf.push([hourKey, name, h.turns, h.errors, pct(h.durations), pct95(h.durations),
          (h.cold + h.warm) > 0 ? h.cold : null,
          (h.cold + h.warm) > 0 ? h.warm : null]);
      }
      bindRows(harnessRowSql, 8);
      // Hours with prior rollup rows but no raw events left (retention
      // cleaned them, or the recompute window shifted) keep their values —
      // rollups are append-only truth, never recomputed from nothing.
      if (progress) metaSet.run(progress[0], progress[1]);
    });
    tx();
    return acc.size;
  };

  function invocationWhere(workloadId, { outcome = null, tenant = null, caller = null, key_id = null, since = null, until = null } = {}) {
    const where = ["i.workload_id = ?"];
    const args = [workloadId];
    if (outcome) { where.push("i.outcome = ?"); args.push(outcome); }
    if (tenant) { where.push("i.tenant = ?"); args.push(tenant); }
    if (caller) { where.push("i.caller = ?"); args.push(caller); }
    if (key_id) { where.push("i.key_id = ?"); args.push(key_id); }
    if (since != null) { where.push("i.started_at >= ?"); args.push(Number(since)); }
    if (until != null) { where.push("i.started_at <= ?"); args.push(Number(until)); }
    return { where, args };
  }

  function mapInvocationRow(r) {
    return {
      id: r.id,
      workload_id: r.workload_id,
      tenant: r.tenant,
      caller: String(r.caller || "").trim() || r.holder || null,
      caller_kind: r.caller_kind || null,
      key_id: r.key_id ?? null,
      version: r.version || null,
      holder: r.holder ?? null,
      lease_id: r.lease_id ?? null,
      method: r.method ?? "",
      path: r.path ?? "",
      http_status: r.http_status == null ? null : Number(r.http_status),
      outcome: r.outcome,
      error_code: r.error_code ?? null,
      started_at: Number(r.started_at),
      ended_at: r.ended_at == null ? null : Number(r.ended_at),
      duration_ms: r.duration_ms == null ? null : Number(r.duration_ms),
      dispute: {
        status: r.dispute_status === "disputed" ? "disputed" : "none",
        reason: r.dispute_reason ?? null,
        marked_at: r.disputed_at == null ? null : Number(r.disputed_at),
        marked_by: r.disputed_by || "",
      },
    };
  }

  function pctNearest(sorted, p) {
    if (!sorted.length) return null;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
  }

  return {
    status() {
      return degraded
        ? { backend: "pg", state: "degraded", degraded: true, reason: degraded.reason, fallback: degraded.fallback }
        : { backend: wantPg ? "pg" : "sqlite", state: "ok", degraded: false, reason: null, fallback: null };
    },
    get degraded() { return degraded ? { ...degraded } : null; },
    // Deploy-plane readiness probe (pkt-001): honest reachability of the
    // event store's PG backend. A PG-degraded store keeps serving from its
    // local *.degraded.db spool, but readiness must report the degraded PG
    // (with the recorded cause) rather than a fake ok from the fallback.
    ping() {
      if (degraded) return { ok: false, backend: "postgres", error: degraded.reason, fallback: degraded.fallback };
      try {
        db.prepare("SELECT 1 AS ok").get();
        return { ok: true, backend: wantPg ? "postgres" : "sqlite" };
      } catch (e) {
        return { ok: false, backend: wantPg ? "postgres" : "sqlite", error: String(e?.message ?? e) };
      }
    },
    close() { db.close(); },

    // ── kv meta (rollup progress, wanxing-storage-longevity 1.1) ───────────
    metaGet(key) {
      const r = db.prepare("SELECT value FROM kv_meta WHERE key = ?").get(key);
      return r ? r.value : null;
    },
    metaSet(key, value) {
      db.prepare("INSERT INTO kv_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
    },

    // Batch insert; returns how many rows landed (dupes silently ignored —
    // at-least-once upstream means id repeats are the norm, not the error).
    insertMany(events, ingestedAt) {
      const tx = db.transaction((rows) => {
        let n = 0;
        for (const e of rows) {
          const res = insEvent.run({
            id: String(e.id), source: String(e.source), agent: String(e.agent),
            runner: e.runner ? String(e.runner) : null, kind: String(e.kind),
            ts: Number(e.ts), ingested_at: Number(e.ingested_at ?? ingestedAt),
            trace_id: e.trace_id ? String(e.trace_id) : null,
            payload: JSON.stringify(e.payload ?? {}),
          });
          n += res.changes;
          if (res.changes && e.kind === "resident_sample") {
            const mem = Number(e.payload?.mem_mb_ms);
            const cpu = Number(e.payload?.cpu_ms);
            if ((Number.isFinite(mem) && mem > 0) || (Number.isFinite(cpu) && cpu > 0)) {
              upResident.run({
                hour: Math.floor(Number(e.ts) / 3_600_000) * 3_600_000,
                agent: String(e.agent),
                mem_mb_ms: Number.isFinite(mem) && mem > 0 ? mem : 0,
                cpu_ms: Number.isFinite(cpu) && cpu > 0 ? cpu : 0,
                shared: e.payload?.shared ? 1 : 0,
              });
            }
          } else if (res.changes && e.kind === "storage_sample") {
            const bytes = Number(e.payload?.bytes);
            if (Number.isFinite(bytes) && bytes >= 0) {
              const dep = typeof e.payload?.deployer === "string" && e.payload.deployer ? String(e.payload.deployer).toLowerCase() : null;
              upStorage.run({
                day: new Date(Number(e.ts)).toISOString().slice(0, 10),
                agent: String(e.agent),
                bytes: Math.round(bytes),
                deployer: dep,
              });
            }
          }
        }
        return n;
      });
      return tx(events);
    },

    // Residency billing read (add-residency-resource-billing): per agent over a
    // window. GB-hours = mem_mb_ms / 1024 / 3.6e6; GB-days = bytes / 1e9 per
    // daily sample. Missing hours/days are simply absent counts — the caller
    // must present them as unknown, never as zero usage.
    resourcesBetween(fromMs, toMs) {
      const fromHour = Math.floor(Number(fromMs) / 3_600_000) * 3_600_000;
      const toHour = Math.ceil(Number(toMs) / 3_600_000) * 3_600_000;
      const fromDay = new Date(Number(fromMs)).toISOString().slice(0, 10);
      const toDay = new Date(Number(toMs) + 86_400_000).toISOString().slice(0, 10);
      const mem = db.prepare(`SELECT agent, SUM(mem_mb_ms) AS memMbMs, SUM(cpu_ms) AS cpuMs, COUNT(*) AS hours, SUM(shared_samples) AS sharedSamples
        FROM residency_hourly WHERE hour >= ? AND hour < ? GROUP BY agent`).all(fromHour, toHour);
      const sto = db.prepare(`SELECT agent, SUM(bytes) AS bytes, COUNT(*) AS days, MAX(deployer) AS deployer
        FROM storage_daily WHERE day >= ? AND day < ? GROUP BY agent`).all(fromDay, toDay);
      const out = new Map();
      const row = (a) => out.get(a) ?? out.set(a, { agent: a, memMbMs: 0, cpuMs: 0, hoursWithData: 0, sharedSamples: 0, storageBytes: 0, daysWithData: 0, deployer: null }).get(a);
      for (const r of mem) Object.assign(row(r.agent), { memMbMs: Number(r.memMbMs) || 0, cpuMs: Number(r.cpuMs) || 0, hoursWithData: Number(r.hours) || 0, sharedSamples: Number(r.sharedSamples) || 0 });
      for (const r of sto) Object.assign(row(r.agent), { storageBytes: Number(r.bytes) || 0, daysWithData: Number(r.days) || 0, deployer: r.deployer ?? null });
      return [...out.values()];
    },

    // Raw rows in [since, now] — board synthesis and rollup input.
    rawSince(sinceMs, kinds = null) {
      const rows = kinds
        ? db.prepare(`SELECT * FROM events WHERE ts >= ? AND kind IN (${kinds.map(() => "?").join(",")}) ORDER BY ts`).all(sinceMs, ...kinds)
        : db.prepare(`SELECT * FROM events WHERE ts >= ? ORDER BY ts`).all(sinceMs);
      return rows.map(rowToEvent);
    },

    // Kind-indexed window (idx_events_kind_ts): the board's live-synthesis
    // queries ride this, never rawSince — at a sustained 1M events/day a
    // full raw window scan is seconds; kind windows are its bounded slices.
    kindSince(kinds, sinceMs) {
      const rows = db.prepare(`SELECT * FROM events WHERE kind IN (${kinds.map(() => "?").join(",")}) AND ts >= ? ORDER BY ts`).all(...kinds, sinceMs);
      return rows.map(rowToEvent);
    },

    // Per-runner last-seen, aggregated in SQL (add-agent-led-multi-host-lease
    // 2.x): the board must be able to say "this runner has been silent for N
    // minutes" instead of letting the key vanish from a 30-minute window and
    // calling that "offline". Grouping here (rather than scanning every
    // runner_stats row in JS) keeps a day-long lookback cheap: at a 30s beat
    // one runner writes 2,880 rows/day.
    runnerLastSeen({ sinceMs = 0, kind = "runner_stats" } = {}) {
      return db
        .prepare(
          `SELECT runner, MAX(ts) AS last_seen_at, COUNT(*) AS beats
             FROM events
            WHERE kind = ? AND runner IS NOT NULL AND runner != '' AND ts >= ?
            GROUP BY runner
            ORDER BY last_seen_at DESC`,
        )
        .all(kind, sinceMs);
    },

    timeline(agent, { since = 0, limit = 100 } = {}) {
      const rows = db.prepare(`SELECT * FROM events WHERE agent = ? AND ts >= ? ORDER BY ts DESC LIMIT ?`).all(agent, since, limit);
      return rows.map(rowToEvent);
    },

    // Retention: raw events older than the window go; rollups stay forever.
    // `limit > 0` bounds ONE delete so a 14-day backlog (135k rows in prod on
    // 2026-12-31 took 3.3s in a single statement) is expired in chunks with
    // yields between them instead of one blocking DELETE.
    retain(nowMs, retentionMs, { limit = 0 } = {}) {
      const cutoff = nowMs - retentionMs;
      if (limit > 0) {
        return db.prepare(`DELETE FROM events WHERE rowid IN (SELECT rowid FROM events WHERE ts < ? LIMIT ?)`).run(cutoff, limit).changes;
      }
      return db.prepare(`DELETE FROM events WHERE ts < ?`).run(cutoff).changes;
    },

    // ── Rollup (idempotent recompute per hour) ─────────────────────────────
    rollupHour(hourKey, windowStartMs, windowEndMs) {
      return rollupHourImpl(hourKey, windowStartMs, windowEndMs, null);
    },

    // rollupHour + progress advance in ONE transaction
    // (wanxing-storage-longevity 1.1): a killed pass resumes from the last
    // bucket it actually confirmed; re-running a computed bucket is an
    // idempotent overwrite. Same accumulation as rollupHour.
    rollupHourCommit(hourKey, windowStartMs, windowEndMs, progressKey, progressValue) {
      return rollupHourImpl(hourKey, windowStartMs, windowEndMs, [progressKey, progressValue]);
    },

    rollupRows(hourKeys) {
      if (!hourKeys.length) return [];
      return db.prepare(`SELECT * FROM rollup_agent_hour WHERE hour IN (${hourKeys.map(() => "?").join(",")})`).all(...hourKeys);
    },

    rollupHarnessRows(hourKeys) {
      if (!hourKeys.length) return [];
      return db.prepare(`SELECT * FROM rollup_harness_hour WHERE hour IN (${hourKeys.map(() => "?").join(",")})`).all(...hourKeys);
    },

    // Deploy metrics (pkt-001): cumulative cold/warm wakes recorded by the
    // hourly rollups (NULL cold_wakes columns contribute 0, never unknown=1).
    rollupColdWakesTotal() {
      const r = db.prepare(`SELECT COALESCE(SUM(cold_wakes), 0) AS cold, COALESCE(SUM(warm_wakes), 0) AS warm
        FROM rollup_agent_hour`).get();
      return { cold_wakes: Number(r?.cold) || 0, warm_wakes: Number(r?.warm) || 0 };
    },

    // ── Managed infra plane (契约纳管 v0) ───────────────────────────────────
    // A registered object is a declaration (owner stays with the owner); the
    // readings table holds the last probe snapshot only. Neither table stores
    // the managed object's own data or credentials.
    managedInfraUpsert(decl, nowMs) {
      const created = !db.prepare("SELECT id FROM managed_infra_objects WHERE id = ?").get(decl.id);
      const ts = Number(nowMs);
      db.prepare(`INSERT INTO managed_infra_objects
        (id, kind, display_name, owner, endpoints_json, thresholds_json, registered_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, display_name = excluded.display_name,
          owner = excluded.owner, endpoints_json = excluded.endpoints_json,
          thresholds_json = excluded.thresholds_json, updated_at = excluded.updated_at`)
        .run(decl.id, decl.kind, decl.display_name, decl.owner, JSON.stringify(decl.endpoints),
          JSON.stringify(decl.thresholds ?? {}), ts, ts);
      return { created, row: this.managedInfraGet(decl.id) };
    },

    managedInfraGet(id) {
      const r = db.prepare("SELECT * FROM managed_infra_objects WHERE id = ?").get(id);
      if (!r) return null;
      return mapManagedInfraRow(r);
    },

    managedInfraList() {
      const rows = db.prepare("SELECT * FROM managed_infra_objects ORDER BY id").all();
      return rows.map(mapManagedInfraRow);
    },

    managedInfraSaveReading(id, probedAt, status, statusReason, readings) {
      db.prepare(`INSERT INTO managed_infra_readings (id, probed_at, status, status_reason, readings_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET probed_at = excluded.probed_at, status = excluded.status,
          status_reason = excluded.status_reason, readings_json = excluded.readings_json`)
        .run(id, Number(probedAt), status, statusReason ?? null, JSON.stringify(readings ?? {}));
    },

    managedInfraGetReading(id) {
      const r = db.prepare("SELECT * FROM managed_infra_readings WHERE id = ?").get(id);
      if (!r) return null;
      return {
        probed_at: Number(r.probed_at), status: r.status,
        status_reason: r.status_reason ?? null,
        readings: JSON.parse(r.readings_json || "{}"),
      };
    },

    managedInfraReadings() {
      const rows = db.prepare("SELECT * FROM managed_infra_readings").all();
      const out = new Map();
      for (const r of rows) {
        out.set(r.id, {
          probed_at: Number(r.probed_at), status: r.status,
          status_reason: r.status_reason ?? null,
          readings: JSON.parse(r.readings_json || "{}"),
        });
      }
      return out;
    },

    // v9: removing a managed object deletes only Wanxing's declaration and its
    // last reading; the object itself and its ownership are untouched.
    managedInfraRemove(id) {
      const res = db.prepare("DELETE FROM managed_infra_objects WHERE id = ?").run(id);
      db.prepare("DELETE FROM managed_infra_readings WHERE id = ?").run(id);
      return Number(res?.changes ?? 0) > 0;
    },

    // ── Runtime plane (AI 运行面 v1) ────────────────────────────────────────
    runtimeWorkloadUpsert(decl, nowMs) {
      const existing = this.runtimeWorkloadGet(decl.id);
      const ts = Number(nowMs);
      if (existing) {
        db.prepare(`UPDATE runtime_workloads SET
          display_name = ?, kind = ?, owner = ?, tenant = ?, entry_url = ?, requirements_json = ?,
          sla_target = ?, unit_price_usd = ?, updated_at = ?
          WHERE id = ?`).run(
          decl.display_name, decl.kind, decl.owner, decl.tenant, decl.entry_url,
          JSON.stringify(decl.requirements), decl.sla_target ?? null, decl.unit_price_usd ?? null,
          ts, decl.id,
        );
      } else {
        db.prepare(`INSERT INTO runtime_workloads
          (id, display_name, kind, owner, tenant, entry_url, requirements_json, sla_target, unit_price_usd,
           status, health_status, health_reason, health_probed_at, created_at, updated_at, status_changed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'online', 'no_data', NULL, NULL, ?, ?, ?)`).run(
          decl.id, decl.display_name, decl.kind, decl.owner, decl.tenant, decl.entry_url,
          JSON.stringify(decl.requirements), decl.sla_target ?? null, decl.unit_price_usd ?? null,
          ts, ts, ts,
        );
      }
      return { created: !existing, row: this.runtimeWorkloadGet(decl.id) };
    },

    runtimeWorkloadGet(id) {
      return mapWorkload(db.prepare("SELECT * FROM runtime_workloads WHERE id = ?").get(id));
    },

    runtimeWorkloadList() {
      return db.prepare("SELECT * FROM runtime_workloads ORDER BY id").all().map(mapWorkload);
    },

    runtimeWorkloadSetStatus(id, status, nowMs) {
      const ts = Number(nowMs);
      db.prepare("UPDATE runtime_workloads SET status = ?, status_changed_at = ?, updated_at = ? WHERE id = ?")
        .run(status, ts, ts, id);
      return this.runtimeWorkloadGet(id);
    },

    runtimeWorkloadSetLimits(id, { maxConcurrentLeases = null, maxCallsPerMinute = null }, nowMs) {
      const ts = Number(nowMs);
      db.prepare(`UPDATE runtime_workloads SET
        max_concurrent_leases = ?, max_calls_per_minute = ?, updated_at = ? WHERE id = ?`)
        .run(
          maxConcurrentLeases == null ? null : Number(maxConcurrentLeases),
          maxCallsPerMinute == null ? null : Number(maxCallsPerMinute),
          ts, id,
        );
      return this.runtimeWorkloadGet(id);
    },

    runtimeWorkloadSetSlaTarget(id, slaTarget, nowMs) {
      const ts = Number(nowMs);
      db.prepare("UPDATE runtime_workloads SET sla_target = ?, updated_at = ? WHERE id = ?")
        .run(slaTarget == null ? null : Number(slaTarget), ts, id);
      return this.runtimeWorkloadGet(id);
    },

    runtimeWorkloadSetListing(id, listing, nowMs) {
      const ts = Number(nowMs);
      db.prepare(`UPDATE runtime_workloads SET
        listing_status = ?, listing_description = ?, listing_category = ?, listing_calling_method = ?,
        listing_playground_enabled = ?, listing_playground_path = ?, listing_playground_method = ?,
        listing_submitted_at = ?, listing_reviewed_at = ?, listing_reviewed_by = ?, listing_rejection_reason = ?,
        updated_at = ? WHERE id = ?`).run(
        listing.status,
        listing.description ?? null,
        listing.category ?? null,
        listing.calling_method ?? null,
        listing.playground_enabled ? 1 : 0,
        listing.playground_path || "/",
        listing.playground_method || "GET",
        listing.submitted_at ?? null,
        listing.reviewed_at ?? null,
        listing.reviewed_by ?? "",
        listing.rejection_reason ?? null,
        ts, id,
      );
      return this.runtimeWorkloadGet(id);
    },

    runtimeWorkloadReviewListing(id, { status, reviewedAt, reviewedBy, rejectionReason }, nowMs) {
      const ts = Number(nowMs);
      db.prepare(`UPDATE runtime_workloads SET
        listing_status = ?, listing_reviewed_at = ?, listing_reviewed_by = ?, listing_rejection_reason = ?,
        updated_at = ? WHERE id = ?`).run(
        status, Number(reviewedAt), String(reviewedBy ?? ""), rejectionReason ?? null, ts, id,
      );
      return this.runtimeWorkloadGet(id);
    },

    runtimeWorkloadSetRetirement(id, { reason, migration, retiredAt }, nowMs) {
      const ts = Number(nowMs);
      db.prepare(`UPDATE runtime_workloads SET
        retire_reason = ?, retire_migration = ?, retired_at = ?, updated_at = ? WHERE id = ?`).run(
        reason ?? null, migration ?? null, retiredAt == null ? null : Number(retiredAt), ts, id,
      );
      return this.runtimeWorkloadGet(id);
    },

    runtimeWorkloadSetHealth(id, probedAt, status, reason) {
      db.prepare("UPDATE runtime_workloads SET health_status = ?, health_reason = ?, health_probed_at = ? WHERE id = ?")
        .run(status, reason ?? null, Number(probedAt), id);
      return this.runtimeWorkloadGet(id);
    },

    runtimeWorkloadSetActiveVersion(id, { version, entryUrl, requirements, nowMs }) {
      db.prepare(`UPDATE runtime_workloads SET
        active_version = ?, entry_url = ?, requirements_json = ?, updated_at = ?,
        health_status = 'no_data', health_reason = 'version_published', health_probed_at = NULL
        WHERE id = ?`).run(version, entryUrl, JSON.stringify(requirements), Number(nowMs), id);
      return this.runtimeWorkloadGet(id);
    },

    runtimeWorkloadVersionList(workloadId) {
      return db.prepare("SELECT * FROM runtime_workload_versions WHERE workload_id = ? ORDER BY created_at, version")
        .all(workloadId).map(mapVersion);
    },

    runtimeWorkloadVersionGet(workloadId, version) {
      return mapVersion(db.prepare("SELECT * FROM runtime_workload_versions WHERE workload_id = ? AND version = ?")
        .get(workloadId, version));
    },

    runtimeWorkloadVersionAdd(v) {
      db.prepare(`INSERT INTO runtime_workload_versions
        (workload_id, version, entry_url, requirements_json, status, created_at, created_by, retired_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        v.workload_id, v.version, v.entry_url, JSON.stringify(v.requirements ?? {}),
        v.status ?? "active", Number(v.created_at), v.created_by ?? "",
        v.retired_at == null ? null : Number(v.retired_at),
      );
      return this.runtimeWorkloadVersionGet(v.workload_id, v.version);
    },

    runtimeWorkloadVersionUpdate(workloadId, version, { entryUrl, requirements, nowMs }) {
      db.prepare("UPDATE runtime_workload_versions SET entry_url = ?, requirements_json = ? WHERE workload_id = ? AND version = ?")
        .run(entryUrl, JSON.stringify(requirements ?? {}), workloadId, version);
      return this.runtimeWorkloadVersionGet(workloadId, version);
    },

    runtimeWorkloadVersionSetRetired(workloadId, version, nowMs) {
      db.prepare("UPDATE runtime_workload_versions SET status = 'retired', retired_at = ? WHERE workload_id = ? AND version = ?")
        .run(Number(nowMs), workloadId, version);
      return this.runtimeWorkloadVersionGet(workloadId, version);
    },

    // ── Runtime plane v12: canary rollouts ─────────────────────────────────
    runtimeWorkloadRolloutAdd(r) {
      db.prepare(`INSERT INTO runtime_workload_rollouts
        (id, workload_id, stable_version, candidate_version, weight_percent, status, reason,
         started_at, started_by, ended_at, ended_by, end_reason, auto_aborted, auto_promoted,
         auto_promote_after_secs, auto_promote_min_calls,
         candidate_health_status, candidate_health_reason, candidate_health_probed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        r.id, r.workload_id, r.stable_version, r.candidate_version, Number(r.weight_percent),
        r.status ?? "active", String(r.reason ?? ""), Number(r.started_at), String(r.started_by ?? ""),
        r.ended_at ?? null, r.ended_by ?? null, r.end_reason ?? null, r.auto_aborted ? 1 : 0,
        r.auto_promoted ? 1 : 0,
        r.auto_promote_after_secs == null ? null : Number(r.auto_promote_after_secs),
        Number(r.auto_promote_min_calls ?? 1),
        r.candidate_health_status ?? "no_data", r.candidate_health_reason ?? null,
        r.candidate_health_probed_at == null ? null : Number(r.candidate_health_probed_at),
      );
      return this.runtimeWorkloadRolloutGet(r.id);
    },

    runtimeWorkloadRolloutGet(id) {
      return mapRolloutRow(db.prepare("SELECT * FROM runtime_workload_rollouts WHERE id = ?").get(id));
    },

    runtimeWorkloadRolloutActive(workloadId) {
      return mapRolloutRow(db.prepare(
        "SELECT * FROM runtime_workload_rollouts WHERE workload_id = ? AND status = 'active' ORDER BY started_at DESC, id DESC LIMIT 1",
      ).get(workloadId));
    },

    // Bulk form for snapshot(): one query instead of one per workload
    // (workload-snapshot-batch). First row per workload wins — same ordering
    // as runtimeWorkloadRolloutActive's LIMIT 1.
    runtimeWorkloadRolloutActiveMap() {
      const rows = db.prepare(
        "SELECT * FROM runtime_workload_rollouts WHERE status = 'active' ORDER BY started_at DESC, id DESC",
      ).all();
      const out = new Map();
      for (const r of rows) {
        const m = mapRolloutRow(r);
        if (m && !out.has(m.workload_id)) out.set(m.workload_id, m);
      }
      return out;
    },

    runtimeWorkloadRolloutList(workloadId, limit = 20) {
      const n = Math.max(1, Math.min(Number(limit) || 20, 200));
      return db.prepare("SELECT * FROM runtime_workload_rollouts WHERE workload_id = ? ORDER BY started_at DESC, id DESC LIMIT ?")
        .all(workloadId, n).map(mapRolloutRow);
    },

    runtimeWorkloadRolloutEnd(id, { status, endedAt, endedBy = "", endReason = null, autoAborted = false, autoPromoted = false }) {
      db.prepare(`UPDATE runtime_workload_rollouts SET
        status = ?, ended_at = ?, ended_by = ?, end_reason = ?, auto_aborted = ?, auto_promoted = ?
        WHERE id = ? AND status = 'active'`).run(
        status, Number(endedAt), String(endedBy ?? ""), endReason ?? null, autoAborted ? 1 : 0, autoPromoted ? 1 : 0, id,
      );
      return this.runtimeWorkloadRolloutGet(id);
    },

    runtimeWorkloadRolloutSetWeight(id, { weightPercent }) {
      db.prepare("UPDATE runtime_workload_rollouts SET weight_percent = ? WHERE id = ? AND status = 'active'")
        .run(Number(weightPercent), id);
      return this.runtimeWorkloadRolloutGet(id);
    },

    runtimeWorkloadRolloutSetCandidateHealth(id, { status, reason = null, probedAt }) {
      db.prepare(`UPDATE runtime_workload_rollouts SET
        candidate_health_status = ?, candidate_health_reason = ?, candidate_health_probed_at = ?
        WHERE id = ?`).run(status, reason ?? null, Number(probedAt), id);
      return this.runtimeWorkloadRolloutGet(id);
    },

    runtimeWorkloadKeyAdd(k) {
      db.prepare(`INSERT INTO runtime_workload_keys
        (key_id, workload_id, label, key_prefix, key_hash, tenant, pinned_version, created_at, created_by, revoked_at, permissions_json, expires_at, rate_limit_per_minute, rotated_from)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`).run(
        k.key_id, k.workload_id, k.label, k.key_prefix, k.key_hash, k.tenant,
        k.pinned_version ?? null, Number(k.created_at), k.created_by ?? "",
        JSON.stringify(k.permissions ?? {}),
        k.expires_at == null ? null : Number(k.expires_at),
        k.rate_limit_per_minute == null ? null : Number(k.rate_limit_per_minute),
        k.rotated_from ?? null,
      );
      return this.runtimeWorkloadKeyGet(k.key_id);
    },

    runtimeWorkloadKeyGet(keyId) {
      return mapKey(db.prepare("SELECT * FROM runtime_workload_keys WHERE key_id = ?").get(keyId));
    },

    runtimeWorkloadKeyByHash(keyHash) {
      return mapKey(db.prepare("SELECT * FROM runtime_workload_keys WHERE key_hash = ?").get(keyHash));
    },

    runtimeWorkloadKeysList(workloadId) {
      return db.prepare("SELECT * FROM runtime_workload_keys WHERE workload_id = ? ORDER BY created_at DESC, key_id DESC")
        .all(workloadId).map(mapKey);
    },

    runtimeWorkloadKeysPinned(workloadId, version) {
      return db.prepare("SELECT * FROM runtime_workload_keys WHERE workload_id = ? AND pinned_version = ? AND revoked_at IS NULL ORDER BY created_at, key_id")
        .all(workloadId, version).map(mapKey);
    },

    runtimeWorkloadKeyRevoke(workloadId, keyId, nowMs) {
      db.prepare("UPDATE runtime_workload_keys SET revoked_at = ? WHERE workload_id = ? AND key_id = ? AND revoked_at IS NULL")
        .run(Number(nowMs), workloadId, keyId);
      return this.runtimeWorkloadKeyGet(keyId);
    },

    // Runtime plane v18: online update of a caller key's non-secret policy
    // (label / permissions / expires_at / rate_limit_per_minute).
    runtimeWorkloadKeyUpdate(workloadId, keyId, patch) {
      db.prepare(`UPDATE runtime_workload_keys
        SET label = ?, permissions_json = ?, expires_at = ?, rate_limit_per_minute = ?
        WHERE workload_id = ? AND key_id = ? AND revoked_at IS NULL`).run(
        patch.label,
        JSON.stringify(patch.permissions ?? {}),
        patch.expires_at == null ? null : Number(patch.expires_at),
        patch.rate_limit_per_minute == null ? null : Number(patch.rate_limit_per_minute),
        workloadId, keyId,
      );
      return this.runtimeWorkloadKeyGet(keyId);
    },

    // Runtime plane v15: shorten a source key's expiry during a grace-period
    // rotation (never touches revoked_at; NULL clears expiry).
    runtimeWorkloadKeySetExpiresAt(workloadId, keyId, expiresAt) {
      db.prepare("UPDATE runtime_workload_keys SET expires_at = ? WHERE workload_id = ? AND key_id = ? AND revoked_at IS NULL")
        .run(expiresAt == null ? null : Number(expiresAt), workloadId, keyId);
      return this.runtimeWorkloadKeyGet(keyId);
    },

    // ── Runtime plane v15: workload maintenance windows ────────────────────
    runtimeWorkloadMaintenanceAdd(m) {
      db.prepare(`INSERT INTO runtime_workload_maintenances
        (id, workload_id, starts_at, ends_at, reason, created_at, created_by, cancelled_at, cancelled_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, '')`).run(
        m.id, m.workload_id, Number(m.starts_at), Number(m.ends_at), String(m.reason ?? ""),
        Number(m.created_at), String(m.created_by ?? "").slice(0, 200),
      );
      return this.runtimeWorkloadMaintenanceGet(m.id);
    },

    runtimeWorkloadMaintenanceGet(id) {
      return mapMaintenance(db.prepare("SELECT * FROM runtime_workload_maintenances WHERE id = ?").get(id));
    },

    runtimeWorkloadMaintenanceList(workloadId, limit = 100) {
      const n = Math.max(1, Math.min(Number(limit) || 100, 500));
      return db.prepare(`SELECT * FROM runtime_workload_maintenances
        WHERE workload_id = ? ORDER BY starts_at DESC, id DESC LIMIT ?`).all(workloadId, n).map(mapMaintenance);
    },

    // Non-cancelled windows that overlap [startsAt, endsAt); ended windows
    // (ends_at <= startsAt) never overlap and do not block scheduling.
    runtimeWorkloadMaintenanceOverlap(workloadId, startsAt, endsAt, excludeId = null) {
      const rows = excludeId
        ? db.prepare(`SELECT * FROM runtime_workload_maintenances
            WHERE workload_id = ? AND cancelled_at IS NULL AND ends_at > ? AND starts_at < ? AND id != ?
            ORDER BY starts_at, id`).all(workloadId, Number(startsAt), Number(endsAt), excludeId)
        : db.prepare(`SELECT * FROM runtime_workload_maintenances
            WHERE workload_id = ? AND cancelled_at IS NULL AND ends_at > ? AND starts_at < ?
            ORDER BY starts_at, id`).all(workloadId, Number(startsAt), Number(endsAt));
      return rows.map(mapMaintenance);
    },

    // Window covering `at`: starts_at <= at < ends_at and not cancelled.
    runtimeWorkloadMaintenanceActive(workloadId, at) {
      const r = db.prepare(`SELECT * FROM runtime_workload_maintenances
        WHERE workload_id = ? AND cancelled_at IS NULL AND starts_at <= ? AND ends_at > ?
        ORDER BY starts_at DESC, id DESC LIMIT 1`).get(workloadId, Number(at), Number(at));
      return mapMaintenance(r);
    },

    // Next scheduled window starting strictly after `at`.
    runtimeWorkloadMaintenanceUpcoming(workloadId, at) {
      const r = db.prepare(`SELECT * FROM runtime_workload_maintenances
        WHERE workload_id = ? AND cancelled_at IS NULL AND starts_at > ? AND ends_at > ?
        ORDER BY starts_at ASC, id ASC LIMIT 1`).get(workloadId, Number(at), Number(at));
      return mapMaintenance(r);
    },

    // Bulk form for snapshot() (workload-snapshot-batch): every non-cancelled
    // window; the plane picks active/upcoming per workload with the same
    // predicates as the per-workload getters above.
    runtimeWorkloadMaintenanceActiveAll() {
      return db.prepare("SELECT * FROM runtime_workload_maintenances WHERE cancelled_at IS NULL")
        .all().map(mapMaintenance).filter(Boolean);
    },

    runtimeWorkloadMaintenanceCancel(id, nowMs, actor = "") {
      db.prepare(`UPDATE runtime_workload_maintenances SET cancelled_at = ?, cancelled_by = ?
        WHERE id = ? AND cancelled_at IS NULL`).run(Number(nowMs), String(actor ?? "").slice(0, 200), id);
      return this.runtimeWorkloadMaintenanceGet(id);
    },

    runtimeWorkloadEventAdd(ev) {
      db.prepare(`INSERT INTO runtime_workload_events (id, workload_id, action, actor, reason, at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(ev.id, ev.workload_id, ev.action, ev.actor ?? "", ev.reason ?? null, Number(ev.at));
    },

    runtimeWorkloadEvents(workloadId, limit = 50) {
      const n = Math.max(1, Math.min(Number(limit) || 50, 500));
      return db.prepare("SELECT * FROM runtime_workload_events WHERE workload_id = ? ORDER BY at DESC, id DESC LIMIT ?")
        .all(workloadId, n)
        .map((r) => ({
          id: r.id, workload_id: r.workload_id, action: r.action,
          actor: r.actor ?? "", reason: r.reason ?? null, at: Number(r.at),
        }));
    },

    // v9 audit read face: one query across every workload's audit events.
    runtimeWorkloadEventsAll({ limit = 50, workloadId = null, action = null, since = null, until = null } = {}) {
      const where = [];
      const params = [];
      if (workloadId) { where.push("workload_id = ?"); params.push(workloadId); }
      if (action) { where.push("action = ?"); params.push(action); }
      if (since != null) { where.push("at >= ?"); params.push(Number(since)); }
      if (until != null) { where.push("at <= ?"); params.push(Number(until)); }
      const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM runtime_workload_events ${clause}`).get(...params)?.n ?? 0);
      const rows = db.prepare(`SELECT * FROM runtime_workload_events ${clause} ORDER BY at DESC, id DESC LIMIT ?`)
        .all(...params, Number(limit));
      return {
        total,
        events: rows.map((r) => ({
          id: r.id, workload_id: r.workload_id, action: r.action,
          actor: r.actor ?? "", reason: r.reason ?? null, at: Number(r.at),
        })),
      };
    },

    // Runtime plane v10: tenant-level config audit (quota / tenant budget).
    runtimeTenantEventAdd(ev) {
      db.prepare(`INSERT INTO runtime_tenant_events (id, tenant, action, actor, reason, at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(ev.id, ev.tenant, ev.action, ev.actor ?? "", ev.reason ?? null, Number(ev.at));
    },

    runtimeTenantEvents({ limit = 50, tenant = null, action = null, since = null, until = null } = {}) {
      const where = [];
      const params = [];
      if (tenant) { where.push("tenant = ?"); params.push(tenant); }
      if (action) { where.push("action = ?"); params.push(action); }
      if (since != null) { where.push("at >= ?"); params.push(Number(since)); }
      if (until != null) { where.push("at <= ?"); params.push(Number(until)); }
      const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM runtime_tenant_events ${clause}`).get(...params)?.n ?? 0);
      const rows = db.prepare(`SELECT * FROM runtime_tenant_events ${clause} ORDER BY at DESC, id DESC LIMIT ?`)
        .all(...params, Number(limit));
      return {
        total,
        events: rows.map((r) => ({
          id: r.id, tenant: r.tenant, action: r.action,
          actor: r.actor ?? "", reason: r.reason ?? null, at: Number(r.at),
        })),
      };
    },

    // ── Runtime plane v9: alert webhooks + delivery log ─────────────────────
    runtimeAlertWebhookAdd(row) {
      db.prepare(`INSERT INTO runtime_alert_webhooks
        (id, label, url, secret, events_json, cooldown_secs, enabled, created_at, created_by, updated_at, updated_by, last_attempt_at, last_status, last_error, max_attempts, retry_base_secs, workload_ids_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.id, row.label, row.url, row.secret, JSON.stringify(row.events ?? []),
        Number(row.cooldown_secs ?? 300), row.enabled === false ? 0 : 1,
        Number(row.created_at), String(row.created_by ?? "").slice(0, 200),
        Number(row.updated_at), String(row.updated_by ?? "").slice(0, 200),
        row.last_attempt_at ?? null, row.last_status ?? null, row.last_error ?? null,
        Number(row.max_attempts ?? 4), Number(row.retry_base_secs ?? 60),
        JSON.stringify(Array.isArray(row.workload_ids) ? row.workload_ids : []),
      );
      return this.runtimeAlertWebhookGet(row.id);
    },

    runtimeAlertWebhookGet(id) {
      const r = db.prepare("SELECT * FROM runtime_alert_webhooks WHERE id = ?").get(id);
      return r ? mapAlertWebhookRow(r) : null;
    },

    runtimeAlertWebhookList() {
      return db.prepare("SELECT * FROM runtime_alert_webhooks ORDER BY created_at, id").all().map(mapAlertWebhookRow);
    },

    runtimeAlertWebhookRemove(id) {
      const res = db.prepare("DELETE FROM runtime_alert_webhooks WHERE id = ?").run(id);
      return Number(res?.changes ?? 0) > 0;
    },

    runtimeAlertWebhookTouch(id, { lastAttemptAt, lastStatus, lastError = null }) {
      db.prepare(`UPDATE runtime_alert_webhooks SET last_attempt_at = ?, last_status = ?, last_error = ? WHERE id = ?`)
        .run(lastAttemptAt ?? null, lastStatus ?? null, lastError ?? null, id);
      return this.runtimeAlertWebhookGet(id);
    },

    // v14: edit subscription config and/or rotate the signing secret. Callers
    // pass the full next config; secret is only written when provided so a
    // plain config edit never clears or rotates the secret.
    runtimeAlertWebhookUpdate(id, row) {
      const cur = this.runtimeAlertWebhookGet(id);
      if (!cur) return null;
      const secret = row.secret != null ? String(row.secret) : cur.secret;
      const secretRotatedAt = row.secretRotatedAt !== undefined
        ? (row.secretRotatedAt == null ? null : Number(row.secretRotatedAt))
        : cur.secret_rotated_at;
      const nextMaxAttempts = row.maxAttempts === undefined ? cur.max_attempts : Number(row.maxAttempts);
      const nextRetryBaseSecs = row.retryBaseSecs === undefined ? cur.retry_base_secs : Number(row.retryBaseSecs);
      const nextWorkloadIds = row.workloadIds === undefined ? (cur.workload_ids ?? []) : row.workloadIds;
      db.prepare(`UPDATE runtime_alert_webhooks SET
        label = ?, url = ?, secret = ?, events_json = ?, cooldown_secs = ?, enabled = ?,
        updated_at = ?, updated_by = ?, secret_rotated_at = ?, max_attempts = ?, retry_base_secs = ?,
        workload_ids_json = ? WHERE id = ?`).run(
        row.label ?? cur.label,
        row.url ?? cur.url,
        secret,
        JSON.stringify(row.events ?? cur.events ?? []),
        Number(row.cooldownSecs ?? cur.cooldown_secs),
        (row.enabled === undefined ? cur.enabled : row.enabled) ? 1 : 0,
        Number(row.updatedAt ?? cur.updated_at),
        String(row.updatedBy ?? cur.updated_by ?? "").slice(0, 200),
        secretRotatedAt,
        nextMaxAttempts,
        nextRetryBaseSecs,
        JSON.stringify(Array.isArray(nextWorkloadIds) ? nextWorkloadIds : []),
        id,
      );
      // v15: policy changes apply to in-flight retries immediately — keep
      // scheduled deliveries' max_attempts in sync with the webhook row.
      if (nextMaxAttempts !== cur.max_attempts) {
        db.prepare(`UPDATE runtime_alert_deliveries SET max_attempts = ?
          WHERE webhook_id = ? AND retry_state = 'scheduled'`).run(nextMaxAttempts, id);
      }
      return this.runtimeAlertWebhookGet(id);
    },

    runtimeAlertDeliveryAdd(row) {
      db.prepare(`INSERT INTO runtime_alert_deliveries
        (id, webhook_id, event, alert_key, level, status, http_status, error, attempted_at, duration_ms, payload_json,
         job_id, attempt_number, max_attempts, retry_state, next_attempt_at, dead_lettered_at, replay_of)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.id, row.webhook_id, row.event, row.alert_key, row.level, row.status,
        row.http_status ?? null, row.error ?? null, Number(row.attempted_at),
        row.duration_ms == null ? null : Number(row.duration_ms),
        typeof row.payload_json === "string" ? row.payload_json : JSON.stringify(row.payload_json ?? {}),
        row.job_id ?? row.id, Number(row.attempt_number ?? 1), Number(row.max_attempts ?? 4),
        row.retry_state ?? "done",
        row.next_attempt_at == null ? null : Number(row.next_attempt_at),
        row.dead_lettered_at == null ? null : Number(row.dead_lettered_at),
        row.replay_of ?? null,
      );
      return this.runtimeAlertDeliveryGet(row.id);
    },

    runtimeAlertDeliveryGet(id) {
      const r = db.prepare("SELECT * FROM runtime_alert_deliveries WHERE id = ?").get(id);
      return r ? mapAlertDeliveryRow(r) : null;
    },

    runtimeAlertDeliveries({ limit = 50, webhookId = null } = {}) {
      const n = Math.max(1, Math.min(Number(limit) || 50, 500));
      const rows = webhookId
        ? db.prepare("SELECT * FROM runtime_alert_deliveries WHERE webhook_id = ? ORDER BY attempted_at DESC, id DESC LIMIT ?").all(webhookId, n)
        : db.prepare("SELECT * FROM runtime_alert_deliveries ORDER BY attempted_at DESC, id DESC LIMIT ?").all(n);
      return rows.map(mapAlertDeliveryRow);
    },

    // Runtime plane v21: shared filtered read for delivery list/export/stats.
    // No new columns: event/webhook/time are pushed into SQL; derived state
    // filtering happens in the notifier so deliveryView stays the one rule.
    runtimeAlertDeliveriesQuery({ webhookId = null, event = null, since = null, until = null, limit = null } = {}) {
      const where = [];
      const params = [];
      if (webhookId) {
        where.push("webhook_id = ?");
        params.push(webhookId);
      }
      if (event) {
        where.push("event = ?");
        params.push(event);
      }
      if (since != null) {
        where.push("attempted_at >= ?");
        params.push(Number(since));
      }
      if (until != null) {
        where.push("attempted_at <= ?");
        params.push(Number(until));
      }
      let sql = "SELECT * FROM runtime_alert_deliveries";
      if (where.length) sql += ` WHERE ${where.join(" AND ")}`;
      sql += " ORDER BY attempted_at DESC, id DESC";
      const n = limit == null ? null : Math.max(1, Math.floor(Number(limit)));
      if (Number.isFinite(n) && n != null) {
        sql += " LIMIT ?";
        params.push(n);
      }
      return db.prepare(sql).all(...params).map(mapAlertDeliveryRow);
    },

    // Runtime plane v13: unreplayed dead letters for a webhook, oldest first.
    // Legacy failed rows (retry_state='done' and status!='delivered') count as
    // dead letters just like deliveryView does; retrying/superseded rows and
    // dead letters that already spawned a replay job (replay_of) are skipped.
    runtimeAlertDeliveryDeadLetters(webhookId, limit = 20) {
      const n = Math.max(1, Math.min(Number(limit) || 20, 100));
      return db.prepare(`SELECT d.* FROM runtime_alert_deliveries d
        WHERE d.webhook_id = ?
          AND ((d.status != 'delivered' AND d.retry_state NOT IN ('scheduled', 'superseded')) OR d.retry_state = 'dead_letter')
          AND NOT EXISTS (
            SELECT 1 FROM runtime_alert_deliveries r
            WHERE r.webhook_id = d.webhook_id AND r.replay_of = COALESCE(d.job_id, d.id)
          )
        ORDER BY d.attempted_at ASC, d.id ASC LIMIT ?`).all(webhookId, n).map(mapAlertDeliveryRow);
    },

    runtimeAlertLastAttemptAt(webhookId, alertKey) {
      const r = db.prepare("SELECT attempted_at FROM runtime_alert_deliveries WHERE webhook_id = ? AND alert_key = ? ORDER BY attempted_at DESC, id DESC LIMIT 1")
        .get(webhookId, alertKey);
      return r ? Number(r.attempted_at) : null;
    },

    runtimeAlertDeliveryDueRetries(t) {
      return db.prepare(`SELECT * FROM runtime_alert_deliveries
        WHERE retry_state = 'scheduled' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?
        ORDER BY next_attempt_at ASC, id ASC`).all(Number(t)).map(mapAlertDeliveryRow);
    },

    runtimeAlertDeliveryMarkRetryAttempted(id) {
      const res = db.prepare("UPDATE runtime_alert_deliveries SET retry_state = 'superseded' WHERE id = ? AND retry_state = 'scheduled'").run(id);
      return Number(res?.changes ?? 0) > 0;
    },

    runtimeAlertDeliveryMarkDeadLetter(id, { deadLetteredAt, error = null }) {
      db.prepare(`UPDATE runtime_alert_deliveries SET retry_state = 'dead_letter', next_attempt_at = NULL,
        dead_lettered_at = ?, error = COALESCE(?, error) WHERE id = ? AND retry_state = 'scheduled'`)
        .run(Number(deadLetteredAt), error, id);
      return this.runtimeAlertDeliveryGet(id);
    },

    // ── Runtime plane v11: alert silences (maintenance windows) ─────────────
    runtimeAlertSilenceAdd(row) {
      db.prepare(`INSERT INTO runtime_alert_silences
        (id, event, target, reason, created_at, created_by, expires_at, cancelled_at, cancelled_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.id, row.event ?? null, row.target ?? null, String(row.reason ?? ""),
        Number(row.created_at), String(row.created_by ?? "").slice(0, 200),
        Number(row.expires_at), row.cancelled_at ?? null, String(row.cancelled_by ?? "").slice(0, 200),
      );
      return this.runtimeAlertSilenceGet(row.id);
    },

    runtimeAlertSilenceGet(id) {
      const r = db.prepare("SELECT * FROM runtime_alert_silences WHERE id = ?").get(id);
      return r ? mapAlertSilenceRow(r) : null;
    },

    runtimeAlertSilenceList() {
      return db.prepare("SELECT * FROM runtime_alert_silences ORDER BY created_at DESC, id DESC").all().map(mapAlertSilenceRow);
    },

    runtimeAlertSilenceCancel(id, { cancelledAt, cancelledBy = "" } = {}) {
      db.prepare("UPDATE runtime_alert_silences SET cancelled_at = ?, cancelled_by = ? WHERE id = ? AND cancelled_at IS NULL")
        .run(Number(cancelledAt), String(cancelledBy ?? "").slice(0, 200), id);
      return this.runtimeAlertSilenceGet(id);
    },

    runtimeTenantQuotaGet(tenant) {
      const r = db.prepare("SELECT * FROM runtime_tenant_quotas WHERE tenant = ?").get(tenant);
      if (!r) return null;
      return {
        tenant: r.tenant,
        max_concurrent_leases: Number(r.max_concurrent_leases),
        max_calls_per_minute: Number(r.max_calls_per_minute),
        updated_at: Number(r.updated_at),
        updated_by: r.updated_by ?? "",
      };
    },

    runtimeTenantQuotaSet(q, nowMs) {
      db.prepare(`INSERT INTO runtime_tenant_quotas (tenant, max_concurrent_leases, max_calls_per_minute, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(tenant) DO UPDATE SET max_concurrent_leases = excluded.max_concurrent_leases,
          max_calls_per_minute = excluded.max_calls_per_minute, updated_at = excluded.updated_at,
          updated_by = excluded.updated_by`).run(
        q.tenant, q.max_concurrent_leases, q.max_calls_per_minute, Number(nowMs), q.updated_by ?? "",
      );
      return this.runtimeTenantQuotaGet(q.tenant);
    },

    runtimeTenantQuotaList() {
      return db.prepare("SELECT * FROM runtime_tenant_quotas ORDER BY tenant").all().map((r) => ({
        tenant: r.tenant,
        max_concurrent_leases: Number(r.max_concurrent_leases),
        max_calls_per_minute: Number(r.max_calls_per_minute),
        updated_at: Number(r.updated_at),
        updated_by: r.updated_by ?? "",
      }));
    },

    runtimeTenantQuotaRemove(tenant) {
      const res = db.prepare("DELETE FROM runtime_tenant_quotas WHERE tenant = ?").run(tenant);
      return Number(res?.changes ?? 0) > 0;
    },

    // Runtime plane v7: per-workload admission policy (open | allowlist) and
    // spend budget (limit_usd + daily/monthly UTC period). Rejected calls never
    // count toward budget spend; only accepted (ok/failed/pending) invocations
    // in the current period do.
    runtimeAdmissionPolicyGet(workloadId) {
      const r = db.prepare("SELECT * FROM runtime_admission_policies WHERE workload_id = ?").get(workloadId);
      if (!r) return null;
      let allowed = [];
      try {
        const parsed = JSON.parse(r.allowed_tenants_json || "[]");
        if (Array.isArray(parsed)) allowed = parsed.map(String);
      } catch { /* corrupted row must not crash reads; treat as empty allowlist */ }
      return {
        workload_id: r.workload_id,
        mode: r.mode === "allowlist" ? "allowlist" : "open",
        allowed_tenants: allowed,
        updated_at: Number(r.updated_at),
        updated_by: r.updated_by ?? "",
      };
    },

    // Bulk form for snapshot() (workload-snapshot-batch).
    runtimeAdmissionPolicyList() {
      return db.prepare("SELECT * FROM runtime_admission_policies").all().map((r) => {
        let allowed = [];
        try {
          const parsed = JSON.parse(r.allowed_tenants_json || "[]");
          if (Array.isArray(parsed)) allowed = parsed.map(String);
        } catch { /* corrupted row must not crash reads; treat as empty allowlist */ }
        return {
          workload_id: r.workload_id,
          mode: r.mode === "allowlist" ? "allowlist" : "open",
          allowed_tenants: allowed,
          updated_at: Number(r.updated_at),
          updated_by: r.updated_by ?? "",
        };
      });
    },

    runtimeAdmissionPolicySet(p, nowMs) {
      db.prepare(`INSERT INTO runtime_admission_policies
        (workload_id, mode, allowed_tenants_json, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(workload_id) DO UPDATE SET mode = excluded.mode,
          allowed_tenants_json = excluded.allowed_tenants_json, updated_at = excluded.updated_at,
          updated_by = excluded.updated_by`).run(
        p.workload_id, p.mode, JSON.stringify(p.allowed_tenants ?? []),
        Number(nowMs), String(p.updated_by ?? "").slice(0, 200),
      );
      return this.runtimeAdmissionPolicyGet(p.workload_id);
    },

    runtimeWorkloadBudgetGet(workloadId) {
      const r = db.prepare("SELECT * FROM runtime_workload_budgets WHERE workload_id = ?").get(workloadId);
      if (!r) return null;
      return {
        workload_id: r.workload_id,
        limit_usd: Number(r.limit_usd),
        period: r.period === "daily" ? "daily" : "monthly",
        alert_percent: r.alert_percent == null ? 80 : Number(r.alert_percent),
        updated_at: Number(r.updated_at),
        updated_by: r.updated_by ?? "",
      };
    },

    // Bulk form for snapshot() (workload-snapshot-batch).
    runtimeWorkloadBudgetList() {
      return db.prepare("SELECT * FROM runtime_workload_budgets").all().map((r) => ({
        workload_id: r.workload_id,
        limit_usd: Number(r.limit_usd),
        period: r.period === "daily" ? "daily" : "monthly",
        alert_percent: r.alert_percent == null ? 80 : Number(r.alert_percent),
        updated_at: Number(r.updated_at),
        updated_by: r.updated_by ?? "",
      }));
    },

    runtimeWorkloadBudgetSet(b, nowMs) {
      db.prepare(`INSERT INTO runtime_workload_budgets
        (workload_id, limit_usd, period, alert_percent, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(workload_id) DO UPDATE SET limit_usd = excluded.limit_usd,
          period = excluded.period, alert_percent = excluded.alert_percent,
          updated_at = excluded.updated_at, updated_by = excluded.updated_by`).run(
        b.workload_id, Number(b.limit_usd), b.period,
        b.alert_percent == null ? 80 : Number(b.alert_percent),
        Number(nowMs), String(b.updated_by ?? "").slice(0, 200),
      );
      return this.runtimeWorkloadBudgetGet(b.workload_id);
    },

    runtimeWorkloadBudgetClear(workloadId) {
      const res = db.prepare("DELETE FROM runtime_workload_budgets WHERE workload_id = ?").run(workloadId);
      return Number(res?.changes ?? 0) > 0;
    },

    runtimeTenantBudgetGet(tenant) {
      const r = db.prepare("SELECT * FROM runtime_tenant_budgets WHERE tenant = ?").get(tenant);
      if (!r) return null;
      return {
        tenant: r.tenant,
        limit_usd: Number(r.limit_usd),
        period: r.period === "daily" ? "daily" : "monthly",
        alert_percent: r.alert_percent == null ? 80 : Number(r.alert_percent),
        updated_at: Number(r.updated_at),
        updated_by: r.updated_by ?? "",
      };
    },

    runtimeTenantBudgetSet(b, nowMs) {
      db.prepare(`INSERT INTO runtime_tenant_budgets
        (tenant, limit_usd, period, alert_percent, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(tenant) DO UPDATE SET limit_usd = excluded.limit_usd,
          period = excluded.period, alert_percent = excluded.alert_percent,
          updated_at = excluded.updated_at, updated_by = excluded.updated_by`).run(
        b.tenant, Number(b.limit_usd), b.period,
        b.alert_percent == null ? 80 : Number(b.alert_percent),
        Number(nowMs), String(b.updated_by ?? "").slice(0, 200),
      );
      return this.runtimeTenantBudgetGet(b.tenant);
    },

    runtimeTenantBudgetClear(tenant) {
      const res = db.prepare("DELETE FROM runtime_tenant_budgets WHERE tenant = ?").run(tenant);
      return Number(res?.changes ?? 0) > 0;
    },

    runtimeTenantBudgetList() {
      return db.prepare("SELECT * FROM runtime_tenant_budgets ORDER BY tenant").all().map((r) => ({
        tenant: r.tenant,
        limit_usd: Number(r.limit_usd),
        period: r.period === "daily" ? "daily" : "monthly",
        alert_percent: r.alert_percent == null ? 80 : Number(r.alert_percent),
        updated_at: Number(r.updated_at),
        updated_by: r.updated_by ?? "",
      }));
    },

    // Runtime plane v22: cross-workload invocation counts for one tenant over
    // a trailing window (tenant overview). Rejected traces are counted
    // separately and never folded into accepted calls.
    runtimeTenantInvocationSummary(tenant, sinceMs, untilMs) {
      const r = db.prepare(`SELECT COUNT(*) AS total,
          SUM(CASE WHEN outcome = 'ok' THEN 1 ELSE 0 END) AS ok,
          SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed,
          SUM(CASE WHEN outcome = 'pending' THEN 1 ELSE 0 END) AS pending,
          SUM(CASE WHEN outcome = 'rejected' THEN 1 ELSE 0 END) AS rejected
        FROM runtime_invocations
        WHERE tenant = ? AND started_at >= ? AND started_at <= ?`)
        .get(String(tenant), Number(sinceMs), Number(untilMs));
      const total = Number(r?.total) || 0;
      const ok = Number(r?.ok) || 0;
      const failed = Number(r?.failed) || 0;
      const pending = Number(r?.pending) || 0;
      const rejected = Number(r?.rejected) || 0;
      return { total, ok, failed, pending, rejected };
    },

    runtimeTenantAcceptedByWorkload(tenant, sinceMs, untilMs) {
      return db.prepare(`SELECT workload_id, COUNT(*) AS n FROM runtime_invocations
        WHERE tenant = ? AND outcome != 'rejected' AND started_at >= ? AND started_at < ?
        GROUP BY workload_id`).all(tenant, Number(sinceMs), Number(untilMs))
        .map((r) => ({ workload_id: r.workload_id, calls: Number(r.n) || 0 }));
    },

    runtimeInvocationCountAccepted(workloadId, sinceMs, untilMs) {
      const r = db.prepare(`SELECT COUNT(*) AS n FROM runtime_invocations
        WHERE workload_id = ? AND outcome != 'rejected' AND started_at >= ? AND started_at < ?`)
        .get(workloadId, Number(sinceMs), Number(untilMs));
      return Number(r?.n) || 0;
    },

    runtimeLeaseAdd(lease) {
      db.prepare(`INSERT INTO runtime_leases
        (lease_id, workload_id, tenant, holder, status, created_at, heartbeat_at, expires_at, released_at, reclaimed_at)
        VALUES (?, ?, ?, ?, 'active', ?, ?, ?, NULL, NULL)`).run(
        lease.lease_id, lease.workload_id, lease.tenant, lease.holder ?? "",
        Number(lease.created_at), Number(lease.heartbeat_at), Number(lease.expires_at),
      );
      return this.runtimeLeaseGet(lease.lease_id);
    },

    runtimeLeaseGet(leaseId) {
      return mapLease(db.prepare("SELECT * FROM runtime_leases WHERE lease_id = ?").get(leaseId));
    },

    runtimeLeaseHeartbeat(leaseId, nowMs, expiresAt) {
      db.prepare("UPDATE runtime_leases SET heartbeat_at = ?, expires_at = ? WHERE lease_id = ? AND status = 'active'")
        .run(Number(nowMs), Number(expiresAt), leaseId);
      return this.runtimeLeaseGet(leaseId);
    },

    runtimeLeaseRelease(leaseId, nowMs) {
      db.prepare("UPDATE runtime_leases SET status = 'released', released_at = ? WHERE lease_id = ? AND status = 'active'")
        .run(Number(nowMs), leaseId);
      return this.runtimeLeaseGet(leaseId);
    },

    runtimeLeaseReclaim(leaseId, nowMs) {
      const ts = Number(nowMs);
      db.prepare(`UPDATE runtime_leases
        SET status = 'reclaimed', reclaimed_at = ?, released_at = COALESCE(released_at, ?)
        WHERE lease_id = ? AND status = 'active'`).run(ts, ts, leaseId);
      return this.runtimeLeaseGet(leaseId);
    },

    // Runtime plane v19: administrative extension of an active lease's expiry.
    // Never shortens (caller computes max(current, now + ttl_ms)); heartbeat_at
    // is left untouched because this is an operator action, not a worker beat.
    runtimeLeaseExtend(leaseId, expiresAt) {
      db.prepare(`UPDATE runtime_leases SET expires_at = ?
        WHERE lease_id = ? AND status = 'active'`).run(Number(expiresAt), leaseId);
      return this.runtimeLeaseGet(leaseId);
    },

    // Runtime plane v18: all currently active leases of one workload, oldest
    // first, with no pagination cap (bulk administrative reclaim must not miss
    // leases beyond the list page ceiling).
    runtimeLeaseActiveByWorkload(workloadId) {
      return db.prepare(`SELECT * FROM runtime_leases
        WHERE workload_id = ? AND status = 'active'
        ORDER BY created_at ASC, lease_id ASC`).all(workloadId).map(mapLease);
    },

    runtimeLeaseSweepExpired(nowMs) {
      const ts = Number(nowMs);
      const res = db.prepare(`UPDATE runtime_leases
        SET status = 'expired', reclaimed_at = ?, released_at = COALESCE(released_at, ?)
        WHERE status = 'active' AND expires_at <= ?`).run(ts, ts, ts);
      return Number(res?.changes ?? 0);
    },

    runtimeLeaseExpireByWorkload(workloadId, nowMs) {
      const ts = Number(nowMs);
      const res = db.prepare(`UPDATE runtime_leases
        SET status = 'expired', reclaimed_at = ?, released_at = COALESCE(released_at, ?)
        WHERE workload_id = ? AND status = 'active'`).run(ts, ts, workloadId);
      return Number(res?.changes ?? 0);
    },

    runtimeLeaseCountActive(tenant, nowMs) {
      const r = db.prepare("SELECT COUNT(*) AS n FROM runtime_leases WHERE tenant = ? AND status = 'active' AND expires_at > ?")
        .get(tenant, Number(nowMs));
      return Number(r?.n) || 0;
    },

    runtimeLeaseCountActiveByWorkload(workloadId, nowMs) {
      const r = db.prepare("SELECT COUNT(*) AS n FROM runtime_leases WHERE workload_id = ? AND status = 'active' AND expires_at > ?")
        .get(workloadId, Number(nowMs));
      return Number(r?.n) || 0;
    },

    runtimeLeaseCountRecentByTenant(tenant, sinceMs) {
      const r = db.prepare("SELECT COUNT(*) AS n FROM runtime_leases WHERE tenant = ? AND created_at >= ?")
        .get(tenant, Number(sinceMs));
      return Number(r?.n) || 0;
    },

    // Bulk forms for snapshot() (workload-snapshot-batch): one grouped query
    // instead of one COUNT per workload / per tenant.
    runtimeLeaseActiveByWorkloadMap(nowMs) {
      const rows = db.prepare("SELECT workload_id, COUNT(*) AS n FROM runtime_leases WHERE status = 'active' AND expires_at > ? GROUP BY workload_id")
        .all(Number(nowMs));
      const out = new Map();
      for (const r of rows) out.set(r.workload_id, Number(r.n) || 0);
      return out;
    },

    runtimeLeaseRecentByTenantMap(sinceMs) {
      const rows = db.prepare("SELECT tenant, COUNT(*) AS n FROM runtime_leases WHERE created_at >= ? GROUP BY tenant")
        .all(Number(sinceMs));
      const out = new Map();
      for (const r of rows) out.set(r.tenant, Number(r.n) || 0);
      return out;
    },

    runtimeLeaseCountRecentByWorkload(workloadId, sinceMs) {
      const r = db.prepare("SELECT COUNT(*) AS n FROM runtime_leases WHERE workload_id = ? AND created_at >= ?")
        .get(workloadId, Number(sinceMs));
      return Number(r?.n) || 0;
    },

    runtimeLeaseList({ status = null, workloadId = null, tenant = null, limit = 200 } = {}) {
      const where = [];
      const args = [];
      if (status && status !== "all") { where.push("status = ?"); args.push(status); }
      if (workloadId) { where.push("workload_id = ?"); args.push(workloadId); }
      if (tenant) { where.push("tenant = ?"); args.push(tenant); }
      const n = Math.max(1, Math.min(Number(limit) || 200, 1000));
      const sql = `SELECT * FROM runtime_leases ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY created_at DESC, lease_id DESC LIMIT ?`;
      return db.prepare(sql).all(...args, n).map(mapLease);
    },

    runtimeLeaseCounts(nowMs) {
      const rows = db.prepare("SELECT status, COUNT(*) AS n FROM runtime_leases GROUP BY status").all();
      const out = { active: 0, released: 0, expired: 0, reclaimed: 0 };
      for (const r of rows) out[r.status] = Number(r.n) || 0;
      const leaked = db.prepare("SELECT COUNT(*) AS n FROM runtime_leases WHERE status = 'active' AND expires_at <= ?")
        .get(Number(nowMs));
      out.leaked_active = Number(leaked?.n) || 0;
      out.total = out.active + out.released + out.expired + out.reclaimed;
      return out;
    },

    runtimeInvocationStart(inv) {
      db.prepare(`INSERT INTO runtime_invocations
        (id, workload_id, tenant, lease_id, caller, caller_kind, key_id, version, method, path, http_status, outcome, error_code, started_at, ended_at, duration_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending', NULL, ?, NULL, NULL)`).run(
        inv.id, inv.workload_id, inv.tenant, inv.lease_id ?? null, inv.caller ?? "",
        inv.caller_kind ?? "", inv.key_id ?? null, inv.version ?? "",
        inv.method ?? "", inv.path ?? "", Number(inv.started_at),
      );
    },

    // Rejected entry attempts (auth / retired / paused / quota / capability):
    // recorded as outcome='rejected' with no lease; never billed, never billed in calls_total.
    runtimeInvocationReject(inv) {
      db.prepare(`INSERT INTO runtime_invocations
        (id, workload_id, tenant, lease_id, caller, caller_kind, key_id, version, method, path, http_status, outcome, error_code, started_at, ended_at, duration_ms)
        VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'rejected', ?, ?, ?, 0)`).run(
        inv.id, inv.workload_id, inv.tenant, inv.caller ?? "",
        inv.caller_kind ?? "", inv.key_id ?? null, inv.version ?? "",
        inv.method ?? "", inv.path ?? "",
        inv.http_status == null ? null : Number(inv.http_status), inv.error_code ?? null,
        Number(inv.started_at), Number(inv.ended_at ?? inv.started_at),
      );
    },

    runtimeInvocationFinish(id, { endedAt, durationMs, httpStatus, outcome, errorCode }) {
      db.prepare(`UPDATE runtime_invocations SET ended_at = ?, duration_ms = ?, http_status = ?, outcome = ?, error_code = ?
        WHERE id = ?`).run(
        Number(endedAt), Number(durationMs) || 0, httpStatus == null ? null : Number(httpStatus),
        outcome, errorCode ?? null, id,
      );
    },

    runtimeInvocationTotals() {
      const rows = db.prepare(`SELECT workload_id,
          COUNT(CASE WHEN outcome != 'rejected' THEN 1 END) AS calls_total,
          SUM(CASE WHEN outcome = 'ok' THEN 1 ELSE 0 END) AS calls_ok,
          SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS calls_failed,
          SUM(CASE WHEN outcome = 'pending' THEN 1 ELSE 0 END) AS calls_pending,
          SUM(CASE WHEN outcome = 'rejected' THEN 1 ELSE 0 END) AS calls_rejected,
          MAX(CASE WHEN outcome != 'rejected' THEN started_at END) AS last_call_at
        FROM runtime_invocations GROUP BY workload_id`).all();
      const out = new Map();
      for (const r of rows) {
        out.set(r.workload_id, {
          calls_total: Number(r.calls_total) || 0,
          calls_ok: Number(r.calls_ok) || 0,
          calls_failed: Number(r.calls_failed) || 0,
          calls_pending: Number(r.calls_pending) || 0,
          calls_rejected: Number(r.calls_rejected) || 0,
          last_call_at: r.last_call_at == null ? null : Number(r.last_call_at),
        });
      }
      return out;
    },

    // Runtime plane v13: trailing-window accepted calls per caller key for
    // per-key rate limiting. Rejected attempts never consume the key quota.
    runtimeInvocationKeyWindow(keyId, sinceMs) {
      const r = db.prepare(`SELECT COUNT(*) AS n, MIN(started_at) AS oldest
        FROM runtime_invocations WHERE key_id = ? AND started_at > ? AND outcome != 'rejected'`)
        .get(String(keyId), Number(sinceMs));
      return { count: Number(r?.n) || 0, oldest: r?.oldest == null ? null : Number(r.oldest) };
    },

    // SLA window: success/failure counts plus latency percentiles over accepted
    // calls (ok/failed) that finished inside [sinceMs, now]. No answers -> null.
    runtimeInvocationWindow(sinceMs) {
      const rows = db.prepare(`SELECT workload_id, outcome, duration_ms
        FROM runtime_invocations WHERE started_at >= ? AND outcome IN ('ok', 'failed')`).all(Number(sinceMs));
      const acc = new Map();
      for (const r of rows) {
        let e = acc.get(r.workload_id);
        if (!e) { e = { ok: 0, failed: 0, durations: [] }; acc.set(r.workload_id, e); }
        if (r.outcome === "ok") e.ok += 1; else e.failed += 1;
        if (r.duration_ms != null) e.durations.push(Number(r.duration_ms));
      }
      const out = new Map();
      for (const [id, e] of acc) {
        const sorted = [...e.durations].sort((a, b) => a - b);
        out.set(id, {
          ok: e.ok,
          failed: e.failed,
          latency: {
            samples: sorted.length,
            p50_ms: pctNearest(sorted, 50),
            p95_ms: pctNearest(sorted, 95),
            max_ms: sorted.length ? sorted[sorted.length - 1] : null,
          },
        });
      }
      return out;
    },

    // SLA window by (workload, version) for canary auto-rollback evaluation.
    // Same accepted-call caliber as runtimeInvocationWindow; keyed by composite
    // string `${workload_id}\u0000${version}`.
    runtimeInvocationWindowByVersion(sinceMs) {
      const rows = db.prepare(`SELECT workload_id, version, outcome, duration_ms
        FROM runtime_invocations WHERE started_at >= ? AND outcome IN ('ok', 'failed')`).all(Number(sinceMs));
      const acc = new Map();
      for (const r of rows) {
        const key = `${r.workload_id}\u0000${r.version || ""}`;
        let e = acc.get(key);
        if (!e) { e = { ok: 0, failed: 0, durations: [] }; acc.set(key, e); }
        if (r.outcome === "ok") e.ok += 1; else e.failed += 1;
        if (r.duration_ms != null) e.durations.push(Number(r.duration_ms));
      }
      const out = new Map();
      for (const [key, e] of acc) {
        const sorted = [...e.durations].sort((a, b) => a - b);
        out.set(key, {
          ok: e.ok,
          failed: e.failed,
          calls: e.ok + e.failed,
          availability: e.ok + e.failed > 0 ? Math.round((e.ok / (e.ok + e.failed)) * 10000) / 10000 : null,
          latency: {
            samples: sorted.length,
            p50_ms: pctNearest(sorted, 50),
            p95_ms: pctNearest(sorted, 95),
            max_ms: sorted.length ? sorted[sorted.length - 1] : null,
          },
        });
      }
      return out;
    },

    runtimeInvocationList(workloadId, { limit = 50, outcome = null, tenant = null, caller = null, key_id = null, since = null, until = null, maxLimit = 500 } = {}) {
      const { where, args } = invocationWhere(workloadId, { outcome, tenant, caller, key_id, since, until });
      const n = Math.max(1, Math.min(Number(limit) || 50, Number(maxLimit) || 500));
      const rows = db.prepare(`SELECT i.*, l.holder AS holder
        FROM runtime_invocations i
        LEFT JOIN runtime_leases l ON l.lease_id = i.lease_id
        WHERE ${where.join(" AND ")}
        ORDER BY i.started_at DESC, i.id DESC LIMIT ?`).all(...args, n);
      return rows.map(mapInvocationRow);
    },

    runtimeInvocationGet(workloadId, invocationId) {
      const row = db.prepare(`SELECT i.*, l.holder AS holder
        FROM runtime_invocations i
        LEFT JOIN runtime_leases l ON l.lease_id = i.lease_id
        WHERE i.workload_id = ? AND i.id = ?`).get(workloadId, invocationId);
      return row ? mapInvocationRow(row) : null;
    },

    runtimeInvocationMarkDispute(workloadId, invocationId, { reason = null, by = "", nowMs }) {
      const cur = db.prepare("SELECT dispute_status FROM runtime_invocations WHERE workload_id = ? AND id = ?")
        .get(workloadId, invocationId);
      if (!cur) return null;
      if (cur.dispute_status !== "disputed") {
        db.prepare(`UPDATE runtime_invocations SET dispute_status = 'disputed', dispute_reason = ?, disputed_at = ?, disputed_by = ?
          WHERE workload_id = ? AND id = ?`).run(reason ?? null, Number(nowMs), String(by || "").slice(0, 200), workloadId, invocationId);
      }
      return this.runtimeInvocationGet(workloadId, invocationId);
    },

    // Billable invocations inside a settlement period: accepted, finished calls
    // (ok/failed) ordered deterministically by started_at, id.
    runtimeInvocationBillableInRange(workloadId, sinceMs, untilMs) {
      const rows = db.prepare(`SELECT id, tenant, outcome, started_at, ended_at
        FROM runtime_invocations
        WHERE workload_id = ? AND outcome IN ('ok', 'failed') AND started_at >= ? AND started_at <= ?
        ORDER BY started_at ASC, id ASC`).all(workloadId, Number(sinceMs), Number(untilMs));
      return rows.map((r) => ({
        id: r.id,
        tenant: r.tenant,
        outcome: r.outcome,
        started_at: Number(r.started_at),
        ended_at: r.ended_at == null ? null : Number(r.ended_at),
      }));
    },

    runtimeSettlementAdd(settlement, items) {
      const tx = db.transaction((s, its) => {
        db.prepare(`INSERT INTO runtime_settlements
          (id, workload_id, tenant, period_start, period_end, calls_count, amount_usd, created_at, created_by, note)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          s.id, s.workload_id, s.tenant, Number(s.period_start), Number(s.period_end),
          Number(s.calls_count), Number(s.amount_usd), Number(s.created_at), s.created_by ?? "", s.note ?? null,
        );
        const ins = db.prepare(`INSERT INTO runtime_settlement_items (settlement_id, invocation_id, workload_id, cost_usd)
          VALUES (?, ?, ?, ?)`);
        for (const it of its) ins.run(s.id, it.invocation_id, s.workload_id, Number(it.cost_usd));
      });
      tx(settlement, items);
      return settlement;
    },

    runtimeSettlementList(workloadId, limit = 50) {
      const n = Math.max(1, Math.min(Number(limit) || 50, 200));
      const rows = db.prepare(`SELECT s.*,
          (SELECT COUNT(*) FROM runtime_settlement_items it
             JOIN runtime_invocations i ON i.id = it.invocation_id AND i.workload_id = it.workload_id
            WHERE it.settlement_id = s.id AND i.dispute_status = 'disputed') AS disputed_count,
          (SELECT COALESCE(SUM(it.cost_usd), 0) FROM runtime_settlement_items it
             JOIN runtime_invocations i ON i.id = it.invocation_id AND i.workload_id = it.workload_id
            WHERE it.settlement_id = s.id AND i.dispute_status = 'disputed') AS disputed_usd
        FROM runtime_settlements s WHERE s.workload_id = ?
        ORDER BY s.created_at DESC, s.id DESC LIMIT ?`).all(workloadId, n);
      return rows.map((r) => ({ ...r, disputed_count: Number(r.disputed_count) || 0, disputed_usd: Number(r.disputed_usd) || 0 }));
    },

    runtimeSettlementGet(workloadId, settlementId) {
      const r = db.prepare(`SELECT s.*,
          (SELECT COUNT(*) FROM runtime_settlement_items it
             JOIN runtime_invocations i ON i.id = it.invocation_id AND i.workload_id = it.workload_id
            WHERE it.settlement_id = s.id AND i.dispute_status = 'disputed') AS disputed_count,
          (SELECT COALESCE(SUM(it.cost_usd), 0) FROM runtime_settlement_items it
             JOIN runtime_invocations i ON i.id = it.invocation_id AND i.workload_id = it.workload_id
            WHERE it.settlement_id = s.id AND i.dispute_status = 'disputed') AS disputed_usd
        FROM runtime_settlements s WHERE s.workload_id = ? AND s.id = ?`).get(workloadId, settlementId);
      return r ? { ...r, disputed_count: Number(r.disputed_count) || 0, disputed_usd: Number(r.disputed_usd) || 0 } : null;
    },

    runtimeSettlementItems(workloadId, settlementId) {
      const rows = db.prepare(`SELECT it.cost_usd AS item_cost_usd, i.*, l.holder AS holder
        FROM runtime_settlement_items it
        JOIN runtime_invocations i ON i.id = it.invocation_id AND i.workload_id = it.workload_id
        LEFT JOIN runtime_leases l ON l.lease_id = i.lease_id
        WHERE it.settlement_id = ? AND it.workload_id = ?
        ORDER BY i.started_at ASC, i.id ASC`).all(settlementId, workloadId);
      return rows.map((r) => ({ ...mapInvocationRow(r), settlement_id: settlementId, cost_usd: Number(r.item_cost_usd) }));
    },

    runtimeInvocationSettlementIds(workloadId, invocationId) {
      const rows = db.prepare(`SELECT DISTINCT settlement_id FROM runtime_settlement_items
        WHERE workload_id = ? AND invocation_id = ? ORDER BY settlement_id`).all(workloadId, invocationId);
      return rows.map((r) => r.settlement_id);
    },

    runtimeInvocationCallerStats(workloadId, { tenant = null, since = null, until = null } = {}) {
      const { where, args } = invocationWhere(workloadId, { tenant, since, until });
      const rows = db.prepare(`SELECT i.caller, i.caller_kind, i.key_id, COUNT(*) AS total,
          SUM(CASE WHEN i.outcome = 'ok' THEN 1 ELSE 0 END) AS ok,
          SUM(CASE WHEN i.outcome = 'failed' THEN 1 ELSE 0 END) AS failed,
          SUM(CASE WHEN i.outcome = 'pending' THEN 1 ELSE 0 END) AS pending,
          SUM(CASE WHEN i.outcome = 'rejected' THEN 1 ELSE 0 END) AS rejected,
          MAX(i.started_at) AS last_call_at
        FROM runtime_invocations i WHERE ${where.join(" AND ")}
        GROUP BY i.caller, i.caller_kind, i.key_id`).all(...args);
      const errRows = db.prepare(`SELECT i.caller, i.caller_kind, i.key_id, i.error_code, COUNT(*) AS n
        FROM runtime_invocations i WHERE ${where.join(" AND ")} AND i.error_code IS NOT NULL AND i.error_code != ''
        GROUP BY i.caller, i.caller_kind, i.key_id, i.error_code`).all(...args);
      const groupKey = (caller, kind, keyId) => JSON.stringify([String(caller ?? ""), String(kind ?? ""), keyId == null ? null : String(keyId)]);
      const topErr = new Map();
      for (const er of errRows) {
        const gk = groupKey(er.caller, er.caller_kind, er.key_id);
        const cur = topErr.get(gk);
        const n = Number(er.n) || 0;
        if (!cur || n > cur.n || (n === cur.n && String(er.error_code) < String(cur.code))) {
          topErr.set(gk, { code: String(er.error_code), n });
        }
      }
      const groups = rows.map((r) => {
        const gk = groupKey(r.caller, r.caller_kind, r.key_id);
        const te = topErr.get(gk);
        return {
          caller: String(r.caller ?? "").trim() || null,
          caller_kind: r.caller_kind || null,
          key_id: r.key_id == null ? null : String(r.key_id),
          total: Number(r.total) || 0,
          ok: Number(r.ok) || 0,
          failed: Number(r.failed) || 0,
          pending: Number(r.pending) || 0,
          rejected: Number(r.rejected) || 0,
          last_call_at: r.last_call_at == null ? null : Number(r.last_call_at),
          top_error_code: te ? te.code : null,
          top_error_count: te ? te.n : 0,
        };
      });
      groups.sort((a, b) => b.total - a.total
        || String(a.caller ?? "").localeCompare(String(b.caller ?? ""))
        || String(a.caller_kind ?? "").localeCompare(String(b.caller_kind ?? ""))
        || String(a.key_id ?? "").localeCompare(String(b.key_id ?? "")));
      return groups;
    },

    runtimeInvocationErrorStats(workloadId, { tenant = null, since = null, until = null } = {}) {
      const { where, args } = invocationWhere(workloadId, { tenant, since, until });
      const rows = db.prepare(`SELECT i.error_code, COUNT(*) AS n
        FROM runtime_invocations i WHERE ${where.join(" AND ")} AND i.error_code IS NOT NULL AND i.error_code != ''
        GROUP BY i.error_code`).all(...args);
      return rows.map((r) => ({ error_code: String(r.error_code), count: Number(r.n) || 0 }))
        .sort((a, b) => b.count - a.count || a.error_code.localeCompare(b.error_code));
    },

    runtimeInvocationSummary(workloadId, { outcome = null, tenant = null, caller = null, key_id = null, since = null, until = null } = {}) {
      const { where, args } = invocationWhere(workloadId, { outcome, tenant, caller, key_id, since, until });
      const r = db.prepare(`SELECT COUNT(*) AS total,
          SUM(CASE WHEN outcome = 'ok' THEN 1 ELSE 0 END) AS ok,
          SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed,
          SUM(CASE WHEN outcome = 'pending' THEN 1 ELSE 0 END) AS pending,
          SUM(CASE WHEN outcome = 'rejected' THEN 1 ELSE 0 END) AS rejected
        FROM runtime_invocations i WHERE ${where.join(" AND ")}`).get(...args);
      return {
        total: Number(r?.total) || 0,
        ok: Number(r?.ok) || 0,
        failed: Number(r?.failed) || 0,
        pending: Number(r?.pending) || 0,
        rejected: Number(r?.rejected) || 0,
      };
    },

    // ── Board helpers ───────────────────────────────────────────────────────
    ingestLag(nowMs, windowMs = 3_600_000) {
      const rows = db.prepare(`SELECT source, MAX(ts) AS max_ts, MAX(ingested_at) AS max_ing FROM events WHERE ts > ? GROUP BY source`).all(nowMs - windowMs);
      return rows.map((r) => ({
        source: r.source,
        event_age_ms: r.max_ts == null ? null : Math.max(0, nowMs - r.max_ts), // source-clock basis
        arrival_age_ms: r.max_ing == null ? null : Math.max(0, nowMs - r.max_ing), // observer-clock basis
      }));
    },
  };
}
