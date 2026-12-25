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

-- Runtime plane (AI 运行面 v1): workload declarations, lifecycle audit,
-- tenant quotas, leases (with expiry/reclaim) and per-invocation records.
-- No business payload of a workload is stored here.
CREATE TABLE IF NOT EXISTS observer.runtime_workloads (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  owner TEXT NOT NULL,
  tenant TEXT NOT NULL,
  entry_url TEXT NOT NULL,
  requirements_json TEXT NOT NULL,
  sla_target DOUBLE PRECISION,
  unit_price_usd DOUBLE PRECISION,
  status TEXT NOT NULL DEFAULT 'online',
  health_status TEXT NOT NULL DEFAULT 'no_data',
  health_reason TEXT,
  health_probed_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  status_changed_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS observer.runtime_workload_events (
  id TEXT PRIMARY KEY,
  workload_id TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT '',
  reason TEXT,
  at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runtime_workload_events_wl ON observer.runtime_workload_events(workload_id, at);

CREATE TABLE IF NOT EXISTS observer.runtime_tenant_quotas (
  tenant TEXT PRIMARY KEY,
  max_concurrent_leases BIGINT NOT NULL,
  max_calls_per_minute BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS observer.runtime_leases (
  lease_id TEXT PRIMARY KEY,
  workload_id TEXT NOT NULL,
  tenant TEXT NOT NULL,
  holder TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at BIGINT NOT NULL,
  heartbeat_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  released_at BIGINT,
  reclaimed_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_runtime_leases_tenant_status ON observer.runtime_leases(tenant, status);
CREATE INDEX IF NOT EXISTS idx_runtime_leases_wl_status ON observer.runtime_leases(workload_id, status);
CREATE INDEX IF NOT EXISTS idx_runtime_leases_expires ON observer.runtime_leases(status, expires_at);

CREATE TABLE IF NOT EXISTS observer.runtime_invocations (
  id TEXT PRIMARY KEY,
  workload_id TEXT NOT NULL,
  tenant TEXT NOT NULL,
  lease_id TEXT,
  caller TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  http_status BIGINT,
  outcome TEXT NOT NULL DEFAULT 'pending',
  error_code TEXT,
  started_at BIGINT NOT NULL,
  ended_at BIGINT,
  duration_ms BIGINT
);
CREATE INDEX IF NOT EXISTS idx_runtime_invocations_wl_started ON observer.runtime_invocations(workload_id, started_at);
CREATE INDEX IF NOT EXISTS idx_runtime_invocations_tenant_started ON observer.runtime_invocations(tenant, started_at);
-- v3 call trace: caller identity is also recorded for rejected entry calls (no lease).
ALTER TABLE observer.runtime_invocations ADD COLUMN IF NOT EXISTS caller TEXT NOT NULL DEFAULT '';
