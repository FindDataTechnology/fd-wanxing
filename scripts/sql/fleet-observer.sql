-- ── fleet-observer event store (PG, schema observer) ─────────────────────────
-- Idempotent: CREATE TABLE / CREATE INDEX IF NOT EXISTS. Mirrors the SQLite
-- DDL in services/fleet-observer/store.js. Timestamps are epoch-ms BIGINT.

CREATE TABLE IF NOT EXISTS observer.events (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  agent TEXT NOT NULL,
  runner TEXT,
  kind TEXT NOT NULL,
  ts BIGINT NOT NULL,
  ingested_at BIGINT NOT NULL,
  trace_id TEXT,
  payload TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_events_agent_ts ON observer.events (agent, ts);
CREATE INDEX IF NOT EXISTS idx_events_kind_ts ON observer.events (kind, ts);
CREATE INDEX IF NOT EXISTS idx_events_ts ON observer.events (ts);

CREATE TABLE IF NOT EXISTS observer.rollup_agent_hour (
  hour TEXT NOT NULL,
  agent TEXT NOT NULL,
  turns BIGINT NOT NULL DEFAULT 0,
  errors BIGINT NOT NULL DEFAULT 0,
  minutes_billed DOUBLE PRECISION NOT NULL DEFAULT 0,
  usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  wake_p50_ms BIGINT,
  wake_p95_ms BIGINT,
  budget_kills BIGINT NOT NULL DEFAULT 0,
  paused_minutes DOUBLE PRECISION NOT NULL DEFAULT 0,
  avg_turn_ms BIGINT,
  cold_wakes BIGINT,
  warm_wakes BIGINT,
  error_kinds_json TEXT,
  pending_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  pending_minutes DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, agent)
);

CREATE TABLE IF NOT EXISTS observer.rollup_harness_hour (
  hour TEXT NOT NULL,
  harness TEXT NOT NULL,
  turns BIGINT NOT NULL DEFAULT 0,
  errors BIGINT NOT NULL DEFAULT 0,
  p50_ms BIGINT,
  p95_ms BIGINT,
  cold_wakes BIGINT,
  warm_wakes BIGINT,
  PRIMARY KEY (hour, harness)
);

CREATE TABLE IF NOT EXISTS observer.kv_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS observer.residency_hourly (
  hour BIGINT NOT NULL,
  agent TEXT NOT NULL,
  mem_mb_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
  cpu_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
  samples BIGINT NOT NULL DEFAULT 0,
  shared_samples BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, agent)
);

CREATE TABLE IF NOT EXISTS observer.storage_daily (
  day TEXT NOT NULL,
  agent TEXT NOT NULL,
  bytes BIGINT NOT NULL,
  deployer TEXT,
  PRIMARY KEY (day, agent)
);

-- Managed infra plane (契约纳管 v0): declarations outlive the 14-day raw-event
-- window; readings hold the last probe snapshot only (never the object's data).
CREATE TABLE IF NOT EXISTS observer.managed_infra_objects (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  display_name TEXT NOT NULL,
  owner TEXT NOT NULL,
  endpoints_json TEXT NOT NULL,
  registered_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS observer.managed_infra_readings (
  id TEXT PRIMARY KEY,
  probed_at BIGINT NOT NULL,
  status TEXT NOT NULL,
  status_reason TEXT,
  readings_json TEXT NOT NULL
);
