#!/usr/bin/env node
// ── Console management surface tests (⑤ increment 1) ────────────────────────
//
//   node --test scripts/test-wanxing-console.mjs
//
// Token gate, deployments list (snapshot + registry enrichment), pause/resume
// (registry metadata upsert), allowlist add/list/remove with the sub2api
// email→id resolution and the NO_SUB2API_ACCOUNT refusal.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import http from "node:http";
import { test } from "node:test";

const { registerWanxingRoutes } = await import("../services/wanxing-facade/routes.js");
const { slugFor } = await import("../services/wanxing-facade/core.js");

const tmp = mkdtempSync(path.join(tmpdir(), "wx-console-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "ingest-tok";
const rows = [{ packId: "Pk1", agentId: "agent", version: 1, agentPath: "/packs/Pk1/deployments/agent" }];
const slug = slugFor(rows[0].agentPath);
const registryWrites = [];

function harness({ deploymentRows = rows, registryFails = false, disabledEntry = false } = {}) {
  const packsApp = express();
  packsApp.get("/api/packs/internal/deployments", (req, res) => {
    if (req.headers.authorization !== "Bearer svc") return res.status(401).json({});
    res.json({ deployments: deploymentRows });
  });
  const packsSrv = http.createServer(packsApp).listen(0);
  return new Promise((resolve) => packsSrv.once("listening", () => {
    const env = {
      PACKS_INTERNAL_BASE_URL: `http://127.0.0.1:${packsSrv.address().port}`,
      AGENT_SERVING_REGISTRY_URL: "https://reg.internal",
      AGENT_SERVING_REGISTRY_TOKEN: "svc",
      FLEET_OBSERVER_TOKEN: TOKEN,
      FLEET_OBSERVER_URL: "https://obs.internal",
    };
    const entry = { name: "S", visibility: "public", metadata: {}, ...(disabledEntry ? { is_enabled: false } : {}) };
    const obsUrls = [];
    const obsCalls = [];
    const fetchImpl = async (url, init = {}) => {
      if (url.startsWith("http://127.0.0.1:")) return fetch(url, init);
      if (url.startsWith("https://obs.internal")) {
        obsUrls.push(url);
        obsCalls.push({ url, method: init.method || "GET", body: init.body ?? null, headers: init.headers || {} });
      }
      // v18: caller-key policy update forwarding (PATCH to observer).
      if (url === "https://obs.internal/api/fleet/v1/workloads/wx-demo/keys/wkey_1" && init.method === "PATCH") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          workload_id: "wx-demo", changed: true,
          key: {
            key_id: "wkey_1", workload_id: "wx-demo", label: body.label ?? "caller-a", key_prefix: "wxk_abc",
            tenant: "platform", pinned_version: "v1", active: true,
            permissions: body.permissions === null || body.permissions === undefined ? { restricted: false, methods: null, path_prefixes: null } : body.permissions,
            rate_limit_per_minute: body.rate_limit_per_minute === undefined ? null : body.rate_limit_per_minute,
            expires_at: body.expires_at === undefined ? null : body.expires_at,
          },
        }), { headers: { "Content-Type": "application/json" } });
      }
      // v18: bulk active-lease reclaim forwarding.
      if (url === "https://obs.internal/api/fleet/v1/workloads/wx-demo/leases/reclaim" && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          workload_id: "wx-demo", changed: true, reclaimed_count: 2, lease_ids: ["ls_1", "ls_2"],
          leases: [
            { lease_id: "ls_1", workload_id: "wx-demo", status: "reclaimed", reclaimed_at: 1, released_at: 1 },
            { lease_id: "ls_2", workload_id: "wx-demo", status: "reclaimed", reclaimed_at: 1, released_at: 1 },
          ],
          workload: { id: "wx-demo", events: [
            { action: "lease_reclaimed", actor: init.headers?.["x-wanxing-actor"] || "service", reason: `${body.reason || ""} [bulk]` },
          ] },
        }), { headers: { "Content-Type": "application/json" } });
      }
      // v18: invocation CSV export forwarding with BOM, filename and count headers.
      // v19: bulk caller-key revoke forwarding.
      if (url === "https://obs.internal/api/fleet/v1/workloads/wx-demo/keys/revoke-all" && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          workload_id: "wx-demo", changed: true, revoked_count: 2, key_ids: ["wkey_1", "wkey_2"],
          keys: [
            { key_id: "wkey_1", workload_id: "wx-demo", label: "caller-a", key_prefix: "wxk_a", revoked_at: 1, active: false },
            { key_id: "wkey_2", workload_id: "wx-demo", label: "caller-b", key_prefix: "wxk_b", revoked_at: 1, active: false },
          ],
          kept_key_id: body.keep_key_id ?? null,
        }), { headers: { "Content-Type": "application/json" } });
      }
      // v19: lease admin extend forwarding.
      if (url === "https://obs.internal/api/fleet/v1/leases/ls_demo/extend" && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          lease: { lease_id: "ls_demo", workload_id: "wx-demo", status: "active", expires_at: 1000 + Number(body.ttl_ms || 0), heartbeat_at: 1 },
          changed: true, previous_expires_at: 1000,
        }), { headers: { "Content-Type": "application/json" } });
      }
      // v20: caller-key expiring warning forwarding.
      if (url.startsWith("https://obs.internal/api/fleet/v1/workloads/wx-demo/keys/expiring")) {
        return new Response(JSON.stringify({
          generated_at: 1000, workload_id: "wx-demo", within_hours: 168,
          window: { since: 1000, until: 1000 + 168 * 3600000 },
          count: 1,
          keys: [{ key_id: "wkey_1", workload_id: "wx-demo", label: "soon", key_prefix: "wxk_a", active: true, expires_at: 1000 + 7200000, hours_remaining: 2 }],
        }), { headers: { "Content-Type": "application/json" } });
      }
      // v20: stale lease detection forwarding.
      if (url.startsWith("https://obs.internal/api/fleet/v1/leases/stale")) {
        return new Response(JSON.stringify({
          generated_at: 1000, threshold_secs: 120, filters: { workload_id: "wx-demo" },
          summary: { active_total: 2, stale: 1, threshold_secs: 120 },
          leases: [{ lease_id: "ls_stale", workload_id: "wx-demo", tenant: "tenant-a", holder: "zombie", status: "active", heartbeat_at: 1, expires_at: 500000, heartbeat_age_ms: 999000, expires_in_ms: 499000, stale: true }],
        }), { headers: { "Content-Type": "application/json" } });
      }
      // v19: invocation caller/error stats forwarding.
      if (url.startsWith("https://obs.internal/api/fleet/v1/workloads/wx-demo/invocations/stats")) {
        return new Response(JSON.stringify({
          workload_id: "wx-demo", generated_at: 1000, window_hours: 24,
          window: { since: 1000 - 86400000, until: 1000 }, filters: { tenant: "tenant-a" },
          summary: { total: 3, ok: 2, failed: 1, pending: 0, rejected: 0 },
          by_caller_total: 1,
          by_caller: [{ caller: "runner-a", caller_kind: "workload-key", key_id: "wkey_1", total: 3, ok: 2, failed: 1, pending: 0, rejected: 0, last_call_at: 999, top_error_code: "http_500", top_error_count: 1 }],
          by_error_total: 1, by_error: [{ error_code: "http_500", count: 1 }],
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.startsWith("https://obs.internal/api/fleet/v1/workloads/wx-demo/invocations/export")) {
        return new Response("\ufeffid,started_at,ended_at,outcome,http_status,error_code,tenant,caller,caller_kind,key_id,version,holder,method,path,duration_ms,cost_usd,dispute_status\r\ninv_1,2027-01-01T00:00:00.000Z,2027-01-01T00:00:00.100Z,ok,200,,tenant-a,console-caller,workload-key,wkey_1,v1,h1,GET,/ok,100,0.0025,none\r\n", {
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": 'attachment; filename="wanxing-invocations-wx-demo-1000.csv"',
            "X-Wanxing-Invocations-Total": "2",
            "X-Wanxing-Invocations-Shown": "2",
            "X-Wanxing-Invocations-Limit": "5000",
          },
        });
      }
      if (registryFails && url.startsWith("https://reg.internal")) return new Response("{}", { status: 503 });
      if (url.startsWith("https://reg.internal/api/agents/packs/Pk1")) {
        if (init.method === "PUT") registryWrites.push(JSON.parse(init.body));
        return new Response(JSON.stringify(entry), { headers: { "Content-Type": "application/json" } });
      }
      if (url.startsWith("https://reg.internal/agent/")) return new Response("{}", { status: 404 });
      if (url.startsWith("https://obs.internal/api/fleet/v1/resources")) {
        return new Response(JSON.stringify({ agents: [
          { agent: "/packs/Pk1/agent", mem_gb_hours: 10, cpu_hours: 5, storage_gb_days: 60, hours_with_data: 24, days_with_data: 30 },
        ] }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.startsWith("https://obs.internal/api/fleet/v1/managed-infra")) {
        if ((init.method || "GET") === "DELETE") {
          const id = decodeURIComponent(url.split("/managed-infra/")[1] || "");
          return new Response(JSON.stringify({
            removed: true, id,
            object: { id, kind: "runner-fleet", display_name: "Runner", owner: "platform" },
          }), { headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({
          ownership: "owner-kept",
          reads_only: true,
          objects: [{ id: "agent-runner-fleet", kind: "runner-fleet", display_name: "agent-runner 机群", owner: "paas/agent-runner", status: "healthy" }],
          summary: { total: 1, healthy: 1, unhealthy: 0, unreachable: 0, unknown: 0, no_data: 0 },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.startsWith("https://obs.internal/api/fleet/v1/workloads") && (init.method || "GET") === "GET") {
        if (url.endsWith("/versions")) {
          return new Response(JSON.stringify({
            workload_id: "wx-demo", active_version: "v2",
            rollout: { id: "wxro_1", workload_id: "wx-demo", stable_version: "v2", candidate_version: "v1", weight_percent: 20, status: "active", active: true },
            versions: [
              { version: "v1", entry_url: "http://v1", status: "active", active: false, pinned_keys: 1 },
              { version: "v2", entry_url: "http://v2", status: "active", active: true, pinned_keys: 0 },
            ],
          }), { headers: { "Content-Type": "application/json" } });
        }
        if (url.endsWith("/rollout")) {
          return new Response(JSON.stringify({
            generated_at: 1, workload_id: "wx-demo", active_version: "v2",
            active_rollout: { id: "wxro_1", workload_id: "wx-demo", stable_version: "v2", candidate_version: "v1", weight_percent: 20, status: "active", active: true, candidate_health: { status: "healthy" }, candidate_sla_window: { window_hours: 24, calls: 1, ok: 1, failed: 0, availability: 1, target: 0.99 } },
            rollouts: [{ id: "wxro_1", workload_id: "wx-demo", stable_version: "v2", candidate_version: "v1", weight_percent: 20, status: "active", active: true }],
          }), { headers: { "Content-Type": "application/json" } });
        }
        if (url.endsWith("/keys")) {
          return new Response(JSON.stringify({
            workload_id: "wx-demo",
            keys: [{ key_id: "wkey_1", workload_id: "wx-demo", label: "caller-a", key_prefix: "wxk_abc", tenant: "platform", pinned_version: "v1", active: true }],
          }), { headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("/sla")) {
          const hours = Number(new URL(url).searchParams.get("window_hours")) || 24;
          return new Response(JSON.stringify({
            generated_at: 1, contract: "wanxing-runtime.v1", workload_id: "wx-demo",
            sla_window: {
              window_hours: hours, window_start: 1, window_end: 2, calls: 4, ok: 3, failed: 1,
              availability: 0.75, latency_ms: { samples: 4, p50_ms: 150, p95_ms: 400, max_ms: 400 }, target: 0.99,
            },
          }), { headers: { "Content-Type": "application/json" } });
        }
        if (url.startsWith("https://obs.internal/api/fleet/v1/workloads/wx-demo/settlements/stl_1/export")) {
          return new Response("\ufeffsettlement_id,invocation_id,workload_id,tenant,started_at,ended_at,outcome,http_status,error_code,caller,caller_kind,key_id,version,holder,method,path,duration_ms,cost_usd,dispute_status\r\nstl_1,inv-1,wx-demo,platform,2027-01-01T00:00:00.000Z,2027-01-01T00:00:00.100Z,ok,200,,console-caller,platform,,v1,h1,GET,/ok,100,0.01,disputed\r\n", {
            headers: {
              "Content-Type": "text/csv; charset=utf-8",
              "Content-Disposition": 'attachment; filename="wanxing-settlement-stl_1-1000.csv"',
              "X-Wanxing-Settlement-Items-Total": "1",
              "X-Wanxing-Settlement-Items-Shown": "1",
              "X-Wanxing-Settlement-Items-Limit": "5000",
            },
          });
        }
        if (url.includes("/settlements/stl_1")) {
          return new Response(JSON.stringify({
            workload_id: "wx-demo",
            settlement: { id: "stl_1", workload_id: "wx-demo", tenant: "platform", calls_count: 1, amount_usd: 0.01, disputed_count: 1, disputed_usd: 0.01, payable_usd: 0, status: "frozen", frozen: true },
            invocations: [{ id: "inv-1", outcome: "ok", cost_usd: 0.01, dispute: { status: "disputed", reason: "x" } }],
            reconciliation: { item_count: 1, calls_count: 1, items_total_usd: 0.01, amount_usd: 0.01, matches_amount: true },
          }), { headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("/settlements")) {
          return new Response(JSON.stringify({
            workload_id: "wx-demo",
            settlements: [{ id: "stl_1", workload_id: "wx-demo", calls_count: 1, amount_usd: 0.01, disputed_count: 1, disputed_usd: 0.01, payable_usd: 0, status: "frozen", frozen: true }],
          }), { headers: { "Content-Type": "application/json" } });
        }
        if (url.endsWith("/events")) {
          return new Response(JSON.stringify({ workload_id: "wx-demo", events: [] }), { headers: { "Content-Type": "application/json" } });
        }
        if (url.endsWith("/maintenance")) {
          return new Response(JSON.stringify({
            generated_at: 1, workload_id: "wx-demo", active_maintenance: null,
            summary: { total: 0, upcoming: 0, active: 0, ended: 0, cancelled: 0 }, maintenances: [],
          }), { headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("/invocations")) {
          const q = new URL(url).searchParams;
          const outcome = q.get("outcome") && q.get("outcome") !== "all" ? q.get("outcome") : null;
          const limit = Number(q.get("limit")) || 50;
          return new Response(JSON.stringify({
            generated_at: 1,
            contract: "wanxing-runtime.v1",
            workload_id: "wx-demo",
            filters: { outcome, tenant: q.get("tenant") || null },
            pricing: { currency: "USD", unit_price_usd: null, priced: false, basis: "calls" },
            summary: { shown: 1, limit, ok: 1, failed: 0, pending: 0 },
            invocations: [{
              id: "inv-1", workload_id: "wx-demo", tenant: "platform", holder: "entry-invocation",
              lease_id: "lease-1", method: "POST", path: "/api/fleet/v1/workloads/wx-demo/entry/run",
              http_status: 200, outcome: "ok", error_code: null, started_at: 1735000000000,
              ended_at: 1735000000042, duration_ms: 42,
              cost: { currency: "USD", usd: null, unit_price_usd: null, priced: false, basis: "calls" },
            }],
          }), { headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({
          generated_at: 1,
          contract: "wanxing-runtime.v1",
          summary: { total: 1, online: 1, paused: 0, retired: 0 },
          leases: { active: 0, released: 0, expired: 0, leaked_active: 0, total: 0 },
          workloads: [{ id: "wx-demo", display_name: "Demo", kind: "agent-service", owner: "platform", tenant: "platform", status: "online" }],
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/workloads" && (init.method || "GET") === "POST") {
        const body = JSON.parse(init.body || "{}");
        if (!body.id) {
          return new Response(JSON.stringify({ error: { code: "INVALID_DECLARATION", message: "workload declaration rejected", details: ["id must match ^[a-z0-9][a-z0-9._-]{1,63}$"] } }), {
            status: 400, headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ id: body.id, display_name: body.display_name, kind: body.kind, owner: body.owner, tenant: body.tenant, status: "online", entry: { stable_path: `/api/fleet/v1/workloads/${body.id}/entry` }, events: [{ action: "declared", actor: init.headers?.["x-wanxing-actor"] || "service" }] }), {
          status: 201, headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://obs.internal/api/fleet/v1/workloads/wx-demo/versions" && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          workload_id: "wx-demo", active_version: body.version, changed: true,
          version: { version: body.version, entry_url: body.entry_url, active: true },
          workload: { id: "wx-demo", active_version: body.version },
        }), { status: 201, headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/workloads/wx-demo/rollout" && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          workload_id: "wx-demo", changed: true,
          rollout: { id: "wxro_2", workload_id: "wx-demo", stable_version: "v2", candidate_version: body.candidate_version, weight_percent: body.weight_percent, status: "active", active: true },
          workload: { id: "wx-demo", active_version: "v2" },
        }), { status: 201, headers: { "Content-Type": "application/json" } });
      }
      // v16: online rollout weight adjust forwarding.
      if (url === "https://obs.internal/api/fleet/v1/workloads/wx-demo/rollout/weight" && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          workload_id: "wx-demo", changed: true,
          rollout: { id: "wxro_1", workload_id: "wx-demo", stable_version: "v2", candidate_version: "v1", weight_percent: body.weight_percent, status: "active", active: true, reason: body.reason || null },
          workload: { id: "wx-demo", active_version: "v2", events: [{ action: "rollout_weight_changed", actor: init.headers?.["x-wanxing-actor"] || "service", reason: body.reason || "" }] },
        }), { headers: { "Content-Type": "application/json" } });
      }
      // v17: online SLA target adjustment forwarding.
      if (url === "https://obs.internal/api/fleet/v1/workloads/wx-demo/sla-target" && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          workload_id: "wx-demo", changed: true, sla_target: body.sla_target ?? null,
          workload: { id: "wx-demo", sla_target: body.sla_target ?? null, events: [{ action: "sla_target_updated", actor: init.headers?.["x-wanxing-actor"] || "service", reason: body.reason || "" }] },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/workloads/wx-demo/rollout/promote" && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          workload_id: "wx-demo", changed: true, previous_version: "v2", active_version: "v1",
          rollout: { id: "wxro_2", workload_id: "wx-demo", status: "promoted", active: false, ended_by: init.headers?.["x-wanxing-actor"] || "service", end_reason: body.reason || "promoted" },
          workload: { id: "wx-demo", active_version: "v1" },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/workloads/wx-demo/rollout/abort" && init.method === "POST") {
        return new Response(JSON.stringify({
          workload_id: "wx-demo", changed: true,
          rollout: { id: "wxro_2", workload_id: "wx-demo", status: "aborted", active: false, ended_by: init.headers?.["x-wanxing-actor"] || "service" },
          workload: { id: "wx-demo", active_version: "v2" },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith("/api/fleet/v1/workloads/wx-demo/versions/v1/retire") && init.method === "POST") {
        return new Response(JSON.stringify({
          workload_id: "wx-demo", changed: true,
          version: { version: "v1", status: "retired", active: false },
          workload: { id: "wx-demo", active_version: "v2" },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/workloads/wx-demo/keys" && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          key_id: "wkey_new", workload_id: "wx-demo", label: body.label, key_prefix: "wxk_new",
          tenant: body.tenant || "platform", pinned_version: body.pinned_version || null,
          revoked_at: null, active: true, key: "wxk_new_secret_value",
        }), { status: 201, headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith("/api/fleet/v1/workloads/wx-demo/keys/wkey_1/revoke") && init.method === "POST") {
        return new Response(JSON.stringify({
          workload_id: "wx-demo", changed: true,
          key: { key_id: "wkey_1", active: false, revoked_at: 1 },
        }), { headers: { "Content-Type": "application/json" } });
      }
      // v14: workload limits PUT forwarding.
      if (url === "https://obs.internal/api/fleet/v1/workloads/wx-demo/limits" && init.method === "PUT") {
        const body = JSON.parse(init.body || "{}");
        if (body.max_concurrent_leases === 999999) {
          return new Response(JSON.stringify({ error: { code: "INVALID_WORKLOAD_LIMITS", message: "invalid workload capacity limits", details: ["max_concurrent_leases must be an integer 1..100000 or null"] } }), {
            status: 400, headers: { "Content-Type": "application/json" },
          });
        }
        const limits = {
          max_concurrent_leases: body.max_concurrent_leases ?? null,
          max_calls_per_minute: body.max_calls_per_minute ?? null,
        };
        return new Response(JSON.stringify({
          workload_id: "wx-demo", changed: true, limits,
          workload: { id: "wx-demo", limits }, actor: init.headers?.["x-wanxing-actor"] || "service",
        }), { headers: { "Content-Type": "application/json" } });
      }
      // v14: caller key rotation forwarding.
      if (url === "https://obs.internal/api/fleet/v1/workloads/wx-demo/keys/wkey_1/rotate" && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        const grace = body.grace_period_secs != null ? Number(body.grace_period_secs) : null;
        const keepOld = grace != null || body.revoke_old === false;
        return new Response(JSON.stringify({
          rotated_from: "wkey_1", revoked_old: !keepOld,
          grace_period_secs: grace, grace_expires_at: grace != null ? 123456 : null,
          key: {
            key_id: "wkey_rot", workload_id: "wx-demo", label: "caller-a", key_prefix: "wxk_rot",
            tenant: "platform", pinned_version: "v1", active: true, revoked_at: null,
            rotated_from: "wkey_1", key: "wxk_rotated_secret_once",
          },
          previous_key: {
            key_id: "wkey_1", active: keepOld,
            expires_at: grace != null ? 123456 : null,
            revoked_at: keepOld ? null : 1,
          },
          actor: init.headers?.["x-wanxing-actor"] || "service",
        }), { status: 201, headers: { "Content-Type": "application/json" } });
      }
      // v15: maintenance window schedule/cancel forwarding.
      if (url === "https://obs.internal/api/fleet/v1/workloads/wx-demo/maintenance" && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        const maint = {
          id: "wxm_1", workload_id: "wx-demo", starts_at: 1000, ends_at: 1000 + Number(body.duration_secs || 60) * 1000,
          reason: body.reason || "", state: "active", active: true, created_by: init.headers?.["x-wanxing-actor"] || "service",
          retry_after_secs: Number(body.duration_secs || 60),
        };
        return new Response(JSON.stringify({ workload_id: "wx-demo", maintenance: maint, active_maintenance: maint, workload: { id: "wx-demo" } }), {
          status: 201, headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://obs.internal/api/fleet/v1/workloads/wx-demo/maintenance/wxm_1/cancel" && init.method === "POST") {
        return new Response(JSON.stringify({
          workload_id: "wx-demo", changed: true, cancelled: true,
          maintenance: { id: "wxm_1", workload_id: "wx-demo", state: "cancelled", active: false, cancelled_by: init.headers?.["x-wanxing-actor"] || "service" },
          active_maintenance: null,
        }), { headers: { "Content-Type": "application/json" } });
      }
      // v14: alert webhook edit (PATCH upstream) and secret rotation.
      if (url === "https://obs.internal/api/fleet/v1/alert-webhooks/wxwh_1" && init.method === "PATCH") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          id: "wxwh_1", label: body.label ?? "oncall", url: body.url ?? "https://hooks.example.test/wx",
          events: body.events ?? ["budget", "managed_infra"], cooldown_secs: body.cooldown_secs ?? 300,
          workload_ids: body.workload_ids ?? [], max_attempts: body.max_attempts ?? 4, retry_base_secs: body.retry_base_secs ?? 60,
          enabled: body.enabled ?? true, updated_by: init.headers?.["x-wanxing-actor"] || "service",
          secret_rotated_at: null, changed: true,
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/alert-webhooks/wxwh_1/rotate-secret" && init.method === "POST") {
        return new Response(JSON.stringify({
          id: "wxwh_1", label: "oncall", url: "https://hooks.example.test/wx",
          events: ["budget", "managed_infra"], cooldown_secs: 300, enabled: true,
          updated_by: init.headers?.["x-wanxing-actor"] || "service",
          secret_rotated_at: 3, secret: "whsec_rotated_secret_once",
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/workloads/wx-demo/settlements" && init.method === "POST") {
        return new Response(JSON.stringify({
          workload_id: "wx-demo",
          settlement: { id: "stl_1", workload_id: "wx-demo", calls_count: 1, amount_usd: 0.01, status: "settled", frozen: false, payable_usd: 0.01 },
          invocations: [{ id: "inv-1", outcome: "ok", cost_usd: 0.01, dispute: { status: "none" } }],
          reconciliation: { item_count: 1, calls_count: 1, items_total_usd: 0.01, amount_usd: 0.01, matches_amount: true },
        }), { status: 201, headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith("/api/fleet/v1/workloads/wx-demo/invocations/inv-1/dispute") && init.method === "POST") {
        return new Response(JSON.stringify({
          workload_id: "wx-demo",
          invocation: { id: "inv-1", dispute: { status: "disputed", reason: JSON.parse(init.body || "{}").reason } },
          affected_settlements: [{ id: "stl_1", status: "frozen", frozen: true }],
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.startsWith("https://obs.internal/api/fleet/v1/listings")) {
        return new Response(JSON.stringify({
          contract: "wanxing-runtime.v1", generated_at: 1,
          listings: [{ workload_id: "wx-demo", display_name: "Demo", kind: "agent-service", owner: "platform", status: "online", listing: { status: "pending" } }],
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/catalog/workloads") {
        return new Response(JSON.stringify({
          contract: "wanxing-runtime.v1", generated_at: 1,
          workloads: [{ id: "wx-demo", display_name: "Demo", description: "demo", category: "mcp-tool", calling_method: "POST entry", pricing: { currency: "USD", unit_price_usd: 0.01, priced: true, basis: "calls" }, playground: { enabled: true, path: "/echo", method: "POST" } }],
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/catalog/workloads/wx-demo") {
        return new Response(JSON.stringify({
          contract: "wanxing-runtime.v1", generated_at: 1,
          workload: { id: "wx-demo", display_name: "Demo", description: "demo" },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith("/api/fleet/v1/workloads/wx-demo/listing/submit") && init.method === "POST") {
        return new Response(JSON.stringify({
          workload_id: "wx-demo",
          listing: { status: "pending", ...JSON.parse(init.body || "{}") },
          workload: { id: "wx-demo", listing: { status: "pending" } },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith("/api/fleet/v1/workloads/wx-demo/listing/approve") && init.method === "POST") {
        return new Response(JSON.stringify({
          workload_id: "wx-demo", changed: true,
          listing: { status: "approved", listed: true },
          workload: { id: "wx-demo", listing: { status: "approved" } },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith("/api/fleet/v1/workloads/wx-demo/listing/reject") && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          workload_id: "wx-demo",
          listing: { status: "rejected", rejection_reason: body.reason || null },
          workload: { id: "wx-demo", listing: { status: "rejected", rejection_reason: body.reason || null } },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith("/api/fleet/v1/workloads/wx-demo/playground") && init.method === "POST") {
        return new Response(JSON.stringify({
          contract: "wanxing-runtime.v1", trial: true, workload_id: "wx-demo",
          request: { method: "POST", path: "/echo" }, upstream_status: 200, ok: true,
          body: { ok: true, echo: JSON.parse(init.body || "{}").payload ?? null },
          billing: { charged: false, amount_usd: 0, quota_deducted: false, note: "试调不扣额度" },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith("/api/fleet/v1/workloads/wx-demo/admission") && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        if (body.mode === "allowlist" && !(body.allowed_tenants || []).length) {
          return new Response(JSON.stringify({ error: { code: "INVALID_ADMISSION", message: "admission policy rejected", details: ["allowed_tenants must contain at least one valid tenant when mode=allowlist"] } }), {
            status: 400, headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({
          workload_id: "wx-demo",
          admission: { workload_id: "wx-demo", mode: body.mode || "open", allowed_tenants: body.allowed_tenants || [], source: "configured" },
          workload: { id: "wx-demo", admission: { mode: body.mode || "open", allowed_tenants: body.allowed_tenants || [] } },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith("/api/fleet/v1/workloads/wx-demo/budget/clear") && init.method === "POST") {
        return new Response(JSON.stringify({
          workload_id: "wx-demo", changed: true,
          budget: { workload_id: "wx-demo", configured: false, source: "none" },
          workload: { id: "wx-demo", budget: { configured: false, source: "none" } },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith("/api/fleet/v1/workloads/wx-demo/budget") && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          workload_id: "wx-demo",
          budget: { workload_id: "wx-demo", configured: true, period: body.period || "monthly", limit_usd: body.limit_usd, spent_usd: 0, source: "configured" },
          workload: { id: "wx-demo", budget: { configured: true, period: body.period || "monthly", limit_usd: body.limit_usd, spent_usd: 0 } },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.endsWith("/api/fleet/v1/workloads/wx-demo/retire") && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          id: "wx-demo", status: "retired", events: [],
          retirement: { migration_advice: body.migration_advice ?? null, reason: body.reason ?? null },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.startsWith("https://obs.internal/api/fleet/v1/workloads/") && (init.method || "GET") === "POST" && !url.endsWith("/activate")) {
        const action = url.split("/").pop();
        return new Response(JSON.stringify({ id: "wx-demo", status: action === "pause" ? "paused" : action === "resume" ? "online" : "retired", events: [] }), { headers: { "Content-Type": "application/json" } });
      }
      // v17: administrative lease reclaim forwarding.
      if (url === "https://obs.internal/api/fleet/v1/leases/ls_demo/reclaim" && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          lease: { lease_id: "ls_demo", workload_id: "wx-demo", tenant: "tenant-a", holder: "h1", status: "reclaimed", reclaimed_at: 123, released_at: 123 },
          workload: { id: "wx-demo", events: [{ action: "lease_reclaimed", actor: init.headers?.["x-wanxing-actor"] || "service", reason: body.reason || "" }] },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.startsWith("https://obs.internal/api/fleet/v1/leases")) {
        return new Response(JSON.stringify({
          generated_at: 1, contract: "wanxing-runtime.v1",
          summary: { active: 1, released: 2, expired: 1, leaked_active: 0, total: 4 }, leases: [],
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/budget-alerts") {
        return new Response(JSON.stringify({
          generated_at: 1,
          alerts: [{ scope: "tenant", id: "tenant-a", display_name: "tenant-a", tenant: "tenant-a", level: "warning", period: "daily", limit_usd: 1, spent_usd: 0.8, remaining_usd: 0.2, percent_used: 80, threshold_percent: 80, resets_at: 2, updated_at: 1 }],
          summary: { total: 1, warning: 1, exceeded: 0 },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/tenant-budgets") {
        return new Response(JSON.stringify({
          generated_at: 1,
          budgets: [{ tenant: "tenant-a", configured: true, period: "daily", limit_usd: 1, spent_usd: 0.8, remaining_usd: 0.2, alert: { level: "warning", threshold_percent: 80, percent_used: 80 } }],
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.startsWith("https://obs.internal/api/fleet/v1/tenants/tenant-v22/overview")) {
        const hours = Number(new URL(url).searchParams.get("window_hours")) || 24;
        return new Response(JSON.stringify({
          contract: "wanxing-runtime.v1", generated_at: 100, tenant: "tenant-v22", known: true,
          window_hours: hours,
          window: { since: 100 - hours * 3600000, until: 100 },
          quota: { tenant: "tenant-v22", max_concurrent_leases: 12, max_calls_per_minute: 300, source: "configured" },
          budget: { tenant: "tenant-v22", configured: true, period: "monthly", limit_usd: 5, spent_usd: 0.006, remaining_usd: 4.994, calls_in_period: 3 },
          workloads: { total: 4, online: 2, paused: 1, retired: 1 },
          health: { healthy: 2, unhealthy: 0, unreachable: 0, unknown: 0, no_data: 1 },
          leases: { active: 1 },
          calls: { total: 4, accepted: 3, ok: 2, failed: 1, pending: 0, rejected: 1, availability: 0.6667 },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.startsWith("https://obs.internal/api/fleet/v1/tenants/") && url.endsWith("/budget")) {
        if ((init.method || "GET") === "GET") {
          return new Response(JSON.stringify({
            tenant: decodeURIComponent(url.split("/tenants/")[1].split("/")[0]),
            budget: { tenant: "tenant-a", configured: true, period: "monthly", limit_usd: 5, spent_usd: 1, remaining_usd: 4, alert: { level: "ok", threshold_percent: 80, percent_used: 20 } },
          }), { headers: { "Content-Type": "application/json" } });
        }
        const body = JSON.parse(init.body || "{}");
        if (url.includes("/tenants/bad") && !(body.limit_usd > 0)) {
          return new Response(JSON.stringify({ error: { code: "INVALID_BUDGET", message: "tenant budget rejected", details: ["limit_usd must be > 0"] } }), {
            status: 400, headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({
          tenant: "tenant-a",
          budget: { tenant: "tenant-a", configured: true, period: body.period || "monthly", limit_usd: body.limit_usd, spent_usd: 0, source: "configured" },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.startsWith("https://obs.internal/api/fleet/v1/tenants/") && url.endsWith("/budget/clear") && init.method === "POST") {
        return new Response(JSON.stringify({
          tenant: "tenant-a", changed: true,
          budget: { tenant: "tenant-a", configured: false, source: "none" },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/tenants/tenant-a/quota" && init.method === "PUT") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          tenant: "tenant-a", max_concurrent_leases: body.max_concurrent_leases,
          max_calls_per_minute: body.max_calls_per_minute, source: "configured",
          updated_by: init.headers?.["x-wanxing-actor"] || "service",
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/tenants/tenant-a/quota" && init.method === "DELETE") {
        return new Response(JSON.stringify({
          tenant: "tenant-a", max_concurrent_leases: 8, max_calls_per_minute: 240,
          source: "default", reset: true, updated_by: init.headers?.["x-wanxing-actor"] || "service",
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.startsWith("https://obs.internal/api/fleet/v1/tenant-audit/export")) {
        return new Response("\ufeffid,at,tenant,action,actor,reason\r\ntevt_1,2027-01-01T00:00:00.000Z,tenant-a,quota_set,console,changed\r\n", {
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": 'attachment; filename="wanxing-tenant-audit-1000.csv"',
            "X-Wanxing-Tenant-Audit-Total": "1",
            "X-Wanxing-Tenant-Audit-Shown": "1",
            "X-Wanxing-Tenant-Audit-Limit": "5000",
          },
        });
      }
      if (url.startsWith("https://obs.internal/api/fleet/v1/tenant-audit")) {
        return new Response(JSON.stringify({
          contract: "wanxing-runtime.v1", generated_at: 2,
          filters: { tenant: null, action: null, since: null, until: null, limit: 20 },
          total: 2, shown: 2,
          events: [
            { id: "tevt_2", tenant: "tenant-a", action: "quota_reset", actor: "console", reason: "reset to defaults (max_concurrent_leases=8, max_calls_per_minute=240)", at: 2 },
            { id: "tevt_1", tenant: "tenant-a", action: "quota_set", actor: "console", reason: "max_concurrent_leases=12, max_calls_per_minute=600", at: 1 },
          ],
        }), { headers: { "Content-Type": "application/json" } });
      }
      // v17: audit CSV export forwarding with content-type, filename and count headers.
      if (url.startsWith("https://obs.internal/api/fleet/v1/audit/export")) {
        return new Response("\ufeffid,at,workload_id,action,actor,reason\r\nevt_1,2027-01-01T00:00:00.000Z,wx-demo,sla_target_updated,console,changed\r\n", {
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": 'attachment; filename="wanxing-audit-1000.csv"',
            "X-Wanxing-Audit-Total": "1",
            "X-Wanxing-Audit-Shown": "1",
            "X-Wanxing-Audit-Limit": "5000",
          },
        });
      }
      if (url.startsWith("https://obs.internal/api/fleet/v1/audit")) {
        return new Response(JSON.stringify({
          contract: "wanxing-runtime.v1", generated_at: 1,
          filters: { workload_id: null, action: null, since: null, until: null, limit: 20 },
          total: 1, shown: 1,
          events: [{ id: "evt_1", workload_id: "wx-demo", action: "declared", actor: "ops@example.com", reason: null, at: 1 }],
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/alert-webhooks" && (init.method || "GET") === "GET") {
        return new Response(JSON.stringify({
          generated_at: 1,
          webhooks: [{ id: "wxwh_1", label: "oncall", url: "https://hooks.example.test/wx", events: ["budget", "managed_infra"], cooldown_secs: 300, enabled: true, last_attempt_at: null, last_status: null, last_error: null }],
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/alert-webhooks" && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          id: "wxwh_2", label: body.label, url: body.url, events: body.events || ["budget", "managed_infra"],
          workload_ids: body.workload_ids ?? [], cooldown_secs: body.cooldown_secs ?? 300, enabled: true, created_by: init.headers?.["x-wanxing-actor"] || "service",
          secret: "whsec_test_secret_once",
        }), { status: 201, headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/alert-webhooks/dispatch" && init.method === "POST") {
        return new Response(JSON.stringify({ generated_at: 1, evaluated: 2, attempted: 1, delivered: 1, failed: 0, skipped: 1 }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://obs.internal/api/fleet/v1/alert-webhooks/wxwh_1/test" && init.method === "POST") {
        return new Response(JSON.stringify({
          webhook_id: "wxwh_1",
          delivery: { id: "wxad_1", webhook_id: "wxwh_1", event: "test", alert_key: "test:wxwh_1", level: "info", status: "delivered", http_status: 200, error: null },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/alert-webhooks/wxwh_1" && init.method === "DELETE") {
        return new Response(JSON.stringify({ removed: true, id: "wxwh_1" }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/alert-webhooks/wxwh_1/replay-dead-letters" && init.method === "POST") {
        const body = init.body ? JSON.parse(init.body) : {};
        return new Response(JSON.stringify({
          generated_at: 3, webhook_id: "wxwh_1", found: 2, replayed: 2, failed: 0,
          jobs: [
            { delivery_id: "wxad_10", replayed_from: "wxad_10", job_id: "wxad_20", state: "delivered" },
            { delivery_id: "wxad_11", replayed_from: "wxad_11", job_id: "wxad_21", state: "delivered" },
          ],
          failures: [], echo_limit: body.limit ?? null,
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/alert-deliveries/wxad_1/replay" && init.method === "POST") {
        return new Response(JSON.stringify({
          replayed_from: "wxad_1",
          delivery: { id: "wxad_2", job_id: "wxad_2", webhook_id: "wxwh_1", event: "test", alert_key: "test:wxwh_1", level: "info", status: "delivered", state: "delivered", attempt_number: 1, max_attempts: 4, replay_of: "wxad_1", http_status: 200, error: null, attempted_at: 2, payload: { id: "wxad_2", replayed_from: "wxad_1" } },
        }), { headers: { "Content-Type": "application/json" } });
      }
      // v21: alert delivery observability stats + CSV export forwarding.
      if (url.startsWith("https://obs.internal/api/fleet/v1/alert-deliveries/stats")) {
        return new Response(JSON.stringify({
          contract: "wanxing-runtime.v1",
          generated_at: 100,
          window_hours: 24,
          window: { since: 100 - 86_400_000, until: 100 },
          filters: { webhook_id: null },
          summary: { total: 1, delivered: 1, retrying: 0, dead_letter: 0, superseded: 0, delivery_rate: 1 },
          by_event_total: 1,
          by_event: [{ event: "test", total: 1, delivered: 1, retrying: 0, dead_letter: 0, superseded: 0, delivery_rate: 1 }],
          by_webhook_total: 1,
          by_webhook: [{ webhook_id: "wxwh_1", label: "oncall", total: 1, delivered: 1, retrying: 0, dead_letter: 0, superseded: 0, delivery_rate: 1 }],
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.startsWith("https://obs.internal/api/fleet/v1/alert-deliveries/export")) {
        return new Response("\ufeffid,webhook_id,event,alert_key,level,state,status,http_status,error,attempted_at,duration_ms,attempt_number,max_attempts,retry_state,next_attempt_at,dead_lettered_at,replay_of,job_id\r\nwxad_1,wxwh_1,test,test:wxwh_1,info,delivered,delivered,200,,2027-01-01T00:00:00.000Z,5,1,4,delivered,,,,wxad_1\r\n", {
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": 'attachment; filename="wanxing-alert-deliveries-1000.csv"',
            "X-Wanxing-Alert-Deliveries-Total": "1",
            "X-Wanxing-Alert-Deliveries-Shown": "1",
            "X-Wanxing-Alert-Deliveries-Limit": "5000",
          },
        });
      }
      if (url.startsWith("https://obs.internal/api/fleet/v1/alert-deliveries")) {
        return new Response(JSON.stringify({
          generated_at: 1,
          summary: { total: 1, delivered: 1, retrying: 0, dead_letter: 0, superseded: 0 },
          deliveries: [{ id: "wxad_1", webhook_id: "wxwh_1", event: "test", alert_key: "test:wxwh_1", level: "info", status: "delivered", state: "delivered", attempt_number: 1, max_attempts: 4, http_status: 200, error: null, attempted_at: 1, duration_ms: 5 }],
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.startsWith("https://obs.internal/api/fleet/v1/alert-silences") && (init.method || "GET") === "GET") {
        return new Response(JSON.stringify({
          generated_at: 1,
          summary: { total: 1, active: 1, expired: 0, cancelled: 0 },
          silences: [{ id: "wxsil_1", event: "workload_health", target: "wx-demo", reason: "维护窗口", created_at: 1, created_by: "console", expires_at: 3600001, cancelled_at: null, cancelled_by: "", state: "active", active: true }],
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/alert-silences" && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        return new Response(JSON.stringify({
          id: "wxsil_2", event: body.event || null, target: body.target || null, reason: body.reason || "",
          created_at: 1, created_by: init.headers?.["x-wanxing-actor"] || "service", expires_at: 3600001,
          cancelled_at: null, cancelled_by: "", state: "active", active: true,
        }), { status: 201, headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/alert-silences/wxsil_1" && init.method === "DELETE") {
        return new Response(JSON.stringify({
          cancelled: true, id: "wxsil_1",
          silence: { id: "wxsil_1", event: "workload_health", target: "wx-demo", reason: "维护窗口", created_at: 1, created_by: "console", expires_at: 3600001, cancelled_at: 2, cancelled_by: init.headers?.["x-wanxing-actor"] || "service", state: "cancelled", active: false },
        }), { headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://obs.internal/api/fleet/v1/workloads/wx-demo/versions/v1/activate" && init.method === "POST") {
        return new Response(JSON.stringify({
          workload_id: "wx-demo", changed: true, previous_version: "v2", active_version: "v1",
          version: { workload_id: "wx-demo", version: "v1", entry_url: "http://v1", active: true, status: "active", pinned_keys: 1 },
          workload: { id: "wx-demo", active_version: "v1" },
        }), { headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    };
    const app = express();
    const logs = [];
    const wired = registerWanxingRoutes(app, {
      dataRoot: path.join(tmp, `d-${Math.random().toString(36).slice(2)}`),
      env,
      fetchImpl,
      log: (m) => logs.push(String(m)),
      sub2api: {
        degraded: () => false,
        deleted: [],
        async findUserByEmail(email) {
          return email === "known@x.test" ? { userId: 7, email } : null;
        },
        async listUserApiKeys(userId) {
          return userId === 7
            ? [
                { id: 11, name: "wanxing:p1:a", status: "active", created_at: 1 },
                { id: 12, name: "wx-wizard-verify", status: "active", created_at: 2 },
                // Same prefix as a platform mint, but never recorded by the
                // mint ledger: it must still count as the user's own key.
                { id: 13, name: "wanxing:user-named", status: "active", created_at: 3 },
              ]
            : [];
        },
        async deleteUserApiKey(id) { this.deleted.push(Number(id)); return true; },
      },
    });
    const srv = http.createServer(app).listen(0);
    srv.once("listening", () => resolve({ wired, srv, base: `http://127.0.0.1:${srv.address().port}`, packsSrv, logs, obsUrls, obsCalls }));
  }));
}

const H = { Authorization: `Bearer ${TOKEN}` };

test("console: gate, deployments list, pause/resume upsert, allowlist flow", async () => {
  const { wired, srv, base, packsSrv } = await harness();
  try {
    // gate
    assert.equal((await fetch(`${base}/api/wanxing/v1/console/deployments`)).status, 401);
    // deployments list (snapshot + enrichment)
    const list = await (await fetch(`${base}/api/wanxing/v1/console/deployments`, { headers: H })).json();
    assert.equal(list.deployments.length, 1);
    assert.equal(list.deployments[0].slug, slug);
    assert.equal(list.deployments[0].name, "S");
    assert.equal(list.deployments[0].paused, false);
    assert.equal(list.deployments[0].disabled, false, "missing is_enabled must read false, never a guess");

    // pause → registry metadata upsert
    const p = await fetch(`${base}/api/wanxing/v1/console/deployments/${slug}/pause`, { method: "POST", headers: H });
    assert.equal(p.status, 200);
    assert.equal((await p.json()).paused, true);
    assert.equal(registryWrites.length, 1);
    assert.equal(registryWrites[0].metadata.paused, true);

    // resume → upsert clears the flag
    await fetch(`${base}/api/wanxing/v1/console/deployments/${slug}/resume`, { method: "POST", headers: H });
    assert.equal(registryWrites.length, 2);
    assert.equal(registryWrites[1].metadata.paused, undefined);

    // allowlist: unknown sub2api account → structured 404
    const no = await fetch(`${base}/api/wanxing/v1/console/deployments/${slug}/callers`, {
      method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify({ email: "nobody@x.test" }),
    });
    assert.equal(no.status, 404);
    assert.equal((await no.json()).code, "NO_SUB2API_ACCOUNT");

    // add known → list → remove
    const add = await fetch(`${base}/api/wanxing/v1/console/deployments/${slug}/callers`, {
      method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify({ email: "Known@X.Test" }),
    });
    assert.equal(add.status, 200);
    assert.equal((await add.json()).caller.userId, 7);
    const listed = await (await fetch(`${base}/api/wanxing/v1/console/deployments/${slug}/callers`, { headers: H })).json();
    assert.equal(listed.callers.length, 1);
    assert.equal(listed.callers[0].email, "known@x.test");
    const del = await fetch(`${base}/api/wanxing/v1/console/deployments/${slug}/callers`, {
      method: "DELETE", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify({ userId: 7 }),
    });
    assert.equal(del.status, 200);
    const after = await (await fetch(`${base}/api/wanxing/v1/console/deployments/${slug}/callers`, { headers: H })).json();
    assert.equal(after.callers.length, 0);
  } finally {
    wired.close();
    await new Promise((r) => srv.close(r));
    await new Promise((r) => packsSrv.close(r));
  }
});

// ── fix-wanxing-console-browse: no silent truncation, unknown stays unknown ──
test("deployments: no 200-row cut; an unreachable registry reads unknown, never public/running", async () => {
  const many = Array.from({ length: 205 }, (_, i) => ({
    packId: `Pk${i + 1}`, agentId: "agent", version: 1, agentPath: `/packs/Pk${i + 1}/deployments/agent`,
  }));
  const { wired, srv, base, packsSrv } = await harness({ deploymentRows: many, registryFails: true });
  try {
    const list = await (await fetch(`${base}/api/wanxing/v1/console/deployments`, { headers: H })).json();
    assert.equal(list.deployments.length, 205, "every deployment is listed — no slice(0,200)");
    for (const d of list.deployments) {
      assert.equal(d.visibility, null, "unreachable registry must not read as public");
      assert.equal(d.paused, null, "unreachable registry must not read as running");
    }
  } finally {
    wired.close();
    await new Promise((r) => srv.close(r));
    await new Promise((r) => packsSrv.close(r));
  }
});

test("deployments: registry-disabled entry is surfaced as disabled, not a healthy row", async () => {
  const { wired, srv, base, packsSrv } = await harness({ disabledEntry: true });
  try {
    const list = await (await fetch(`${base}/api/wanxing/v1/console/deployments`, { headers: H })).json();
    assert.equal(list.deployments.length, 1);
    assert.equal(list.deployments[0].disabled, true, "registry-disabled entry must surface disabled:true");
    assert.equal(list.deployments[0].paused, false);
  } finally {
    wired.close();
    await new Promise((r) => srv.close(r));
    await new Promise((r) => packsSrv.close(r));
  }
});

// ── agent-service-config: the console's config proxy ────────────────────────

import { generateKeyPairSync, sign as nodeSign } from "node:crypto";

test("console config proxy: verified identity forwards the actor; the ops token has none", async () => {
  // Real-crypto identity (the logto test's recipe): a P-384 signer + JWKS.
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
  const jwk = publicKey.export({ format: "jwk" });
  jwk.kid = "k1";
  jwk.alg = "ES384";
  const b64u = (b) => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const rawRS = (der) => {
    const lenR = der[3];
    const r = der.slice(4, 4 + lenR);
    const lenS = der[5 + lenR];
    const s = der.slice(6 + lenR, 6 + lenR + lenS);
    const pad48 = (x0) => { let x = x0; while (x.length > 1 && x[0] === 0) x = x.slice(1); return Buffer.concat([Buffer.alloc(Math.max(0, 48 - x.length)), x]); };
    return Buffer.concat([pad48(r), pad48(s)]);
  };
  const EP = "https://auth.example.test";
  const APP = "app-console-cfg";
  const sign = (payload) => {
    const h = b64u(JSON.stringify({ alg: "ES384", typ: "JWT", kid: "k1" }));
    const p = b64u(JSON.stringify(payload));
    const sig = rawRS(nodeSign("sha384", Buffer.from(`${h}.${p}`), privateKey));
    return `${h}.${p}.${b64u(sig)}`;
  };
  const idToken = sign({
    iss: `${EP}/oidc`, aud: APP, exp: Math.floor(Date.now() / 1000) + 600,
    sub: "u1", email: "deployer@x.test",
  });

  const seen = [];
  const packsApp = express();
  packsApp.use(express.json());
  packsApp.get("/api/packs/internal/deployments", (req, res) => {
    if (req.headers.authorization !== "Bearer svc") return res.status(401).json({});
    res.json({ deployments: rows });
  });
  packsApp.get("/api/packs/internal/deployments/Pk1/agent/config", (req, res) => {
    if (req.headers.authorization !== "Bearer svc") return res.status(401).json({});
    seen.push({ method: "GET", actor: req.headers["x-acting-user"] ?? null });
    if (!req.headers["x-acting-user"]) return res.status(400).json({ error: "x-acting-user required" });
    res.json({ config: { model: { effective: "m-in", source: "declared" } }, effectiveWithinSecs: 300 });
  });
  packsApp.put("/api/packs/internal/deployments/Pk1/agent/config", (req, res) => {
    if (req.headers.authorization !== "Bearer svc") return res.status(401).json({});
    seen.push({ method: "PUT", actor: req.headers["x-acting-user"] ?? null, body: req.body });
    if (!req.headers["x-acting-user"]) return res.status(400).json({ error: "x-acting-user required" });
    res.json({ ok: true, config: req.body });
  });
  const packsSrv = http.createServer(packsApp).listen(0);
  await new Promise((r) => packsSrv.once("listening", r));

  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith("/oidc/jwks")) {
      return new Response(JSON.stringify({ keys: [jwk] }), { headers: { "Content-Type": "application/json" } });
    }
    if (url.startsWith("http://127.0.0.1:")) return fetch(url, init);
    if (url.startsWith("https://reg.internal/agent/")) return new Response("{}", { status: 404 });
    return new Response("{}", { status: 404 });
  };
  const app = express();
  registerWanxingRoutes(app, {
    dataRoot: path.join(tmp, `cfg-${Math.random().toString(36).slice(2)}`),
    env: {
      PACKS_INTERNAL_BASE_URL: `http://127.0.0.1:${packsSrv.address().port}`,
      AGENT_SERVING_REGISTRY_URL: "https://reg.internal",
      AGENT_SERVING_REGISTRY_TOKEN: "svc",
      FLEET_OBSERVER_TOKEN: TOKEN,
      WANXING_LOGTO_ENDPOINT: EP,
      WANXING_LOGTO_APP_ID: APP,
      WANXING_CONSOLE_ALLOWLIST: "deployer@x.test",
    },
    fetchImpl,
  });
  const srv = http.createServer(app).listen(0);
  await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const url = `${base}/api/wanxing/v1/console/deployments/${slug}/config`;
  try {
    // Ops service token: gated in, but no actor → 400 (config is identity-only).
    const asOps = await fetch(url, { headers: H });
    assert.equal(asOps.status, 400);
    // Verified identity: read + write pass through with the actor attached.
    const read = await fetch(url, { headers: { Authorization: `Bearer ${idToken}` } });
    assert.equal(read.status, 200);
    assert.equal((await read.json()).config.model.effective, "m-in");
    const write = await fetch(url, {
      method: "PUT",
      headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "m-in", budgetMinutes: 12 }),
    });
    assert.equal(write.status, 200);
    assert.deepEqual(seen, [
      { method: "GET", actor: "deployer@x.test" },
      { method: "PUT", actor: "deployer@x.test", body: { model: "m-in", budgetMinutes: 12 } },
    ]);
    // Anonymous stays out at the console gate.
    assert.equal((await fetch(url)).status, 401);
  } finally {
    await new Promise((r) => srv.close(r));
    await new Promise((r) => packsSrv.close(r));
  }
});

// ── fleet-ownership-gates: scoped list, non-deployer refusals, ops full view ─

test("fleet ownership gates: list scoping, non-deployer 403s, deployer round-trip, ops unaffected", async () => {
  const ownRows = [
    { packId: "POW", agentId: "alpha", version: 1, agentPath: "/packs/POW/deployments/alpha", deployedBy: "owner@x.test" },
    { packId: "POT", agentId: "beta", version: 1, agentPath: "/packs/POT/deployments/beta", deployedBy: "Other@X.Test" },
    { packId: "POD", agentId: "legacy", version: 1, agentPath: "/packs/POD/deployments/legacy" },
  ];
  const ownSlug = slugFor(ownRows[0].agentPath);

  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
  const jwk = publicKey.export({ format: "jwk" });
  jwk.kid = "k1";
  jwk.alg = "ES384";
  const b64u = (b) => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const rawRS = (der) => {
    const lenR = der[3];
    const r = der.slice(4, 4 + lenR);
    const lenS = der[5 + lenR];
    const s = der.slice(6 + lenR, 6 + lenR + lenS);
    const pad48 = (x0) => { let x = x0; while (x.length > 1 && x[0] === 0) x = x.slice(1); return Buffer.concat([Buffer.alloc(Math.max(0, 48 - x.length)), x]); };
    return Buffer.concat([pad48(r), pad48(s)]);
  };
  const sign = (email) => {
    const h = b64u(JSON.stringify({ alg: "ES384", typ: "JWT", kid: "k1" }));
    const p = b64u(JSON.stringify({
      iss: "https://auth.example.test/oidc", aud: "app-own", exp: Math.floor(Date.now() / 1000) + 600,
      sub: `u-${email}`, email,
    }));
    const sig = rawRS(nodeSign("sha384", Buffer.from(`${h}.${p}`), privateKey));
    return `${h}.${p}.${b64u(sig)}`;
  };
  const asOwner = { Authorization: `Bearer ${sign("owner@x.test")}` };
  const asRival = { Authorization: `Bearer ${sign("rival@x.test")}` };

  const writes = [];
  const packsApp = express();
  packsApp.get("/api/packs/internal/deployments", (req, res) => {
    if (req.headers.authorization !== "Bearer svc") return res.status(401).json({});
    res.json({ deployments: ownRows });
  });
  const packsSrv = http.createServer(packsApp).listen(0);
  await new Promise((r) => packsSrv.once("listening", r));

  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith("/oidc/jwks")) return new Response(JSON.stringify({ keys: [jwk] }), { headers: { "Content-Type": "application/json" } });
    if (url.startsWith("http://127.0.0.1:")) return fetch(url, init);
    if (url.startsWith("https://reg.internal/api/agents/packs/POW")) {
      if (init.method === "PUT") writes.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ name: "A", visibility: "public", metadata: {} }), { headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 404 });
  };
  const app = express();
  const wired = registerWanxingRoutes(app, {
    dataRoot: path.join(tmp, `own-${Math.random().toString(36).slice(2)}`),
    env: {
      PACKS_INTERNAL_BASE_URL: `http://127.0.0.1:${packsSrv.address().port}`,
      AGENT_SERVING_REGISTRY_URL: "https://reg.internal",
      AGENT_SERVING_REGISTRY_TOKEN: "svc",
      FLEET_OBSERVER_TOKEN: TOKEN,
      WANXING_LOGTO_ENDPOINT: "https://auth.example.test",
      WANXING_LOGTO_APP_ID: "app-own",
      WANXING_CONSOLE_ALLOWLIST: "owner@x.test,rival@x.test",
    },
    fetchImpl,
  });
  const srv = http.createServer(app).listen(0);
  await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const dep = `${base}/api/wanxing/v1/console/deployments`;
  try {
    // Scoping: the verified identity sees only its own row (case-insensitive
    // deployedBy match); rows without a deployer never surface to identities.
    const mine = (await (await fetch(dep, { headers: asOwner })).json()).deployments;
    assert.equal(mine.length, 1);
    assert.equal(mine[0].slug, ownSlug);
    // Ops keeps the full fleet view, deployer-less rows included.
    const all = (await (await fetch(dep, { headers: H })).json()).deployments;
    assert.equal(all.length, 3);

    // Non-deployer refusals: pause and every allowlist verb 403 with zero
    // side effects on the registry.
    assert.equal((await fetch(`${dep}/${ownSlug}/pause`, { method: "POST", headers: asRival })).status, 403);
    assert.equal((await fetch(`${dep}/${ownSlug}/resume`, { method: "POST", headers: asRival })).status, 403);
    assert.equal((await fetch(`${dep}/${ownSlug}/callers`, { headers: asRival })).status, 403);
    assert.equal((await fetch(`${dep}/${ownSlug}/callers`, {
      method: "POST", headers: { ...asRival, "Content-Type": "application/json" }, body: JSON.stringify({ email: "known@x.test" }),
    })).status, 403);
    assert.equal((await fetch(`${dep}/${ownSlug}/callers`, {
      method: "DELETE", headers: { ...asRival, "Content-Type": "application/json" }, body: JSON.stringify({ userId: 7 }),
    })).status, 403);
    assert.equal(writes.length, 0);

    // Deployer round-trip: pause succeeds and writes registry metadata.
    const p = await fetch(`${dep}/${ownSlug}/pause`, { method: "POST", headers: asOwner });
    assert.equal(p.status, 200);
    assert.equal((await p.json()).paused, true);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].metadata.paused, true);
    // Deployer allowlist read opens.
    assert.equal((await fetch(`${dep}/${ownSlug}/callers`, { headers: asOwner })).status, 200);

    // Ops credential still acts on any deployment.
    assert.equal((await fetch(`${dep}/${ownSlug}/resume`, { method: "POST", headers: H })).status, 200);
    assert.equal(writes.length, 2);
    assert.equal(writes[1].metadata.paused, undefined);
  } finally {
    wired.close();
    await new Promise((r) => srv.close(r));
    await new Promise((r) => packsSrv.close(r));
  }
});

// ── deployment memory proxy (add-memory-visibility-console) ─────────────────

test("deployment memory: owner passthrough with derived rootKey, rival 403 without forward, unconfigured 503, forget confirm", async () => {
  const memRows = [
    { packId: "MEM1", agentId: "sage", version: 1, agentPath: "/packs/MEM1/deployments/sage", deployedBy: "sage@x.test" },
  ];
  const memSlug = slugFor(memRows[0].agentPath);

  const memCalls = [];
  const memApp = express();
  memApp.get("/memory", (req, res) => {
    memCalls.push({ kind: "read", rootKey: req.query.rootKey, layer: req.query.layer ?? null });
    if (req.headers.authorization !== "Bearer fdm-plat") return res.status(401).json({ error: "unauthorized" });
    res.json({ items: [{ path: "sage/experiences/e1.md", title: "排障经验", layer: "L2", project: "sage", sources: [], ts: "2026-10-23T00:00:00Z" }], offset: 0, limit: 50 });
  });
  memApp.post("/forget", express.json({ limit: "4kb" }), (req, res) => {
    memCalls.push({ kind: "forget", rootKey: req.body?.rootKey, path: req.body?.path, confirm: req.body?.confirm });
    if (req.body?.confirm !== true) return res.status(400).json({ error: "confirm_required" });
    res.json({ forgotten: req.body.path });
  });
  const memSrv = http.createServer(memApp).listen(0);
  await new Promise((r) => memSrv.once("listening", r));

  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
  const jwk = publicKey.export({ format: "jwk" });
  jwk.kid = "k1";
  jwk.alg = "ES384";
  const b64u = (b) => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const rawRS = (der) => {
    const lenR = der[3];
    const r = der.slice(4, 4 + lenR);
    const lenS = der[5 + lenR];
    const s = der.slice(6 + lenR, 6 + lenR + lenS);
    const pad48 = (x0) => { let x = x0; while (x.length > 1 && x[0] === 0) x = x.slice(1); return Buffer.concat([Buffer.alloc(Math.max(0, 48 - x.length)), x]); };
    return Buffer.concat([pad48(r), pad48(s)]);
  };

  const sign = (email) => {
    const h = b64u(JSON.stringify({ alg: "ES384", typ: "JWT", kid: "k1" }));
    const p = b64u(JSON.stringify({
      iss: "https://auth.example.test/oidc", aud: "app-own", exp: Math.floor(Date.now() / 1000) + 600,
      sub: `u-${email}`, email,
    }));
    return `${h}.${p}.${b64u(rawRS(nodeSign("sha384", Buffer.from(`${h}.${p}`), privateKey)))}`;
  };
  const asSage = { Authorization: `Bearer ${sign("sage@x.test")}`, "Content-Type": "application/json" };
  const asRival = { Authorization: `Bearer ${sign("rival@x.test")}`, "Content-Type": "application/json" };

  const packsApp = express();
  packsApp.get("/api/packs/internal/deployments", (req, res) => {
    if (req.headers.authorization !== "Bearer svc") return res.status(401).json({});
    res.json({ deployments: memRows });
  });
  const packsSrv = http.createServer(packsApp).listen(0);
  await new Promise((r) => packsSrv.once("listening", r));

  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith("/oidc/jwks")) return new Response(JSON.stringify({ keys: [jwk] }), { headers: { "Content-Type": "application/json" } });
    if (url.startsWith("http://127.0.0.1:")) return fetch(url, init);
    return new Response("{}", { status: 404 });
  };
  const app = express();
  const wiredMem = registerWanxingRoutes(app, {
    dataRoot: path.join(tmp, `mem-${Math.random().toString(36).slice(2)}`),
    env: {
      PACKS_INTERNAL_BASE_URL: `http://127.0.0.1:${packsSrv.address().port}`,
      AGENT_SERVING_REGISTRY_URL: "https://reg.internal",
      AGENT_SERVING_REGISTRY_TOKEN: "svc",
      FLEET_OBSERVER_TOKEN: TOKEN,
      WANXING_LOGTO_ENDPOINT: "https://auth.example.test",
      WANXING_LOGTO_APP_ID: "app-own",
      WANXING_CONSOLE_ALLOWLIST: "sage@x.test,rival@x.test",
      FD_MEMORY_URL: `http://127.0.0.1:${memSrv.address().port}`,
      FD_MEMORY_PLATFORM_TOKEN: "fdm-plat",
    },
    fetchImpl,
  });
  const srv = http.createServer(app).listen(0);
  await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  // owner read: forwarded with the row-derived rootKey, body transparent
  const rd = await fetch(`${base}/api/wanxing/v1/console/deployments/${memSlug}/memory?layer=L2`, { headers: asSage });
  assert.equal(rd.status, 200);
  const doc = await rd.json();
  assert.equal(doc.items.length, 1);
  assert.equal(doc.items[0].layer, "L2");
  const readCall = memCalls.find((c) => c.kind === "read");
  assert.equal(readCall.rootKey, "d-MEM1", "rootKey derives from the verified row");
  assert.equal(readCall.layer, "L2");

  // rival: 403 from the owner gate, ZERO fleet-memory traffic
  const before = memCalls.length;
  const denied = await fetch(`${base}/api/wanxing/v1/console/deployments/${memSlug}/memory`, { headers: asRival });
  assert.equal(denied.status, 403);
  assert.equal(memCalls.length, before, "no forward on refusal");

  // forget without confirm: forwarded, fd-memory refuses 400 (facade does not invent a confirm)
  const nf = await fetch(`${base}/api/wanxing/v1/console/deployments/${memSlug}/memory/forget`, { method: "POST", headers: asSage, body: JSON.stringify({ path: "sage/experiences/e1.md" }) });
  assert.equal(nf.status, 400);
  // forget with confirm: forwarded, ok
  const ok = await fetch(`${base}/api/wanxing/v1/console/deployments/${memSlug}/memory/forget`, { method: "POST", headers: asSage, body: JSON.stringify({ path: "sage/experiences/e1.md", confirm: true }) });
  const okDoc = await ok.json();
  if (!okDoc.forgotten) console.log("forget resp:", ok.status, JSON.stringify(okDoc));
  assert.equal(okDoc.forgotten, "sage/experiences/e1.md");
  const forgetCall = memCalls.find((c) => c.kind === "forget" && c.confirm === true);
  assert.equal(forgetCall.rootKey, "d-MEM1");
  wiredMem.close();
  await new Promise((r) => srv.close(r));
  memSrv.close();
  packsSrv.close();
});

test("deployment memory: unconfigured seam responds 503 MEMORY_LANE_UNCONFIGURED", async () => {
  const rows = [{ packId: "MEM2", agentId: "s2", version: 1, agentPath: "/packs/MEM2/deployments/s2" }];
  const slug2 = slugFor(rows[0].agentPath);
  const packsApp = express();
  packsApp.get("/api/packs/internal/deployments", (req, res) => {
    if (req.headers.authorization !== "Bearer svc") return res.status(401).json({});
    res.json({ deployments: rows });
  });
  const packsSrv = http.createServer(packsApp).listen(0);
  await new Promise((r) => packsSrv.once("listening", r));
  const app = express();
  const wiredMemU = registerWanxingRoutes(app, {
    dataRoot: path.join(tmp, `memu-${Math.random().toString(36).slice(2)}`),
    env: {
      PACKS_INTERNAL_BASE_URL: `http://127.0.0.1:${packsSrv.address().port}`,
      AGENT_SERVING_REGISTRY_URL: "https://reg.internal",
      AGENT_SERVING_REGISTRY_TOKEN: "svc",
      FLEET_OBSERVER_TOKEN: TOKEN,
      // no FD_MEMORY_URL/TOKEN — the seam is unconfigured
    },
    fetchImpl: async (url, init = {}) => {
      if (url.startsWith("http://127.0.0.1:")) return fetch(url, init);
      return new Response("{}", { status: 404 });
    },
  });
  const srv = http.createServer(app).listen(0);
  await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  // warm the bookkeeping snapshot (async refresh after register)
  for (let i = 0; i < 20; i++) {
    const w = await fetch(`${base}/api/wanxing/v1/console/deployments`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    const wd = await w.json().catch(() => ({}));
    if (i === 19) console.log("warm list final:", w.status, JSON.stringify(wd).slice(0, 200));
    if ((wd.deployments ?? []).some((d) => d.slug === slug2)) break;
    await new Promise((r2) => setTimeout(r2, 100));
  }
  const r = await fetch(`${base}/api/wanxing/v1/console/deployments/${slug2}/memory`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  const udoc = await r.json();
  if (r.status !== 503) console.log("unconfigured resp:", r.status, JSON.stringify(udoc).slice(0, 120));
  assert.equal(r.status, 503);
  assert.equal(udoc.error.code, "MEMORY_LANE_UNCONFIGURED");
  wiredMemU.close();
  await new Promise((r) => srv.close(r));
  packsSrv.close();
});

// ── 3.4 两扇门读同一件事（unify-wanxing-shared-semantics）────────────────────
//
// 暂停只写一个字段 `metadata.paused`，但有两扇门写它：萬星控制台（这里）与壹座
// packs 面的 setAgentPaused。写的那半已经被契约夹具钉住了；这条钉的是**读的那半**：
// 壹座写进 registry 的事实，萬星控制台读面必须认出来，反之亦然——否则就是"一个事实、
// 两张脸、相反答案"，和当初 chatability 那个 bug 同一类。

test("3.4 two doors observe one fact: whatever the registry says, the console read face agrees", async () => {
  const packsApp = express();
  packsApp.get("/api/packs/internal/deployments", (_req, res) => res.json({ deployments: rows }));
  const packsSrv = http.createServer(packsApp).listen(0);
  await new Promise((r) => packsSrv.once("listening", r));

  // A registry that REMEMBERS what it was told (the other harness returns a fixed
  // entry, which cannot show that a read face reflects a foreign write).
  let stored = { name: "S", visibility: "public", metadata: { paused: true } }; // ← 壹座已经暂停过
  const writes = [];
  const fetchImpl = async (url, init = {}) => {
    if (url.startsWith("http://127.0.0.1:")) return fetch(url, init);
    if (url.includes("/api/agents")) {
      if (init.method === "PUT" || init.method === "POST") {
        writes.push(JSON.parse(init.body));
        stored = JSON.parse(init.body);
      }
      return new Response(JSON.stringify(stored), { headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 404 });
  };

  const app = express();
  const wired = registerWanxingRoutes(app, {
    dataRoot: path.join(tmp, `d-two-door-${Math.random().toString(36).slice(2)}`),
    env: {
      PACKS_INTERNAL_BASE_URL: `http://127.0.0.1:${packsSrv.address().port}`,
      AGENT_SERVING_REGISTRY_URL: "https://reg.internal",
      AGENT_SERVING_REGISTRY_TOKEN: "svc",
      FLEET_OBSERVER_TOKEN: TOKEN,
    },
    fetchImpl,
    sub2api: { degraded: () => false, async findUserByEmail() { return null; } },
  });
  const srv = http.createServer(app).listen(0);
  await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const listPaused = async () =>
    (await (await fetch(`${base}/api/wanxing/v1/console/deployments`, { headers: H })).json())
      .deployments[0].paused;

  try {
    // 壹座 wrote paused:true → 萬星 reads true, without writing anything itself.
    assert.equal(await listPaused(), true, "a pause written by the other door must be visible here");
    assert.equal(writes.length, 0, "reading must not write");

    // 萬星 resumes → the entry loses the key (not `false`), and both faces agree.
    await fetch(`${base}/api/wanxing/v1/console/deployments/${slug}/resume`, { method: "POST", headers: H });
    assert.equal("paused" in stored.metadata, false, "resume must DELETE the key for the other door too");
    assert.equal(await listPaused(), false);

    // 萬星 pauses → the other door now reads the same fact.
    await fetch(`${base}/api/wanxing/v1/console/deployments/${slug}/pause`, { method: "POST", headers: H });
    assert.equal(stored.metadata.paused, true, "the written entry is what 壹座 will read");
    assert.equal(await listPaused(), true);
  } finally {
    srv.close();
    packsSrv.close();
    wired.close?.();
  }
});

test("ops key lifecycle: list a deployer's keys, mark auto-minted, delete; identity refused", async () => {
  const { wired, srv, base, packsSrv, logs } = await harness();
  // Only the mint ledger confers "auto-minted" — key 11 is recorded as a
  // platform mint; 12 and 13 (which even carries the wanxing: name prefix)
  // are not, so they are user keys.
  wired.store.mintedKeyRecord({ keyId: 11, userId: 7 });
  const del = (path, headers = H) => fetch(`${base}/api/wanxing/v1/console/ops/keys/${path}`, { method: "DELETE", headers }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    const listed = await fetch(`${base}/api/wanxing/v1/console/ops/keys?email=known%40x.test`, { headers: H }).then(async (r) => ({ status: r.status, body: await r.json() }));
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.equal(listed.body.keys.length, 3);
    assert.equal(listed.body.keys.find((k) => k.id === 11).autoMinted, true);
    assert.equal(listed.body.keys.find((k) => k.id === 12).autoMinted, false);
    assert.equal(listed.body.keys.find((k) => k.id === 13).autoMinted, false, "a wanxing: name is not a mint record");

    // The id alone is not authority: no email scope is refused.
    assert.equal((await del("11")).status, 400, "an unscoped id delete is refused");
    // An id outside the named account (or an unknown account) is 404, not a delete.
    assert.equal((await del("11?email=nobody%40x.test")).status, 404, "unknown account");
    assert.equal((await del("999?email=known%40x.test")).status, 404, "id not in the account");
    const asIdentity = await del("11?email=known%40x.test", { Authorization: "Bearer some-id-token" });
    assert.ok([401, 403].includes(asIdentity.status), `identity must be refused, got ${asIdentity.status}`);

    // A user-created key is refused without force, and none of the above deleted anything.
    for (const id of [12, 13]) {
      const refused = await del(`${id}?email=known%40x.test`);
      assert.equal(refused.status, 409, `key ${id}: ${JSON.stringify(refused.body)}`);
      assert.equal(refused.body.code, "KEY_NOT_AUTO_MINTED");
    }
    const still = await fetch(`${base}/api/wanxing/v1/console/ops/keys?email=known%40x.test`, { headers: H }).then((r) => r.json());
    assert.deepEqual(still.keys.map((k) => k.id), [11, 12, 13], "refusals delete nothing");

    // Force is explicit and audited.
    const forced = await del("12?email=known%40x.test&force=1");
    assert.equal(forced.status, 200, JSON.stringify(forced.body));
    assert.equal(forced.body.audit.autoMinted, false);
    assert.equal(forced.body.audit.email, "known@x.test");
    assert.equal(forced.body.audit.userId, 7);
    assert.equal(forced.body.audit.keyId, 12);

    const automatic = await del("11?email=known%40x.test");
    assert.equal(automatic.status, 200, JSON.stringify(automatic.body));
    assert.equal(automatic.body.audit.autoMinted, true);
    assert.ok(logs.some((m) => m.includes("ops deleted key 11") && m.includes("known@x.test")), "successful delete is audited");
  } finally {
    await new Promise((res) => srv.close(res));
    await new Promise((res) => packsSrv.close(res));
  }
});

test("resource bill: SKU pricing from observer aggregates; collection off by default", async () => {
  delete process.env.WANXING_PRICE_MEM_GB_HOUR;
  delete process.env.WANXING_PRICE_STORAGE_GB_MONTH;
  delete process.env.WANXING_PRICE_RESIDENT_CPU_HOUR;
  delete process.env.WANXING_BILL_COLLECT;
  const { srv, base, packsSrv } = await harness();
  try {
    const r = await fetch(`${base}/api/wanxing/v1/console/resource-bill`, { headers: H });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.memRate, 0.003);
    assert.equal(b.storageRate, 0.05);
    assert.equal(b.cpuRate, 0.01);
    assert.equal(b.collectEnabled, false, "visibility only until explicitly enabled");
    const a = b.agents[0];
    assert.equal(a.memGbHours, 10);
    assert.equal(a.memUsd, 0.03, "10 GB·h × $0.003");
    assert.equal(a.cpuHours, 5);
    assert.equal(a.cpuUsd, 0.05, "5 CPU·h × $0.01");
    assert.equal(a.storageGbMonth, 2, "60 GB·days ÷ 30");
    assert.equal(a.storageUsd, 0.1, "2 GB·month × $0.05");
    assert.equal(b.totalUsd, 0.18);
  } finally {
    await new Promise((res) => srv.close(res));
    await new Promise((res) => packsSrv.close(res));
  }
});

// fix-wanxing-billing-read-honesty 1.1: hosted-workspace storage rows carry
// `deployer` (not an agentPath), so the identity allowlist used to drop them
// even though the collection path bills those GB. The deployer must SEE them.
test("resource bill: an identity sees its own workspace:<id> storage row (visible = charged)", async () => {
  const { createWanxingStore } = await import("../services/wanxing-facade/store.js");
  const { registerConsoleRoutes } = await import("../services/wanxing-facade/console.js");
  const store = createWanxingStore({ file: path.join(mkdtempSync(path.join(tmp, "rb-")), "wanxing.db") });
  // The viewer's own agent slug is slugFor("/packs/P/agent") = packs-p-agent.
  // Two of its turns are pending: one fully priced (tokens+cpu at the frozen
  // rates), one missing its token counts (unpriced, never folded in as 0).
  store.usageInsert({ id: "wu_own_1", callerId: 7, agentSlug: "packs-p-agent", startedAt: 0, endedAt: 120_000, durationMs: 120_000, outcome: "ok", minutesBilled: 2, rateUsd: 0.5, settlementStatus: "pending", tokensIn: 50, tokensOut: 50, cpuMs: 1000 });
  store.usageInsert({ id: "wu_own_2", callerId: 7, agentSlug: "packs-p-agent", startedAt: 0, endedAt: 60_000, durationMs: 60_000, outcome: "ok", minutesBilled: 1, rateUsd: 0.5, settlementStatus: "pending" });
  // Another tenant's pending row: the identity must not see it.
  store.usageInsert({ id: "wu_other", callerId: 9, agentSlug: "packs-other-agent", startedAt: 0, endedAt: 60_000, durationMs: 60_000, outcome: "ok", minutesBilled: 10, rateUsd: 0.5, settlementStatus: "pending" });
  const app = express();
  registerConsoleRoutes(app, {
    requireToken: () => false,
    rates: { tokenRateUsd: 0.01, cpuRateUsd: 0.02 },
    logtoAuth: { configured: true, verifyIdToken: async (t) => (t === "dep-token" ? { email: "Dep@X.test" } : null) },
    // `slug` here is deliberately NOT the catalog identity: pending scope must
    // derive it with slugFor(agentPath), the same rule listDeployments uses.
    bookkeeping: { rows: async () => [{ agentPath: "/packs/P/agent", slug: "wrong-slug", deployedBy: "dep@x.test" }], resolve: async () => null },
    store,
    sub2api: null,
    registryFetch: async () => new Response("{}", { headers: { "Content-Type": "application/json" } }),
    observerFetch: async () => new Response(JSON.stringify({ agents: [
      { agent: "/packs/P/agent", mem_gb_hours: 2, cpu_hours: 0, storage_gb_days: 0, hours_with_data: 10, days_with_data: 0, deployer: null },
      { agent: "workspace:ws-1", mem_gb_hours: 0, cpu_hours: 0, storage_gb_days: 150, hours_with_data: 0, days_with_data: 30, deployer: "Dep@X.test" },
      { agent: "workspace:ws-orphan", mem_gb_hours: 0, cpu_hours: 0, storage_gb_days: 30, hours_with_data: 0, days_with_data: 30, deployer: null },
      { agent: "/packs/Other/agent", mem_gb_hours: 0, cpu_hours: 0, storage_gb_days: 0, hours_with_data: 0, days_with_data: 0, deployer: null },
    ] }), { headers: { "Content-Type": "application/json" } }),
  });
  const srv = http.createServer(app).listen(0);
  await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const r = await fetch(`${base}/api/wanxing/v1/console/resource-bill`, { headers: { Authorization: "Bearer dep-token" } });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.deepEqual(b.agents.map((a) => a.agent).sort(), ["/packs/P/agent", "workspace:ws-1"]);
    assert.equal(b.agents.find((a) => a.agent === "workspace:ws-1").storageGbMonth, 5, "150 GB·days ÷ 30 = the same GB the collector charges");
    // Negative arms: the orphan workspace row and another deployer's agent stay hidden.
    assert.equal(b.agents.some((a) => a.agent === "workspace:ws-orphan"), false);
    assert.equal(b.agents.some((a) => a.agent === "/packs/Other/agent"), false);
    // Pending is tenant-scoped and priced by the same helper as /status:
    // 2 min × $0.5 + 100 tokens × $0.01 + 1 CPU-second × $0.02 = $2.02.
    // The second own row has no token counts → counted as unpriced, not $0.
    assert.deepEqual(b.pending, { count: 2, usd: 2.02, unpriced: 1, status: "pending" });
  } finally {
    await new Promise((res) => srv.close(res));
    store.close();
  }
});

// ── unify-wanxing-cost-truth: null-safe total, coverage, live pending ───────
test("resource bill: totalUsd skips unsampled SKUs and reports coverage + pending", async () => {
  const { createWanxingStore } = await import("../services/wanxing-facade/store.js");
  const { registerConsoleRoutes } = await import("../services/wanxing-facade/console.js");
  const store = createWanxingStore({ file: path.join(mkdtempSync(path.join(tmp, "rb2-")), "wanxing.db") });
  // One pending turn: 2 minutes at $0.5.
  store.usageInsert({ id: "wu_pend", callerId: 7, agentSlug: "a1", startedAt: 0, endedAt: 120_000, durationMs: 120_000, outcome: "ok", minutesBilled: 2, rateUsd: 0.5, settlementStatus: "pending" });
  const app = express();
  registerConsoleRoutes(app, {
    requireToken: () => true, // ops view
    logtoAuth: { configured: false, verifyIdToken: async () => null },
    bookkeeping: { rows: async () => [], resolve: async () => null },
    store,
    sub2api: null,
    registryFetch: async () => new Response("{}", { headers: { "Content-Type": "application/json" } }),
    observerFetch: async () => new Response(JSON.stringify({ agents: [
      { agent: "a1", mem_gb_hours: 10, cpu_hours: 0, storage_gb_days: 0, hours_with_data: 10, days_with_data: 0 },
      { agent: "a2", mem_gb_hours: 0, cpu_hours: 0, storage_gb_days: 30, hours_with_data: 0, days_with_data: 30 },
    ] }), { headers: { "Content-Type": "application/json" } }),
  });
  const srv = http.createServer(app).listen(0);
  await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const saved = ["WANXING_PRICE_MEM_GB_HOUR", "WANXING_PRICE_STORAGE_GB_MONTH", "WANXING_PRICE_RESIDENT_CPU_HOUR"].map((k) => [k, process.env[k]]);
  for (const [k] of saved) delete process.env[k];
  try {
    const b = await (await fetch(`${base}/api/wanxing/v1/console/resource-bill`, { headers: { Authorization: "Bearer ops" } })).json();
    // a1 mem 10 GB·h × .003 = .03; a2 storage 1 GB·month × .05 = .05; cpu unsampled.
    assert.equal(b.totalUsd, 0.08);
    assert.deepEqual(b.coverage.mem, { have: 1, total: 2 });
    assert.deepEqual(b.coverage.cpu, { have: 1, total: 2 });
    assert.deepEqual(b.coverage.storage, { have: 1, total: 2 });
    assert.deepEqual(b.pending, { count: 1, usd: 1, unpriced: 0, status: "pending" });
  } finally {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise((res) => srv.close(res));
    store.close();
  }
});

// ── managed infra plane (契约纳管 v0): console-gated read-only forward ──────
test("managed infra: console forwards the read-only list under the gate; refresh never reaches the observer", async () => {
  const { srv, base, packsSrv, obsUrls } = await harness();
  try {
    assert.equal((await fetch(`${base}/api/fleet/v1/managed-infra`)).status, 401);
    const r = await fetch(`${base}/api/fleet/v1/managed-infra?refresh=1`, { headers: H });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.summary.healthy, 1);
    assert.equal(body.objects[0].id, "agent-runner-fleet");
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/managed-infra",
      "browser reads drop the refresh query — opening a panel is not a probe");
    const one = await fetch(`${base}/api/fleet/v1/managed-infra/agent-runner-fleet`, { headers: H });
    assert.equal(one.status, 200);
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/managed-infra/agent-runner-fleet");
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane (AI 运行面 v1): console-gated reads + lifecycle actions ────
test("runtime plane: console forwards workload/lease reads under the gate and lifecycle actions with the console actor", async () => {
  const { srv, base, packsSrv, obsUrls, obsCalls } = await harness();
  try {
    assert.equal((await fetch(`${base}/api/fleet/v1/workloads`)).status, 401);
    assert.equal((await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/pause`, { method: "POST" })).status, 401);

    const list = await fetch(`${base}/api/fleet/v1/workloads`, { headers: H });
    assert.equal(list.status, 200);
    assert.equal((await list.json()).workloads[0].id, "wx-demo");

    const leases = await fetch(`${base}/api/fleet/v1/leases?status=active`, { headers: H });
    assert.equal(leases.status, 200);
    assert.equal((await leases.json()).summary.leaked_active, 0);
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/leases?status=active");

    const paused = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/pause`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json" },
      body: JSON.stringify({ reason: "maint" }),
    });
    assert.equal(paused.status, 200);
    assert.equal((await paused.json()).status, "paused");
    const call = obsCalls.at(-1);
    assert.equal(call.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/pause");
    assert.equal(call.method, "POST");
    assert.equal(call.headers["x-wanxing-actor"], "console");
    assert.equal(call.headers.Authorization, `Bearer ${TOKEN}`, "observer service credential is swapped in by the facade");
    assert.deepEqual(JSON.parse(call.body), { reason: "maint" });

    const retired = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/retire`, { method: "POST", headers: H });
    assert.equal(retired.status, 200);
    assert.equal((await retired.json()).status, "retired");
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v2: invocation trace reads + console self-service declaration ──
test("runtime plane v2: console forwards invocation trace query and accepts self-service declaration with console actor", async () => {
  const { srv, base, packsSrv, obsUrls, obsCalls } = await harness();
  try {
    // Gate: both new surfaces refuse unauthenticated requests.
    assert.equal((await fetch(`${base}/api/fleet/v1/workloads/wx-demo/invocations`)).status, 401);
    assert.equal((await fetch(`${base}/api/wanxing/v1/console/workloads`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "wx-new" }),
    })).status, 401);

    // Trace read: query string is preserved end-to-end and the observer credential is swapped in.
    const trace = await fetch(`${base}/api/fleet/v1/workloads/wx-demo/invocations?limit=5&outcome=ok&tenant=platform`, { headers: H });
    assert.equal(trace.status, 200);
    const tj = await trace.json();
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/workloads/wx-demo/invocations?limit=5&outcome=ok&tenant=platform");
    const tc = obsCalls.at(-1);
    assert.equal(tc.method, "GET");
    assert.equal(tc.headers.Authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(tj.filters, { outcome: "ok", tenant: "platform" });
    assert.equal(tj.invocations[0].duration_ms, 42);
    assert.equal(tj.invocations[0].cost.usd, null);

    // Self-service declaration: body passed through verbatim under the console gate,
    // actor is forced to the console identity even if the client tries to spoof it.
    const declaration = {
      id: "wx-self", display_name: "Self Service", kind: "mcp-tool", owner: "team-a", tenant: "team-a",
      entry_url: "http://svc.ns.svc.cluster.local:8080", requirements: { health_url: "/health", timeout_ms: 5000 }, unit_price_usd: 0.001,
    };
    const created = await fetch(`${base}/api/wanxing/v1/console/workloads`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify(declaration),
    });
    assert.equal(created.status, 201);
    const cj = await created.json();
    assert.equal(cj.id, "wx-self");
    assert.equal(cj.status, "online");
    assert.equal(cj.entry.stable_path, "/api/fleet/v1/workloads/wx-self/entry");
    const dc = obsCalls.at(-1);
    assert.equal(dc.url, "https://obs.internal/api/fleet/v1/workloads");
    assert.equal(dc.method, "POST");
    assert.equal(dc.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(dc.headers["x-wanxing-actor"], "console", "facade sets the actor, never trusts a client-supplied one");
    assert.deepEqual(JSON.parse(dc.body), declaration);

    // Validation failure is the observer's own 400 passthrough with details intact.
    const bad = await fetch(`${base}/api/wanxing/v1/console/workloads`, {
      method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify({ id: "" }),
    });
    assert.equal(bad.status, 400);
    const bj = await bad.json();
    assert.equal(bj.error.code, "INVALID_DECLARATION");
    assert.ok(Array.isArray(bj.error.details) && bj.error.details.length === 1);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v4: versions + caller credentials under the console gate ───
test("runtime plane v4: console forwards version publish/retire and caller key issue/revoke with the console actor", async () => {
  const { srv, base, packsSrv, obsCalls } = await harness();
  try {
    assert.equal((await fetch(`${base}/api/fleet/v1/workloads/wx-demo/versions`)).status, 401);
    assert.equal((await fetch(`${base}/api/fleet/v1/workloads/wx-demo/keys`)).status, 401);
    assert.equal((await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/versions`, { method: "POST" })).status, 401);

    const versions = await fetch(`${base}/api/fleet/v1/workloads/wx-demo/versions`, { headers: H });
    assert.equal(versions.status, 200);
    assert.equal((await versions.json()).active_version, "v2");
    const keys = await fetch(`${base}/api/fleet/v1/workloads/wx-demo/keys`, { headers: H });
    assert.equal(keys.status, 200);
    assert.equal((await keys.json()).keys[0].pinned_version, "v1");

    const published = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/versions`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ version: "v3", entry_url: "http://v3" }),
    });
    assert.equal(published.status, 201);
    assert.equal((await published.json()).active_version, "v3");
    const pc = obsCalls.at(-1);
    assert.equal(pc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/versions");
    assert.equal(pc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(pc.body), { version: "v3", entry_url: "http://v3" });

    const retired = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/versions/v1/retire`, {
      method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify({}),
    });
    assert.equal(retired.status, 200);
    assert.equal((await retired.json()).changed, true);
    assert.equal(obsCalls.at(-1).url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/versions/v1/retire");

    const issued = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/keys`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ label: "caller-b", pinned_version: "v2" }),
    });
    assert.equal(issued.status, 201);
    const ij = await issued.json();
    assert.equal(ij.key, "wxk_new_secret_value");
    assert.equal(ij.label, "caller-b");
    const kc = obsCalls.at(-1);
    assert.equal(kc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/keys");
    assert.equal(kc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(kc.body), { label: "caller-b", pinned_version: "v2" });

    const revoked = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/keys/wkey_1/revoke`, {
      method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify({}),
    });
    assert.equal(revoked.status, 200);
    assert.equal((await revoked.json()).key.active, false);
    assert.equal(obsCalls.at(-1).url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/keys/wkey_1/revoke");
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v5: SLA readout, settlements, dispute under the console gate ─
test("runtime plane v5: console forwards SLA readout, settlement create/detail and dispute with the console actor", async () => {
  const { srv, base, packsSrv, obsCalls, obsUrls } = await harness();
  try {
    assert.equal((await fetch(`${base}/api/fleet/v1/workloads/wx-demo/sla`)).status, 401);
    assert.equal((await fetch(`${base}/api/fleet/v1/workloads/wx-demo/settlements`)).status, 401);
    assert.equal((await fetch(`${base}/api/fleet/v1/workloads/wx-demo/settlements/stl_1`)).status, 401);
    assert.equal((await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/settlements`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/invocations/inv-1/dispute`, { method: "POST" })).status, 401);

    const sla = await fetch(`${base}/api/fleet/v1/workloads/wx-demo/sla?window_hours=2`, { headers: H });
    assert.equal(sla.status, 200);
    assert.equal((await sla.json()).sla_window.window_hours, 2);
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/workloads/wx-demo/sla?window_hours=2");

    const list = await fetch(`${base}/api/fleet/v1/workloads/wx-demo/settlements?limit=5`, { headers: H });
    assert.equal(list.status, 200);
    assert.equal((await list.json()).settlements[0].id, "stl_1");
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/workloads/wx-demo/settlements?limit=5");

    const detail = await fetch(`${base}/api/fleet/v1/workloads/wx-demo/settlements/stl_1`, { headers: H });
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).settlement.frozen, true);
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/workloads/wx-demo/settlements/stl_1");

    const created = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/settlements`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ note: "monthly" }),
    });
    assert.equal(created.status, 201);
    const cj = await created.json();
    assert.equal(cj.reconciliation.matches_amount, true);
    const cc = obsCalls.at(-1);
    assert.equal(cc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/settlements");
    assert.equal(cc.method, "POST");
    assert.equal(cc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(cc.body), { note: "monthly" });

    const disputed = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/invocations/inv-1/dispute`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ reason: "meter mismatch" }),
    });
    assert.equal(disputed.status, 200);
    assert.equal((await disputed.json()).affected_settlements[0].status, "frozen");
    const dc = obsCalls.at(-1);
    assert.equal(dc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/invocations/inv-1/dispute");
    assert.equal(dc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(dc.body), { reason: "meter mismatch" });
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v6: listing review + public catalog/playground + retire advice ─
test("runtime plane v6: console gate covers listing review/retire, while public catalog + playground proxy with the service credential", async () => {
  const { srv, base, packsSrv, obsCalls, obsUrls } = await harness();
  try {
    // Gated surfaces refuse unauthenticated reads/writes.
    assert.equal((await fetch(`${base}/api/fleet/v1/listings`)).status, 401);
    assert.equal((await fetch(`${base}/api/fleet/v1/catalog/workloads`)).status, 401);
    assert.equal((await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/listing/submit`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/listing/approve`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/listing/reject`, { method: "POST" })).status, 401);

    const listings = await fetch(`${base}/api/fleet/v1/listings?status=pending`, { headers: H });
    assert.equal(listings.status, 200);
    assert.equal((await listings.json()).listings[0].workload_id, "wx-demo");
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/listings?status=pending");

    const consoleCatalog = await fetch(`${base}/api/fleet/v1/catalog/workloads`, { headers: H });
    assert.equal(consoleCatalog.status, 200);
    assert.equal((await consoleCatalog.json()).workloads[0].id, "wx-demo");
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/catalog/workloads");

    const submit = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/listing/submit`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ description: "demo", category: "mcp-tool", calling_method: "POST entry", playground_path: "/echo", playground_method: "POST" }),
    });
    assert.equal(submit.status, 200);
    assert.equal((await submit.json()).listing.status, "pending");
    const sc = obsCalls.at(-1);
    assert.equal(sc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/listing/submit");
    assert.equal(sc.headers["x-wanxing-actor"], "console");
    assert.equal(JSON.parse(sc.body).description, "demo");

    const approve = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/listing/approve`, {
      method: "POST", headers: { ...H, "content-type": "application/json" }, body: "{}",
    });
    assert.equal(approve.status, 200);
    assert.equal((await approve.json()).listing.status, "approved");
    assert.equal(obsCalls.at(-1).url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/listing/approve");

    const reject = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/listing/reject`, {
      method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify({ reason: "缺少说明" }),
    });
    assert.equal(reject.status, 200);
    assert.equal((await reject.json()).listing.rejection_reason, "缺少说明");
    const rc = obsCalls.at(-1);
    assert.equal(rc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/listing/reject");
    assert.equal(rc.headers["x-wanxing-actor"], "console");

    // Public catalog + detail + playground need no console session; observer still
    // receives the facade's service credential, never leaked to the browser.
    const pubCatalog = await fetch(`${base}/api/wanxing/v1/catalog/workloads`);
    assert.equal(pubCatalog.status, 200);
    assert.equal((await pubCatalog.json()).workloads[0].playground.path, "/echo");
    const pc = obsCalls.at(-1);
    assert.equal(pc.url, "https://obs.internal/api/fleet/v1/catalog/workloads");
    assert.equal(pc.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(pubCatalog.headers.get("authorization"), null);

    const pubDetail = await fetch(`${base}/api/wanxing/v1/catalog/workloads/wx-demo`);
    assert.equal(pubDetail.status, 200);
    assert.equal((await pubDetail.json()).workload.id, "wx-demo");
    assert.equal(obsCalls.at(-1).url, "https://obs.internal/api/fleet/v1/catalog/workloads/wx-demo");

    const play = await fetch(`${base}/api/wanxing/v1/catalog/workloads/wx-demo/playground`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ payload: { hello: "v6" } }),
    });
    assert.equal(play.status, 200);
    const pj = await play.json();
    assert.equal(pj.trial, true);
    assert.equal(pj.billing.charged, false);
    assert.deepEqual(pj.body.echo, { hello: "v6" });
    const plc = obsCalls.at(-1);
    assert.equal(plc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/playground");
    assert.equal(plc.method, "POST");
    assert.equal(plc.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(plc.headers["x-wanxing-actor"], "public-playground");
    assert.deepEqual(JSON.parse(plc.body), { payload: { hello: "v6" } });

    // Console retirement forwards the migration advice (and sets the actor).
    const retire = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/retire`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ reason: "sunset", migration_advice: "迁移到 wx-demo-v2" }),
    });
    assert.equal(retire.status, 200);
    assert.equal((await retire.json()).retirement.migration_advice, "迁移到 wx-demo-v2");
    const rec = obsCalls.at(-1);
    assert.equal(rec.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/retire");
    assert.equal(rec.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(rec.body), { reason: "sunset", migration_advice: "迁移到 wx-demo-v2" });
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v7: admission allowlist + spend budget under the console gate ─
test("runtime plane v7: console gate covers admission/budget writes with actor attribution and forwards observer errors", async () => {
  const { srv, base, packsSrv, obsCalls } = await harness();
  try {
    for (const path of ["admission", "budget", "budget/clear"]) {
      assert.equal((await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/${path}`, { method: "POST" })).status, 401, path);
    }

    const admission = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/admission`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ mode: "allowlist", allowed_tenants: ["tenant-a"] }),
    });
    assert.equal(admission.status, 200);
    assert.equal((await admission.json()).admission.mode, "allowlist");
    const ac = obsCalls.at(-1);
    assert.equal(ac.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/admission");
    assert.equal(ac.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(ac.body), { mode: "allowlist", allowed_tenants: ["tenant-a"] });

    const badAdmission = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/admission`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json" },
      body: JSON.stringify({ mode: "allowlist", allowed_tenants: [] }),
    });
    assert.equal(badAdmission.status, 400);
    const badBody = await badAdmission.json();
    assert.equal(badBody.error.code, "INVALID_ADMISSION");
    assert.ok(Array.isArray(badBody.error.details) && badBody.error.details.length > 0, "observer details pass through to the console");

    const budget = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/budget`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ limit_usd: 0.005, period: "daily" }),
    });
    assert.equal(budget.status, 200);
    assert.equal((await budget.json()).budget.limit_usd, 0.005);
    const bc = obsCalls.at(-1);
    assert.equal(bc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/budget");
    assert.equal(bc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(bc.body), { limit_usd: 0.005, period: "daily" });

    const cleared = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/budget/clear`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(cleared.status, 200);
    assert.equal((await cleared.json()).budget.configured, false);
    const cc = obsCalls.at(-1);
    assert.equal(cc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/budget/clear");
    assert.equal(cc.headers["x-wanxing-actor"], "console");
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v8: tenant budgets, alerts, managed-infra console writes ───
test("runtime plane v8: console gate forwards tenant budget, budget alerts and managed-infra register/probe with actor attribution", async () => {
  const { srv, base, packsSrv, obsCalls, obsUrls } = await harness();
  try {
    for (const p of ["/api/wanxing/v1/console/tenants/tenant-a/budget", "/api/wanxing/v1/console/tenants/tenant-a/budget/clear", "/api/wanxing/v1/console/managed-infra", "/api/wanxing/v1/console/managed-infra/wx-infra/probe"]) {
      assert.equal((await fetch(`${base}${p}`, { method: "POST" })).status, 401, p);
    }
    for (const p of ["/api/fleet/v1/budget-alerts", "/api/fleet/v1/tenant-budgets", "/api/fleet/v1/tenants/tenant-a/budget"]) {
      assert.equal((await fetch(`${base}${p}`)).status, 401, p);
    }

    const alerts = await fetch(`${base}/api/fleet/v1/budget-alerts`, { headers: H });
    assert.equal(alerts.status, 200);
    assert.equal((await alerts.json()).summary.warning, 1);
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/budget-alerts");

    const tbs = await fetch(`${base}/api/fleet/v1/tenant-budgets`, { headers: H });
    assert.equal(tbs.status, 200);
    assert.equal((await tbs.json()).budgets[0].tenant, "tenant-a");
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/tenant-budgets");

    const tbGet = await fetch(`${base}/api/fleet/v1/tenants/tenant-a/budget`, { headers: H });
    assert.equal(tbGet.status, 200);
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/tenants/tenant-a/budget");

    const save = await fetch(`${base}/api/wanxing/v1/console/tenants/tenant-a/budget`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ limit_usd: 5, period: "daily", alert_percent: 70 }),
    });
    assert.equal(save.status, 200);
    const sc = obsCalls.at(-1);
    assert.equal(sc.url, "https://obs.internal/api/fleet/v1/tenants/tenant-a/budget");
    assert.equal(sc.method, "PUT", "tenant budget save forwards the observer contract method PUT");
    assert.equal(sc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(sc.body), { limit_usd: 5, period: "daily", alert_percent: 70 });

    const clear = await fetch(`${base}/api/wanxing/v1/console/tenants/tenant-a/budget/clear`, {
      method: "POST", headers: { ...H, "content-type": "application/json" }, body: "{}",
    });
    assert.equal(clear.status, 200);
    assert.equal((await clear.json()).changed, true);
    const cc = obsCalls.at(-1);
    assert.equal(cc.url, "https://obs.internal/api/fleet/v1/tenants/tenant-a/budget/clear");
    assert.equal(cc.headers["x-wanxing-actor"], "console");

    const reg = await fetch(`${base}/api/wanxing/v1/console/managed-infra`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ id: "wx-infra", kind: "runner-fleet", display_name: "Runner", owner: "platform", endpoints: { health: "http://fleet/health", capacity: "http://fleet/capacity" } }),
    });
    assert.equal(reg.status, 200);
    const rc = obsCalls.at(-1);
    assert.equal(rc.url, "https://obs.internal/api/fleet/v1/managed-infra");
    assert.equal(rc.method, "POST");
    assert.equal(rc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(rc.body).endpoints, { health: "http://fleet/health", capacity: "http://fleet/capacity" });

    const probe = await fetch(`${base}/api/wanxing/v1/console/managed-infra/wx-infra/probe`, {
      method: "POST", headers: { ...H, "content-type": "application/json" }, body: "{}",
    });
    assert.equal(probe.status, 200);
    const pc = obsCalls.at(-1);
    assert.equal(pc.url, "https://obs.internal/api/fleet/v1/managed-infra/wx-infra/probe");
    assert.equal(pc.method, "POST");
    assert.equal(pc.headers["x-wanxing-actor"], "console");
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v9: audit, alert webhooks, tenant quota console, managed removal ──
test("runtime plane v9: console gate forwards audit, alert webhooks, tenant quota and managed-infra removal with actor attribution", async () => {
  const { srv, base, packsSrv, obsCalls, obsUrls } = await harness();
  try {
    const postWritePaths = [
      "/api/wanxing/v1/console/alert-webhooks",
      "/api/wanxing/v1/console/alert-webhooks/dispatch",
      "/api/wanxing/v1/console/alert-webhooks/wxwh_1/test",
      "/api/wanxing/v1/console/alert-webhooks/wxwh_1/delete",
      "/api/wanxing/v1/console/tenants/tenant-a/quota",
      "/api/wanxing/v1/console/managed-infra/wx-infra/remove",
    ];
    for (const p of postWritePaths) {
      assert.equal((await fetch(`${base}${p}`, { method: "POST" })).status, 401, p);
    }
    for (const p of ["/api/fleet/v1/audit?limit=20", "/api/fleet/v1/alert-webhooks", "/api/fleet/v1/alert-deliveries?limit=20"]) {
      assert.equal((await fetch(`${base}${p}`)).status, 401, p);
    }

    const audit = await fetch(`${base}/api/fleet/v1/audit?limit=20`, { headers: H });
    assert.equal(audit.status, 200);
    assert.equal((await audit.json()).events[0].action, "declared");
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/audit?limit=20");

    const hooks = await fetch(`${base}/api/fleet/v1/alert-webhooks`, { headers: H });
    assert.equal(hooks.status, 200);
    assert.equal((await hooks.json()).webhooks[0].id, "wxwh_1");
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/alert-webhooks");

    const deliveries = await fetch(`${base}/api/fleet/v1/alert-deliveries?limit=20`, { headers: H });
    assert.equal(deliveries.status, 200);
    assert.equal((await deliveries.json()).deliveries[0].status, "delivered");
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/alert-deliveries?limit=20");

    const created = await fetch(`${base}/api/wanxing/v1/console/alert-webhooks`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ label: "oncall", url: "https://hooks.example.test/wx", events: ["budget"], cooldown_secs: 120 }),
    });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).secret, "whsec_test_secret_once");
    const createCall = obsCalls.at(-1);
    assert.equal(createCall.url, "https://obs.internal/api/fleet/v1/alert-webhooks");
    assert.equal(createCall.method, "POST");
    assert.equal(createCall.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(createCall.body), { label: "oncall", url: "https://hooks.example.test/wx", events: ["budget"], cooldown_secs: 120 });

    const dispatch = await fetch(`${base}/api/wanxing/v1/console/alert-webhooks/dispatch`, {
      method: "POST", headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" }, body: "{}",
    });
    assert.equal(dispatch.status, 200);
    assert.equal((await dispatch.json()).skipped, 1);
    const dispatchCall = obsCalls.at(-1);
    assert.equal(dispatchCall.url, "https://obs.internal/api/fleet/v1/alert-webhooks/dispatch");
    assert.equal(dispatchCall.method, "POST");
    assert.equal(dispatchCall.headers["x-wanxing-actor"], "console");

    const tested = await fetch(`${base}/api/wanxing/v1/console/alert-webhooks/wxwh_1/test`, {
      method: "POST", headers: { ...H, "content-type": "application/json" }, body: "{}",
    });
    assert.equal(tested.status, 200);
    assert.equal((await tested.json()).delivery.status, "delivered");
    const testCall = obsCalls.at(-1);
    assert.equal(testCall.url, "https://obs.internal/api/fleet/v1/alert-webhooks/wxwh_1/test");
    assert.equal(testCall.headers["x-wanxing-actor"], "console");

    const deleted = await fetch(`${base}/api/wanxing/v1/console/alert-webhooks/wxwh_1/delete`, {
      method: "POST", headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" }, body: "{}",
    });
    assert.equal(deleted.status, 200);
    assert.equal((await deleted.json()).removed, true);
    const deleteCall = obsCalls.at(-1);
    assert.equal(deleteCall.url, "https://obs.internal/api/fleet/v1/alert-webhooks/wxwh_1");
    assert.equal(deleteCall.method, "DELETE", "alert webhook removal forwards DELETE");
    assert.equal(deleteCall.headers["x-wanxing-actor"], "console");

    const quota = await fetch(`${base}/api/wanxing/v1/console/tenants/tenant-a/quota`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ max_concurrent_leases: 12, max_calls_per_minute: 600 }),
    });
    assert.equal(quota.status, 200);
    const qj = await quota.json();
    assert.equal(qj.max_concurrent_leases, 12);
    assert.equal(qj.updated_by, "console");
    const quotaCall = obsCalls.at(-1);
    assert.equal(quotaCall.url, "https://obs.internal/api/fleet/v1/tenants/tenant-a/quota");
    assert.equal(quotaCall.method, "PUT", "tenant quota save forwards PUT");
    assert.equal(quotaCall.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(quotaCall.body), { max_concurrent_leases: 12, max_calls_per_minute: 600 });

    const removed = await fetch(`${base}/api/wanxing/v1/console/managed-infra/wx-infra/remove`, {
      method: "POST", headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" }, body: "{}",
    });
    assert.equal(removed.status, 200);
    assert.equal((await removed.json()).removed, true);
    const removeCall = obsCalls.at(-1);
    assert.equal(removeCall.url, "https://obs.internal/api/fleet/v1/managed-infra/wx-infra");
    assert.equal(removeCall.method, "DELETE", "managed-infra removal forwards DELETE");
    assert.equal(removeCall.headers["x-wanxing-actor"], "console");
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v10: tenant quota reset + tenant audit console forwarding ──
test("runtime plane v10: console gate forwards tenant quota reset (DELETE) and tenant audit with query, actor=console", async () => {
  const { srv, base, packsSrv, obsCalls, obsUrls } = await harness();
  try {
    assert.equal((await fetch(`${base}/api/wanxing/v1/console/tenants/tenant-a/quota/reset`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/api/fleet/v1/tenant-audit?limit=20`)).status, 401);

    const audit = await fetch(`${base}/api/fleet/v1/tenant-audit?limit=20&tenant=tenant-a`, { headers: H });
    assert.equal(audit.status, 200);
    const auditJson = await audit.json();
    assert.equal(auditJson.total, 2);
    assert.equal(auditJson.events[0].action, "quota_reset");
    assert.equal(auditJson.events[0].actor, "console");
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/tenant-audit?limit=20&tenant=tenant-a");

    const reset = await fetch(`${base}/api/wanxing/v1/console/tenants/tenant-a/quota/reset`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: "{}",
    });
    assert.equal(reset.status, 200);
    const rj = await reset.json();
    assert.equal(rj.source, "default");
    assert.equal(rj.reset, true);
    assert.equal(rj.max_concurrent_leases, 8);
    assert.equal(rj.max_calls_per_minute, 240);
    assert.equal(rj.updated_by, "console");
    const resetCall = obsCalls.at(-1);
    assert.equal(resetCall.url, "https://obs.internal/api/fleet/v1/tenants/tenant-a/quota");
    assert.equal(resetCall.method, "DELETE", "tenant quota reset forwards DELETE");
    assert.equal(resetCall.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(resetCall.body), {});
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v11: version activate + alert silences console forwarding ──
test("runtime plane v11: console gate forwards version activate and alert silence read/create/cancel with actor=console", async () => {
  const { srv, base, packsSrv, obsCalls, obsUrls } = await harness();
  try {
    assert.equal((await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/versions/v1/activate`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/api/fleet/v1/alert-silences`)).status, 401);
    assert.equal((await fetch(`${base}/api/wanxing/v1/console/alert-silences`, { method: "POST" })).status, 401);

    const silences = await fetch(`${base}/api/fleet/v1/alert-silences?active=1`, { headers: H });
    assert.equal(silences.status, 200);
    const sj = await silences.json();
    assert.equal(sj.summary.active, 1);
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/alert-silences?active=1");

    const activate = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/versions/v1/activate`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: "{}",
    });
    assert.equal(activate.status, 200);
    const aj = await activate.json();
    assert.equal(aj.active_version, "v1");
    assert.equal(aj.changed, true);
    assert.equal(aj.previous_version, "v2");
    const ac = obsCalls.at(-1);
    assert.equal(ac.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/versions/v1/activate");
    assert.equal(ac.method, "POST");
    assert.equal(ac.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(ac.body), {});

    const created = await fetch(`${base}/api/wanxing/v1/console/alert-silences`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ event: "workload_health", target: "wx-demo", reason: "维护窗口", duration_secs: 3600 }),
    });
    assert.equal(created.status, 201);
    const cj = await created.json();
    assert.equal(cj.created_by, "console");
    assert.equal(cj.state, "active");
    const cc = obsCalls.at(-1);
    assert.equal(cc.url, "https://obs.internal/api/fleet/v1/alert-silences");
    assert.equal(cc.method, "POST");
    assert.equal(cc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(cc.body), { event: "workload_health", target: "wx-demo", reason: "维护窗口", duration_secs: 3600 });

    const cancelled = await fetch(`${base}/api/wanxing/v1/console/alert-silences/wxsil_1/cancel`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: "{}",
    });
    assert.equal(cancelled.status, 200);
    const xj = await cancelled.json();
    assert.equal(xj.cancelled, true);
    assert.equal(xj.silence.cancelled_by, "console");
    const xc = obsCalls.at(-1);
    assert.equal(xc.url, "https://obs.internal/api/fleet/v1/alert-silences/wxsil_1");
    assert.equal(xc.method, "DELETE", "silence cancel forwards DELETE");
    assert.equal(xc.headers["x-wanxing-actor"], "console");
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v12: canary rollout + alert delivery replay console forwarding ──
test("runtime plane v12: console gate forwards canary rollout read/start/promote/abort and alert delivery replay with actor=console", async () => {
  const { srv, base, packsSrv, obsCalls, obsUrls } = await harness();
  try {
    assert.equal((await fetch(`${base}/api/fleet/v1/workloads/wx-demo/rollout`)).status, 401);
    assert.equal((await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/rollout`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/api/wanxing/v1/console/alert-deliveries/wxad_1/replay`, { method: "POST" })).status, 401);

    const read = await fetch(`${base}/api/fleet/v1/workloads/wx-demo/rollout`, { headers: H });
    assert.equal(read.status, 200);
    const rj = await read.json();
    assert.equal(rj.active_rollout.id, "wxro_1");
    assert.equal(obsUrls.at(-1), "https://obs.internal/api/fleet/v1/workloads/wx-demo/rollout");

    const start = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/rollout`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ candidate_version: "v1", weight_percent: 25, reason: "canary from console" }),
    });
    assert.equal(start.status, 201);
    const sj = await start.json();
    assert.equal(sj.rollout.candidate_version, "v1");
    assert.equal(sj.rollout.weight_percent, 25);
    const sc = obsCalls.at(-1);
    assert.equal(sc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/rollout");
    assert.equal(sc.method, "POST");
    assert.equal(sc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(sc.body), { candidate_version: "v1", weight_percent: 25, reason: "canary from console" });

    const promote = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/rollout/promote`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ reason: "looks good" }),
    });
    assert.equal(promote.status, 200);
    const pj = await promote.json();
    assert.equal(pj.active_version, "v1");
    assert.equal(pj.rollout.ended_by, "console");
    const pc = obsCalls.at(-1);
    assert.equal(pc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/rollout/promote");
    assert.equal(pc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(pc.body), { reason: "looks good" });

    const abort = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/rollout/abort`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: "{}",
    });
    assert.equal(abort.status, 200);
    assert.equal((await abort.json()).rollout.status, "aborted");
    const ac = obsCalls.at(-1);
    assert.equal(ac.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/rollout/abort");
    assert.equal(ac.headers["x-wanxing-actor"], "console");

    const replay = await fetch(`${base}/api/wanxing/v1/console/alert-deliveries/wxad_1/replay`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: "{}",
    });
    assert.equal(replay.status, 200);
    const rp = await replay.json();
    assert.equal(rp.replayed_from, "wxad_1");
    assert.equal(rp.delivery.replay_of, "wxad_1");
    const rc = obsCalls.at(-1);
    assert.equal(rc.url, "https://obs.internal/api/fleet/v1/alert-deliveries/wxad_1/replay");
    assert.equal(rc.method, "POST");
    assert.equal(rc.headers["x-wanxing-actor"], "console");
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v13: batch dead-letter replay console forwarding ──
test("runtime plane v13: console gate forwards alert webhook dead-letter batch replay with actor=console", async () => {
  const { srv, base, packsSrv, obsCalls } = await harness();
  try {
    assert.equal((await fetch(`${base}/api/wanxing/v1/console/alert-webhooks/wxwh_1/replay-dead-letters`, { method: "POST" })).status, 401);
    const res = await fetch(`${base}/api/wanxing/v1/console/alert-webhooks/wxwh_1/replay-dead-letters`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ limit: 2 }),
    });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.found, 2);
    assert.equal(j.replayed, 2);
    assert.equal(j.echo_limit, 2);
    const callRec = obsCalls.at(-1);
    assert.equal(callRec.url, "https://obs.internal/api/fleet/v1/alert-webhooks/wxwh_1/replay-dead-letters");
    assert.equal(callRec.method, "POST");
    assert.equal(callRec.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(callRec.body), { limit: 2 });
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v14: workload limits + caller key rotation + alert webhook edit/rotate console forwarding ──
test("runtime plane v14: console gate forwards workload limits (PUT), key rotation, webhook edit (PATCH) and secret rotation with actor=console", async () => {
  const { srv, base, packsSrv, obsCalls } = await harness();
  try {
    for (const [method, p] of [
      ["POST", "/api/wanxing/v1/console/workloads/wx-demo/limits"],
      ["POST", "/api/wanxing/v1/console/workloads/wx-demo/keys/wkey_1/rotate"],
      ["POST", "/api/wanxing/v1/console/alert-webhooks/wxwh_1/update"],
      ["POST", "/api/wanxing/v1/console/alert-webhooks/wxwh_1/rotate-secret"],
    ]) {
      assert.equal((await fetch(`${base}${p}`, { method })).status, 401, `${method} ${p} requires console gate`);
    }

    const limits = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/limits`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ max_concurrent_leases: 3, max_calls_per_minute: 60 }),
    });
    assert.equal(limits.status, 200);
    const lj = await limits.json();
    assert.deepEqual(lj.limits, { max_concurrent_leases: 3, max_calls_per_minute: 60 });
    assert.equal(lj.workload.limits.max_concurrent_leases, 3);
    const lc = obsCalls.at(-1);
    assert.equal(lc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/limits");
    assert.equal(lc.method, "PUT", "console limits route forwards PUT upstream");
    assert.equal(lc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(lc.body), { max_concurrent_leases: 3, max_calls_per_minute: 60 });

    const badLimits = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/limits`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json" },
      body: JSON.stringify({ max_concurrent_leases: 999999 }),
    });
    assert.equal(badLimits.status, 400);
    assert.equal((await badLimits.json()).error.code, "INVALID_WORKLOAD_LIMITS");
    assert.equal(obsCalls.at(-1).method, "PUT");

    const rotateKey = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/keys/wkey_1/rotate`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ revoke_old: true }),
    });
    assert.equal(rotateKey.status, 201);
    const rk = await rotateKey.json();
    assert.equal(rk.rotated_from, "wkey_1");
    assert.equal(rk.revoked_old, true);
    assert.equal(rk.key.rotated_from, "wkey_1");
    assert.equal(rk.key.key, "wxk_rotated_secret_once");
    assert.equal(rk.previous_key.active, false);
    const kc = obsCalls.at(-1);
    assert.equal(kc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/keys/wkey_1/rotate");
    assert.equal(kc.method, "POST");
    assert.equal(kc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(kc.body), { revoke_old: true });

    const updateWh = await fetch(`${base}/api/wanxing/v1/console/alert-webhooks/wxwh_1/update`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ label: "oncall-2", url: "https://hooks.example.test/new", events: ["budget"], cooldown_secs: 30, enabled: false }),
    });
    assert.equal(updateWh.status, 200);
    const uw = await updateWh.json();
    assert.equal(uw.label, "oncall-2");
    assert.equal(uw.enabled, false);
    assert.equal(uw.updated_by, "console");
    assert.equal(uw.secret, undefined);
    const uc = obsCalls.at(-1);
    assert.equal(uc.url, "https://obs.internal/api/fleet/v1/alert-webhooks/wxwh_1");
    assert.equal(uc.method, "PATCH", "console webhook update forwards PATCH upstream");
    assert.equal(uc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(uc.body), { label: "oncall-2", url: "https://hooks.example.test/new", events: ["budget"], cooldown_secs: 30, enabled: false });

    const rotateWh = await fetch(`${base}/api/wanxing/v1/console/alert-webhooks/wxwh_1/rotate-secret`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: "{}",
    });
    assert.equal(rotateWh.status, 200);
    const rw = await rotateWh.json();
    assert.equal(rw.secret, "whsec_rotated_secret_once");
    assert.equal(rw.secret_rotated_at, 3);
    assert.equal(rw.updated_by, "console");
    const rc = obsCalls.at(-1);
    assert.equal(rc.url, "https://obs.internal/api/fleet/v1/alert-webhooks/wxwh_1/rotate-secret");
    assert.equal(rc.method, "POST");
    assert.equal(rc.headers["x-wanxing-actor"], "console");
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v15: maintenance windows + rotation grace + webhook retry policy console forwarding ──
test("runtime plane v15: console gate forwards workload maintenance schedule/cancel, grace key rotation, and webhook retry policy with actor=console", async () => {
  const { srv, base, packsSrv, obsCalls } = await harness();
  try {
    for (const [method, p] of [
      ["POST", "/api/wanxing/v1/console/workloads/wx-demo/maintenance"],
      ["POST", "/api/wanxing/v1/console/workloads/wx-demo/maintenance/wxm_1/cancel"],
    ]) {
      assert.equal((await fetch(`${base}${p}`, { method })).status, 401, `${method} ${p} requires console gate`);
    }

    const readMaint = await fetch(`${base}/api/fleet/v1/workloads/wx-demo/maintenance`, { headers: H });
    assert.equal(readMaint.status, 200);
    const rm = await readMaint.json();
    assert.equal(rm.workload_id, "wx-demo");
    assert.deepEqual(rm.summary, { total: 0, upcoming: 0, active: 0, ended: 0, cancelled: 0 });
    assert.equal(obsCalls.at(-1).url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/maintenance");
    assert.equal(obsCalls.at(-1).method, "GET");

    const sched = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/maintenance`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ duration_secs: 1800, reason: "upgrade" }),
    });
    assert.equal(sched.status, 201, await sched.clone().text());
    const sj = await sched.json();
    assert.equal(sj.maintenance.id, "wxm_1");
    assert.equal(sj.maintenance.state, "active");
    assert.equal(sj.maintenance.retry_after_secs, 1800);
    assert.equal(sj.maintenance.created_by, "console");
    const sc = obsCalls.at(-1);
    assert.equal(sc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/maintenance");
    assert.equal(sc.method, "POST");
    assert.equal(sc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(sc.body), { duration_secs: 1800, reason: "upgrade" });

    const cancel = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/maintenance/wxm_1/cancel`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: "{}",
    });
    assert.equal(cancel.status, 200);
    const cj = await cancel.json();
    assert.equal(cj.cancelled, true);
    assert.equal(cj.maintenance.cancelled_by, "console");
    const cc = obsCalls.at(-1);
    assert.equal(cc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/maintenance/wxm_1/cancel");
    assert.equal(cc.method, "POST");
    assert.equal(cc.headers["x-wanxing-actor"], "console");

    const graceRotate = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/keys/wkey_1/rotate`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ grace_period_secs: 30 }),
    });
    assert.equal(graceRotate.status, 201);
    const gr = await graceRotate.json();
    assert.equal(gr.revoked_old, false);
    assert.equal(gr.grace_period_secs, 30);
    assert.equal(gr.grace_expires_at, 123456);
    assert.equal(gr.previous_key.revoked_at, null);
    const gc = obsCalls.at(-1);
    assert.equal(gc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/keys/wkey_1/rotate");
    assert.equal(gc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(gc.body), { grace_period_secs: 30 });

    const retryWh = await fetch(`${base}/api/wanxing/v1/console/alert-webhooks/wxwh_1/update`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ label: "oncall-2", url: "https://hooks.example.test/new", events: ["budget"], cooldown_secs: 30, max_attempts: 6, retry_base_secs: 15, enabled: true }),
    });
    assert.equal(retryWh.status, 200);
    const rwj = await retryWh.json();
    assert.equal(rwj.max_attempts, 6);
    assert.equal(rwj.retry_base_secs, 15);
    assert.equal(rwj.updated_by, "console");
    const rc = obsCalls.at(-1);
    assert.equal(rc.url, "https://obs.internal/api/fleet/v1/alert-webhooks/wxwh_1");
    assert.equal(rc.method, "PATCH");
    assert.equal(rc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(rc.body), {
      label: "oncall-2", url: "https://hooks.example.test/new", events: ["budget"],
      cooldown_secs: 30, max_attempts: 6, retry_base_secs: 15, enabled: true,
    });
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v16: rollout weight adjust + webhook workload filter console forwarding ──
test("runtime plane v16: console gate forwards rollout weight adjust and webhook workload_ids with actor=console", async () => {
  const { srv, base, packsSrv, obsCalls } = await harness();
  try {
    for (const [method, p] of [
      ["POST", "/api/wanxing/v1/console/workloads/wx-demo/rollout/weight"],
      ["POST", "/api/wanxing/v1/console/alert-webhooks/wxwh_1/update"],
      ["POST", "/api/wanxing/v1/console/alert-webhooks"],
    ]) {
      assert.equal((await fetch(`${base}${p}`, { method })).status, 401, `${method} ${p} requires console gate`);
    }

    const weight = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/rollout/weight`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ weight_percent: 45, reason: "ramp up" }),
    });
    assert.equal(weight.status, 200, await weight.clone().text());
    const wj = await weight.json();
    assert.equal(wj.changed, true);
    assert.equal(wj.rollout.weight_percent, 45);
    assert.equal(wj.rollout.id, "wxro_1");
    assert.equal(wj.workload.events[0].action, "rollout_weight_changed");
    const wc = obsCalls.at(-1);
    assert.equal(wc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/rollout/weight");
    assert.equal(wc.method, "POST");
    assert.equal(wc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(wc.body), { weight_percent: 45, reason: "ramp up" });

    const createWh = await fetch(`${base}/api/wanxing/v1/console/alert-webhooks`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ label: "oncall", url: "https://hooks.example.test/wx", events: ["workload_health"], workload_ids: ["wx-demo"], cooldown_secs: 60 }),
    });
    assert.equal(createWh.status, 201, await createWh.clone().text());
    const cwj = await createWh.json();
    assert.deepEqual(cwj.workload_ids, ["wx-demo"]);
    const cwc = obsCalls.at(-1);
    assert.equal(cwc.url, "https://obs.internal/api/fleet/v1/alert-webhooks");
    assert.equal(cwc.method, "POST");
    assert.equal(cwc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(cwc.body), { label: "oncall", url: "https://hooks.example.test/wx", events: ["workload_health"], workload_ids: ["wx-demo"], cooldown_secs: 60 });

    const updWh = await fetch(`${base}/api/wanxing/v1/console/alert-webhooks/wxwh_1/update`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ label: "oncall-2", url: "https://hooks.example.test/new", events: ["workload_health", "sla_breach"], workload_ids: ["wx-demo"], cooldown_secs: 30, max_attempts: 6, retry_base_secs: 15, enabled: true }),
    });
    assert.equal(updWh.status, 200, await updWh.clone().text());
    const uwj = await updWh.json();
    assert.deepEqual(uwj.workload_ids, ["wx-demo"]);
    assert.equal(uwj.updated_by, "console");
    const uc = obsCalls.at(-1);
    assert.equal(uc.url, "https://obs.internal/api/fleet/v1/alert-webhooks/wxwh_1");
    assert.equal(uc.method, "PATCH");
    assert.equal(uc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(uc.body), {
      label: "oncall-2", url: "https://hooks.example.test/new", events: ["workload_health", "sla_breach"],
      workload_ids: ["wx-demo"], cooldown_secs: 30, max_attempts: 6, retry_base_secs: 15, enabled: true,
    });

    const clearWh = await fetch(`${base}/api/wanxing/v1/console/alert-webhooks/wxwh_1/update`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json" },
      body: JSON.stringify({ workload_ids: null }),
    });
    assert.equal(clearWh.status, 200);
    const clearObs = obsCalls.at(-1);
    assert.equal(clearObs.method, "PATCH");
    assert.deepEqual(JSON.parse(clearObs.body), { workload_ids: null });
    const clearJson = await clearWh.json();
    assert.deepEqual(clearJson.workload_ids, []);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v17: SLA target adjust + lease reclaim + audit CSV export forwarding ──
test("runtime plane v17: console gate forwards SLA target adjust, lease reclaim and audit CSV export with actor=console and headers", async () => {
  const { srv, base, packsSrv, obsCalls } = await harness();
  try {
    for (const [method, p] of [
      ["POST", "/api/wanxing/v1/console/workloads/wx-demo/sla-target"],
      ["POST", "/api/wanxing/v1/console/leases/ls_demo/reclaim"],
      ["GET", "/api/wanxing/v1/console/audit/export"],
    ]) {
      assert.equal((await fetch(`${base}${p}`, { method })).status, 401, `${method} ${p} requires console gate`);
    }

    const sla = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/sla-target`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ sla_target: 0.95, reason: "raise" }),
    });
    assert.equal(sla.status, 200, await sla.clone().text());
    const sj = await sla.json();
    assert.equal(sj.changed, true);
    assert.equal(sj.sla_target, 0.95);
    assert.equal(sj.workload.events[0].action, "sla_target_updated");
    const sc = obsCalls.at(-1);
    assert.equal(sc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/sla-target");
    assert.equal(sc.method, "POST");
    assert.equal(sc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(sc.body), { sla_target: 0.95, reason: "raise" });

    const rec = await fetch(`${base}/api/wanxing/v1/console/leases/ls_demo/reclaim`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ reason: "stuck holder" }),
    });
    assert.equal(rec.status, 200, await rec.clone().text());
    const rj = await rec.json();
    assert.equal(rj.lease.status, "reclaimed");
    assert.equal(rj.workload.events[0].action, "lease_reclaimed");
    const rc = obsCalls.at(-1);
    assert.equal(rc.url, "https://obs.internal/api/fleet/v1/leases/ls_demo/reclaim");
    assert.equal(rc.method, "POST");
    assert.equal(rc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(rc.body), { reason: "stuck holder" });

    const exp = await fetch(`${base}/api/wanxing/v1/console/audit/export?limit=5000&action=sla_target_updated`, { headers: H });
    assert.equal(exp.status, 200);
    assert.match(exp.headers.get("content-type") || "", /^text\/csv;\s*charset=utf-8/i);
    assert.equal(exp.headers.get("content-disposition"), 'attachment; filename="wanxing-audit-1000.csv"');
    assert.equal(exp.headers.get("x-wanxing-audit-total"), "1");
    assert.equal(exp.headers.get("x-wanxing-audit-shown"), "1");
    assert.equal(exp.headers.get("x-wanxing-audit-limit"), "5000");
    const buf = Buffer.from(await exp.arrayBuffer());
    assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], "BOM preserved through console forward");
    assert.match(buf.subarray(3).toString("utf8"), /sla_target_updated/);
    const ec = obsCalls.at(-1);
    assert.equal(ec.url, "https://obs.internal/api/fleet/v1/audit/export?limit=5000&action=sla_target_updated");
    assert.equal(ec.method, "GET");
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v18: caller-key update + bulk lease reclaim + invocation CSV export forwarding ──
test("runtime plane v18: console gate forwards key update (PATCH), bulk lease reclaim and invocation CSV export with actor=console and headers", async () => {
  const { srv, base, packsSrv, obsCalls } = await harness();
  try {
    for (const [method, p] of [
      ["POST", "/api/wanxing/v1/console/workloads/wx-demo/keys/wkey_1/update"],
      ["POST", "/api/wanxing/v1/console/workloads/wx-demo/leases/reclaim"],
      ["GET", "/api/wanxing/v1/console/workloads/wx-demo/invocations/export"],
    ]) {
      assert.equal((await fetch(`${base}${p}`, { method })).status, 401, `${method} ${p} requires console gate`);
    }

    const upd = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/keys/wkey_1/update`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ label: "caller-a2", permissions: { methods: ["GET"], path_prefixes: ["/ok"] }, rate_limit_per_minute: 5 }),
    });
    assert.equal(upd.status, 200, await upd.clone().text());
    const uj = await upd.json();
    assert.equal(uj.changed, true);
    assert.equal(uj.key.label, "caller-a2");
    const uc = obsCalls.at(-1);
    assert.equal(uc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/keys/wkey_1");
    assert.equal(uc.method, "PATCH");
    assert.equal(uc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(uc.body), { label: "caller-a2", permissions: { methods: ["GET"], path_prefixes: ["/ok"] }, rate_limit_per_minute: 5 });

    const bulk = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/leases/reclaim`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ reason: "cleanup all" }),
    });
    assert.equal(bulk.status, 200, await bulk.clone().text());
    const bj = await bulk.json();
    assert.equal(bj.changed, true);
    assert.equal(bj.reclaimed_count, 2);
    assert.deepEqual(bj.lease_ids, ["ls_1", "ls_2"]);
    assert.equal(bj.workload.events[0].action, "lease_reclaimed");
    const bc = obsCalls.at(-1);
    assert.equal(bc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/leases/reclaim");
    assert.equal(bc.method, "POST");
    assert.equal(bc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(bc.body), { reason: "cleanup all" });

    const exp = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/invocations/export?limit=5000&outcome=ok&since=123`, { headers: H });
    assert.equal(exp.status, 200);
    assert.match(exp.headers.get("content-type") || "", /^text\/csv;\s*charset=utf-8/i);
    assert.equal(exp.headers.get("content-disposition"), 'attachment; filename="wanxing-invocations-wx-demo-1000.csv"');
    assert.equal(exp.headers.get("x-wanxing-invocations-total"), "2");
    assert.equal(exp.headers.get("x-wanxing-invocations-shown"), "2");
    assert.equal(exp.headers.get("x-wanxing-invocations-limit"), "5000");
    const buf = Buffer.from(await exp.arrayBuffer());
    assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], "BOM preserved through console forward");
    const csvText = buf.subarray(3).toString("utf8");
    assert.ok(csvText.startsWith("id,started_at,ended_at,outcome,http_status,error_code,tenant,caller,caller_kind,key_id,version,holder,method,path,duration_ms,cost_usd,dispute_status\r\n"));
    assert.match(csvText, /inv_1,.*,ok,200,,tenant-a,console-caller,workload-key,wkey_1,v1,h1,GET,\/ok,100,0\.0025,none/);
    const ec = obsCalls.at(-1);
    assert.equal(ec.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/invocations/export?limit=5000&outcome=ok&since=123");
    assert.equal(ec.method, "GET");
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});


// ── runtime plane v19: bulk key revoke + lease extend + invocation stats forwarding ──
test("runtime plane v19: console gate forwards bulk key revoke, lease extend and invocation stats with actor=console and query preservation", async () => {
  const { srv, base, packsSrv, obsCalls } = await harness();
  try {
    for (const [method, p] of [
      ["POST", "/api/wanxing/v1/console/workloads/wx-demo/keys/revoke-all"],
      ["POST", "/api/wanxing/v1/console/leases/ls_demo/extend"],
      ["GET", "/api/wanxing/v1/console/workloads/wx-demo/invocations/stats?window_hours=24&tenant=tenant-a"],
      ["GET", "/api/fleet/v1/workloads/wx-demo/invocations/stats?window_hours=24&tenant=tenant-a"],
    ]) {
      assert.equal((await fetch(`${base}${p}`, { method })).status, 401, `${method} ${p} requires console gate`);
    }

    const bulk = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/keys/revoke-all`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ reason: "rotate all", keep_key_id: "wkey_1" }),
    });
    assert.equal(bulk.status, 200, await bulk.clone().text());
    const bj = await bulk.json();
    assert.equal(bj.changed, true);
    assert.equal(bj.revoked_count, 2);
    assert.deepEqual(bj.key_ids, ["wkey_1", "wkey_2"]);
    assert.equal(bj.kept_key_id, "wkey_1");
    const bc = obsCalls.at(-1);
    assert.equal(bc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/keys/revoke-all");
    assert.equal(bc.method, "POST");
    assert.equal(bc.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(bc.body), { reason: "rotate all", keep_key_id: "wkey_1" });

    const ext = await fetch(`${base}/api/wanxing/v1/console/leases/ls_demo/extend`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", "x-wanxing-actor": "spoofed@evil.test" },
      body: JSON.stringify({ ttl_ms: 60000, reason: "long run" }),
    });
    assert.equal(ext.status, 200, await ext.clone().text());
    const ej = await ext.json();
    assert.equal(ej.changed, true);
    assert.equal(ej.previous_expires_at, 1000);
    assert.equal(ej.lease.expires_at, 61000);
    const ec = obsCalls.at(-1);
    assert.equal(ec.url, "https://obs.internal/api/fleet/v1/leases/ls_demo/extend");
    assert.equal(ec.method, "POST");
    assert.equal(ec.headers["x-wanxing-actor"], "console");
    assert.deepEqual(JSON.parse(ec.body), { ttl_ms: 60000, reason: "long run" });

    for (const p of [
      "/api/wanxing/v1/console/workloads/wx-demo/invocations/stats?window_hours=24&tenant=tenant-a",
      "/api/fleet/v1/workloads/wx-demo/invocations/stats?window_hours=24&tenant=tenant-a",
    ]) {
      const st = await fetch(`${base}${p}`, { headers: H });
      assert.equal(st.status, 200, await st.clone().text());
      const sj = await st.json();
      assert.equal(sj.window_hours, 24);
      assert.deepEqual(sj.filters, { tenant: "tenant-a" });
      assert.equal(sj.summary.total, 3);
      assert.equal(sj.by_caller[0].caller, "runner-a");
      assert.equal(sj.by_caller[0].top_error_code, "http_500");
      assert.deepEqual(sj.by_error, [{ error_code: "http_500", count: 1 }]);
      const sc = obsCalls.at(-1);
      assert.equal(sc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/invocations/stats?window_hours=24&tenant=tenant-a");
      assert.equal(sc.method, "GET");
    }
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v20: expiring keys + stale leases forwarding ──
test("runtime plane v20: console gate forwards expiring caller keys and stale lease detection with query preservation", async () => {
  const { srv, base, packsSrv, obsCalls } = await harness();
  try {
    for (const p of [
      "/api/wanxing/v1/console/workloads/wx-demo/keys/expiring?within_hours=48",
      "/api/fleet/v1/workloads/wx-demo/keys/expiring?within_hours=48",
      "/api/wanxing/v1/console/leases/stale?threshold_secs=120&workload_id=wx-demo",
      "/api/fleet/v1/leases/stale?threshold_secs=120&workload_id=wx-demo",
    ]) {
      assert.equal((await fetch(`${base}${p}`)).status, 401, `GET ${p} requires console gate`);
    }
    for (const p of [
      "/api/wanxing/v1/console/workloads/wx-demo/keys/expiring?within_hours=48",
      "/api/fleet/v1/workloads/wx-demo/keys/expiring?within_hours=48",
    ]) {
      const r = await fetch(`${base}${p}`, { headers: H });
      assert.equal(r.status, 200, await r.clone().text());
      const j = await r.json();
      assert.equal(j.within_hours, 168);
      assert.equal(j.count, 1);
      assert.equal(j.keys[0].key_id, "wkey_1");
      assert.equal(j.keys[0].hours_remaining, 2);
      const c = obsCalls.at(-1);
      assert.equal(c.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/keys/expiring?within_hours=48");
      assert.equal(c.method, "GET");
    }
    for (const p of [
      "/api/wanxing/v1/console/leases/stale?threshold_secs=120&workload_id=wx-demo",
      "/api/fleet/v1/leases/stale?threshold_secs=120&workload_id=wx-demo",
    ]) {
      const r = await fetch(`${base}${p}`, { headers: H });
      assert.equal(r.status, 200, await r.clone().text());
      const j = await r.json();
      assert.equal(j.threshold_secs, 120);
      assert.equal(j.summary.stale, 1);
      assert.equal(j.leases[0].lease_id, "ls_stale");
      assert.equal(j.leases[0].stale, true);
      const c = obsCalls.at(-1);
      assert.equal(c.url, "https://obs.internal/api/fleet/v1/leases/stale?threshold_secs=120&workload_id=wx-demo");
      assert.equal(c.method, "GET");
    }
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v21: alert delivery filters/stats/CSV export forwarding ──
test("runtime plane v21: console gate forwards alert delivery filters, stats and CSV export with query preservation and BOM", async () => {
  const { srv, base, packsSrv, obsCalls } = await harness();
  try {
    for (const p of [
      "/api/wanxing/v1/console/alert-deliveries/stats?window_hours=24&webhook_id=wxwh_1",
      "/api/fleet/v1/alert-deliveries/stats?window_hours=24&webhook_id=wxwh_1",
      "/api/wanxing/v1/console/alert-deliveries/export?event=test&state=delivered&limit=5000",
      "/api/fleet/v1/alert-deliveries?event=test&state=dead_letter&since=1&until=2&limit=1",
    ]) {
      assert.equal((await fetch(`${base}${p}`)).status, 401, `GET ${p} requires console gate`);
    }

    for (const p of [
      "/api/wanxing/v1/console/alert-deliveries/stats?window_hours=24&webhook_id=wxwh_1",
      "/api/fleet/v1/alert-deliveries/stats?window_hours=24&webhook_id=wxwh_1",
    ]) {
      const r = await fetch(`${base}${p}`, { headers: H });
      assert.equal(r.status, 200, await r.clone().text());
      const j = await r.json();
      assert.equal(j.contract, "wanxing-runtime.v1");
      assert.equal(j.window_hours, 24);
      assert.equal(j.summary.delivery_rate, 1);
      assert.equal(j.by_event[0].event, "test");
      assert.equal(j.by_webhook[0].webhook_id, "wxwh_1");
      const c = obsCalls.at(-1);
      assert.equal(c.url, "https://obs.internal/api/fleet/v1/alert-deliveries/stats?window_hours=24&webhook_id=wxwh_1");
      assert.equal(c.method, "GET");
    }

    const filtered = await fetch(`${base}/api/fleet/v1/alert-deliveries?event=test&state=dead_letter&since=1&until=2&limit=1`, { headers: H });
    assert.equal(filtered.status, 200, await filtered.clone().text());
    const fj = await filtered.json();
    assert.equal(fj.summary.superseded, 0);
    assert.equal(fj.deliveries[0].state, "delivered");
    const fc = obsCalls.at(-1);
    assert.equal(fc.url, "https://obs.internal/api/fleet/v1/alert-deliveries?event=test&state=dead_letter&since=1&until=2&limit=1");
    assert.equal(fc.method, "GET");

    const exp = await fetch(`${base}/api/wanxing/v1/console/alert-deliveries/export?event=test&state=delivered&limit=5000`, { headers: H });
    assert.equal(exp.status, 200);
    assert.match(exp.headers.get("content-type") || "", /^text\/csv;\s*charset=utf-8/i);
    assert.equal(exp.headers.get("content-disposition"), 'attachment; filename="wanxing-alert-deliveries-1000.csv"');
    assert.equal(exp.headers.get("x-wanxing-alert-deliveries-total"), "1");
    assert.equal(exp.headers.get("x-wanxing-alert-deliveries-shown"), "1");
    assert.equal(exp.headers.get("x-wanxing-alert-deliveries-limit"), "5000");
    const buf = Buffer.from(await exp.arrayBuffer());
    assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], "BOM preserved through console forward");
    const csvText = buf.subarray(3).toString("utf8");
    assert.ok(csvText.startsWith("id,webhook_id,event,alert_key,level,state,status,http_status,error,attempted_at,duration_ms,attempt_number,max_attempts,retry_state,next_attempt_at,dead_lettered_at,replay_of,job_id\r\n"));
    assert.match(csvText, /wxad_1,wxwh_1,test,test:wxwh_1,info,delivered,delivered,200,,2027-01-01T00:00:00\.000Z,5,1,4,delivered,,,,wxad_1/);
    const ec = obsCalls.at(-1);
    assert.equal(ec.url, "https://obs.internal/api/fleet/v1/alert-deliveries/export?event=test&state=delivered&limit=5000");
    assert.equal(ec.method, "GET");

    // Error status must pass through without leaking stale CSV headers.
    const unauthExport = await fetch(`${base}/api/wanxing/v1/console/alert-deliveries/export`, { headers: { authorization: "Bearer wrong" } });
    assert.equal(unauthExport.status, 401);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});

// ── runtime plane v22: tenant overview, tenant audit export, settlement export ──
test("runtime plane v22: console gate forwards tenant overview plus tenant-audit and settlement CSV exports with headers and BOM", async () => {
  const { srv, base, packsSrv, obsCalls } = await harness();
  try {
    for (const p of [
      "/api/wanxing/v1/console/tenants/tenant-v22/overview?window_hours=12",
      "/api/fleet/v1/tenants/tenant-v22/overview?window_hours=12",
      "/api/wanxing/v1/console/tenant-audit/export?tenant=tenant-a&limit=5000",
      "/api/wanxing/v1/console/workloads/wx-demo/settlements/stl_1/export?limit=5000",
    ]) {
      assert.equal((await fetch(`${base}${p}`)).status, 401, `GET ${p} requires console gate`);
    }

    for (const p of [
      "/api/wanxing/v1/console/tenants/tenant-v22/overview?window_hours=12",
      "/api/fleet/v1/tenants/tenant-v22/overview?window_hours=12",
    ]) {
      const r = await fetch(`${base}${p}`, { headers: H });
      assert.equal(r.status, 200, await r.clone().text());
      const j = await r.json();
      assert.equal(j.contract, "wanxing-runtime.v1");
      assert.equal(j.tenant, "tenant-v22");
      assert.equal(j.window_hours, 12);
      assert.equal(j.workloads.online, 2);
      assert.equal(j.calls.accepted, 3);
      assert.equal(j.leases.active, 1);
      const c = obsCalls.at(-1);
      assert.equal(c.url, "https://obs.internal/api/fleet/v1/tenants/tenant-v22/overview?window_hours=12");
      assert.equal(c.method, "GET");
    }

    const auditExp = await fetch(`${base}/api/wanxing/v1/console/tenant-audit/export?tenant=tenant-a&limit=5000`, { headers: H });
    assert.equal(auditExp.status, 200);
    assert.match(auditExp.headers.get("content-type") || "", /^text\/csv;\s*charset=utf-8/i);
    assert.equal(auditExp.headers.get("content-disposition"), 'attachment; filename="wanxing-tenant-audit-1000.csv"');
    assert.equal(auditExp.headers.get("x-wanxing-tenant-audit-total"), "1");
    assert.equal(auditExp.headers.get("x-wanxing-tenant-audit-shown"), "1");
    assert.equal(auditExp.headers.get("x-wanxing-tenant-audit-limit"), "5000");
    const auditBuf = Buffer.from(await auditExp.arrayBuffer());
    assert.deepEqual([...auditBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf], "tenant audit BOM preserved through console forward");
    const auditText = auditBuf.subarray(3).toString("utf8");
    assert.ok(auditText.startsWith("id,at,tenant,action,actor,reason\r\n"));
    assert.match(auditText, /tevt_1,2027-01-01T00:00:00\.000Z,tenant-a,quota_set,console,changed/);
    const ac = obsCalls.at(-1);
    assert.equal(ac.url, "https://obs.internal/api/fleet/v1/tenant-audit/export?tenant=tenant-a&limit=5000");
    assert.equal(ac.method, "GET");

    const stlExp = await fetch(`${base}/api/wanxing/v1/console/workloads/wx-demo/settlements/stl_1/export?limit=5000`, { headers: H });
    assert.equal(stlExp.status, 200);
    assert.match(stlExp.headers.get("content-type") || "", /^text\/csv;\s*charset=utf-8/i);
    assert.equal(stlExp.headers.get("content-disposition"), 'attachment; filename="wanxing-settlement-stl_1-1000.csv"');
    assert.equal(stlExp.headers.get("x-wanxing-settlement-items-total"), "1");
    assert.equal(stlExp.headers.get("x-wanxing-settlement-items-shown"), "1");
    assert.equal(stlExp.headers.get("x-wanxing-settlement-items-limit"), "5000");
    const stlBuf = Buffer.from(await stlExp.arrayBuffer());
    assert.deepEqual([...stlBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf], "settlement BOM preserved through console forward");
    const stlText = stlBuf.subarray(3).toString("utf8");
    assert.ok(stlText.startsWith("settlement_id,invocation_id,workload_id,tenant,started_at,ended_at,outcome,http_status,error_code,caller,caller_kind,key_id,version,holder,method,path,duration_ms,cost_usd,dispute_status\r\n"));
    assert.match(stlText, /stl_1,inv-1,wx-demo,platform,2027-01-01T00:00:00\.000Z,2027-01-01T00:00:00\.100Z,ok,200,,console-caller,platform,,v1,h1,GET,\/ok,100,0\.01,disputed/);
    const sc = obsCalls.at(-1);
    assert.equal(sc.url, "https://obs.internal/api/fleet/v1/workloads/wx-demo/settlements/stl_1/export?limit=5000");
    assert.equal(sc.method, "GET");
  } finally {
    srv.closeAllConnections?.();
    await new Promise((res) => srv.close(res));
    packsSrv.closeAllConnections?.();
    await new Promise((res) => packsSrv.close(res));
  }
});
