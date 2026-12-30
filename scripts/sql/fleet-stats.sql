-- ── fleet-observer stats store (PG, schema stats) ────────────────────────────
-- Idempotent: CREATE TABLE / CREATE INDEX IF NOT EXISTS. Mirrors the SQLite
-- DDL in services/fleet-observer/stats-store.js. Timestamps are epoch-ms BIGINT.

CREATE SCHEMA IF NOT EXISTS stats;

CREATE TABLE IF NOT EXISTS stats.usage_rows (
  id TEXT PRIMARY KEY,
  ts BIGINT NOT NULL,
  agent TEXT NOT NULL,
  pack TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  session TEXT,
  harness TEXT,
  source TEXT NOT NULL,
  basis TEXT NOT NULL,
  turn_kind TEXT,
  outcome TEXT,
  tokens_in BIGINT NOT NULL DEFAULT 0,
  tokens_out BIGINT NOT NULL DEFAULT 0,
  cache_read BIGINT NOT NULL DEFAULT 0,
  cache_write BIGINT NOT NULL DEFAULT 0,
  tokens_known BIGINT NOT NULL DEFAULT 1,
  duration_ms BIGINT,
  error_kind TEXT,
  lease_id TEXT,
  attempt BIGINT,
  credential_lane TEXT,
  queue_ms BIGINT,
  spawn_ms BIGINT,
  first_token_ms BIGINT,
  tools_ms BIGINT,
  settle_ms BIGINT
);
CREATE INDEX IF NOT EXISTS idx_usage_ts ON stats.usage_rows (ts);
CREATE INDEX IF NOT EXISTS idx_usage_agent_ts ON stats.usage_rows (agent, ts);

CREATE TABLE IF NOT EXISTS stats.rollup_day (
  day TEXT NOT NULL,
  agent TEXT NOT NULL,
  pack TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL,
  basis TEXT NOT NULL,
  harness TEXT NOT NULL DEFAULT 'unknown',
  turns BIGINT NOT NULL DEFAULT 0,
  tokens_in BIGINT NOT NULL DEFAULT 0,
  tokens_out BIGINT NOT NULL DEFAULT 0,
  tokens_unknown_turns BIGINT NOT NULL DEFAULT 0,
  cache_read BIGINT NOT NULL DEFAULT 0,
  cache_write BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (day, agent, pack, model, source, basis, harness)
);

CREATE TABLE IF NOT EXISTS stats.sub2api_day (
  day TEXT NOT NULL,
  bucket TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'usage',
  tokens_in BIGINT NOT NULL DEFAULT 0,
  tokens_out BIGINT NOT NULL DEFAULT 0,
  requests BIGINT NOT NULL DEFAULT 0,
  cost TEXT,
  currency TEXT NOT NULL DEFAULT '',
  cost_gap BIGINT NOT NULL DEFAULT 0,
  currency_unknown BIGINT NOT NULL DEFAULT 0,
  fetched_at BIGINT NOT NULL,
  PRIMARY KEY (day, bucket, kind, currency)
);

CREATE TABLE IF NOT EXISTS stats.collector_tokens (
  token_hash TEXT PRIMARY KEY,
  label TEXT,
  created_at BIGINT NOT NULL,
  revoked_at BIGINT
);

CREATE TABLE IF NOT EXISTS stats.collector_seen (
  fingerprint TEXT PRIMARY KEY,
  last_seen_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS stats.meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
