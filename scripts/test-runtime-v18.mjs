#!/usr/bin/env node
// ── runtime plane v18 tests: caller-key policy update + bulk lease reclaim + invocation CSV export ──
//
//   node --test scripts/test-runtime-v18.mjs
//
// Covers v18 against a real observer app (SQLite fixture) and local HTTP fakes:
//   - caller-key policy update: validation/audit/no-op/retired/revoked/expired,
//     cross-workload key isolation, immutable secret/tenant/pinned_version,
//     immediate effect on entry scope / rate limit / expiry, contract surface.
//   - bulk lease reclaim: reclaims every active lease (no page cap), writes one
//     [bulk] lease_reclaimed audit per lease, frees workload quota immediately,
//     retired/zero-active no-op, invalid body/unknown workload errors, contract.
//   - invocation CSV export: auth/query validation, UTF-8 BOM + RFC 4180 +
//     formula injection guard, fixed columns, cost/dispute semantics, filters,
//     limit clamp, count headers, contract surface.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v18-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v18-token";
const START = Date.UTC(2027, 8, 21, 9, 0, 0);
const CSV_COLUMNS = [
  "id", "started_at", "ended_at", "outcome", "http_status", "error_code",
  "tenant", "caller", "caller_kind", "key_id", "version", "holder",
  "method", "path", "duration_ms", "cost_usd", "dispute_status",
];

function makeClock(start = START) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; return t; } };
}

async function harness({ clock = makeClock() } = {}) {
  const obs = createObserver({
    dataRoot: path.join(tmp, `d-${Math.random().toString(36).slice(2)}`),
    ingestToken: TOKEN,
    now: clock.now,
    leaseSweepIntervalMs: 3_600_000,
    workloadHealthIntervalMs: 3_600_000,
    managedInfraIntervalMs: 3_600_000,
    alertWebhookIntervalMs: 3_600_000,
  });
  const srv = http.createServer(obs.app);
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    obs.close();
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  };
  return { obs, base, clock, close };
}

async function call(base, method, p, body, { token = TOKEN, headers: extraHeaders = {} } = {}) {
  const headers = { ...extraHeaders, ...(token ? { authorization: `Bearer ${token}` } : {}) };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${p}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  return { status: res.status, headers: res.headers, json, text };
}

function decl(id, entryUrl, extra = {}) {
  return {
    id,
    kind: "agent-service",
    display_name: `Demo ${id}`,
    owner: "platform",
    tenant: "tenant-a",
    entry_url: entryUrl,
    requirements: { health_url: "/health", timeout_ms: 5000, concurrency: 4, replicas: 1 },
    ...extra,
  };
}

async function upstreamServer(tag) {
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url.includes("/fail")) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, upstream: tag, path: req.url }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, upstream: tag, path: req.url }));
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${srv.address().port}`,
    async close() {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    },
  };
}

function errCode(res) {
  return res.json?.error?.code ?? res.json?.code ?? null;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 1; }
        else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else if (ch === "\n") {
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell.length > 0 || row.length > 0) { row.push(cell); rows.push(row); }
  return rows;
}

async function rawFetch(base, p) {
  const res = await fetch(`${base}${p}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const buf = Buffer.from(await res.arrayBuffer());
  return { res, buf };
}

// ── 1. caller-key policy online update ───────────────────────────────────────

test("runtime plane v18: caller-key policy update validates, audits changes, honors no-op/retired/revoked/expired and applies scope/rate/expiry immediately", async () => {
  const clock = makeClock();
  const up = await upstreamServer("keys");
  const h = await harness({ clock });
  try {
    const id = "wx-v18-keys";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, up.base, { unit_price_usd: 0.0025 }))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-v18-other", up.base))).status, 201);

    const created = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys`, {
      label: "primary", pinned_version: "v1", tenant: "tenant-a",
      permissions: { methods: ["GET"], path_prefixes: ["/ok"] },
      rate_limit_per_minute: 2, expires_at: START + 600000,
    }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(created.status, 201, created.text);
    const key = created.json;
    assert.ok(key.key.startsWith("wxk_"));
    const keyId = key.key_id;
    const keySecret = key.key;
    const callKey = (p = "/ok", method = "GET") => call(h.base, "GET", `${p}`, undefined, { token: null });
    const entry = (p = "/ok", method = "GET", extra = {}) => call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry${p}`, undefined, {
      token: null, headers: { authorization: `Bearer ${keySecret}`, ...extra },
    });
    const entryMethod = async (m, p = "/ok") => {
      const headers = { authorization: `Bearer ${keySecret}` };
      if (m === "POST") headers["content-type"] = "application/json";
      const res = await fetch(`${h.base}/api/fleet/v1/workloads/${id}/entry${p}`, {
        method: m, headers, body: m === "POST" ? JSON.stringify({ ping: true }) : undefined,
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
      return { status: res.status, headers: res.headers, json, text };
    };

    // auth + basic not-found errors
    assert.equal((await fetch(`${h.base}/api/fleet/v1/workloads/${id}/keys/${keyId}`, { method: "PATCH" })).status, 401);
    const unknownWl = await call(h.base, "PATCH", `/api/fleet/v1/workloads/wx-nope/keys/${keyId}`, { label: "x" });
    assert.equal(unknownWl.status, 404);
    assert.equal(errCode(unknownWl), "WORKLOAD_NOT_FOUND");
    const unknownKey = await call(h.base, "PATCH", `/api/fleet/v1/workloads/${id}/keys/wkey_nope`, { label: "x" });
    assert.equal(unknownKey.status, 404);
    assert.equal(errCode(unknownKey), "KEY_NOT_FOUND");
    const crossKey = await call(h.base, "PATCH", `/api/fleet/v1/workloads/wx-v18-other/keys/${keyId}`, { label: "x" });
    assert.equal(crossKey.status, 404);
    assert.equal(errCode(crossKey), "KEY_NOT_FOUND");

    // invalid bodies
    for (const body of [
      {}, [], { bogus: 1 }, { label: "" }, { label: 5 },
      { label: "ok", pinned_version: "v2" }, { label: "ok", secret: "wxk_x" },
      { permissions: { methods: [] } }, { permissions: { methods: ["TRACE"] } },
      { permissions: { path_prefixes: ["no-slash"] } }, { permissions: { path_prefixes: ["/a?b"] } },
      { rate_limit_per_minute: 0 }, { rate_limit_per_minute: true }, { rate_limit_per_minute: 1.5 },
      { expires_at: START - 1 }, { expires_at: "soon" }, { expires_at: true },
    ]) {
      const bad = await call(h.base, "PATCH", `/api/fleet/v1/workloads/${id}/keys/${keyId}`, body);
      assert.equal(bad.status, 400, `${JSON.stringify(body)} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_KEY_REQUEST");
    }

    // Key works with initial scope/rate
    const ok1 = await entry("/ok");
    assert.equal(ok1.status, 200, ok1.text);
    const ok2 = await entry("/ok");
    assert.equal(ok2.status, 200, ok2.text);
    const limited = await entry("/ok");
    assert.equal(limited.status, 429, limited.text);
    assert.equal(errCode(limited), "KEY_RATE_LIMITED");
    const deniedScope = await entry("/deny");
    assert.equal(deniedScope.status, 403, deniedScope.text);
    assert.equal(errCode(deniedScope), "KEY_SCOPE_DENIED");

    // unchanged full policy -> changed=false, no audit
    const beforeAudit = await call(h.base, "GET", `/api/fleet/v1/audit?workload_id=${id}&action=key_updated`);
    assert.equal(beforeAudit.json.total, 0);
    const noop = await call(h.base, "PATCH", `/api/fleet/v1/workloads/${id}/keys/${keyId}`, {
      label: "primary", pinned_version: undefined,
      permissions: { methods: ["GET"], path_prefixes: ["/ok"] },
      rate_limit_per_minute: 2, expires_at: START + 600000,
    });
    assert.equal(noop.status, 200, noop.text);
    assert.equal(noop.json.changed, false);
    assert.equal(noop.json.key.key_id, keyId);
    const afterNoop = await call(h.base, "GET", `/api/fleet/v1/audit?workload_id=${id}&action=key_updated`);
    assert.equal(afterNoop.json.total, 0, "unchanged key policy must not write audit");

    // rate limit increase takes effect immediately (2 already accepted in 60s, limit now 4)
    const faster = await call(h.base, "PATCH", `/api/fleet/v1/workloads/${id}/keys/${keyId}`, { rate_limit_per_minute: 4 }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(faster.status, 200, faster.text);
    assert.equal(faster.json.changed, true);
    assert.equal(faster.json.key.rate_limit_per_minute, 4);
    const ok3 = await entry("/ok");
    assert.equal(ok3.status, 200, `limit increase should apply immediately: ${ok3.text}`);

    // scope change takes effect immediately: only POST /fail now allowed
    const scoped = await call(h.base, "PATCH", `/api/fleet/v1/workloads/${id}/keys/${keyId}`, {
      permissions: { methods: ["POST"], path_prefixes: ["/fail"] },
    }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(scoped.status, 200, scoped.text);
    assert.equal(scoped.json.changed, true);
    assert.deepEqual(scoped.json.key.permissions.methods, ["POST"]);
    assert.deepEqual(scoped.json.key.permissions.path_prefixes, ["/fail"]);
    const afterScopeGet = await entry("/ok");
    assert.equal(afterScopeGet.status, 403, afterScopeGet.text);
    assert.equal(errCode(afterScopeGet), "KEY_SCOPE_DENIED");
    const afterScopeFail = await entryMethod("POST", "/fail");
    assert.equal(afterScopeFail.status, 500, afterScopeFail.text);

    // label + clear permissions/rate/expires; tenant/pinned_version immutable
    const cleared = await call(h.base, "PATCH", `/api/fleet/v1/workloads/${id}/keys/${keyId}`, {
      label: "renamed-key", permissions: null, rate_limit_per_minute: null, expires_at: null,
    }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(cleared.json.changed, true);
    assert.equal(cleared.json.key.label, "renamed-key");
    assert.equal(cleared.json.key.tenant, "tenant-a");
    assert.equal(cleared.json.key.pinned_version, "v1");
    assert.equal(cleared.json.key.rate_limit_per_minute, null);
    assert.equal(cleared.json.key.expires_at, null);
    assert.equal(cleared.json.key.expired, false);
    const unrestricted1 = await entry("/ok");
    assert.equal(unrestricted1.status, 200, `cleared scope must apply immediately: ${unrestricted1.text}`);
    // permissions {} also clears (must match unchanged current {} -> changed=false)
    const clearAgain = await call(h.base, "PATCH", `/api/fleet/v1/workloads/${id}/keys/${keyId}`, { permissions: {} });
    assert.equal(clearAgain.status, 200, clearAgain.text);
    assert.equal(clearAgain.json.changed, false);

    // audit trail: 3 real changes with actor + summary + prefix
    const audit = await call(h.base, "GET", `/api/fleet/v1/audit?workload_id=${id}&action=key_updated`);
    assert.equal(audit.json.total, 3);
    for (const ev of audit.json.events) {
      assert.equal(ev.actor, "ops@test");
      assert.ok(ev.reason.includes(key.key_prefix), "audit reason carries key prefix");
    }
    assert.ok(audit.json.events.some((e) => e.reason.includes("rate_limit")));
    assert.ok(audit.json.events.some((e) => e.reason.includes("scope")));
    assert.ok(audit.json.events.some((e) => e.reason.includes("label primary -> renamed-key")));

    // set a near expiry -> immediate 401 CALLER_KEY_EXPIRED after clock passes it
    const expireAt = clock.now() + 2000;
    const expSet = await call(h.base, "PATCH", `/api/fleet/v1/workloads/${id}/keys/${keyId}`, { expires_at: expireAt });
    assert.equal(expSet.status, 200, expSet.text);
    assert.equal(expSet.json.changed, true);
    assert.equal(expSet.json.key.expires_at, expireAt);
    assert.equal((await entry("/ok")).status, 200);
    clock.advance(2500);
    const expiredCall = await entry("/ok");
    assert.equal(expiredCall.status, 401, expiredCall.text);
    assert.equal(errCode(expiredCall), "CALLER_KEY_EXPIRED");
    const updateExpired = await call(h.base, "PATCH", `/api/fleet/v1/workloads/${id}/keys/${keyId}`, { label: "revive" });
    assert.equal(updateExpired.status, 409, updateExpired.text);
    assert.equal(errCode(updateExpired), "KEY_NOT_ACTIVE");
    assert.equal(updateExpired.json.error.status, "expired");
    assert.equal(updateExpired.json.error.key_id, keyId);
    assert.equal(updateExpired.json.error.workload_id, id);

    // revoked key cannot be updated (no revival)
    const key2 = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys`, { label: "to-revoke" });
    assert.equal(key2.status, 201, key2.text);
    const key2Id = key2.json.key_id;
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys/${key2Id}/revoke`, {})).status, 200);
    const updateRevoked = await call(h.base, "PATCH", `/api/fleet/v1/workloads/${id}/keys/${key2Id}`, { label: "still-dead" });
    assert.equal(updateRevoked.status, 409, updateRevoked.text);
    assert.equal(errCode(updateRevoked), "KEY_NOT_ACTIVE");
    assert.equal(updateRevoked.json.error.status, "revoked");

    // retired workload rejects key update
    const rid = "wx-v18-retire-key";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(rid, up.base))).status, 201);
    const rkey = await call(h.base, "POST", `/api/fleet/v1/workloads/${rid}/keys`, { label: "retire-me" });
    assert.equal(rkey.status, 201, rkey.text);
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/workloads/${rid}/retire`, { reason: "done" })).status, 200);
    const updateRetired = await call(h.base, "PATCH", `/api/fleet/v1/workloads/${rid}/keys/${rkey.json.key_id}`, { label: "nope" });
    assert.equal(updateRetired.status, 409, updateRetired.text);
    assert.equal(errCode(updateRetired), "WORKLOAD_RETIRED");

    // contract surface
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.equal(contract.json.caller_keys.update_endpoint, "PATCH /api/fleet/v1/workloads/:id/keys/:keyId");
    assert.equal(contract.json.caller_keys.console_update_endpoint, "POST /api/wanxing/v1/console/workloads/:id/keys/:keyId/update");
    assert.ok(contract.json.caller_keys.update_fields.includes("rate_limit_per_minute"));
    assert.ok(contract.json.error_codes.includes("KEY_NOT_ACTIVE"));
    assert.equal(contract.json.caller_keys.update_semantics.includes("KEY_NOT_ACTIVE"), true);
  } finally {
    await h.close();
    await up.close();
  }
});

// ── 2. bulk active-lease reclaim ─────────────────────────────────────────────

test("runtime plane v18: bulk reclaim reclaims every active lease, writes [bulk] audits, frees quota immediately, and handles zero-active/retired/invalid cases", async () => {
  const clock = makeClock();
  const up = await upstreamServer("bulk");
  const h = await harness({ clock });
  try {
    const id = "wx-v18-bulk";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, up.base))).status, 201);
    assert.equal((await call(h.base, "PUT", `/api/fleet/v1/workloads/${id}/limits`, { max_concurrent_leases: 3, max_calls_per_minute: null })).status, 200);

    // auth + invalid input + unknown workload
    assert.equal((await fetch(`${h.base}/api/fleet/v1/workloads/${id}/leases/reclaim`, { method: "POST" })).status, 401);
    for (const body of [[], { bogus: 1 }, { reason: 5 }, { reason: "a\nb" }, { reason: "x".repeat(201) }]) {
      const bad = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/leases/reclaim`, body);
      assert.equal(bad.status, 400, `${JSON.stringify(body)} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_LEASE_RECLAIM");
    }
    const unknown = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-nope/leases/reclaim", {});
    assert.equal(unknown.status, 404);
    assert.equal(errCode(unknown), "WORKLOAD_NOT_FOUND");

    // fill workload concurrency limit with 3 active leases
    const made = [];
    for (const holder of ["h1", "h2", "h3"]) {
      const lr = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: id, tenant: "tenant-a", holder, ttl_ms: 60000 });
      assert.equal(lr.status, 201, lr.text);
      made.push(lr.json);
    }
    const blocked = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: id, tenant: "tenant-a", holder: "h4", ttl_ms: 60000 });
    assert.equal(blocked.status, 429, blocked.text);
    assert.equal(errCode(blocked), "WORKLOAD_QUOTA_EXCEEDED");

    // bulk reclaim all active leases with actor+reason
    const reclaimed = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/leases/reclaim`, { reason: "cleanup all" }, { headers: { "x-wanxing-actor": "ops@example.com" } });
    assert.equal(reclaimed.status, 200, reclaimed.text);
    assert.equal(reclaimed.json.workload_id, id);
    assert.equal(reclaimed.json.changed, true);
    assert.equal(reclaimed.json.reclaimed_count, 3);
    assert.equal(reclaimed.json.lease_ids.length, 3);
    assert.deepEqual([...reclaimed.json.lease_ids].sort(), made.map((l) => l.lease_id).sort());
    assert.equal(reclaimed.json.leases.length, 3);
    for (const lease of reclaimed.json.leases) {
      assert.equal(lease.status, "reclaimed");
      assert.equal(typeof lease.reclaimed_at, "number");
      assert.equal(typeof lease.released_at, "number");
    }
    assert.equal(reclaimed.json.workload.id, id);

    // one audit event per reclaimed lease, tagged [bulk]
    const audit = await call(h.base, "GET", `/api/fleet/v1/audit?workload_id=${id}&action=lease_reclaimed`);
    assert.equal(audit.json.total, 3);
    for (const ev of audit.json.events) {
      assert.equal(ev.actor, "ops@example.com");
      assert.match(ev.reason, /^reclaimed lease ls_/);
      assert.match(ev.reason, /cleanup all/);
      assert.match(ev.reason, /\[bulk\]$/);
    }
    for (const l of made) assert.ok(audit.json.events.some((e) => e.reason.includes(l.lease_id)), `audit includes ${l.lease_id}`);

    // workload quota freed immediately: 3 fresh leases succeed, 4th fails
    for (let i = 0; i < 3; i += 1) {
      const lr = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: id, tenant: "tenant-a", holder: `n${i}`, ttl_ms: 60000 });
      assert.equal(lr.status, 201, `quota should be free after bulk reclaim: ${lr.text}`);
    }
    const blockedAgain = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: id, tenant: "tenant-a", holder: "n3", ttl_ms: 60000 });
    assert.equal(blockedAgain.status, 429);
    assert.equal(errCode(blockedAgain), "WORKLOAD_QUOTA_EXCEEDED");

    // zero active leases on a fresh workload: changed=false, no audit; also allowed when retired
    const zeroId = "wx-v18-bulk-zero";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(zeroId, up.base))).status, 201);
    const zero = await call(h.base, "POST", `/api/fleet/v1/workloads/${zeroId}/leases/reclaim`, {});
    assert.equal(zero.status, 200, zero.text);
    assert.equal(zero.json.changed, false);
    assert.equal(zero.json.reclaimed_count, 0);
    assert.deepEqual(zero.json.lease_ids, []);
    assert.deepEqual(zero.json.leases, []);
    const zeroAudit = await call(h.base, "GET", `/api/fleet/v1/audit?workload_id=${zeroId}&action=lease_reclaimed`);
    assert.equal(zeroAudit.json.total, 0);
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/workloads/${zeroId}/retire`, { reason: "done" })).status, 200);
    const retiredZero = await call(h.base, "POST", `/api/fleet/v1/workloads/${zeroId}/leases/reclaim`, {});
    assert.equal(retiredZero.status, 200, retiredZero.text);
    assert.equal(retiredZero.json.changed, false);

    // contract surface
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.equal(contract.json.lease_control.bulk_reclaim_endpoint, "POST /api/fleet/v1/workloads/:id/leases/reclaim");
    assert.equal(contract.json.lease_control.console_bulk_reclaim_endpoint, "POST /api/wanxing/v1/console/workloads/:id/leases/reclaim");
    assert.ok(contract.json.lease_control.bulk_reclaim_semantics.includes("[bulk]"));
    assert.ok(contract.json.lease_control.statuses.includes("reclaimed"));
  } finally {
    await h.close();
    await up.close();
  }
});

// ── 3. invocation trace CSV export ───────────────────────────────────────────

test("runtime plane v18: invocation CSV export validates query, emits fixed columns with BOM/RFC4180/formula guard/cost/dispute semantics, filters and count headers", async () => {
  const clock = makeClock();
  const up = await upstreamServer("inv");
  const h = await harness({ clock });
  try {
    const id = "wx-v18-inv";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, up.base, { unit_price_usd: 0.0025 }))).status, 201);

    // key whose label starts with "=" to exercise formula-injection guard
    const key = (await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys`, {
      label: "=cmd|'!A0", tenant: "tenant-csv",
    })).json;
    assert.ok(key.key?.startsWith("wxk_"));
    const entry = async (p = "/ok") => {
      const res = await fetch(`${h.base}/api/fleet/v1/workloads/${id}/entry${p}`, {
        headers: { authorization: `Bearer ${key.key}` },
      });
      const text = await res.text();
      return { status: res.status, text };
    };
    assert.equal((await entry("/ok")).status, 200);
    assert.equal((await entry("/fail")).status, 500);

    // rate-limited key produces a rejected invocation (blank cost_usd)
    const limitedKey = (await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys`, {
      label: "limited", tenant: "tenant-csv", rate_limit_per_minute: 1,
    })).json;
    const limitedEntry = async () => {
      const res = await fetch(`${h.base}/api/fleet/v1/workloads/${id}/entry/ok`, {
        headers: { authorization: `Bearer ${limitedKey.key}` },
      });
      return { status: res.status, text: await res.text() };
    };
    assert.equal((await limitedEntry()).status, 200);
    assert.equal((await limitedEntry()).status, 429);

    // dispute the ok invocation so dispute_status=disputed appears in CSV
    const okList = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/invocations?outcome=ok`);
    assert.equal(okList.status, 200, okList.text);
    const okInv = okList.json.invocations.find((i) => i.key_id === key.key_id);
    assert.ok(okInv, "main-key ok invocation present");
    const disputed = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/invocations/${okInv.id}/dispute`, { reason: "check" });
    assert.equal(disputed.status, 200, disputed.text);

    // auth + invalid filters
    assert.equal((await fetch(`${h.base}/api/fleet/v1/workloads/${id}/invocations/export`)).status, 401);
    const unknown = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-nope/invocations/export");
    assert.equal(unknown.status, 404);
    assert.equal(errCode(unknown), "WORKLOAD_NOT_FOUND");
    for (const qs of ["outcome=nope", "since=nope", "until=nope", `since=${START + 1000}&until=${START}`]) {
      const bad = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/invocations/export?${qs}`);
      assert.equal(bad.status, 400, `${qs} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_QUERY");
    }

    // full export raw bytes (BOM preserved)
    const { res: rawRes, buf: rawBuf } = await rawFetch(h.base, `/api/fleet/v1/workloads/${id}/invocations/export`);
    assert.equal(rawRes.status, 200);
    assert.deepEqual([...rawBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf], "starts with UTF-8 BOM");
    assert.match(rawRes.headers.get("content-type") || "", /^text\/csv;\s*charset=utf-8/i);
    assert.match(rawRes.headers.get("content-disposition") || "", /^attachment; filename="wanxing-invocations-wx-v18-inv-\d+\.csv"$/);
    assert.equal(rawRes.headers.get("x-wanxing-invocations-total"), "4");
    assert.equal(rawRes.headers.get("x-wanxing-invocations-shown"), "4");
    assert.equal(rawRes.headers.get("x-wanxing-invocations-limit"), "1000");
    const text = rawBuf.subarray(3).toString("utf8");
    const rows = parseCsv(text);
    assert.deepEqual(rows[0], CSV_COLUMNS);
    assert.equal(rows.length, 5);
    const dataRows = rows.slice(1).map((r) => Object.fromEntries(CSV_COLUMNS.map((c, i) => [c, r[i]])));
    const mainOk = dataRows.find((r) => r.outcome === "ok" && r.caller === "'=cmd|'!A0");
    const limitedOk = dataRows.find((r) => r.outcome === "ok" && r.caller === "limited");
    const failedRow = dataRows.find((r) => r.outcome === "failed");
    const rejectedRow = dataRows.find((r) => r.outcome === "rejected");
    assert.ok(mainOk && limitedOk && failedRow && rejectedRow, `rows: ${JSON.stringify(dataRows.map((r) => [r.outcome, r.caller]))}`);
    for (const row of dataRows) {
      assert.match(row.id, /^inv_/);
      assert.match(row.started_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.match(row.ended_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.equal(row.tenant, "tenant-csv");
      assert.equal(row.caller_kind, "workload-key");
      assert.ok(row.key_id);
      assert.ok(row.version);
      assert.equal(row.method, "GET");
      assert.match(row.duration_ms, /^\d+$/);
    }
    const entryOkPath = `/api/fleet/v1/workloads/${id}/entry/ok`;
    const entryFailPath = `/api/fleet/v1/workloads/${id}/entry/fail`;
    assert.equal(mainOk.path, entryOkPath);
    assert.equal(limitedOk.path, entryOkPath);
    assert.equal(rejectedRow.path, entryOkPath);
    assert.equal(failedRow.path, entryFailPath);
    assert.equal(mainOk.http_status, "200");
    assert.equal(mainOk.cost_usd, "0.0025");
    assert.equal(mainOk.dispute_status, "disputed");
    assert.equal(limitedOk.http_status, "200");
    assert.equal(limitedOk.cost_usd, "0.0025");
    assert.equal(limitedOk.dispute_status, "none");
    assert.equal(failedRow.http_status, "500");
    assert.equal(failedRow.error_code, "http_500");
    assert.equal(failedRow.cost_usd, "0.0025");
    assert.equal(failedRow.dispute_status, "none");
    assert.equal(rejectedRow.http_status, "429");
    assert.equal(rejectedRow.error_code, "KEY_RATE_LIMITED");
    assert.equal(rejectedRow.cost_usd, "");
    assert.equal(rejectedRow.dispute_status, "none");

    // filters: outcome + tenant + since/until + zero-row
    const okOnly = await rawFetch(h.base, `/api/fleet/v1/workloads/${id}/invocations/export?outcome=ok`);
    assert.equal(okOnly.res.status, 200);
    const okRows = parseCsv(okOnly.buf.subarray(3).toString("utf8"));
    assert.equal(okRows.length, 3);
    assert.ok(okRows.slice(1).every((r) => r[3] === "ok"));
    assert.equal(okOnly.res.headers.get("x-wanxing-invocations-total"), "2");
    assert.equal(okOnly.res.headers.get("x-wanxing-invocations-shown"), "2");

    const tenantFilter = await rawFetch(h.base, `/api/fleet/v1/workloads/${id}/invocations/export?tenant=tenant-csv`);
    assert.equal(tenantFilter.res.headers.get("x-wanxing-invocations-total"), "4");
    const zeroTenant = await rawFetch(h.base, `/api/fleet/v1/workloads/${id}/invocations/export?tenant=other`);
    assert.equal(zeroTenant.res.status, 200);
    assert.equal(zeroTenant.res.headers.get("x-wanxing-invocations-total"), "0");
    assert.equal(zeroTenant.res.headers.get("x-wanxing-invocations-shown"), "0");
    assert.equal(zeroTenant.buf.subarray(3).toString("utf8"), `${CSV_COLUMNS.join(",")}\r\n`);

    const zeroUntil = await rawFetch(h.base, `/api/fleet/v1/workloads/${id}/invocations/export?until=${START - 1}`);
    assert.equal(zeroUntil.res.headers.get("x-wanxing-invocations-total"), "0");
    assert.equal(zeroUntil.res.headers.get("x-wanxing-invocations-shown"), "0");
    const allSince = await rawFetch(h.base, `/api/fleet/v1/workloads/${id}/invocations/export?since=${START - 1}`);
    assert.equal(allSince.res.headers.get("x-wanxing-invocations-total"), "4");

    // limit 1 and clamp 5000
    const one = await rawFetch(h.base, `/api/fleet/v1/workloads/${id}/invocations/export?limit=1`);
    assert.equal(one.res.headers.get("x-wanxing-invocations-limit"), "1");
    assert.equal(one.res.headers.get("x-wanxing-invocations-total"), "4");
    assert.equal(one.res.headers.get("x-wanxing-invocations-shown"), "1");
    assert.equal(parseCsv(one.buf.subarray(3).toString("utf8")).length, 2);
    const clamped = await rawFetch(h.base, `/api/fleet/v1/workloads/${id}/invocations/export?limit=9999`);
    assert.equal(clamped.res.status, 200);
    assert.equal(clamped.res.headers.get("x-wanxing-invocations-limit"), "5000");

    // contract surface
    const contract = await call(h.base, "GET", "/api/fleet/v1/runtime/contract");
    assert.equal(contract.json.invocation_export.endpoint, "GET /api/fleet/v1/workloads/:id/invocations/export");
    assert.equal(contract.json.invocation_export.console_endpoint, "GET /api/wanxing/v1/console/workloads/:id/invocations/export");
    assert.equal(contract.json.invocation_export.limit_default, 1000);
    assert.equal(contract.json.invocation_export.limit_max, 5000);
    assert.deepEqual(contract.json.invocation_export.columns, CSV_COLUMNS);
  } finally {
    await h.close();
    await up.close();
  }
});