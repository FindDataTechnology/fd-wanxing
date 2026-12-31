-- ── fleet-observer event store (PG, schema observer) ─────────────────────────
-- Idempotent: CREATE TABLE / CREATE INDEX IF NOT EXISTS. Mirrors the SQLite
-- DDL in services/fleet-observer/store.js. Timestamps are epoch-ms BIGINT.

CREATE SCHEMA IF NOT EXISTS observer;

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
  thresholds_json TEXT NOT NULL DEFAULT '{}',
  registered_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
-- v12 managed infra: optional alert thresholds (SLA min availability / cost cap).
ALTER TABLE observer.managed_infra_objects ADD COLUMN IF NOT EXISTS thresholds_json TEXT NOT NULL DEFAULT '{}';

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
  active_version TEXT NOT NULL DEFAULT 'v1',
  listing_status TEXT NOT NULL DEFAULT 'unlisted',
  listing_description TEXT,
  listing_category TEXT,
  listing_calling_method TEXT,
  listing_playground_enabled INTEGER NOT NULL DEFAULT 1,
  listing_playground_path TEXT NOT NULL DEFAULT '/',
  listing_playground_method TEXT NOT NULL DEFAULT 'GET',
  listing_submitted_at BIGINT,
  listing_reviewed_at BIGINT,
  listing_reviewed_by TEXT NOT NULL DEFAULT '',
  listing_rejection_reason TEXT,
  retire_reason TEXT,
  retire_migration TEXT,
  retired_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  status_changed_at BIGINT NOT NULL
);
-- v4 runtime plane: active version selector for workloads created before v4.
ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS active_version TEXT NOT NULL DEFAULT 'v1';
-- v6 runtime plane: listing review gate (目录上架审核) + structured retirement
-- notice (下架 + 迁移建议). Idempotent for pre-v6 databases.
ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS listing_status TEXT NOT NULL DEFAULT 'unlisted';
ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS listing_description TEXT;
ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS listing_category TEXT;
ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS listing_calling_method TEXT;
ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS listing_playground_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS listing_playground_path TEXT NOT NULL DEFAULT '/';
ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS listing_playground_method TEXT NOT NULL DEFAULT 'GET';
ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS listing_submitted_at BIGINT;
ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS listing_reviewed_at BIGINT;
ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS listing_reviewed_by TEXT NOT NULL DEFAULT '';
ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS listing_rejection_reason TEXT;
ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS retire_reason TEXT;
-- Runtime plane v14: optional per-workload capacity ceilings (NULL = no
-- workload-level limit; tenant quotas and budgets still apply).
ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS max_concurrent_leases BIGINT;
ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS max_calls_per_minute BIGINT;

ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS retire_migration TEXT;
ALTER TABLE observer.runtime_workloads ADD COLUMN IF NOT EXISTS retired_at BIGINT;

-- v4 runtime plane: immutable published versions. The workload row always
-- mirrors the active version's entry_url/requirements (legacy behavior stays
-- intact); pinned callers resolve their version row directly.
CREATE TABLE IF NOT EXISTS observer.runtime_workload_versions (
  workload_id TEXT NOT NULL,
  version TEXT NOT NULL,
  entry_url TEXT NOT NULL,
  requirements_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at BIGINT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  retired_at BIGINT,
  PRIMARY KEY (workload_id, version)
);
CREATE INDEX IF NOT EXISTS idx_runtime_workload_versions_wl ON observer.runtime_workload_versions(workload_id);

-- v12 runtime plane: canary rollout epochs (active row routes weighted traffic
-- to candidate while stable stays active_version; ended rows are history).
CREATE TABLE IF NOT EXISTS observer.runtime_workload_rollouts (
  id TEXT PRIMARY KEY,
  workload_id TEXT NOT NULL,
  stable_version TEXT NOT NULL,
  candidate_version TEXT NOT NULL,
  weight_percent BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  reason TEXT NOT NULL DEFAULT '',
  started_at BIGINT NOT NULL,
  started_by TEXT NOT NULL DEFAULT '',
  ended_at BIGINT,
  ended_by TEXT,
  end_reason TEXT,
  auto_aborted BIGINT NOT NULL DEFAULT 0,
  auto_promoted BIGINT NOT NULL DEFAULT 0,
  auto_promote_after_secs BIGINT,
  auto_promote_min_calls BIGINT NOT NULL DEFAULT 1,
  candidate_health_status TEXT NOT NULL DEFAULT 'no_data',
  candidate_health_reason TEXT,
  candidate_health_probed_at BIGINT
);
-- v13 rollout auto-promote policy: optional auto_promote_after_secs/min_calls + outcome flag.
ALTER TABLE observer.runtime_workload_rollouts ADD COLUMN IF NOT EXISTS auto_promoted BIGINT NOT NULL DEFAULT 0;
ALTER TABLE observer.runtime_workload_rollouts ADD COLUMN IF NOT EXISTS auto_promote_after_secs BIGINT;
ALTER TABLE observer.runtime_workload_rollouts ADD COLUMN IF NOT EXISTS auto_promote_min_calls BIGINT NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_runtime_workload_rollouts_wl ON observer.runtime_workload_rollouts(workload_id, started_at);
CREATE INDEX IF NOT EXISTS idx_runtime_workload_rollouts_status ON observer.runtime_workload_rollouts(workload_id, status);

-- v4 runtime plane: caller credentials ("凭据即门面"). Keys are scoped to one
-- workload; only a SHA-256 hash is stored, the raw key is shown once at issue.
CREATE TABLE IF NOT EXISTS observer.runtime_workload_keys (
  key_id TEXT PRIMARY KEY,
  workload_id TEXT NOT NULL,
  label TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  tenant TEXT NOT NULL,
  pinned_version TEXT,
  created_at BIGINT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  revoked_at BIGINT,
  permissions_json TEXT NOT NULL DEFAULT '{}',
  expires_at BIGINT,
  rate_limit_per_minute BIGINT
);
-- v8 caller credential scope: allowed methods + path prefixes, stored as JSON.
ALTER TABLE observer.runtime_workload_keys ADD COLUMN IF NOT EXISTS permissions_json TEXT NOT NULL DEFAULT '{}';
-- v13 caller key expiry + per-key accepted-call rate limit (trailing 60s).
ALTER TABLE observer.runtime_workload_keys ADD COLUMN IF NOT EXISTS expires_at BIGINT;
ALTER TABLE observer.runtime_workload_keys ADD COLUMN IF NOT EXISTS rate_limit_per_minute BIGINT;
-- v14 caller credential rotation lineage (new key points at the key it replaced).
ALTER TABLE observer.runtime_workload_keys ADD COLUMN IF NOT EXISTS rotated_from TEXT;
CREATE INDEX IF NOT EXISTS idx_runtime_workload_keys_wl ON observer.runtime_workload_keys(workload_id);
CREATE INDEX IF NOT EXISTS idx_runtime_workload_keys_hash ON observer.runtime_workload_keys(key_hash);

CREATE TABLE IF NOT EXISTS observer.runtime_workload_events (
  id TEXT PRIMARY KEY,
  workload_id TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT '',
  reason TEXT,
  at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runtime_workload_events_wl ON observer.runtime_workload_events(workload_id, at);
CREATE INDEX IF NOT EXISTS idx_runtime_workload_events_at ON observer.runtime_workload_events(at);

CREATE TABLE IF NOT EXISTS observer.runtime_tenant_quotas (
  tenant TEXT PRIMARY KEY,
  max_concurrent_leases BIGINT NOT NULL,
  max_calls_per_minute BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);

-- v10 runtime plane: append-only tenant-level config audit (quota set/reset,
-- tenant budget set/clear). Workload lifecycle events stay in runtime_workload_events.
CREATE TABLE IF NOT EXISTS observer.runtime_tenant_events (
  id TEXT PRIMARY KEY,
  tenant TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT '',
  reason TEXT,
  at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runtime_tenant_events_tenant ON observer.runtime_tenant_events(tenant, at);
CREATE INDEX IF NOT EXISTS idx_runtime_tenant_events_at ON observer.runtime_tenant_events(at);

-- v7 runtime plane: per-workload admission allowlist + spend budget guard.
CREATE TABLE IF NOT EXISTS observer.runtime_admission_policies (
  workload_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'open',
  allowed_tenants_json TEXT NOT NULL DEFAULT '[]',
  updated_at BIGINT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS observer.runtime_workload_budgets (
  workload_id TEXT PRIMARY KEY,
  limit_usd DOUBLE PRECISION NOT NULL,
  period TEXT NOT NULL,
  alert_percent DOUBLE PRECISION NOT NULL DEFAULT 80,
  updated_at BIGINT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);
-- v8 budget alerts: configured warning threshold (percent of limit).
ALTER TABLE observer.runtime_workload_budgets ADD COLUMN IF NOT EXISTS alert_percent DOUBLE PRECISION NOT NULL DEFAULT 80;

-- v8 runtime plane: tenant-level spend budget across every workload of the tenant.
CREATE TABLE IF NOT EXISTS observer.runtime_tenant_budgets (
  tenant TEXT PRIMARY KEY,
  limit_usd DOUBLE PRECISION NOT NULL,
  period TEXT NOT NULL,
  alert_percent DOUBLE PRECISION NOT NULL DEFAULT 80,
  updated_at BIGINT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);

-- v9 runtime plane: outbound alert webhooks (budget / managed-infra) and the
-- delivery log of signed attempts.
CREATE TABLE IF NOT EXISTS observer.runtime_alert_webhooks (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  events_json TEXT NOT NULL,
  cooldown_secs BIGINT NOT NULL DEFAULT 300,
  enabled BIGINT NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  last_attempt_at BIGINT,
  last_status TEXT,
  last_error TEXT
);

-- v14 alert webhook secret rotation timestamp (last rotation, epoch ms).
ALTER TABLE observer.runtime_alert_webhooks ADD COLUMN IF NOT EXISTS secret_rotated_at BIGINT;
-- v15 per-webhook retry policy (defaults match the v12 4 attempts / 60s base).
ALTER TABLE observer.runtime_alert_webhooks ADD COLUMN IF NOT EXISTS max_attempts BIGINT NOT NULL DEFAULT 4;
ALTER TABLE observer.runtime_alert_webhooks ADD COLUMN IF NOT EXISTS retry_base_secs BIGINT NOT NULL DEFAULT 60;
-- v16 optional workload scope filter (JSON array of workload ids; empty/null = all workloads).
ALTER TABLE observer.runtime_alert_webhooks ADD COLUMN IF NOT EXISTS workload_ids_json TEXT;

CREATE TABLE IF NOT EXISTS observer.runtime_alert_deliveries (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL,
  event TEXT NOT NULL,
  alert_key TEXT NOT NULL,
  level TEXT NOT NULL,
  status TEXT NOT NULL,
  http_status BIGINT,
  error TEXT,
  attempted_at BIGINT NOT NULL,
  duration_ms BIGINT,
  payload_json TEXT NOT NULL,
  job_id TEXT,
  attempt_number BIGINT NOT NULL DEFAULT 1,
  max_attempts BIGINT NOT NULL DEFAULT 4,
  retry_state TEXT NOT NULL DEFAULT 'done',
  next_attempt_at BIGINT,
  dead_lettered_at BIGINT,
  replay_of TEXT
);
-- v12 alert delivery retry/dead-letter/replay columns (idempotent for pre-v12).
ALTER TABLE observer.runtime_alert_deliveries ADD COLUMN IF NOT EXISTS job_id TEXT;
ALTER TABLE observer.runtime_alert_deliveries ADD COLUMN IF NOT EXISTS attempt_number BIGINT NOT NULL DEFAULT 1;
ALTER TABLE observer.runtime_alert_deliveries ADD COLUMN IF NOT EXISTS max_attempts BIGINT NOT NULL DEFAULT 4;
ALTER TABLE observer.runtime_alert_deliveries ADD COLUMN IF NOT EXISTS retry_state TEXT NOT NULL DEFAULT 'done';
ALTER TABLE observer.runtime_alert_deliveries ADD COLUMN IF NOT EXISTS next_attempt_at BIGINT;
ALTER TABLE observer.runtime_alert_deliveries ADD COLUMN IF NOT EXISTS dead_lettered_at BIGINT;
ALTER TABLE observer.runtime_alert_deliveries ADD COLUMN IF NOT EXISTS replay_of TEXT;
CREATE INDEX IF NOT EXISTS idx_runtime_alert_deliveries_webhook ON observer.runtime_alert_deliveries(webhook_id, attempted_at);
CREATE INDEX IF NOT EXISTS idx_runtime_alert_deliveries_key ON observer.runtime_alert_deliveries(webhook_id, alert_key, attempted_at);
CREATE INDEX IF NOT EXISTS idx_runtime_alert_deliveries_retry ON observer.runtime_alert_deliveries(retry_state, next_attempt_at);

-- v11 runtime plane: alert silences (maintenance windows). Matching alerts are
-- skipped at dispatch time while active; expired/cancelled rows are kept.
CREATE TABLE IF NOT EXISTS observer.runtime_alert_silences (
  id TEXT PRIMARY KEY,
  event TEXT,
  target TEXT,
  reason TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  expires_at BIGINT NOT NULL,
  cancelled_at BIGINT,
  cancelled_by TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_runtime_alert_silences_expires ON observer.runtime_alert_silences(expires_at);

-- v15 runtime plane: per-workload planned maintenance windows. Rows are kept
-- after end/cancel for auditability; state is derived from now vs starts_at/ends_at.
CREATE TABLE IF NOT EXISTS observer.runtime_workload_maintenances (
  id TEXT PRIMARY KEY,
  workload_id TEXT NOT NULL,
  starts_at BIGINT NOT NULL,
  ends_at BIGINT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  cancelled_at BIGINT,
  cancelled_by TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_runtime_workload_maintenances_wl ON observer.runtime_workload_maintenances(workload_id, starts_at, ends_at);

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
CREATE INDEX IF NOT EXISTS idx_runtime_leases_wl_created ON observer.runtime_leases(workload_id, created_at);

CREATE TABLE IF NOT EXISTS observer.runtime_invocations (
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
  http_status BIGINT,
  outcome TEXT NOT NULL DEFAULT 'pending',
  error_code TEXT,
  started_at BIGINT NOT NULL,
  ended_at BIGINT,
  duration_ms BIGINT
);
CREATE INDEX IF NOT EXISTS idx_runtime_invocations_wl_started ON observer.runtime_invocations(workload_id, started_at);
CREATE INDEX IF NOT EXISTS idx_runtime_invocations_tenant_started ON observer.runtime_invocations(tenant, started_at);
-- v13 per-key rate limit window lookup.
CREATE INDEX IF NOT EXISTS idx_runtime_invocations_key_started ON observer.runtime_invocations(key_id, started_at);
-- v3 call trace: caller identity is also recorded for rejected entry calls (no lease).
ALTER TABLE observer.runtime_invocations ADD COLUMN IF NOT EXISTS caller TEXT NOT NULL DEFAULT '';
-- v4 call trace: credential kind, key id and resolved workload version.
ALTER TABLE observer.runtime_invocations ADD COLUMN IF NOT EXISTS caller_kind TEXT NOT NULL DEFAULT '';
ALTER TABLE observer.runtime_invocations ADD COLUMN IF NOT EXISTS key_id TEXT;
ALTER TABLE observer.runtime_invocations ADD COLUMN IF NOT EXISTS version TEXT NOT NULL DEFAULT '';
-- v5 billing dispute: a disputed invocation is never deleted; settlements that
-- included it surface the disputed item and freeze its amount from payable.
ALTER TABLE observer.runtime_invocations ADD COLUMN IF NOT EXISTS dispute_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE observer.runtime_invocations ADD COLUMN IF NOT EXISTS dispute_reason TEXT;
ALTER TABLE observer.runtime_invocations ADD COLUMN IF NOT EXISTS disputed_at BIGINT;
ALTER TABLE observer.runtime_invocations ADD COLUMN IF NOT EXISTS disputed_by TEXT NOT NULL DEFAULT '';

-- v5 settlement records: a statement snapshots its billable invocations and
-- their call-priced cost; line items stay immutable and sum to amount_usd.
CREATE TABLE IF NOT EXISTS observer.runtime_settlements (
  id TEXT PRIMARY KEY,
  workload_id TEXT NOT NULL,
  tenant TEXT NOT NULL,
  period_start BIGINT NOT NULL,
  period_end BIGINT NOT NULL,
  calls_count BIGINT NOT NULL,
  amount_usd DOUBLE PRECISION NOT NULL,
  created_at BIGINT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_runtime_settlements_wl_created ON observer.runtime_settlements(workload_id, created_at);

CREATE TABLE IF NOT EXISTS observer.runtime_settlement_items (
  settlement_id TEXT NOT NULL,
  invocation_id TEXT NOT NULL,
  workload_id TEXT NOT NULL,
  cost_usd DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (settlement_id, invocation_id)
);
CREATE INDEX IF NOT EXISTS idx_runtime_settlement_items_settlement ON observer.runtime_settlement_items(settlement_id);
CREATE INDEX IF NOT EXISTS idx_runtime_settlement_items_invocation ON observer.runtime_settlement_items(invocation_id);

-- ── sandbox execution plane (wanxing-sandbox-execution-plane) ──────────────
-- 一会话一 pod：模板 / 租约 / 会话事件 / egress 审计。observer 启动时也会用
-- 同一份 DDL 幂等落地；这里是 PG 侧的权威结构。
CREATE TABLE IF NOT EXISTS observer.sandbox_templates (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  harness TEXT NOT NULL DEFAULT 'doubao-acp',
  image TEXT NOT NULL,
  command_json TEXT NOT NULL DEFAULT '[]',
  port INTEGER NOT NULL DEFAULT 8891,
  cpu_milli INTEGER NOT NULL DEFAULT 500,
  mem_mib INTEGER NOT NULL DEFAULT 1024,
  runtime_class TEXT NOT NULL DEFAULT 'gvisor',
  egress_profile TEXT NOT NULL DEFAULT 'default-deny',
  warm_size INTEGER NOT NULL DEFAULT 0,
  workspace_gi INTEGER NOT NULL DEFAULT 2,
  env_json TEXT NOT NULL DEFAULT '{}',
  secret_refs_json TEXT NOT NULL DEFAULT '[]',
  idle_ttl_ms INTEGER,
  max_ttl_ms INTEGER,
  health_path TEXT,
  chown_home INTEGER NOT NULL DEFAULT 1,
  sidecar_image TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS observer.sandbox_leases (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL,
  tenant TEXT NOT NULL,
  holder TEXT NOT NULL DEFAULT '',
  session_id TEXT,
  state TEXT NOT NULL,
  warm INTEGER NOT NULL DEFAULT 0,
  pod_name TEXT,
  pod_ip TEXT,
  node TEXT,
  pvc_name TEXT,
  reason TEXT,
  created_at BIGINT NOT NULL,
  claimed_at BIGINT,
  ready_at BIGINT,
  last_active_at BIGINT,
  expires_at BIGINT,
  suspended_at BIGINT,
  released_at BIGINT,
  wake_count INTEGER NOT NULL DEFAULT 0,
  state_since BIGINT
);

CREATE TABLE IF NOT EXISTS observer.sandbox_events (
  id TEXT PRIMARY KEY,
  lease_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ts BIGINT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS observer.sandbox_egress_audit (
  id TEXT PRIMARY KEY,
  lease_id TEXT NOT NULL DEFAULT '',
  ts BIGINT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER,
  method TEXT,
  decision TEXT NOT NULL,
  reason TEXT,
  bytes_out INTEGER NOT NULL DEFAULT 0
);

-- 列级迁移：CREATE TABLE IF NOT EXISTS 不会给已存在的表补列（2026-12-31 线上）
ALTER TABLE observer.sandbox_templates ADD COLUMN IF NOT EXISTS sidecar_image TEXT;
ALTER TABLE observer.sandbox_leases ADD COLUMN IF NOT EXISTS state_since BIGINT;
