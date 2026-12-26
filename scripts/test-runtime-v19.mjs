#!/usr/bin/env node
// ── runtime plane v19 tests: bulk caller-key revoke + lease admin extend + invocation caller insights ──
//
//   node --test scripts/test-runtime-v19.mjs
//
// Covers v19 against a real observer app (SQLite fixture) and local HTTP fakes:
//   - bulk caller-key revoke: active-only sweep, keep_key_id, [bulk] audit,
//     idempotent zero-active no-op, invalid body/unknown/cross-workload/retired
//     errors, entry auth effect, contract surface.
//   - lease admin extend: ttl_ms range + validation, max(current, now+ttl)
//     non-shortening semantics, no-op without audit, lease_extended audit with
//     old/new expiry, expired/released/unknown leases, contract surface.
//   - invocation caller/key_id filters (list + CSV export), validation, stats
//     aggregation by caller and error over explicit windows/tenant, contract.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-v19-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-v19-token";
const START = Date.UTC(2027, 10, 19, 9, 0, 0);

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
    requirements: { health_url: "/health", timeout_ms: 5000, concurrency: 8, replicas: 1 },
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

// ── 1. bulk caller-key revoke ─────────────────────────────────────────────────

test("runtime plane v19: bulk key revoke revokes active keys except keep_key_id, writes [bulk] audits, and handles no-op/invalid/unknown/cross-workload/retired", async () => {
  const clock = makeClock();
  const up = await upstreamServer("bulk-keys");
  const h = await harness({ clock });
  try {
    const id = "wx-v19-keys";
    const other = "wx-v19-other";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, up.base))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(other, up.base))).status, 201);

    const mk = async (wid, body) => {
      const r = await call(h.base, "POST", `/api/fleet/v1/workloads/${wid}/keys`, body);
      assert.equal(r.status, 201, r.text);
      return r.json;
    };
    const k1 = await mk(id, { label: "old-1" });
    const k2 = await mk(id, { label: "keep-me" });
    const k3 = await mk(id, { label: "expiring-later", expires_at: START + 60000 });
    const k4 = await mk(id, { label: "already-revoked" });
    const k5 = await mk(id, { label: "already-expired", expires_at: START + 1000 });
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys/${k4.key_id}/revoke`, {})).status, 200);
    clock.advance(2000);
    const kOther = await mk(other, { label: "other-key" });

    // auth + unknown workload
    assert.equal((await fetch(`${h.base}/api/fleet/v1/workloads/${id}/keys/revoke-all`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
    const unknownWl = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-nope/keys/revoke-all", {});
    assert.equal(unknownWl.status, 404);
    assert.equal(errCode(unknownWl), "WORKLOAD_NOT_FOUND");

    // invalid bodies
    for (const body of [
      [], { bogus: 1 }, { reason: 5 }, { reason: "line1\nline2" }, { reason: "x".repeat(201) },
      { keep_key_id: 5 }, { keep_key_id: "" + " ".repeat(2) }, { keep_key_id: "x".repeat(101) },
    ]) {
      const bad = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys/revoke-all`, body);
      assert.equal(bad.status, 400, `${JSON.stringify(body)} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_KEY_REQUEST");
      assert.ok(Array.isArray(bad.json.error.details) && bad.json.error.details.length > 0);
    }

    // keep_key_id errors: unknown, cross-workload, revoked, expired
    const keepUnknown = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys/revoke-all`, { keep_key_id: "wkey_nope" });
    assert.equal(keepUnknown.status, 404);
    assert.equal(errCode(keepUnknown), "KEY_NOT_FOUND");
    const keepCross = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys/revoke-all`, { keep_key_id: kOther.key_id });
    assert.equal(keepCross.status, 404);
    assert.equal(errCode(keepCross), "KEY_NOT_FOUND");
    const keepRevoked = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys/revoke-all`, { keep_key_id: k4.key_id });
    assert.equal(keepRevoked.status, 409, keepRevoked.text);
    assert.equal(errCode(keepRevoked), "KEY_NOT_ACTIVE");
    assert.equal(keepRevoked.json.error.status, "revoked");
    const keepExpired = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys/revoke-all`, { keep_key_id: k5.key_id });
    assert.equal(keepExpired.status, 409, keepExpired.text);
    assert.equal(errCode(keepExpired), "KEY_NOT_ACTIVE");
    assert.equal(keepExpired.json.error.status, "expired");

    // bulk revoke keeping k2; active keys at now are k1, k2, k3 (k4 revoked, k5 expired)
    const bulk = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys/revoke-all`, { reason: "rotated fleet", keep_key_id: k2.key_id }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(bulk.status, 200, bulk.text);
    assert.equal(bulk.json.workload_id, id);
    assert.equal(bulk.json.changed, true);
    assert.equal(bulk.json.revoked_count, 2);
    assert.deepEqual(bulk.json.key_ids, [k1.key_id, k3.key_id]);
    assert.deepEqual(bulk.json.keys.map((k) => k.key_id), [k1.key_id, k3.key_id]);
    assert.equal(bulk.json.kept_key_id, k2.key_id);
    for (const k of bulk.json.keys) {
      assert.equal(k.revoked_at, clock.now());
      assert.equal(k.active, false);
    }

    const listAfter = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/keys`);
    const byId = new Map(listAfter.json.keys.map((k) => [k.key_id, k]));
    assert.equal(byId.get(k1.key_id).revoked_at, clock.now());
    assert.equal(byId.get(k2.key_id).revoked_at, null);
    assert.equal(byId.get(k2.key_id).active, true);
    assert.equal(byId.get(k3.key_id).revoked_at, clock.now());
    assert.equal(byId.get(k4.key_id).revoked_at, START);
    assert.equal(byId.get(k5.key_id).revoked_at, null);
    assert.equal(byId.get(k5.key_id).expired, true);
    assert.equal(byId.get(k5.key_id).active, false);

    // audits: 1 earlier single revoke + 2 bulk events tagged [bulk]
    const auditAll = await call(h.base, "GET", `/api/fleet/v1/audit?workload_id=${id}&action=key_revoked`);
    assert.equal(auditAll.json.total, 3);
    const bulkAudits = auditAll.json.events.filter((e) => e.reason.includes("[bulk]"));
    assert.equal(bulkAudits.length, 2);
    for (const ev of bulkAudits) {
      assert.equal(ev.actor, "ops@test");
      assert.ok(ev.reason.includes("rotated fleet"));
    }
    assert.ok(bulkAudits.some((e) => e.reason.includes("old-1") && e.reason.includes(k1.key_prefix)));
    assert.ok(bulkAudits.some((e) => e.reason.includes("expiring-later") && e.reason.includes(k3.key_prefix)));

    // second call: only k2 active, kept -> changed false, no audit
    const noop = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys/revoke-all`, { keep_key_id: k2.key_id });
    assert.equal(noop.status, 200, noop.text);
    assert.equal(noop.json.changed, false);
    assert.equal(noop.json.revoked_count, 0);
    assert.deepEqual(noop.json.key_ids, []);
    assert.deepEqual(noop.json.keys, []);
    assert.equal(noop.json.kept_key_id, k2.key_id);
    const auditAfterNoop = await call(h.base, "GET", `/api/fleet/v1/audit?workload_id=${id}&action=key_revoked`);
    assert.equal(auditAfterNoop.json.total, 3);

    // entry auth effect: k1/k3 dead, k2 still works
    const entryWith = async (secret) => call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry/ok`, undefined, { token: null, headers: { authorization: `Bearer ${secret}` } });
    assert.equal((await entryWith(k1.key)).status, 401);
    assert.equal((await entryWith(k3.key)).status, 401);
    const stillOk = await entryWith(k2.key);
    assert.equal(stillOk.status, 200, stillOk.text);

    // empty body on other workload revokes every active key (kept_key_id null)
    const o1 = await mk(other, { label: "o-1" });
    const o2 = await mk(other, { label: "o-2" });
    const revokeAllOther = await call(h.base, "POST", `/api/fleet/v1/workloads/${other}/keys/revoke-all`, {});
    assert.equal(revokeAllOther.status, 200, revokeAllOther.text);
    assert.equal(revokeAllOther.json.changed, true);
    assert.equal(revokeAllOther.json.kept_key_id, null);
    assert.deepEqual(new Set(revokeAllOther.json.key_ids), new Set([kOther.key_id, o1.key_id, o2.key_id]));
    assert.equal(revokeAllOther.json.revoked_count, 3);
    const otherAudit = await call(h.base, "GET", `/api/fleet/v1/audit?workload_id=${other}&action=key_revoked`);
    assert.equal(otherAudit.json.total, 3);
    assert.equal(otherAudit.json.events.filter((e) => e.reason.includes("[bulk]")).length, 3);

    // retired workload rejects bulk revoke
    const rid = "wx-v19-retire-keys";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(rid, up.base))).status, 201);
    assert.equal((await mk(rid, { label: "retire-key" })).key_id.startsWith("wkey_"), true);
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/workloads/${rid}/retire`, { reason: "done" })).status, 200);
    const retired = await call(h.base, "POST", `/api/fleet/v1/workloads/${rid}/keys/revoke-all`, {});
    assert.equal(retired.status, 409, retired.text);
    assert.equal(errCode(retired), "WORKLOAD_RETIRED");

    // contract surface
    const contract = (await call(h.base, "GET", "/api/fleet/v1/runtime/contract")).json;
    const ck = contract.caller_keys;
    assert.equal(ck.bulk_revoke_endpoint, "POST /api/fleet/v1/workloads/:id/keys/revoke-all");
    assert.equal(ck.console_bulk_revoke_endpoint, "POST /api/wanxing/v1/console/workloads/:id/keys/revoke-all");
    assert.deepEqual(ck.bulk_revoke_fields, ["reason", "keep_key_id"]);
    assert.ok(ck.bulk_revoke_semantics.includes("[bulk]"));
    assert.ok(contract.error_codes.includes("INVALID_KEY_REQUEST"));
  } finally {
    await h.close();
    await up.close();
  }
});

// ── 2. lease admin extend ─────────────────────────────────────────────────────

test("runtime plane v19: lease extend enforces ttl range, never shortens, writes lease_extended only on change, and rejects unknown/inactive leases", async () => {
  const clock = makeClock();
  const up = await upstreamServer("lease-extend");
  const h = await harness({ clock });
  try {
    const id = "wx-v19-lease";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, up.base))).status, 201);

    const created = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: id, tenant: "tenant-a", holder: "worker-1", ttl_ms: 10000 });
    assert.equal(created.status, 201, created.text);
    const lease = created.json;
    assert.equal(lease.status, "active");
    assert.equal(lease.expires_at, START + 10000);
    assert.equal(lease.heartbeat_at, START);

    // auth + unknown lease
    assert.equal((await fetch(`${h.base}/api/fleet/v1/leases/${lease.lease_id}/extend`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ttl_ms: 5000 }) })).status, 401);
    const unknown = await call(h.base, "POST", "/api/fleet/v1/leases/lease_nope/extend", { ttl_ms: 5000 });
    assert.equal(unknown.status, 404);
    assert.equal(errCode(unknown), "LEASE_NOT_FOUND");

    // invalid bodies
    for (const body of [
      [], {}, { ttl_ms: 999 }, { ttl_ms: 300001 }, { ttl_ms: "abc" }, { ttl_ms: true }, { ttl_ms: 1.5 },
      { ttl_ms: 1000, bogus: 1 }, { ttl_ms: 1000, reason: 5 }, { ttl_ms: 1000, reason: "a\nb" }, { ttl_ms: 1000, reason: "x".repeat(201) },
    ]) {
      const bad = await call(h.base, "POST", `/api/fleet/v1/leases/${lease.lease_id}/extend`, body);
      assert.equal(bad.status, 400, `${JSON.stringify(body)} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_LEASE_EXTEND");
      assert.ok(Array.isArray(bad.json.error.details) && bad.json.error.details.length > 0);
    }

    // at START+2000, ttl=5000 => now+ttl=START+7000 < current expiry START+10000 => no-op, never shorten
    clock.advance(2000);
    const noop = await call(h.base, "POST", `/api/fleet/v1/leases/${lease.lease_id}/extend`, { ttl_ms: 5000, reason: "should not shorten" });
    assert.equal(noop.status, 200, noop.text);
    assert.equal(noop.json.changed, false);
    assert.equal(noop.json.previous_expires_at, START + 10000);
    assert.equal(noop.json.lease.expires_at, START + 10000);
    assert.equal(noop.json.lease.status, "active");
    const audit0 = await call(h.base, "GET", `/api/fleet/v1/audit?workload_id=${id}&action=lease_extended`);
    assert.equal(audit0.json.total, 0, "unchanged extend must not write audit");

    // extend to now+60000
    const ext1 = await call(h.base, "POST", `/api/fleet/v1/leases/${lease.lease_id}/extend`, { ttl_ms: 60000, reason: "long job" }, { headers: { "x-wanxing-actor": "ops@test" } });
    assert.equal(ext1.status, 200, ext1.text);
    assert.equal(ext1.json.changed, true);
    assert.equal(ext1.json.previous_expires_at, START + 10000);
    assert.equal(ext1.json.lease.expires_at, START + 62000);
    assert.equal(ext1.json.lease.status, "active");
    assert.equal(ext1.json.lease.heartbeat_at, START, "operator extend must not touch heartbeat_at");

    const audit1 = await call(h.base, "GET", `/api/fleet/v1/audit?workload_id=${id}&action=lease_extended`);
    assert.equal(audit1.json.total, 1);
    const ev = audit1.json.events[0];
    assert.equal(ev.actor, "ops@test");
    assert.ok(ev.reason.includes(lease.lease_id));
    assert.ok(ev.reason.includes("holder worker-1"));
    assert.ok(ev.reason.includes("tenant tenant-a"));
    assert.ok(ev.reason.includes(new Date(START + 10000).toISOString()));
    assert.ok(ev.reason.includes(new Date(START + 62000).toISOString()));
    assert.ok(ev.reason.includes("long job"));
    const wlEvents = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/events`);
    assert.ok(wlEvents.json.events.some((e) => e.action === "lease_extended" && e.reason.includes("long job")));

    // extend to max TTL 300000
    const ext2 = await call(h.base, "POST", `/api/fleet/v1/leases/${lease.lease_id}/extend`, { ttl_ms: 300000 });
    assert.equal(ext2.status, 200, ext2.text);
    assert.equal(ext2.json.changed, true);
    assert.equal(ext2.json.previous_expires_at, START + 62000);
    assert.equal(ext2.json.lease.expires_at, START + 302000);
    const audit2 = await call(h.base, "GET", `/api/fleet/v1/audit?workload_id=${id}&action=lease_extended`);
    assert.equal(audit2.json.total, 2);

    // active list reflects extended expiry
    const listed = await call(h.base, "GET", `/api/fleet/v1/leases?status=active&workload_id=${id}`);
    assert.equal(listed.json.leases.length, 1);
    assert.equal(listed.json.leases[0].expires_at, START + 302000);

    // expired lease cannot be extended (sweep marks it expired first)
    const l2 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: id, tenant: "tenant-a", holder: "worker-2", ttl_ms: 1000 });
    assert.equal(l2.status, 201, l2.text);
    clock.advance(1500);
    const expiredExt = await call(h.base, "POST", `/api/fleet/v1/leases/${l2.json.lease_id}/extend`, { ttl_ms: 5000 });
    assert.equal(expiredExt.status, 409, expiredExt.text);
    assert.equal(errCode(expiredExt), "LEASE_NOT_ACTIVE");
    assert.equal(expiredExt.json.error.lease.status, "expired");

    // released lease cannot be extended
    const l3 = await call(h.base, "POST", "/api/fleet/v1/leases", { workload_id: id, tenant: "tenant-a", holder: "worker-3", ttl_ms: 10000 });
    assert.equal(l3.status, 201, l3.text);
    assert.equal((await call(h.base, "POST", `/api/fleet/v1/leases/${l3.json.lease_id}/release`, {})).status, 200);
    const releasedExt = await call(h.base, "POST", `/api/fleet/v1/leases/${l3.json.lease_id}/extend`, { ttl_ms: 5000 });
    assert.equal(releasedExt.status, 409, releasedExt.text);
    assert.equal(errCode(releasedExt), "LEASE_NOT_ACTIVE");
    assert.equal(releasedExt.json.error.lease.status, "released");

    // contract surface
    const contract = (await call(h.base, "GET", "/api/fleet/v1/runtime/contract")).json;
    assert.equal(contract.lease_control.extend_endpoint, "POST /api/fleet/v1/leases/:id/extend");
    assert.equal(contract.lease_control.console_extend_endpoint, "POST /api/wanxing/v1/console/leases/:id/extend");
    assert.deepEqual(contract.lease_control.extend_ttl_range_ms, [1000, 300000]);
    assert.ok(contract.lease_control.extend_semantics.includes("max("));
    assert.ok(contract.error_codes.includes("INVALID_LEASE_EXTEND"));
  } finally {
    await h.close();
    await up.close();
  }
});

// ── 3. invocation caller/key_id filters + caller/error stats ──────────────────

test("runtime plane v19: invocation list/export support caller+key_id filters and stats aggregates by caller/error over window and tenant", async () => {
  const clock = makeClock();
  const up = await upstreamServer("insights");
  const h = await harness({ clock });
  try {
    const id = "wx-v19-insights";
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl(id, up.base, { unit_price_usd: 0.004 }))).status, 201);

    const mk = async (body) => {
      const r = await call(h.base, "POST", `/api/fleet/v1/workloads/${id}/keys`, body);
      assert.equal(r.status, 201, r.text);
      return r.json;
    };
    const keyA = await mk({ label: "runner-a", tenant: "tenant-a" });
    const keyB = await mk({ label: "runner-b", tenant: "tenant-b" });

    const entryKey = (secret, sub = "/ok") => call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry${sub}`, undefined, {
      token: null, headers: { authorization: `Bearer ${secret}` },
    });
    // pre-window (t = START): runner-a 2 ok + 1 failed; runner-b 1 failed;
    // anonymous 1 rejected; invalid key 1 rejected; platform 1 ok
    assert.equal((await entryKey(keyA.key, "/ok")).status, 200);
    assert.equal((await entryKey(keyA.key, "/ok")).status, 200);
    assert.equal((await entryKey(keyA.key, "/fail")).status, 500);
    assert.equal((await entryKey(keyB.key, "/fail")).status, 500);
    const anon = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry/ok`, undefined, { token: null });
    assert.equal(anon.status, 401);
    const invalid = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry/ok`, undefined, {
      token: null, headers: { authorization: "Bearer wxk_not-a-real-key" },
    });
    assert.equal(invalid.status, 401);
    const platform = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/entry/ok`, undefined, {
      headers: { "x-wanxing-holder": "platform-runner", "x-wanxing-tenant": "tenant-p" },
    });
    assert.equal(platform.status, 200, platform.text);

    // advance 2h: one recent runner-a ok call (within 1h window)
    clock.advance(2 * 3600 * 1000);
    assert.equal((await entryKey(keyA.key, "/ok")).status, 200);
    const NOW = clock.now();

    // list filters
    const byCaller = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/invocations?caller=runner-a&limit=50`);
    assert.equal(byCaller.status, 200, byCaller.text);
    assert.equal(byCaller.json.filters.caller, "runner-a");
    assert.equal(byCaller.json.filters.key_id, null);
    assert.equal(byCaller.json.summary.total, 4);
    assert.equal(byCaller.json.summary.ok, 3);
    assert.equal(byCaller.json.summary.failed, 1);
    assert.equal(byCaller.json.reconciliation.scope, "filtered");
    assert.equal(byCaller.json.invocations.length, 4);
    assert.ok(byCaller.json.invocations.every((i) => i.caller === "runner-a" && i.key_id === keyA.key_id));

    const byCallerAndKey = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/invocations?caller=runner-a&key_id=${keyB.key_id}`);
    assert.equal(byCallerAndKey.status, 200, byCallerAndKey.text);
    assert.equal(byCallerAndKey.json.summary.total, 0);
    assert.deepEqual(byCallerAndKey.json.invocations, []);

    const byKeyOk = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/invocations?key_id=${keyA.key_id}&outcome=ok`);
    assert.equal(byKeyOk.status, 200, byKeyOk.text);
    assert.equal(byKeyOk.json.summary.total, 3);
    assert.equal(byKeyOk.json.summary.failed, 0);
    assert.ok(byKeyOk.json.invocations.every((i) => i.caller === "runner-a" && i.key_id === keyA.key_id && i.outcome === "ok"));

    // filter validation
    for (const q of [`caller=${"x".repeat(201)}`, `key_id=${"x".repeat(101)}`]) {
      const bad = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/invocations?${q}`);
      assert.equal(bad.status, 400, `${q} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_QUERY");
      const badExp = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/invocations/export?${q}`);
      assert.equal(badExp.status, 400, `${q} -> ${badExp.text}`);
      assert.equal(errCode(badExp), "INVALID_QUERY");
    }

    // CSV export with caller/key_id filters
    const csvCaller = await rawFetch(h.base, `/api/fleet/v1/workloads/${id}/invocations/export?caller=runner-a&limit=100`);
    assert.equal(csvCaller.res.status, 200);
    assert.equal(csvCaller.res.headers.get("x-wanxing-invocations-total"), "4");
    assert.equal(csvCaller.res.headers.get("x-wanxing-invocations-shown"), "4");
    const csvCallerRows = parseCsv(csvCaller.buf.toString("utf8"));
    assert.equal(csvCallerRows.length, 5);
    assert.equal(csvCallerRows[0][7], "caller");
    assert.equal(csvCallerRows[0][9], "key_id");
    for (const row of csvCallerRows.slice(1)) {
      assert.equal(row[7], "runner-a");
      assert.equal(row[9], keyA.key_id);
    }
    const csvKey = await rawFetch(h.base, `/api/fleet/v1/workloads/${id}/invocations/export?caller=runner-b&key_id=${keyB.key_id}&outcome=failed`);
    assert.equal(csvKey.res.status, 200);
    assert.equal(csvKey.res.headers.get("x-wanxing-invocations-total"), "1");
    assert.equal(csvKey.res.headers.get("x-wanxing-invocations-shown"), "1");
    const csvKeyRows = parseCsv(csvKey.buf.toString("utf8"));
    assert.equal(csvKeyRows.length, 2);
    assert.equal(csvKeyRows[1][7], "runner-b");
    assert.equal(csvKeyRows[1][8], "workload-key");
    assert.equal(csvKeyRows[1][9], keyB.key_id);
    assert.equal(csvKeyRows[1][5], "http_500");

    // stats default window 24h
    const st = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/invocations/stats`);
    assert.equal(st.status, 200, st.text);
    assert.equal(st.json.workload_id, id);
    assert.equal(st.json.window_hours, 24);
    assert.equal(st.json.generated_at, NOW);
    assert.equal(st.json.window.until, NOW);
    assert.equal(st.json.window.since, NOW - 24 * 3600 * 1000);
    assert.deepEqual(st.json.filters, { tenant: null });
    assert.deepEqual(st.json.summary, { total: 8, ok: 4, failed: 2, pending: 0, rejected: 2 });
    assert.equal(st.json.by_caller_total, 5);
    assert.equal(st.json.by_caller.length, 5);
    assert.deepEqual(st.json.by_caller.map((c) => [c.caller, c.caller_kind, c.key_id, c.total, c.top_error_code]), [
      ["runner-a", "workload-key", keyA.key_id, 4, "http_500"],
      ["platform-runner", "platform", null, 1, null],
      ["runner-b", "workload-key", keyB.key_id, 1, "http_500"],
      ["unauthenticated", "anonymous", null, 1, "AUTH_REQUIRED"],
      ["unauthenticated", "invalid-key", null, 1, "INVALID_CALLER_KEY"],
    ]);
    const [gA, gP, gB, gAnon, gInv] = st.json.by_caller;
    assert.deepEqual(
      { total: gA.total, ok: gA.ok, failed: gA.failed, pending: gA.pending, rejected: gA.rejected, last_call_at: gA.last_call_at, top_error_code: gA.top_error_code, top_error_count: gA.top_error_count },
      { total: 4, ok: 3, failed: 1, pending: 0, rejected: 0, last_call_at: NOW, top_error_code: "http_500", top_error_count: 1 },
    );
    assert.equal(gP.ok, 1);
    assert.equal(gP.top_error_count, 0);
    assert.equal(gB.failed, 1);
    assert.equal(gB.last_call_at, START);
    assert.equal(gAnon.rejected, 1);
    assert.equal(gAnon.top_error_code, "AUTH_REQUIRED");
    assert.equal(gInv.top_error_code, "INVALID_CALLER_KEY");
    assert.equal(st.json.by_error_total, 3);
    assert.deepEqual(st.json.by_error, [
      { error_code: "http_500", count: 2 },
      { error_code: "AUTH_REQUIRED", count: 1 },
      { error_code: "INVALID_CALLER_KEY", count: 1 },
    ]);

    // stats 1h window excludes pre-window calls
    const st1 = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/invocations/stats?window_hours=1`);
    assert.equal(st1.status, 200, st1.text);
    assert.equal(st1.json.window_hours, 1);
    assert.equal(st1.json.window.since, NOW - 3600 * 1000);
    assert.deepEqual(st1.json.summary, { total: 1, ok: 1, failed: 0, pending: 0, rejected: 0 });
    assert.equal(st1.json.by_caller_total, 1);
    assert.deepEqual(st1.json.by_caller.map((c) => [c.caller, c.key_id, c.total]), [["runner-a", keyA.key_id, 1]]);
    assert.equal(st1.json.by_error_total, 0);
    assert.deepEqual(st1.json.by_error, []);

    // stats tenant filter
    const stB = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/invocations/stats?window_hours=24&tenant=tenant-b`);
    assert.equal(stB.status, 200, stB.text);
    assert.deepEqual(stB.json.filters, { tenant: "tenant-b" });
    assert.deepEqual(stB.json.summary, { total: 1, ok: 0, failed: 1, pending: 0, rejected: 0 });
    assert.equal(stB.json.by_caller_total, 1);
    assert.equal(stB.json.by_caller[0].caller, "runner-b");
    assert.equal(stB.json.by_caller[0].failed, 1);
    assert.equal(stB.json.by_caller[0].top_error_code, "http_500");
    assert.deepEqual(stB.json.by_error, [{ error_code: "http_500", count: 1 }]);

    // stats validation + unknown workload
    for (const q of ["window_hours=0", "window_hours=169", "window_hours=abc", "window_hours=1.5"]) {
      const bad = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/invocations/stats?${q}`);
      assert.equal(bad.status, 400, `${q} -> ${bad.text}`);
      assert.equal(errCode(bad), "INVALID_QUERY");
    }
    const longTenant = await call(h.base, "GET", `/api/fleet/v1/workloads/${id}/invocations/stats?tenant=${"t".repeat(101)}`);
    assert.equal(longTenant.status, 400);
    assert.equal(errCode(longTenant), "INVALID_QUERY");
    const unknownWl = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-nope/invocations/stats");
    assert.equal(unknownWl.status, 404);
    assert.equal(errCode(unknownWl), "WORKLOAD_NOT_FOUND");

    // contract surface
    const contract = (await call(h.base, "GET", "/api/fleet/v1/runtime/contract")).json;
    assert.equal(contract.invocation_stats.endpoint, "GET /api/fleet/v1/workloads/:id/invocations/stats");
    assert.equal(contract.invocation_stats.console_endpoint, "GET /api/wanxing/v1/console/workloads/:id/invocations/stats");
    assert.deepEqual(contract.invocation_stats.query, ["window_hours", "tenant"]);
    assert.equal(contract.invocation_stats.window_hours_min, 1);
    assert.equal(contract.invocation_stats.window_hours_max, 168);
    assert.equal(contract.invocation_stats.caller_limit, 20);
    assert.equal(contract.invocation_stats.error_limit, 20);
    assert.ok(contract.invocation_export.query.includes("caller"));
    assert.ok(contract.invocation_export.query.includes("key_id"));
  } finally {
    await h.close();
    await up.close();
  }
});