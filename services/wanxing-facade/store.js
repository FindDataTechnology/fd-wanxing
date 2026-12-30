// ── Wanxing facade persistence (add-wanxing-serving-api) ─────────────────────
//
// The facade's own SQLite file at WANXING_DATA_ROOT (the same
// per-concern isolation rule as the observer's fleet-events.db): the external
// usage ledger (v1's authoritative record for external turns — ADR-0014
// boundary settlement), the idempotency replay window, the per-agent caller
// allowlist, and the caller debt-suspension state. No key material is ever
// stored — callers' sub2api keys live in sub2api, the facade only caches
// probe verdicts in memory (see core.js).

import Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PgSyncDatabase } from "../../lib/pg-sync.js";
import { resolveStoreBackend } from "../../lib/pg-env.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FACADE_DDL = readFileSync(path.join(HERE, "..", "..", "scripts", "sql", "wanxing-facade.sql"), "utf8");

// snake_case row → the facade's camelCase shape (line copilot bindings).
const lineCopilotRow = (r) => ({
  line: r.line,
  agentSlug: r.agent_slug,
  accent: r.accent,
  anonymousIntent: r.anonymous_intent === 1,
  updatedBy: r.updated_by,
  updatedAt: r.updated_at,
});

// fix-wanxing-settlement-read-amount: ONE settlement-amount truth for every
// read face. A settled row reads the amount actually charged (the earnings
// ledger's revenue_usd) — never a minutes-only recompute. A pending row uses
// the same formula trySettle bills: minutes*rate + tokens*tokenRate +
// cpuSeconds*cpuRate. A missing rate/field returns null (unknown) so it is
// reported as unpriced rather than silently counted as $0.
export function settledUsdFor(row, rates = {}) {
  if (row.settlement_status === "waived") return null;
  if (row.settlement_status === "settled" && row.revenue_usd != null) {
    return Number(row.revenue_usd);
  }
  return pricedUsdFor(row, rates);
}

// The turn's list price: minutes×rate + resources at the row's frozen rates.
// Unlike settledUsdFor this never substitutes the deployer-share revenue, so
// it is the honest "what this turn costs at list" used by chargedUsd fallback.
export function pricedUsdFor(row, rates = {}) {
  const tRate = row.token_rate_usd != null ? Number(row.token_rate_usd)
    : rates.tokenRateUsd === null ? null : Number(rates.tokenRateUsd ?? 0);
  const cRate = row.cpu_rate_usd != null ? Number(row.cpu_rate_usd)
    : rates.cpuRateUsd === null ? null : Number(rates.cpuRateUsd ?? 0);
  if (tRate == null || cRate == null) return null; // rate unknown ⇒ can't price
  const rate = Number(row.rate_usd);
  if (!Number.isFinite(rate)) return null;
  let usd = (Number(row.minutes_billed) || 0) * rate;
  if (tRate > 0) {
    if (row.tokens_in == null || row.tokens_out == null) return null;
    usd += ((Number(row.tokens_in) || 0) + (Number(row.tokens_out) || 0)) * tRate;
  }
  if (cRate > 0) {
    if (row.cpu_ms == null) return null;
    usd += (Number(row.cpu_ms) || 0) / 1000 * cRate;
  }
  return Number(usd.toFixed(8));
}

// Amount actually charged to a paying party (fix-wanxing-cockpit-usd-semantics):
// plan/mission/host rows move no customer money and count as 0; waived = 0;
// an API-lane turn falls back to its list price only when the frozen
// charged_usd column is absent (pre-change rows). Chat subsidy rows write
// charged_usd at settlement, like the API lane.
export function chargedUsdFor(row, rates = {}) {
  if (row.settlement_status === "waived") return 0;
  if (row.charged_usd != null) return Number(row.charged_usd) || 0;
  if (row.channel === "api" && !row.settler) {
    const v = pricedUsdFor(row, rates);
    return v == null ? 0 : v;
  }
  return 0;
}

export function createWanxingStore({ file, pgUri } = {}) {
  const backend = resolveStoreBackend({ file, pgUri });
  const isPg = backend.kind === "pg";
  if (!isPg) mkdirSync(path.dirname(file), { recursive: true });
  const db = isPg ? new PgSyncDatabase(backend.url) : new Database(file);
  let pgSchemaReady = !isPg;
  if (isPg) {
    // PG 终态结构由 scripts/sql/wanxing-facade.sql 幂等落地；SQLite 分支
    // 保留原来的 CREATE IF NOT EXISTS + 幂等 ALTER 迁移探针。
    // pkt-001（liveness/readiness 分层）: PG 不可达时启动不得崩溃——记下失败，
    // 由 ping() 在首次可达时补跑幂等 DDL（readyz 随即由 503 回到 200）。
    try {
      db.exec(FACADE_DDL);
      pgSchemaReady = true;
    } catch (e) {
      console.error(`[wanxing-facade] store schema init deferred: ${String(e?.message ?? e)}`);
    }
  } else {
    db.pragma("journal_mode = WAL");
  }
  if (!isPg) {

  // Desktop seat registry (add-desktop-fleet-runner ③): one row per paired
  // seat — owner identity, display name, and the SHA-256 of the seat's fleet
  // token (the plaintext is handed out exactly once at redeem). Deleting the
  // row IS revocation: the ingest forward's lookup fails closed.
  // Desktop seat mailbox (add-desktop-fleet-runner ④): queued turns for
  // desktop-hosted agents. status: queued → delivered (pulled) → done
  // (ok flag + result_text carry the outcome). Retention is lazy — the
  // console reads recent tasks; old rows age out via mailboxSweep.
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_mailbox (
    id TEXT PRIMARY KEY,
    runner_id TEXT NOT NULL,
    agent_path TEXT NOT NULL,
    text TEXT NOT NULL,
    caller_email TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'queued',
    ok INTEGER,
    result_text TEXT,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER,
    done_at INTEGER
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS wanxing_mailbox_runner_status ON wanxing_mailbox (runner_id, status)`);

  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_devices (
    runner_id TEXT PRIMARY KEY,
    owner_email TEXT NOT NULL,
    name TEXT,
    token_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);

  // Private-agent caller allowlist: sub2api user ids per agent slug. The
  // deployer manages membership on the pack deploy surface; admission checks
  // membership for private agents only (public agents admit any solvent key).
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_agent_callers (
    agent_slug TEXT NOT NULL,
    sub2api_user_id INTEGER NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    added_at INTEGER NOT NULL,
    PRIMARY KEY (agent_slug, sub2api_user_id)
  )`);

  // Idempotency-Key replay window (scoped caller+agent+key): one row per
  // deduplicated message/send; `response` is the exact JSON-RPC doc replayed
  // verbatim; `request_hash` binds the key to its body (unify-wanxing-a2a-face
  // 2.1 — paas fix-agent-serving-stability D2 backport). Rows age out lazily.
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_requests (
    caller_id INTEGER NOT NULL,
    agent_slug TEXT NOT NULL,
    idem_key TEXT NOT NULL,
    state TEXT NOT NULL,
    response TEXT,
    created_at INTEGER NOT NULL,
    request_hash TEXT,
    PRIMARY KEY (caller_id, agent_slug, idem_key)
  )`);
  // Pre-existing files lack the column; CREATE IF NOT EXISTS does not extend
  // them. Idempotent guard + ALTER — a second boot must not crash.
  if (!db.prepare(`SELECT 1 FROM pragma_table_info('wanxing_requests') WHERE name = 'request_hash'`).get()) {
    db.exec(`ALTER TABLE wanxing_requests ADD COLUMN request_hash TEXT`);
  }
  // Task handle (harden-agent-runtime-spine, a2a-task-handle): the caller-facing
  // address for one logical call. Bound ONCE at accept (write-once, like the
  // request hash) so a replay returns the same id, and kept AFTER the
  // idempotency window closes — a caller may come back weeks later to ask how
  // their task ended, which is a different question from "may I replay this".
  if (!db.prepare(`SELECT 1 FROM pragma_table_info('wanxing_requests') WHERE name = 'task_id'`).get()) {
    db.exec(`ALTER TABLE wanxing_requests ADD COLUMN task_id TEXT`);
  }
  if (!db.prepare(`SELECT 1 FROM pragma_table_info('wanxing_requests') WHERE name = 'closed_at'`).get()) {
    db.exec(`ALTER TABLE wanxing_requests ADD COLUMN closed_at INTEGER`);
  }
  // The context the turn ran under, so `tasks/get` can answer the A2A-standard
  // `contextId` (fix-a2a-wire-shape) without re-deriving it from the key.
  if (!db.prepare(`SELECT 1 FROM pragma_table_info('wanxing_requests') WHERE name = 'context_id'`).get()) {
    db.exec(`ALTER TABLE wanxing_requests ADD COLUMN context_id TEXT`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_wanxing_requests_task ON wanxing_requests(task_id)`);

  // The external usage ledger — v1's authoritative record (spec:
  // platform-billing "external turns settle against the caller's key"). `id`
  // doubles as the settlement Idempotency-Key, so a retried deduction can
  // only ever land once. outcome=error rows are recorded but waived (no
  // charge): the caller got nothing for a platform-side failure.
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_usage (
    id TEXT PRIMARY KEY,
    caller_id INTEGER NOT NULL,
    caller_email TEXT NOT NULL DEFAULT '',
    agent_slug TEXT NOT NULL,
    idem_key TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    minutes_billed INTEGER NOT NULL,
    rate_usd REAL NOT NULL,
    settlement_status TEXT NOT NULL,
    settled_at INTEGER
  )`);
  // Chat-lane dimensions (add-agent-chat-lane D3): the lane a turn arrived
  // on (api | chat) and, for chat rows, who pays (subsidy | host) plus the
  // visitor's tenant subject — the per-visitor daily subsidy is derived from
  // these columns, never from a separate counter. API rows keep the defaults
  // (channel api, settler NULL = the caller themself).
  const usageCols = new Set(db.prepare(`PRAGMA table_info(wanxing_usage)`).all().map((c) => c.name));
  if (!usageCols.has("channel")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN channel TEXT NOT NULL DEFAULT 'api'`);
  if (!usageCols.has("settler")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN settler TEXT`);
  // observe-harness-dimension: which harness actually drove the turn (vs the
  // declared one). NULL = the harness was not reported; verification treats a
  // mismatch as "declared A, actually B".
  if (!usageCols.has("harness")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN harness TEXT`);
  if (!usageCols.has("visitor_sub")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN visitor_sub TEXT`);
  // Embed lane tier marker (add-embed-copilot-lane D2): distinguishes
  // anonymous (ephemeral) visitors from tenant visitors on chat rows. The
  // daily-allowance derivations filter on it — anonymous minutes draw their
  // own (tighter) bucket and can never collide with a tenant's subsidy.
  // Existing rows are tenant rows by construction (the embed lane did not
  // exist when they landed); ALTER's DEFAULT backfills them as such.
  if (!usageCols.has("visitor_tier")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN visitor_tier TEXT NOT NULL DEFAULT 'tenant'`);
  // Serving-plan audit reference (add-serving-plans D5): which plan a
  // plan-settled row was recorded under. Derivation keys on caller identity
  // (settler='plan' AND caller_id), so this column is the audit trail, not
  // the aggregation key — a cap rewrite never strands historical rows.
  if (!usageCols.has("plan_ref")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN plan_ref TEXT`);
  // Mission attribution (add-mission-definitions D4): the facade-lane turns a
  // mission dispatched (planner dispatch turns, later facade-run steps) ride
  // this column — the mission's spent minutes derive from the ledger over it,
  // never from a counter. Rows without a mission keep NULL.
  if (!usageCols.has("mission_id")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN mission_id TEXT`);
  // Cluster-turn linkage (add-cluster-service-unit D4): the member turns (and
  // the summary turn) of ONE composite call share this id. Linkage only — the
  // composite itself records no row, and nothing derives from it yet; it is
  // the future grouping key for owner-facing usage views.
  if (!usageCols.has("cluster_turn_id")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN cluster_turn_id TEXT`);
  // Turn-lineage key (reconcile-turn-economics): the exact context id this
  // turn ran under — the same value the runner turns into its session name
  // `srv-wx-…`. Persisted so a ledger row joins its observer turn_ended for
  // EVERY lane (idem-derived for API/no-context chat; a client-supplied
  // `conv-…` context for chat-with-context, where idem-hash alone misses).
  // Historical rows keep NULL; the read face falls back to the idem hash.
  if (!usageCols.has("context_id")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN context_id TEXT`);
  // Per-turn resource facts (wanxing resource billing): the runner echoes the
  // harness usage in the A2A result; the facade records it beside the billed
  // minutes so a turn's real cost is auditable. NULL = the harness reported no
  // usage — never coerced to 0 (absent is unknown).
  if (!usageCols.has("tokens_in")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN tokens_in INTEGER`);
  if (!usageCols.has("tokens_out")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN tokens_out INTEGER`);
  if (!usageCols.has("cache_read_tokens")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN cache_read_tokens INTEGER`);
  if (!usageCols.has("cache_write_tokens")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN cache_write_tokens INTEGER`);
  // Compute facts (cloud-style billing): the turn's CPU ms and working-set
  // MB-ms, measured by the runner. NULL = unmeasured, never zero.
  if (!usageCols.has("cpu_ms")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN cpu_ms INTEGER`);
  if (!usageCols.has("mem_mb_ms")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN mem_mb_ms REAL`);
  // Frozen settlement inputs (fix-wanxing-settlement-idempotency-classification):
  // the rates and commission in force when the row was recorded. Settlement
  // retries MUST price from these, never live config — otherwise an operator
  // rate change between attempts changes the upstream idempotency payload
  // (KEY_CONFLICT) and the amount. NULL = pre-change row (legacy fallback).
  if (!usageCols.has("token_rate_usd")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN token_rate_usd REAL`);
  if (!usageCols.has("cpu_rate_usd")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN cpu_rate_usd REAL`);
  if (!usageCols.has("share_commission")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN share_commission REAL`);
  // Actual charged amount (fix-wanxing-cockpit-usd-semantics): written when a
  // settlement deduction succeeds, including resource fees. NULL = nothing was
  // moved (waived/plan/mission/host) or a pre-change row.
  if (!usageCols.has("charged_usd")) db.exec(`ALTER TABLE wanxing_usage ADD COLUMN charged_usd REAL`);

  // Deployer resource charges (add-residency-resource-billing): one row per
  // deployer per day, idempotent by (deployer_id, day). The row is written
  // BEFORE the balance call so a crash leaves it pending for the retry sweep —
  // the same crash-safe order the deployer-earnings table uses.
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_resource_charges (
    deployer_id INTEGER NOT NULL,
    day TEXT NOT NULL,
    usage_json TEXT NOT NULL,
    amount_usd REAL NOT NULL,
    status TEXT NOT NULL,
    settled_at INTEGER,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (deployer_id, day)
  )`);

  // Host allowance (D6): one one-time minute cap per agent, set and adjusted  // by that deployment's deployer (or ops). Used minutes derive from the
  // ledger (settler='host' rows for the agent) — this table is the cap only.
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_host_allowance (
    agent_slug TEXT PRIMARY KEY,
    limit_minutes INTEGER NOT NULL,
    updated_by TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`);

  // Embed settings (add-embed-copilot-lane D2/D5): per-agent embed policy —
  // the anonymous switch (deployer opt-in, both gates default off) and the
  // allowed embedding origins enforced at the ephemeral-mint gate.
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_embed_settings (
    agent_slug TEXT PRIMARY KEY,
    anonymous INTEGER NOT NULL DEFAULT 0,
    origins TEXT NOT NULL DEFAULT '[]',
    updated_by TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  )`);

  // Line copilot bindings (unify-cross-line-copilot D1): which public
  // deployment serves a product line as its OUTWARD copilot. The Wanxing
  // plane's own governance record — never written into the sibling packs
  // ledger (borrowed-contract discipline: that ledger stays read-only here).
  // `anonymous_intent` is the line's INTENT only; admission stays double-
  // gated (platform switch AND the agent's deployer switch), so intent and
  // effect can disagree and the console surfaces that gap instead of
  // pretending it away.
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_line_copilots (
    line TEXT PRIMARY KEY,
    agent_slug TEXT NOT NULL,
    accent TEXT NOT NULL DEFAULT '',
    anonymous_intent INTEGER NOT NULL DEFAULT 0,
    updated_by TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  )`);

  // Serving plans (add-serving-plans D1): one active plan per caller — the
  // row IS the prepaid bundle (a minute cap; adjusting the cap is the top-up,
  // exactly the host-allowance shape, but caller-keyed). Plan-settled minutes
  // derive from the ledger, never a counter. plan_ref is minted once per
  // caller and stays stable across cap rewrites for the usage rows' audit.
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_plans (
    user_id INTEGER PRIMARY KEY,
    plan_ref TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL DEFAULT '',
    limit_minutes INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    updated_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);

  // Plan requests (add-plan-requests-and-move-statement D1): a caller's ask
  // for a plan as its own lifecycle (pending → approved | rejected), kept
  // apart from wanxing_plans on purpose — a request never IS a plan
  // (rejections issue nothing, repeats queue up), so adjudication state must
  // not leak into issuance semantics. Approval issues through planSet like
  // any hand-issued plan; the row here only records that it happened. email
  // is the verified identity's (lowercased) and is the self-scoping key: the
  // caller's own list needs no billing-plane round trip.
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_plan_requests (
    ref TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    limit_minutes INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
    decided_by TEXT,
    decided_note TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS wanxing_plan_requests_email ON wanxing_plan_requests (email, created_at)`);

  // Caller debt state: consecutive settlement failures; a non-null
  // suspended_reason refuses admission until the billing gate passes again.
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_caller_state (
    user_id INTEGER PRIMARY KEY,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    suspended_reason TEXT,
    updated_at INTEGER NOT NULL
  )`);

  // Caller preferences (add-caller-preferences): per (caller, agent)
  // personalization — the turn-completion callback (URL + HMAC secret) and
  // the external-context reap window in minutes. The secret is stored RAW
  // because the facade must SIGN with it (the deployment_keys discipline:
  // platform-side store only, never echoed outward, never logged). NULL
  // column = the dimension follows the platform default; a row with both
  // NULL is deleted by prefsClear (no tombstones).
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_caller_prefs (
    user_id INTEGER NOT NULL,
    agent_slug TEXT NOT NULL,
    callback_url TEXT,
    callback_secret TEXT,
    reap_minutes INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, agent_slug)
  )`);

  // Missions (add-mission-definitions D1): the M2 scenario-A four-tuple as a
  // first-class row — owner (console identity's sub2api account), goal/model/
  // window/cap, the explicit lifecycle state, planner artifacts (plan steps,
  // final report), the in-row audit trail, and the CURRENT epoch writeback
  // token (superseded on the next dispatch, dead on terminal — see D3). Spent
  // minutes always DERIVE from the usage ledger over mission_id; nothing here
  // is a counter.
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_missions (
    id TEXT PRIMARY KEY,
    owner_id INTEGER NOT NULL,
    owner_email TEXT NOT NULL DEFAULT '',
    goal TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    window_start INTEGER NOT NULL,
    window_end INTEGER NOT NULL,
    cost_cap_minutes INTEGER NOT NULL,
    approval TEXT NOT NULL DEFAULT 'human',
    status TEXT NOT NULL DEFAULT 'draft',
    plan_json TEXT,
    report_json TEXT,
    history_json TEXT NOT NULL DEFAULT '[]',
    dispatch_token TEXT,
    dispatch_token_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);

  // Mission writeback idempotency (D3): one row per accepted planner
  // writeback, keyed (mission, idem_key) — a replayed key returns the
  // recorded result verbatim and never advances the state machine twice.
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_mission_writebacks (
    mission_id TEXT NOT NULL,
    idem_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    result TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (mission_id, idem_key)
  )`);

  // Deployer revenue share (add-deployer-revenue-share, ADR-0022): the
  // business-authoritative earnings ledger. One row per usage id (the PK is
  // the idempotency discipline — INSERT OR IGNORE makes inline settle and the
  // sweep race-safe), amount = revenue × (1 − commission) frozen at credit
  // time so later knob turns never rewrite history. No negative rows exist:
  // share is only produced alongside a successful deduction.
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_deployer_earnings (
    usage_id TEXT PRIMARY KEY,
    deployer_user_id INTEGER NOT NULL,
    deployer_email TEXT NOT NULL DEFAULT '',
    agent_slug TEXT NOT NULL,
    revenue_usd REAL NOT NULL,
    amount_usd REAL NOT NULL,
    commission REAL NOT NULL,
    service_revenue_usd REAL,
    token_cost_usd REAL,
    status TEXT NOT NULL CHECK(status IN ('pending', 'settled', 'void')),
    created_at INTEGER NOT NULL,
    settled_at INTEGER
  )`);
  // The revenue split is what the display needs to state the commission base:
  // revenue includes the model pass-through, commission applies only to the
  // service fee. Pre-split rows keep NULL (honestly unknown, never re-derived).
  const earnCols = new Set(db.prepare(`PRAGMA table_info(wanxing_deployer_earnings)`).all().map((c) => c.name));
  if (!earnCols.has("service_revenue_usd")) db.exec(`ALTER TABLE wanxing_deployer_earnings ADD COLUMN service_revenue_usd REAL`);
  if (!earnCols.has("token_cost_usd")) db.exec(`ALTER TABLE wanxing_deployer_earnings ADD COLUMN token_cost_usd REAL`);

  // ── Collections (add-deploy-collections, M4③) ─────────────────────────────
  // One table, entries as a JSON list of references — a collection is a
  // reference list (pack stays the atomic supply unit), never a content
  // copy and never an execution surface (hard constraint: no scheduling,
  // no running, no monitoring rides here).
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_collections (
    id TEXT PRIMARY KEY,
    owner_email TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    visibility TEXT NOT NULL DEFAULT 'private',
    entries TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS wanxing_collections_owner ON wanxing_collections (owner_email)`);

  // Facade-meta key/value store: the share epoch (this code's first boot)
  // bounds the reconciliation backfill — rows settled before the epoch are
  // history the deployer had no expectation of, and are never backfilled.
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  // Which sub2api keys the PLATFORM minted (auto-billing-key). The key name is
  // user-writable, so ownership is decided by this ledger only; a key with no
  // row here is a user key and ops deletion requires force.
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_minted_keys (
    key_id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  // Deploy attempts (make-deployment-outcome-honest): every deploy request's
  // outcome (success/failure + code) is queryable, not only the response of
  // the moment. 90-day retention keeps the ledger bounded.
  db.exec(`CREATE TABLE IF NOT EXISTS wanxing_deploy_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    pack_id TEXT NOT NULL,
    version TEXT,
    at INTEGER NOT NULL,
    status TEXT NOT NULL,
    code TEXT
  )`);
  db.exec(`CREATE INDEX IF NOT EXISTS wanxing_deploy_attempts_email ON wanxing_deploy_attempts (email, at DESC)`);
  } // !isPg: SQLite schema + migration guards

  const now = () => Date.now();
  const PLAN_REQUEST_COLS = `ref, user_id AS userId, email, limit_minutes AS limitMinutes, note, status,
    decided_by AS decidedBy, decided_note AS decidedNote, created_at AS createdAt, decided_at AS decidedAt`;

  return {
    close() {
      db.close();
    },

    // Deploy-plane readiness probe (pkt-001): cheap reachability ping plus a
    // lazy retry of the idempotent PG DDL when boot-time init was deferred.
    ping() {
      try {
        db.prepare("SELECT 1 AS ok").get();
        if (isPg && !pgSchemaReady) {
          db.exec(FACADE_DDL);
          pgSchemaReady = true;
        }
        return { ok: true, backend: isPg ? "postgres" : "sqlite" };
      } catch (e) {
        return { ok: false, backend: isPg ? "postgres" : "sqlite", error: String(e?.message ?? e) };
      }
    },

    // ── Desktop seats (add-desktop-fleet-runner ③) ──────────────────────────
    deviceUpsert({ runnerId, ownerEmail, name, tokenHash, now }) {
      db.prepare(`
        INSERT INTO wanxing_devices (runner_id, owner_email, name, token_hash, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(runner_id) DO UPDATE SET
          owner_email = excluded.owner_email,
          name = COALESCE(excluded.name, wanxing_devices.name),
          token_hash = excluded.token_hash,
          updated_at = excluded.updated_at
      `).run(String(runnerId), String(ownerEmail), name ?? null, String(tokenHash), now, now);
    },
    deviceByTokenHash(tokenHash) {
      return db.prepare(`SELECT runner_id, owner_email FROM wanxing_devices WHERE token_hash = ?`).get(String(tokenHash)) ?? null;
    },
    deviceListByEmail(email) {
      return db.prepare(`
        SELECT runner_id, name, created_at FROM wanxing_devices
        WHERE owner_email = ? ORDER BY created_at DESC
      `).all(String(email));
    },
    deviceDelete(runnerId, ownerEmail) {
      const res = db.prepare(`DELETE FROM wanxing_devices WHERE runner_id = ? AND owner_email = ?`).run(String(runnerId), String(ownerEmail));
      return res.changes === 1;
    },

    // ── Seat mailbox (add-desktop-fleet-runner ④) ───────────────────────────
    mailboxEnqueue({ id, runnerId, agentPath, text, callerEmail, now }) {
      db.prepare(`
        INSERT INTO wanxing_mailbox (id, runner_id, agent_path, text, caller_email, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'queued', ?)
      `).run(String(id), String(runnerId), String(agentPath), String(text), String(callerEmail || ""), now);
    },
    // Pull marks delivered in the same transaction that selects — a crash
    // between select and update could redeliver; the runner-side turn is
    // idempotent per task id (it settles by id), so at-least-once is safe.
    mailboxPull(runnerId, now) {
      const rows = db.prepare(`
        SELECT id, agent_path, text FROM wanxing_mailbox
        WHERE runner_id = ? AND status = 'queued' ORDER BY created_at LIMIT 32
      `).all(String(runnerId));
      if (rows.length === 0) return [];
      db.prepare(`UPDATE wanxing_mailbox SET status = 'delivered', delivered_at = ? WHERE id IN (${rows.map(() => "?").join(",")})`)
        .run(now, ...rows.map((r) => r.id));
      return rows.map((r) => ({ taskId: r.id, agentPath: r.agent_path, text: r.text }));
    },
    mailboxSettle(id, runnerId, ok, text, now) {
      const res = db.prepare(`
        UPDATE wanxing_mailbox SET status = 'done', ok = ?, result_text = ?, done_at = ?
        WHERE id = ? AND runner_id = ? AND status = 'delivered'
      `).run(ok ? 1 : 0, text, now, String(id), String(runnerId));
      return res.changes === 1;
    },
    mailboxGet(id) {
      return db.prepare(`SELECT * FROM wanxing_mailbox WHERE id = ?`).get(String(id)) ?? null;
    },

    // ── Allowlist ───────────────────────────────────────────────────────────
    allowlistHas(agentSlug, userId) {
      return Boolean(
        db.prepare(`SELECT 1 FROM wanxing_agent_callers WHERE agent_slug = ? AND sub2api_user_id = ?`).get(agentSlug, userId),
      );
    },
    allowlistList(agentSlug) {
      return db.prepare(`SELECT sub2api_user_id AS userId, email, added_at AS addedAt FROM wanxing_agent_callers WHERE agent_slug = ? ORDER BY added_at`).all(agentSlug);
    },
    allowlistAdd(agentSlug, userId, email) {
      db.prepare(`INSERT INTO wanxing_agent_callers (agent_slug, sub2api_user_id, email, added_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (agent_slug, sub2api_user_id) DO UPDATE SET email = excluded.email`).run(agentSlug, Number(userId), String(email || ""), now());
    },
    allowlistRemove(agentSlug, userId) {
      db.prepare(`DELETE FROM wanxing_agent_callers WHERE agent_slug = ? AND sub2api_user_id = ?`).run(agentSlug, Number(userId));
    },

    // ── Idempotency ─────────────────────────────────────────────────────────
    // request_hash binds the key to its request body (unify-wanxing-a2a-face
    // 2.1, backport of paas fix-agent-serving-stability D1/D2): same key +
    // different body is key reuse, refused — never a silent replay (the
    // reset-ticket trap). Rows age out of the window lazily on read.
    requestGet(callerId, agentSlug, idemKey) {
      return db.prepare(`SELECT * FROM wanxing_requests WHERE caller_id = ? AND agent_slug = ? AND idem_key = ?`).get(callerId, agentSlug, idemKey) ?? null;
    },
    requestStart(callerId, agentSlug, idemKey, requestHash = null, taskId = null, contextId = null, windowMs = 0) {
      // Returns true only when THIS caller now owns execution. The claim is
      // one atomic statement, so two processes cannot both win: an ignored
      // false (the old bug) meant both ran the turn, and the same-key
      // different-body conflict never surfaced. A loser still backfills the
      // hash when the winner predates fingerprinting (NULL = "first modern
      // touch", treated as a match).
      //
      // `taskId` lands ON the insert, not in a follow-up UPDATE: the row is
      // the task's address, and a bind that runs before the row exists updates
      // zero rows and silently drops the id (measured here: a cancel then
      // looked up a task nobody had recorded).
      const res = db.prepare(`INSERT INTO wanxing_requests (caller_id, agent_slug, idem_key, state, created_at, request_hash, task_id, context_id) VALUES (?, ?, ?, 'running', ?, ?, ?, ?)
        ON CONFLICT DO NOTHING`).run(callerId, agentSlug, idemKey, now(), requestHash, taskId, contextId);
      if (res.changes === 1) return true;
      // The row exists. Claim it only when this attempt is a REAL retry:
      //   - a cancelled/errored attempt (the caller retried; the ledger must
      //     follow the attempt actually running, or the finish-write guard and
      //     the retried turn disagree — two sides, two states);
      //   - the heal case: a done row with no fingerprint meeting a
      //     fingerprint-bearing retry (it cannot be trusted to match);
      //   - a row past the replay window (treated as absent).
      // A running row, or an in-window done row, stays with its owner.
      const claim = db.prepare(`UPDATE wanxing_requests SET state = 'running', response = NULL, closed_at = NULL, created_at = ? WHERE caller_id = ? AND agent_slug = ? AND idem_key = ? AND (state IN ('cancelled', 'error') OR (state = 'done' AND request_hash IS NULL AND ? IS NOT NULL) OR (? > 0 AND created_at <= ?))`)
        .run(now(), callerId, agentSlug, idemKey, requestHash, windowMs, now() - windowMs);
      if (claim.changes === 1) return true;
      // A loser binds the hash only on a row no one is still running: the
      // owner writes its OWN fingerprint at finish, so a loser's backfill
      // onto a running row would stamp a different body's hash over the
      // winner's and turn the lost-claim replay into a silent wrong-body
      // answer (fix-chat-stream-line-cap-and-claim-recheck).
      if (requestHash) {
        db.prepare(`UPDATE wanxing_requests SET request_hash = ? WHERE caller_id = ? AND agent_slug = ? AND idem_key = ? AND request_hash IS NULL AND state != 'running'`)
          .run(requestHash, callerId, agentSlug, idemKey);
      }
      if (taskId) {
        db.prepare(`UPDATE wanxing_requests SET task_id = ? WHERE caller_id = ? AND agent_slug = ? AND idem_key = ? AND task_id IS NULL`)
          .run(String(taskId), callerId, agentSlug, idemKey);
      }
      if (contextId) {
        db.prepare(`UPDATE wanxing_requests SET context_id = ? WHERE caller_id = ? AND agent_slug = ? AND idem_key = ? AND context_id IS NULL`)
          .run(String(contextId), callerId, agentSlug, idemKey);
      }
      return false;
    },
    requestFinish(callerId, agentSlug, idemKey, state, response, requestHash = null) {
      // A cancelled row is already terminal and MUST NOT be rewritten by the
      // turn's own completion: the cancel had to reach the executor to land
      // here at all, so by the time the flight returns, "cancelled" is the
      // answer the caller was given. Without this guard the state flipped back
      // to `done`/`error` and `tasks/get` (query, resubscribe, billing) started
      // disagreeing with the cancel that had just been confirmed — the spec's
      // "两侧各报一种状态" (a2a-task-handle). The response body is still
      // recorded so the row keeps whatever the turn produced.
      db.prepare(`UPDATE wanxing_requests SET state = ?, response = ?, request_hash = COALESCE(?, request_hash), closed_at = ? WHERE caller_id = ? AND agent_slug = ? AND idem_key = ? AND state != 'cancelled'`)
        .run(state, response == null ? null : String(response).slice(0, 256 * 1024), requestHash, now(), callerId, agentSlug, idemKey);
    },

    // ── Task handle (a2a-task-handle) ────────────────────────────────────────
    //
    // Write-once binding, same discipline as request_hash: a replay that
    // arrives with an id already bound keeps the FIRST one (never move the
    // address of a task that is already running).
    taskBind(callerId, agentSlug, idemKey, taskId) {
      if (!taskId) return null;
      const res = db.prepare(`UPDATE wanxing_requests SET task_id = ? WHERE caller_id = ? AND agent_slug = ? AND idem_key = ? AND (task_id IS NULL OR task_id = ?)`)
        .run(String(taskId), callerId, agentSlug, idemKey, String(taskId));
      const row = db.prepare(`SELECT task_id FROM wanxing_requests WHERE caller_id = ? AND agent_slug = ? AND idem_key = ?`)
        .get(callerId, agentSlug, idemKey);
      return row?.task_id ?? null;
    },
    // The query is by TASK ID, not by idempotency key — that is the whole point
    // of an address: a caller who has forgotten their key can still ask.
    requestByTask(taskId) {
      if (!taskId) return null;
      return db.prepare(`SELECT * FROM wanxing_requests WHERE task_id = ? ORDER BY created_at DESC LIMIT 1`).get(String(taskId)) ?? null;
    },
    /** Cancel is a terminal state distinct from error; one write, first wins. */
    taskCancel(taskId, { at = now() } = {}) {
      if (!taskId) return null;
      const res = db.prepare(`UPDATE wanxing_requests SET state = 'cancelled', closed_at = ? WHERE task_id = ? AND state = 'running'`)
        .run(Number(at), String(taskId));
      return { changed: res.changes, row: this.requestByTask(taskId) };
    },
    // ── Usage ledger ────────────────────────────────────────────────────────
    usageInsert(row) {
      db.prepare(`INSERT INTO wanxing_usage (id, caller_id, caller_email, agent_slug, idem_key, started_at, ended_at, duration_ms, outcome, minutes_billed, rate_usd, settlement_status, channel, settler, visitor_sub, visitor_tier, plan_ref, mission_id, cluster_turn_id, context_id, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cpu_ms, mem_mb_ms, token_rate_usd, cpu_rate_usd, share_commission, harness)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(row.id, row.callerId, row.callerEmail || "", row.agentSlug, row.idemKey || "", row.startedAt, row.endedAt, row.durationMs, row.outcome, row.minutesBilled, row.rateUsd, row.settlementStatus, row.channel || "api", row.settler ?? null, row.visitorSub ?? null, row.visitorTier || "tenant", row.planRef ?? null, row.missionId ?? null, row.clusterTurnId ?? null, row.contextId ?? null, row.tokensIn ?? null, row.tokensOut ?? null, row.cacheReadTokens ?? null, row.cacheWriteTokens ?? null, row.cpuMs ?? null, row.memMbMs ?? null, row.tokenRateUsd ?? null, row.cpuRateUsd ?? null, row.shareCommission ?? null, row.harness ?? null);
    },
    // Turn-lineage read (reconcile-turn-economics): recent settled/waived rows
    // in a time window, newest first, for the reconciliation probe. Read-only;
    // ops-gated at the route. `since` is ms epoch; limit clamped by the route.
    usageRecentTurns({ since = 0, limit = 200 } = {}) {
      return db.prepare(`SELECT id, idem_key, context_id, agent_slug, channel, outcome, minutes_billed, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, started_at, ended_at FROM wanxing_usage WHERE started_at >= ? ORDER BY started_at DESC LIMIT ?`).all(Number(since) || 0, Number(limit) || 200);
    },
    // Cluster linkage read (add-cluster-service-unit): the member rows of one
    // composite call, in start order. Read-only today — the grouping view
    // comes later; this is the honest window onto it.
    usageByClusterTurn(clusterTurnId) {
      return db.prepare(`SELECT * FROM wanxing_usage WHERE cluster_turn_id = ? ORDER BY started_at`).all(String(clusterTurnId));
    },
    usageMarkSettled(id) {
      db.prepare(`UPDATE wanxing_usage SET settlement_status = 'settled', settled_at = ? WHERE id = ?`).run(now(), id);
    },
    // Record the amount actually deducted (fix-wanxing-cockpit-usd-semantics).
    usageSetCharged(id, usd) {
      db.prepare(`UPDATE wanxing_usage SET charged_usd = ? WHERE id = ?`).run(Number(usd) || 0, id);
    },
    usagePending() {
      return db.prepare(`SELECT * FROM wanxing_usage WHERE settlement_status = 'pending' ORDER BY started_at`).all();
    },
    usageGet(id) {
      return db.prepare(`SELECT * FROM wanxing_usage WHERE id = ?`).get(String(id)) ?? null;
    },
    // Chat-lane allowance derivation (D3): no counters, the ledger IS the
    // source. Subsidy per visitor per day window [fromMs, toMs); host usage
    // is all-time for the agent (the cap is one-time). tier ('tenant' by
    // default, 'anon' for embed-lane ephemeral visitors, add-embed-copilot-lane
    // D2) separates the two daily buckets — anonymous minutes never draw the
    // tenant subsidy allowance and vice versa.
    chatSubsidyUsed(visitorSub, fromMs, toMs, tier = "tenant") {
      const r = db.prepare(`SELECT COALESCE(SUM(minutes_billed), 0) AS m FROM wanxing_usage
        WHERE channel = 'chat' AND settler = 'subsidy' AND visitor_sub = ? AND visitor_tier = ? AND started_at >= ? AND started_at < ?`)
        .get(visitorSub, tier, fromMs, toMs);
      return r.m;
    },
    hostAllowanceUsed(agentSlug) {
      const r = db.prepare(`SELECT COALESCE(SUM(minutes_billed), 0) AS m FROM wanxing_usage
        WHERE channel = 'chat' AND settler = 'host' AND agent_slug = ?`).get(agentSlug);
      return r.m;
    },
    // Owner-facing aggregates (D8): by caller × channel over the window.
    // caller_email carries the visitor's email on chat rows (masked at the
    // READ side for deployers, never at rest) and the key holder on api rows.
    usageByCaller(agentSlug, sinceMs) {
      return db.prepare(`SELECT channel, caller_email AS email, COUNT(*) AS turns, SUM(minutes_billed) AS minutes,
        MAX(ended_at) AS lastAt FROM wanxing_usage WHERE agent_slug = ? AND started_at >= ?
        GROUP BY channel, caller_email ORDER BY lastAt DESC`).all(agentSlug, sinceMs);
    },
    usageActivity(agentSlug, limit = 50) {
      return db.prepare(`SELECT started_at AS at, channel, outcome, minutes_billed AS minutes, caller_email AS email
        FROM wanxing_usage WHERE agent_slug = ? ORDER BY started_at DESC LIMIT ?`).all(agentSlug, Math.max(1, Math.min(Number(limit) || 50, 200)));
    },
    // Per-slug external-turn counts since a timestamp, both lanes — the
    // catalog's activity signal (add-catalog-facets): one GROUP BY, read
    // back as a Map so the catalog join is O(1) per entry.
    usageTurnsByAgent(sinceMs) {
      const rows = db
        .prepare(`SELECT agent_slug AS slug, COUNT(*) AS turns FROM wanxing_usage WHERE started_at >= ? GROUP BY agent_slug`)
        .all(Math.max(0, Number(sinceMs) || 0));
      return new Map(rows.map((r) => [r.slug, r.turns]));
    },
    // Cockpit aggregates (add-cockpit-views, M4④b): one conditional-aggregation
    // pass per slug — 7-day turns (both lanes), 30-day minutes, and 30-day
    // settled value (waived turns excluded, same helper as usageBoard).
    usageSummaryByAgent(nowMs = now(), rates = {}) {
      const since7 = Math.max(0, nowMs - 7 * 24 * 3600_000);
      const since30 = Math.max(0, nowMs - 30 * 24 * 3600_000);
      const rows = db
        .prepare(`SELECT u.agent_slug AS slug, u.started_at, u.settlement_status,
            u.channel, u.settler, u.charged_usd,
            u.minutes_billed, u.rate_usd, u.tokens_in, u.tokens_out, u.cpu_ms,
            u.token_rate_usd, u.cpu_rate_usd,
            e.revenue_usd
          FROM wanxing_usage u
          LEFT JOIN wanxing_deployer_earnings e ON e.usage_id = u.id
          WHERE u.started_at >= ?`)
        .all(since30);
      const out = new Map();
      for (const r of rows) {
        const a = out.get(r.slug) ?? { turns7d: 0, minutes30d: 0, usd30d: 0, listValueUsd: 0, chargedUsd: 0, unpriced30d: 0 };
        if (r.started_at >= since7) a.turns7d += 1;
        a.minutes30d += Number(r.minutes_billed) || 0;
        if (r.settlement_status !== "waived") {
          // Three calibers (fix-wanxing-cockpit-usd-semantics): `usd30d` keeps
          // its historical settled-value semantic for existing readers (now
          // flagged deprecated); `listValueUsd` is minutes×rate+resources at
          // list; `chargedUsd` is what actually moved, so plan/host minutes
          // never read as income and resource fees are included.
          const settled = settledUsdFor(r, rates);
          if (settled == null) a.unpriced30d += 1;
          else a.usd30d += settled;
          const list = pricedUsdFor(r, rates);
          if (list != null) a.listValueUsd += list;
          a.chargedUsd += chargedUsdFor(r, rates);
        }
        out.set(r.slug, a);
      }
      for (const a of out.values()) {
        a.usd30d = Number(a.usd30d.toFixed(8));
        a.listValueUsd = Number(a.listValueUsd.toFixed(8));
        a.chargedUsd = Number(a.chargedUsd.toFixed(8));
        a.usd30dDeprecated = true; // minutes×rate is list value, not income
      }
      return out;
    },
    hostAllowanceList() {
      return db.prepare(`SELECT agent_slug, limit_minutes, updated_by, updated_at FROM wanxing_host_allowance`).all()
        .map((r) => ({ slug: r.agent_slug, limitMinutes: r.limit_minutes, updatedBy: r.updated_by, updatedAt: r.updated_at }));
    },
    usageBoard(rates = {}) {
      const rows = db.prepare(`SELECT u.caller_id, u.caller_email, u.agent_slug,
          u.minutes_billed, u.settlement_status, u.channel, u.settler, u.charged_usd,
          u.rate_usd, u.tokens_in,
          u.tokens_out, u.cpu_ms, u.token_rate_usd, u.cpu_rate_usd, e.revenue_usd
        FROM wanxing_usage u
        LEFT JOIN wanxing_deployer_earnings e ON e.usage_id = u.id`).all();
      const byCaller = new Map();
      const byAgent = new Map();
      const bump = (map, key, r, seed) => {
        const a = map.get(key) ?? seed();
        a.turns += 1;
        a.minutes += Number(r.minutes_billed) || 0;
        if (r.settlement_status === "pending") a.pending += 1;
        if (r.settlement_status !== "waived") {
          const settled = settledUsdFor(r, rates);
          if (settled == null) a.unpriced += 1;
          else a.usd += settled;
          const list = pricedUsdFor(r, rates);
          if (list != null) a.listValueUsd += list;
          a.chargedUsd += chargedUsdFor(r, rates);
        }
        map.set(key, a);
      };
      for (const r of rows) {
        bump(byCaller, r.caller_id, r, () => ({ callerId: r.caller_id, email: r.caller_email, turns: 0, minutes: 0, usd: 0, listValueUsd: 0, chargedUsd: 0, pending: 0, unpriced: 0 }));
        bump(byAgent, r.agent_slug, r, () => ({ agent: r.agent_slug, turns: 0, minutes: 0, usd: 0, listValueUsd: 0, chargedUsd: 0, pending: 0, unpriced: 0 }));
      }
      const fin = (arr) => {
        for (const a of arr) {
          a.usd = Number(a.usd.toFixed(8));
          a.listValueUsd = Number(a.listValueUsd.toFixed(8));
          a.chargedUsd = Number(a.chargedUsd.toFixed(8));
          a.usdDeprecated = true; // minutes×rate is list value, not income
        }
        return arr.sort((x, y) => y.usd - x.usd);
      };
      return { byCaller: fin([...byCaller.values()]), byAgent: fin([...byAgent.values()]) };
    },
    // Pending-settlement read (routes settlementPending): count + the SAME
    // priced sum as the other two faces. Rows that cannot be priced (missing
    // rate/field) are counted separately and never folded in as 0.
    // `filter` scopes the rows to the viewer's tenant (console bills); the
    // public /status aggregate passes none.
    usagePendingUsd(rates = {}, filter = null) {
      const rows = filter ? this.usagePending().filter(filter) : this.usagePending();
      let usd = 0;
      let unpriced = 0;
      for (const r of rows) {
        const v = settledUsdFor(r, rates);
        if (v == null) unpriced += 1;
        else usd += v;
      }
      return { count: rows.length, usd: Number(usd.toFixed(8)), unpriced };
    },

    // ── Host allowance (D6) ─────────────────────────────────────────────────
    hostAllowanceGet(agentSlug) {
      const r = db.prepare(`SELECT limit_minutes, updated_by, updated_at FROM wanxing_host_allowance WHERE agent_slug = ?`).get(agentSlug);
      return r ? { limitMinutes: r.limit_minutes, updatedBy: r.updated_by, updatedAt: r.updated_at } : null;
    },
    hostAllowanceSet(agentSlug, limitMinutes, updatedBy) {
      db.prepare(`INSERT INTO wanxing_host_allowance (agent_slug, limit_minutes, updated_by, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(agent_slug) DO UPDATE SET limit_minutes = excluded.limit_minutes, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
        .run(agentSlug, Number(limitMinutes), String(updatedBy || ""), now());
    },

    // ── Embed settings (add-embed-copilot-lane D2/D5) ───────────────────────
    // Origins normalize to origin-shaped strings (scheme://host[:port],
    // lowercase, no trailing slash); a corrupt list reads empty — writes
    // always re-serialize, so the failure mode is "closed", never "open".
    embedSettingsGet(agentSlug) {
      const r = db.prepare(`SELECT anonymous, origins, updated_by, updated_at FROM wanxing_embed_settings WHERE agent_slug = ?`).get(agentSlug);
      if (!r) return null;
      let origins = [];
      try { origins = JSON.parse(r.origins) ?? []; } catch { origins = []; }
      return { anonymous: r.anonymous === 1, origins: origins.map((o) => String(o)), updatedBy: r.updated_by, updatedAt: r.updated_at };
    },
    embedSettingsSet(agentSlug, { anonymous, origins, updatedBy }) {
      const cur = this.embedSettingsGet(agentSlug) ?? { anonymous: false, origins: [] };
      const nextAnon = anonymous === undefined ? cur.anonymous : anonymous === true;
      const nextOrigins = origins === undefined ? cur.origins : [...new Set((Array.isArray(origins) ? origins : []).map((o) => String(o).trim().toLowerCase().replace(/\/+$/, "")).filter(Boolean))];
      db.prepare(`INSERT INTO wanxing_embed_settings (agent_slug, anonymous, origins, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(agent_slug) DO UPDATE SET anonymous = excluded.anonymous, origins = excluded.origins, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
        .run(agentSlug, nextAnon ? 1 : 0, JSON.stringify(nextOrigins), String(updatedBy || cur.updatedBy || ""), now());
      return this.embedSettingsGet(agentSlug);
    },

    // ── Line copilot bindings (unify-cross-line-copilot D1) ─────────────────
    // One row per line: the OUTWARD copilot's deployment slug plus the line's
    // display accent and its anonymous INTENT (see the table comment — the
    // intent never admits anyone by itself).
    lineCopilotGet(line) {
      const r = db.prepare(`SELECT line, agent_slug, accent, anonymous_intent, updated_by, updated_at FROM wanxing_line_copilots WHERE line = ?`).get(String(line));
      return r ? lineCopilotRow(r) : null;
    },
    lineCopilotList() {
      return db.prepare(`SELECT line, agent_slug, accent, anonymous_intent, updated_by, updated_at FROM wanxing_line_copilots ORDER BY line`)
        .all().map(lineCopilotRow);
    },
    lineCopilotSet(line, { agentSlug, accent = "", anonymousIntent = false, updatedBy = "" }) {
      db.prepare(`INSERT INTO wanxing_line_copilots (line, agent_slug, accent, anonymous_intent, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(line) DO UPDATE SET agent_slug = excluded.agent_slug, accent = excluded.accent, anonymous_intent = excluded.anonymous_intent, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
        .run(String(line), String(agentSlug), String(accent || ""), anonymousIntent === true ? 1 : 0, String(updatedBy || ""), now());
      return this.lineCopilotGet(line);
    },
    lineCopilotDelete(line) {
      return db.prepare(`DELETE FROM wanxing_line_copilots WHERE line = ?`).run(String(line)).changes > 0;
    },

    // ── Serving plans (add-serving-plans D1/D5) ─────────────────────────────
    planGet(userId) {
      const r = db.prepare(`SELECT plan_ref, email, limit_minutes, note, updated_by, created_at, updated_at FROM wanxing_plans WHERE user_id = ?`).get(Number(userId));
      return r ? { planRef: r.plan_ref, email: r.email, limitMinutes: r.limit_minutes, note: r.note, updatedBy: r.updated_by, createdAt: r.created_at, updatedAt: r.updated_at } : null;
    },
    // Upsert the caller's plan; the plan_ref is minted on first issue and
    // survives cap rewrites (usage rows keep pointing at the same reference).
    // email rides along for the ops list — a caller with no turns yet still
    // reads human.
    planSet(userId, limitMinutes, updatedBy, note = "", email = "") {
      const existing = db.prepare(`SELECT plan_ref FROM wanxing_plans WHERE user_id = ?`).get(Number(userId));
      const planRef = existing?.plan_ref ?? `wp_${randomBytes(6).toString("hex")}`;
      db.prepare(`INSERT INTO wanxing_plans (user_id, plan_ref, email, limit_minutes, note, updated_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET email = excluded.email, limit_minutes = excluded.limit_minutes, note = excluded.note,
          updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
        .run(Number(userId), planRef, String(email || ""), Number(limitMinutes), String(note || ""), String(updatedBy || ""), now(), now());
      return this.planGet(userId);
    },
    // Approval renewal is a TOP-UP: requested minutes ADD to the existing cap
    // (the row is a prepaid bundle whose cap adjustment is the top-up, per the
    // schema comment above). planSet stays the absolute ops setter.
    planTopUp(userId, addMinutes, updatedBy, note = "", email = "") {
      const existing = db.prepare(`SELECT limit_minutes FROM wanxing_plans WHERE user_id = ?`).get(Number(userId));
      return this.planSet(userId, (existing?.limit_minutes ?? 0) + Number(addMinutes), updatedBy, note, email);
    },
    planUsed(userId) {
      const r = db.prepare(`SELECT COALESCE(SUM(minutes_billed), 0) AS m FROM wanxing_usage
        WHERE settler = 'plan' AND caller_id = ?`).get(Number(userId));
      return r.m;
    },
    planList() {
      const rows = db.prepare(`SELECT p.user_id AS userId, p.plan_ref AS planRef, p.email, p.limit_minutes AS limitMinutes, p.note, p.updated_by AS updatedBy, p.updated_at AS updatedAt,
        COALESCE((SELECT SUM(minutes_billed) FROM wanxing_usage WHERE settler = 'plan' AND caller_id = p.user_id), 0) AS usedMinutes
        FROM wanxing_plans p ORDER BY p.updated_at DESC`).all();
      return rows.map((r) => ({ ...r, remainingMinutes: Math.max(0, r.limitMinutes - r.usedMinutes) }));
    },
    // Caller statement (add-serving-plans 4.1): plan minutes derive from the
    // ledger; legacy = API-lane rows the caller themself paid for by key
    // balance (settler NULL). Chat-lane visitor rows can never collide with a
    // sub2api caller id (visitor ids are hashed 48-bit, far outside sub2api's
    // small-integer space) but are excluded by the settler/channel guards
    // anyway.
    callerUsageSummary(userId) {
      const r = db.prepare(`SELECT
        COALESCE(SUM(CASE WHEN settler = 'plan' THEN minutes_billed ELSE 0 END), 0) AS planMinutes,
        COALESCE(SUM(CASE WHEN settler = 'plan' THEN 1 ELSE 0 END), 0) AS planTurns,
        COALESCE(SUM(CASE WHEN channel = 'api' AND settler IS NULL THEN minutes_billed ELSE 0 END), 0) AS legacyMinutes,
        COALESCE(SUM(CASE WHEN channel = 'api' AND settler IS NULL THEN 1 ELSE 0 END), 0) AS legacyTurns,
        COUNT(*) AS turns,
        COALESCE(SUM(tokens_in), 0) AS tokensIn,
        COALESCE(SUM(tokens_out), 0) AS tokensOut,
        COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cacheWriteTokens,
        COALESCE(SUM(CASE WHEN tokens_in IS NOT NULL AND tokens_out IS NOT NULL THEN 1 ELSE 0 END), 0) AS measuredTurns,
        COALESCE(SUM(CASE WHEN channel = 'api' THEN tokens_in ELSE 0 END), 0) AS apiTokensIn,
        COALESCE(SUM(CASE WHEN channel = 'api' THEN tokens_out ELSE 0 END), 0) AS apiTokensOut,
        COALESCE(SUM(CASE WHEN channel = 'api' AND tokens_in IS NOT NULL AND tokens_out IS NOT NULL THEN 1 ELSE 0 END), 0) AS apiMeasuredTurns,
        COALESCE(SUM(cpu_ms), 0) AS cpuMs,
        COALESCE(SUM(CASE WHEN cpu_ms IS NOT NULL THEN 1 ELSE 0 END), 0) AS cpuMeasuredTurns
        FROM wanxing_usage WHERE caller_id = ?`).get(Number(userId));
      return r;
    },

    // Harness verification (add-harness-selection): whether this deployment has
    // completed a successful turn since `sinceMs` (deploy time when known).
    // The unverified mark is derived from the usage ledger — never a counter.
    // observe-harness-dimension: when `harness` is given the successful turn
    // must also run on that harness; a declared-A/actual-B deployment stays
    // unverified (the caller surfaces "声明 A、实际 B"). Null harness keeps the
    // legacy "any successful turn" semantics.
    hasOkTurnSince(agentSlug, sinceMs, harness = null) {
      const r = harness
        ? db.prepare(`SELECT 1 AS hit FROM wanxing_usage WHERE agent_slug = ? AND outcome = 'ok' AND started_at >= ? AND harness = ? LIMIT 1`)
            .get(String(agentSlug), Number(sinceMs) || 0, String(harness))
        : db.prepare(`SELECT 1 AS hit FROM wanxing_usage WHERE agent_slug = ? AND outcome = 'ok' AND started_at >= ? LIMIT 1`)
            .get(String(agentSlug), Number(sinceMs) || 0);
      return Boolean(r);
    },

    // ── Deploy attempts (make-deployment-outcome-honest) ────────────────────
    recordDeployAttempt(email, packId, version, status, code = null) {
      db.prepare(`INSERT INTO wanxing_deploy_attempts (email, pack_id, version, at, status, code)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(String(email ?? "").toLowerCase(), String(packId ?? ""), version == null ? null : String(version), now(), String(status), code == null ? null : String(code));
      // 90-day retention: bound the ledger so it never grows without limit.
      db.prepare(`DELETE FROM wanxing_deploy_attempts WHERE at < ?`).run(Date.now() - 90 * 86_400_000);
    },
    deployAttemptsSince(email, sinceMs = 0) {
      return db.prepare(`SELECT id, pack_id AS packId, version, at, status, code
        FROM wanxing_deploy_attempts WHERE email = ? AND at >= ? ORDER BY at DESC`)
        .all(String(email ?? "").toLowerCase(), Number(sinceMs) || 0);
    },

    // ── Plan requests (add-plan-requests-and-move-statement D1–D3) ──────────
    planRequestAdd(userId, email, limitMinutes, note = "") {
      const ref = `wpr_${randomBytes(6).toString("hex")}`;
      db.prepare(`INSERT INTO wanxing_plan_requests (ref, user_id, email, limit_minutes, note, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?)`)
        .run(ref, Number(userId), String(email || "").toLowerCase(), Number(limitMinutes), String(note || ""), now());
      return this.planRequestGet(ref);
    },
    planRequestGet(ref) {
      return db.prepare(`SELECT ${PLAN_REQUEST_COLS} FROM wanxing_plan_requests WHERE ref = ?`).get(String(ref)) ?? null;
    },
    // An email scopes to that identity's own rows; no email = the ops queue
    // (every caller). pending first, newest first within each group (rowid
    // breaks same-millisecond ties so the order is stable).
    planRequestList({ email = null } = {}) {
      return db.prepare(`SELECT ${PLAN_REQUEST_COLS} FROM wanxing_plan_requests ${email ? "WHERE email = ?" : ""}
        ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC, rowid DESC`)
        .all(...(email ? [String(email).toLowerCase()] : []));
    },
    // Only a pending row can be decided: a decided one returns null so the
    // route refuses (409) instead of silently re-stamping — and a failed
    // issue before this call leaves the request pending and re-approvable.
    planRequestDecide(ref, status, by, note = "") {
      if (status !== "approved" && status !== "rejected") throw new Error(`plan request status must be approved|rejected, got ${status}`);
      const r = db.prepare(`UPDATE wanxing_plan_requests SET status = ?, decided_by = ?, decided_note = ?, decided_at = ?
        WHERE ref = ? AND status = 'pending'`).run(status, String(by || ""), String(note || ""), now(), String(ref));
      return r.changes ? this.planRequestGet(ref) : null;
    },
    // Approval = top-up + stamp in ONE transaction. A crash can no longer land
    // the credit without the stamp (a retry would double-credit a top-up,
    // unlike the old absolute planSet). Returns null when the row is no longer
    // pending (concurrent decide → the route answers 409).
    planRequestApproveTopUp(ref, note = "") {
      const run = db.transaction(() => {
        // Claim pending→approved FIRST: it is the write that serializes
        // concurrent operators. Losing the claim (0 rows) must not issue a
        // top-up; a failed top-up rolls the claim back with the transaction.
        const claimed = db.prepare(`UPDATE wanxing_plan_requests SET status = 'approved', decided_by = 'ops', decided_note = ?, decided_at = ?
          WHERE ref = ? AND status = 'pending'`).run(String(note || ""), now(), String(ref));
        if (!claimed.changes) return null;
        const req = this.planRequestGet(ref);
        const plan = this.planTopUp(req.userId, req.limitMinutes, "ops", note || `申请 ${req.ref}`, req.email);
        return { plan, request: req };
      });
      return run();
    },

    // ── Caller debt state ───────────────────────────────────────────────────
    callerState(userId) {
      return db.prepare(`SELECT * FROM wanxing_caller_state WHERE user_id = ?`).get(Number(userId)) ?? null;
    },
    recordSettlementFailure(userId, reason) {
      db.prepare(`INSERT INTO wanxing_caller_state (user_id, consecutive_failures, suspended_reason, updated_at) VALUES (?, 1, NULL, ?)
        ON CONFLICT (user_id) DO UPDATE SET consecutive_failures = wanxing_caller_state.consecutive_failures + 1, updated_at = excluded.updated_at`)
        .run(Number(userId), now());
      return db.prepare(`SELECT consecutive_failures FROM wanxing_caller_state WHERE user_id = ?`).get(Number(userId)).consecutive_failures;
    },
    suspendCaller(userId, reason) {
      db.prepare(`INSERT INTO wanxing_caller_state (user_id, consecutive_failures, suspended_reason, updated_at) VALUES (?, 0, ?, ?)
        ON CONFLICT (user_id) DO UPDATE SET suspended_reason = excluded.suspended_reason, updated_at = excluded.updated_at`)
        .run(Number(userId), String(reason), now());
    },
    clearCaller(userId) {
      db.prepare(`UPDATE wanxing_caller_state SET consecutive_failures = 0, suspended_reason = NULL, updated_at = ? WHERE user_id = ?`).run(now(), Number(userId));
    },

    // ── Caller preferences ──────────────────────────────────────────────────
    prefsGet(userId, agentSlug) {
      return db.prepare(`SELECT callback_url AS callbackUrl, callback_secret AS callbackSecret, reap_minutes AS reapMinutes, updated_at AS updatedAt
        FROM wanxing_caller_prefs WHERE user_id = ? AND agent_slug = ?`).get(Number(userId), agentSlug) ?? null;
    },
    // Patch-style upsert: only the provided dimensions change (undefined =
    // keep, null = explicit clear). The row is deleted when nothing is left —
    // "no row" and "all-default row" mean the same thing.
    prefsSet(userId, agentSlug, { callbackUrl, callbackSecret, reapMinutes } = {}) {
      const cur = this.prefsGet(userId, agentSlug) ?? { callbackUrl: null, callbackSecret: null, reapMinutes: null };
      const next = {
        callbackUrl: callbackUrl === undefined ? cur.callbackUrl : callbackUrl,
        callbackSecret: callbackSecret === undefined ? cur.callbackSecret : callbackSecret,
        reapMinutes: reapMinutes === undefined ? cur.reapMinutes : reapMinutes,
      };
      if (next.callbackUrl == null && next.callbackSecret == null && next.reapMinutes == null) {
        db.prepare(`DELETE FROM wanxing_caller_prefs WHERE user_id = ? AND agent_slug = ?`).run(Number(userId), agentSlug);
        return null;
      }
      db.prepare(`INSERT INTO wanxing_caller_prefs (user_id, agent_slug, callback_url, callback_secret, reap_minutes, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (user_id, agent_slug) DO UPDATE SET
          callback_url = excluded.callback_url, callback_secret = excluded.callback_secret,
          reap_minutes = excluded.reap_minutes, updated_at = excluded.updated_at`)
        .run(Number(userId), agentSlug, next.callbackUrl ?? null, next.callbackSecret ?? null, next.reapMinutes ?? null, now());
      return next;
    },

    // ── Missions (add-mission-definitions D1/D2/D3) ─────────────────────────
    // The store's own guard is defense in depth: the route validates first
    // (richer errors), but an invalid four-tuple must never land a row even
    // through direct store use.
    missionCreate({ ownerId, ownerEmail, goal, model, windowStart, windowEnd, costCapMinutes, approval }) {
      const ws = Number(windowStart), we = Number(windowEnd), cap = Number(costCapMinutes);
      if (typeof goal !== "string" || !goal.trim() || goal.length > 4000) throw new Error("goal must be a non-empty string of at most 4000 chars");
      if (model != null && (typeof model !== "string" || model.length > 200)) throw new Error("model must be a string of at most 200 chars");
      if (!Number.isInteger(ws) || !Number.isInteger(we) || we <= ws) throw new Error("window must be integer epoch ms with end after start");
      if (!Number.isInteger(cap) || cap < 1 || cap > 1_000_000) throw new Error("costCapMinutes must be an integer in [1, 1000000]");
      if (approval !== "human" && approval !== "auto") throw new Error("approval must be human or auto");
      const id = `msn_${randomBytes(12).toString("hex")}`;
      db.prepare(`INSERT INTO wanxing_missions (id, owner_id, owner_email, goal, model, window_start, window_end, cost_cap_minutes, approval, status, history_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`)
        .run(id, Number(ownerId), String(ownerEmail || ""), goal.trim(), String(model || ""), ws, we,
          cap, approval, "[]", now(), now());
      return this.missionGet(id);
    },
    missionGet(id) {
      const r = db.prepare(`SELECT * FROM wanxing_missions WHERE id = ?`).get(String(id || ""));
      if (!r) return null;
      return {
        id: r.id, ownerId: r.owner_id, ownerEmail: r.owner_email, goal: r.goal, model: r.model,
        windowStart: r.window_start, windowEnd: r.window_end, costCapMinutes: r.cost_cap_minutes,
        approval: r.approval, status: r.status,
        plan: r.plan_json ? JSON.parse(r.plan_json) : null,
        report: r.report_json ? JSON.parse(r.report_json) : null,
        history: JSON.parse(r.history_json || "[]"),
        dispatchToken: r.dispatch_token, dispatchTokenAt: r.dispatch_token_at,
        createdAt: r.created_at, updatedAt: r.updated_at,
      };
    },
    missionList({ ownerId = null } = {}) {
      const rows = ownerId == null
        ? db.prepare(`SELECT id FROM wanxing_missions ORDER BY updated_at DESC LIMIT 500`).all()
        : db.prepare(`SELECT id FROM wanxing_missions WHERE owner_id = ? ORDER BY updated_at DESC LIMIT 200`).all(Number(ownerId));
      return rows.map((r) => {
        const m = this.missionGet(r.id);
        return { ...m, spentMinutes: this.missionSpent(r.id), plan: undefined, report: undefined, history: undefined };
      });
    },
    // Spent minutes derive from the ledger (settled or not) — the same
    // discipline as plans/host-allowance: the row set IS the source.
    missionSpent(id) {
      // Dedupe by the ledger idempotency key: a retried/duplicated round under
      // one key counts once. Keyless rows are distinct turns and each counts.
      const r = db.prepare(`SELECT COALESCE(SUM(m), 0) AS m FROM (
        SELECT MAX(minutes_billed) AS m FROM wanxing_usage WHERE mission_id = ?
        GROUP BY CASE WHEN idem_key <> '' THEN idem_key ELSE id END
      )`).get(String(id || ""));
      return r.m;
    },
    // The same ledger truth for EVERY mission in one read, reported to the
    // board so its cost column matches the cap: settled+pending, one row per
    // turn (same idempotency-key dedupe as missionSpent), all-time. A 24h
    // event window silently under-reports a mission that outlives it.
    missionSpentByMission() {
      const rows = db.prepare(`SELECT mission_id, COALESCE(SUM(m), 0) AS minutes FROM (
        SELECT mission_id, MAX(minutes_billed) AS m FROM wanxing_usage
        WHERE mission_id IS NOT NULL AND mission_id != ''
        GROUP BY mission_id, CASE WHEN idem_key <> '' THEN idem_key ELSE id END
      ) GROUP BY mission_id`).all();
      return Object.fromEntries(rows.map((r) => [r.mission_id, Number(r.minutes) || 0]));
    },
    // Test/audit seam: how many ledger rows carry this mission (spent alone
    // cannot tell "one row" from "N deduped rows").
    usageRowsForMission(id) {
      return db.prepare(`SELECT id FROM wanxing_usage WHERE mission_id = ?`).all(String(id || ""));
    },
    // Watchdog input: live missions whose window has closed, plus rows that
    // sat in `submitted` past the dispatch grace (a crash between the submit
    // transition and the fire-and-forget dispatch strands them). Derived,
    // never a counter — the same discipline as missionSpent.
    missionExpirable(nowMs = now(), submittedStaleMs = 5 * 60_000) {
      return db.prepare(`SELECT id FROM wanxing_missions
        WHERE (status IN ('planning','awaiting_approval','auto_approved','scheduled','executing') AND window_end <= ?)
           OR (status = 'submitted' AND updated_at <= ?)
        ORDER BY window_end`).all(Number(nowMs), Number(nowMs) - Number(submittedStaleMs))
        .map((r) => this.missionGet(r.id));
    },
    // Optimistic-concurrency status write (design D2): the UPDATE only lands
    // on the expected from-status — a racing writer loses as an illegal
    // transition, so there is exactly one state-write point in the system.
    // Artifact columns ride along via COALESCE (NULL = keep) so a transition
    // and its payload land atomically.
    missionTransition(id, fromStatus, toStatus, by, note = "", { planJson = null, reportJson = null, dispatchToken, dispatchTokenAt } = {}) {
      const cur = db.prepare(`SELECT history_json FROM wanxing_missions WHERE id = ?`).get(String(id || ""));
      if (!cur) return null;
      const history = JSON.parse(cur.history_json || "[]");
      history.push({ to: toStatus, by: String(by || ""), at: now(), ...(note ? { note: String(note).slice(0, 300) } : {}) });
      const res = db.prepare(`UPDATE wanxing_missions SET status = ?, history_json = ?, updated_at = ?,
        plan_json = COALESCE(?, plan_json), report_json = COALESCE(?, report_json),
        dispatch_token = COALESCE(?, dispatch_token), dispatch_token_at = COALESCE(?, dispatch_token_at)
        WHERE id = ? AND status = ?`)
        .run(toStatus, JSON.stringify(history), now(), planJson, reportJson,
          dispatchToken ?? null, dispatchTokenAt ?? null, String(id), fromStatus);
      return res.changes === 1 ? this.missionGet(id) : null;
    },
    // Artifact-only updates (step progress inside plan_json, report text)
    // never touch the status machine — the planner owns these fields.
    missionPatchArtifacts(id, { plan, report } = {}) {
      const res = db.prepare(`UPDATE wanxing_missions SET
        ${plan !== undefined ? "plan_json = ?," : ""}${report !== undefined ? "report_json = ?," : ""}
        updated_at = ? WHERE id = ?`)
        .run(...(plan !== undefined ? [JSON.stringify(plan)] : []), ...(report !== undefined ? [JSON.stringify(report)] : []), now(), String(id));
      return res.changes === 1 ? this.missionGet(id) : null;
    },
    // Writeback idempotency (D3): read-first replay, record-after-process —
    // the winner's recorded result is what every replay returns.
    missionWritebackGet(missionId, idemKey) {
      const row = db.prepare(`SELECT kind, result FROM wanxing_mission_writebacks WHERE mission_id = ? AND idem_key = ?`).get(String(missionId), String(idemKey));
      return row ? { kind: row.kind, result: JSON.parse(row.result) } : null;
    },
    missionWritebackRecord(missionId, idemKey, kind, result) {
      db.prepare(`INSERT INTO wanxing_mission_writebacks (mission_id, idem_key, kind, result, created_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT DO NOTHING`).run(String(missionId), String(idemKey), String(kind), JSON.stringify(result), now());
    },

    // ── Facade meta ─────────────────────────────────────────────────────────
    metaGet(key) {
      const r = db.prepare(`SELECT value FROM wanxing_meta WHERE key = ?`).get(String(key));
      return r ? r.value : null;
    },
    metaPut(key, value) {
      db.prepare(`INSERT INTO wanxing_meta (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(String(key), String(value), now());
    },

    // ── Platform-minted key ledger (auto-billing-key) ────────────────────────
    mintedKeyRecord({ keyId, userId }) {
      db.prepare(`INSERT OR IGNORE INTO wanxing_minted_keys (key_id, user_id, created_at) VALUES (?, ?, ?)`)
        .run(Number(keyId), Number(userId), now());
    },
    mintedKeyIds(userId) {
      return db.prepare(`SELECT key_id AS keyId FROM wanxing_minted_keys WHERE user_id = ?`)
        .all(Number(userId)).map((r) => Number(r.keyId));
    },

    // ── Retention sweep (wanxing-storage-longevity 2.1) ──────────────────────
    // The idempotency window only needs to be SHORT-lived (a retry lands
    // within minutes); 7d is generous headroom. Writebacks are recorded once
    // (INSERT OR IGNORE + a replay short-circuit) — every row is terminal at
    // birth, so age alone decides. usage is NEVER touched here: it is the
    // billing source of truth.
    retentionSweep({ requestsTtlMs, writebacksTtlMs }) {
      const nowMs = now();
      const requests = db.prepare(`DELETE FROM wanxing_requests WHERE created_at < ?`).run(nowMs - requestsTtlMs).changes;
      const writebacks = db.prepare(`DELETE FROM wanxing_mission_writebacks WHERE created_at < ?`).run(nowMs - writebacksTtlMs).changes;
      return { requests, writebacks };
    },

    // ── Deployer resource charges (add-residency-resource-billing) ───────────
    resourceChargeGet(deployerId, day) {
      const r = db.prepare(`SELECT * FROM wanxing_resource_charges WHERE deployer_id = ? AND day = ?`).get(Number(deployerId), String(day));
      if (!r) return null;
      return { deployerId: r.deployer_id, day: r.day, usage: JSON.parse(r.usage_json || "{}"), amountUsd: r.amount_usd, status: r.status, createdAt: r.created_at, settledAt: r.settled_at };
    },
    resourceChargeInsertOrIgnore({ deployerId, day, usage, amountUsd, createdAt }) {
      const res = db.prepare(`INSERT INTO wanxing_resource_charges (deployer_id, day, usage_json, amount_usd, status, created_at)
        VALUES (?, ?, ?, ?, 'pending', ?) ON CONFLICT(deployer_id, day) DO NOTHING`)
        .run(Number(deployerId), String(day), JSON.stringify(usage ?? {}), Number(amountUsd), Number(createdAt ?? now()));
      return res.changes === 1;
    },
    resourceChargeMarkSettled(deployerId, day) {
      db.prepare(`UPDATE wanxing_resource_charges SET status = 'settled', settled_at = ? WHERE deployer_id = ? AND day = ? AND status = 'pending'`).run(now(), Number(deployerId), String(day));
    },
    resourceChargePending(limit = 200) {
      return db.prepare(`SELECT deployer_id, day FROM wanxing_resource_charges WHERE status = 'pending' ORDER BY created_at LIMIT ?`).all(Math.max(1, Number(limit) || 200))
        .map((r) => this.resourceChargeGet(r.deployer_id, r.day));
    },

    // ── Deployer earnings (add-deployer-revenue-share D2) ────────────────────
    // Insert-or-ignore keyed by usage_id: a second creditShare pass for the
    // same turn (inline vs sweep race, crash-window backfill) is a no-op, and
    // the caller distinguishes "already there" via earningsGet.
    earningsInsertOrIgnore(row) {
      const res = db.prepare(`INSERT INTO wanxing_deployer_earnings (usage_id, deployer_user_id, deployer_email, agent_slug, revenue_usd, amount_usd, commission, service_revenue_usd, token_cost_usd, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
        ON CONFLICT(usage_id) DO NOTHING`)
        .run(row.usageId, Number(row.deployerUserId), String(row.deployerEmail || ""), String(row.agentSlug),
          row.revenueUsd, row.amountUsd, row.commission, row.serviceRevenueUsd ?? null, row.tokenCostUsd ?? null, now());
      return res.changes === 1;
    },
    earningsGet(usageId) {
      const r = db.prepare(`SELECT * FROM wanxing_deployer_earnings WHERE usage_id = ?`).get(String(usageId));
      if (!r) return null;
      return { usageId: r.usage_id, deployerUserId: r.deployer_user_id, deployerEmail: r.deployer_email, agentSlug: r.agent_slug,
        revenueUsd: r.revenue_usd, amountUsd: r.amount_usd, commission: r.commission,
        serviceRevenueUsd: r.service_revenue_usd, tokenCostUsd: r.token_cost_usd, status: r.status, createdAt: r.created_at, settledAt: r.settled_at };
    },
    earningsMarkSettled(usageId) {
      db.prepare(`UPDATE wanxing_deployer_earnings SET status = 'settled', settled_at = ? WHERE usage_id = ? AND status = 'pending'`).run(now(), String(usageId));
    },
    earningsPending() {
      return db.prepare(`SELECT usage_id FROM wanxing_deployer_earnings WHERE status = 'pending' ORDER BY created_at LIMIT 200`).all()
        .map((r) => this.earningsGet(r.usage_id));
    },
    earningsForDeployer(deployerUserId, limit = 50) {
      return db.prepare(`SELECT usage_id FROM wanxing_deployer_earnings WHERE deployer_user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(Number(deployerUserId), Math.max(1, Math.min(Number(limit) || 50, 200)))
        .map((r) => this.earningsGet(r.usage_id));
    },
    earningsTotals(deployerUserId) {
      const r = db.prepare(`SELECT
        COALESCE(SUM(CASE WHEN status = 'settled' THEN amount_usd ELSE 0 END), 0) AS settledUsd,
        COALESCE(SUM(CASE WHEN status = 'pending' THEN amount_usd ELSE 0 END), 0) AS pendingUsd,
        COUNT(*) AS turns
        FROM wanxing_deployer_earnings WHERE deployer_user_id = ?`).get(Number(deployerUserId));
      return r;
    },
    // Reconciliation input (D3): usage rows settled after the epoch through
    // the external deduction path with billable minutes that have no share
    // twin — the crash window between usageMarkSettled and the earnings
    // insert, closed by the sweep. share_epoch's absence (pre-change
    // database) yields no rows, which is exactly "no retroactivity".
    usageSettledSinceWithoutShare(epochMs, limit = 100) {
      const rows = db.prepare(`SELECT u.id FROM wanxing_usage u
        LEFT JOIN wanxing_deployer_earnings e ON e.usage_id = u.id
        WHERE u.settlement_status = 'settled' AND u.settled_at >= ? AND u.channel = 'api' AND u.settler IS NULL
          AND u.minutes_billed > 0 AND e.usage_id IS NULL
        ORDER BY u.settled_at LIMIT ?`).all(Number(epochMs), Math.max(1, Math.min(Number(limit) || 100, 500)));
      return rows.map((r) => this.usageGet(r.id));
    },

    // ── Collections (add-deploy-collections) ────────────────────────────────
    collectionsForOwner(ownerEmail) {
      return db.prepare(`SELECT id FROM wanxing_collections WHERE owner_email = ? ORDER BY updated_at DESC`).all(String(ownerEmail))
        .map((r) => this.collectionGet(r.id));
    },
    // 公开套装发现面（public-collection-discovery D1/D2）：只回摘要、只列
    // public、不带 owner。条目内容留给分享面解析，列表不付 join 成本。
    collectionListPublic() {
      // No row limit: a silent cap made public collections past the first 50
      // invisible with no pagination seam to reach them.
      return db.prepare(`SELECT id, name, description, entries, updated_at FROM wanxing_collections
        WHERE visibility = 'public' ORDER BY updated_at DESC`).all()
        .map((r) => {
          let entries = [];
          try { entries = JSON.parse(r.entries) ?? []; } catch { /* corrupt list reads 0 */ }
          return { id: r.id, name: r.name, description: r.description, entryCount: Array.isArray(entries) ? entries.length : 0, updatedAt: r.updated_at };
        });
    },
    collectionGet(id) {
      const r = db.prepare(`SELECT * FROM wanxing_collections WHERE id = ?`).get(String(id));
      if (!r) return null;
      let entries = [];
      try {
        entries = JSON.parse(r.entries) ?? [];
      } catch { /* a corrupt list reads empty — writes always re-serialize */ }
      return { id: r.id, ownerEmail: r.owner_email, name: r.name, description: r.description,
        visibility: r.visibility === "public" ? "public" : "private", entries,
        createdAt: r.created_at, updatedAt: r.updated_at };
    },
    collectionInsert({ ownerEmail, name, description = "", visibility = "private" }) {
      const id = `col_${randomBytes(9).toString("hex")}`;
      db.prepare(`INSERT INTO wanxing_collections (id, owner_email, name, description, visibility, entries, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, '[]', ?, ?)`)
        .run(id, String(ownerEmail), String(name), String(description ?? ""), visibility === "public" ? "public" : "private", now(), now());
      return this.collectionGet(id);
    },
    collectionUpdate(id, { name, description, visibility, entries }) {
      const existing = db.prepare(`SELECT id FROM wanxing_collections WHERE id = ?`).get(String(id));
      if (!existing) return null;
      db.prepare(`UPDATE wanxing_collections SET
          name = COALESCE(?, name),
          description = COALESCE(?, description),
          visibility = COALESCE(?, visibility),
          entries = COALESCE(?, entries),
          updated_at = ?
        WHERE id = ?`)
        .run(
          name !== undefined ? String(name) : null,
          description !== undefined ? String(description ?? "") : null,
          visibility !== undefined ? (visibility === "public" ? "public" : "private") : null,
          entries !== undefined ? JSON.stringify(entries) : null,
          now(),
          String(id),
        );
      return this.collectionGet(id);
    },
    collectionDelete(id) {
      const res = db.prepare(`DELETE FROM wanxing_collections WHERE id = ?`).run(String(id));
      return res.changes === 1;
    },
  };
}
