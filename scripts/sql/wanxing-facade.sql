-- ── wanxing-facade persistence (PG, schema facade) ──────────────────────────
-- Idempotent: CREATE TABLE / CREATE INDEX IF NOT EXISTS. Mirrors the SQLite
-- DDL in services/wanxing-facade/store.js; column types map SQLite INTEGER →
-- BIGINT, REAL → DOUBLE PRECISION, TEXT → TEXT, 0/1 flags → SMALLINT.
-- Timestamps are epoch-ms BIGINT (same contract as SQLite).

CREATE SCHEMA IF NOT EXISTS facade;

CREATE TABLE IF NOT EXISTS facade.wanxing_mailbox (
  id TEXT PRIMARY KEY,
  runner_id TEXT NOT NULL,
  agent_path TEXT NOT NULL,
  text TEXT NOT NULL,
  caller_email TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  ok SMALLINT,
  result_text TEXT,
  created_at BIGINT NOT NULL,
  delivered_at BIGINT,
  done_at BIGINT
);
CREATE INDEX IF NOT EXISTS wanxing_mailbox_runner_status ON facade.wanxing_mailbox (runner_id, status);

CREATE TABLE IF NOT EXISTS facade.wanxing_devices (
  runner_id TEXT PRIMARY KEY,
  owner_email TEXT NOT NULL,
  name TEXT,
  token_hash TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS facade.wanxing_agent_callers (
  agent_slug TEXT NOT NULL,
  sub2api_user_id BIGINT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  added_at BIGINT NOT NULL,
  PRIMARY KEY (agent_slug, sub2api_user_id)
);

CREATE TABLE IF NOT EXISTS facade.wanxing_requests (
  caller_id BIGINT NOT NULL,
  agent_slug TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  state TEXT NOT NULL,
  response TEXT,
  created_at BIGINT NOT NULL,
  request_hash TEXT,
  task_id TEXT,
  closed_at BIGINT,
  context_id TEXT,
  PRIMARY KEY (caller_id, agent_slug, idem_key)
);
CREATE INDEX IF NOT EXISTS idx_wanxing_requests_task ON facade.wanxing_requests (task_id);

CREATE TABLE IF NOT EXISTS facade.wanxing_usage (
  id TEXT PRIMARY KEY,
  caller_id BIGINT NOT NULL,
  caller_email TEXT NOT NULL DEFAULT '',
  agent_slug TEXT NOT NULL,
  idem_key TEXT NOT NULL DEFAULT '',
  started_at BIGINT NOT NULL,
  ended_at BIGINT NOT NULL,
  duration_ms BIGINT NOT NULL,
  outcome TEXT NOT NULL,
  minutes_billed BIGINT NOT NULL,
  rate_usd DOUBLE PRECISION NOT NULL,
  settlement_status TEXT NOT NULL,
  settled_at BIGINT,
  channel TEXT NOT NULL DEFAULT 'api',
  settler TEXT,
  harness TEXT,
  visitor_sub TEXT,
  visitor_tier TEXT NOT NULL DEFAULT 'tenant',
  plan_ref TEXT,
  mission_id TEXT,
  cluster_turn_id TEXT,
  context_id TEXT,
  tokens_in BIGINT,
  tokens_out BIGINT,
  cache_read_tokens BIGINT,
  cache_write_tokens BIGINT,
  cpu_ms BIGINT,
  mem_mb_ms DOUBLE PRECISION,
  token_rate_usd DOUBLE PRECISION,
  cpu_rate_usd DOUBLE PRECISION,
  share_commission DOUBLE PRECISION,
  charged_usd DOUBLE PRECISION
);
ALTER TABLE IF EXISTS facade.wanxing_usage ADD COLUMN IF NOT EXISTS settled_at BIGINT;

CREATE TABLE IF NOT EXISTS facade.wanxing_resource_charges (
  deployer_id BIGINT NOT NULL,
  day TEXT NOT NULL,
  usage_json TEXT NOT NULL,
  amount_usd DOUBLE PRECISION NOT NULL,
  status TEXT NOT NULL,
  settled_at BIGINT,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (deployer_id, day)
);

CREATE TABLE IF NOT EXISTS facade.wanxing_host_allowance (
  agent_slug TEXT PRIMARY KEY,
  limit_minutes BIGINT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS facade.wanxing_embed_settings (
  agent_slug TEXT PRIMARY KEY,
  anonymous SMALLINT NOT NULL DEFAULT 0,
  origins TEXT NOT NULL DEFAULT '[]',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS facade.wanxing_line_copilots (
  line TEXT PRIMARY KEY,
  agent_slug TEXT NOT NULL,
  accent TEXT NOT NULL DEFAULT '',
  anonymous_intent SMALLINT NOT NULL DEFAULT 0,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS facade.wanxing_plans (
  user_id BIGINT PRIMARY KEY,
  plan_ref TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL DEFAULT '',
  limit_minutes BIGINT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS facade.wanxing_plan_requests (
  ref TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  limit_minutes BIGINT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  decided_by TEXT,
  decided_note TEXT,
  created_at BIGINT NOT NULL,
  decided_at BIGINT
);
CREATE INDEX IF NOT EXISTS wanxing_plan_requests_email ON facade.wanxing_plan_requests (email, created_at);

CREATE TABLE IF NOT EXISTS facade.wanxing_caller_state (
  user_id BIGINT PRIMARY KEY,
  consecutive_failures BIGINT NOT NULL DEFAULT 0,
  suspended_reason TEXT,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS facade.wanxing_caller_prefs (
  user_id BIGINT NOT NULL,
  agent_slug TEXT NOT NULL,
  callback_url TEXT,
  callback_secret TEXT,
  reap_minutes BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, agent_slug)
);

CREATE TABLE IF NOT EXISTS facade.wanxing_missions (
  id TEXT PRIMARY KEY,
  owner_id BIGINT NOT NULL,
  owner_email TEXT NOT NULL DEFAULT '',
  goal TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  window_start BIGINT NOT NULL,
  window_end BIGINT NOT NULL,
  cost_cap_minutes BIGINT NOT NULL,
  approval TEXT NOT NULL DEFAULT 'human',
  status TEXT NOT NULL DEFAULT 'draft',
  plan_json TEXT,
  report_json TEXT,
  history_json TEXT NOT NULL DEFAULT '[]',
  dispatch_token TEXT,
  dispatch_token_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS facade.wanxing_mission_writebacks (
  mission_id TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (mission_id, idem_key)
);

CREATE TABLE IF NOT EXISTS facade.wanxing_deployer_earnings (
  usage_id TEXT PRIMARY KEY,
  deployer_user_id BIGINT NOT NULL,
  deployer_email TEXT NOT NULL DEFAULT '',
  agent_slug TEXT NOT NULL,
  revenue_usd DOUBLE PRECISION NOT NULL,
  amount_usd DOUBLE PRECISION NOT NULL,
  commission DOUBLE PRECISION NOT NULL,
  service_revenue_usd DOUBLE PRECISION,
  token_cost_usd DOUBLE PRECISION,
  status TEXT NOT NULL CHECK (status IN ('pending', 'settled', 'void')),
  created_at BIGINT NOT NULL,
  settled_at BIGINT
);

CREATE TABLE IF NOT EXISTS facade.wanxing_collections (
  id TEXT PRIMARY KEY,
  owner_email TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  visibility TEXT NOT NULL DEFAULT 'private',
  entries TEXT NOT NULL DEFAULT '[]',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS wanxing_collections_owner ON facade.wanxing_collections (owner_email);

CREATE TABLE IF NOT EXISTS facade.wanxing_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS facade.wanxing_minted_keys (
  key_id BIGINT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS facade.wanxing_deploy_attempts (
  id BIGSERIAL PRIMARY KEY,
  email TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  version TEXT,
  at BIGINT NOT NULL,
  status TEXT NOT NULL,
  code TEXT
);
CREATE INDEX IF NOT EXISTS wanxing_deploy_attempts_email ON facade.wanxing_deploy_attempts (email, at DESC);
