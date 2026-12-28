#!/usr/bin/env node
// ── managed infra plane tests (契约纳管 v0) ─────────────────────────────────
//
//   node --test scripts/test-managed-infra.mjs
//
// Covers: service-credential gate, declaration validation (nothing registers
// on a bad declaration), register → no_data → probe → healthy with
// health/capacity/usage readings, ownership stays with the owner (reads only,
// GETs only), re-pointing the same id to a new endpoint, unreachable reports a
// reason and is never healthy, optional/undeclared endpoints read as no_data,
// health ok=false / missing ok / non-JSON honesty, persistence across restart,
// and on-demand `?refresh=1`.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");
const { validateDeclaration, evaluateStatus } = await import("../services/fleet-observer/managed-infra.js");

const tmp = mkdtempSync(path.join(tmpdir(), "managed-infra-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "managed-infra-token";
let clock = 1_800_001_234_567;
const now = () => clock;

async function harness(dataRoot = path.join(tmp, `d-${Math.random().toString(36).slice(2)}`), extra = {}) {
  const obs = createObserver({
    dataRoot,
    ingestToken: TOKEN,
    now,
    managedInfraProbeTimeoutMs: 800,
    ...extra,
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
  return { obs, srv, base, dataRoot, close };
}

// Fake "managed object": an owner-side read-only HTTP surface. It records every
// request so tests can prove Wanxing only ever issued GETs and never touched a
// decommissioned endpoint after a re-point.
async function ownerServer({ health = { ok: true }, capacity = null, usage = null, paths = {} } = {}) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    const spec = paths[req.url]
      ?? (req.url === "/healthz" ? { status: 200, body: health }
        : req.url === "/capacity" && capacity !== null ? { status: 200, body: capacity }
          : req.url === "/usage" && usage !== null ? { status: 200, body: usage }
            : null);
    if (req.method !== "GET") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "read only" }));
      return;
    }
    if (!spec) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    res.writeHead(spec.status ?? 200, { "content-type": spec.contentType ?? "application/json" });
    res.end(spec.raw !== undefined ? spec.raw : JSON.stringify(spec.body));
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    calls,
    base: `http://127.0.0.1:${srv.address().port}`,
    async close() {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    },
  };
}

async function call(base, method, p, body, token = TOKEN) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
  return { status: res.status, json, text };
}

const decl = (base, over = {}) => ({
  id: "agent-runner-fleet",
  kind: "runner-fleet",
  display_name: "agent-runner 机群",
  owner: "paas/agent-runner",
  endpoints: { health: `${base}/healthz`, capacity: `${base}/capacity`, usage: `${base}/usage` },
  ...over,
});

test("managed-infra: anonymous requests are refused on every route (no registration, no upstream call)", async () => {
  const h = await harness();
  const owner = await ownerServer();
  try {
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/managed-infra", decl(owner.base), "")).status, 401);
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/managed-infra", undefined, "")).status, 401);
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/managed-infra/agent-runner-fleet", undefined, "")).status, 401);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/managed-infra/agent-runner-fleet/probe", undefined, "")).status, 401);
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/managed-infra")).json.objects.length, 0);
    assert.equal(owner.calls.length, 0);
  } finally { await owner.close(); await h.close(); }
});

test("managed-infra: invalid declarations are refused with what is missing; nothing registers", async () => {
  const h = await harness();
  try {
    const bad = [
      [{}, ["id", "kind", "display_name", "owner", "endpoints"]],
      [{ ...decl("http://127.0.0.1:1"), kind: "not-a-kind" }, ["kind"]],
      [{ ...decl("http://127.0.0.1:1"), endpoints: { capacity: "http://127.0.0.1:1/c" } }, ["endpoints.health"]],
      [{ ...decl("http://127.0.0.1:1"), endpoints: { health: "ftp://x/health" } }, ["endpoints.health"]],
      [{ ...decl("http://127.0.0.1:1"), endpoints: { health: "http://user:pass@127.0.0.1:1/health" } }, ["credentials"]],
      [{ ...decl("http://127.0.0.1:1"), endpoints: { health: "http://127.0.0.1:1/health", logs: "http://127.0.0.1:1/logs" } }, ["unsupported endpoint"]],
    ];
    for (const [body, needles] of bad) {
      const r = await call(h.base, "POST", "/api/fleet/v1/managed-infra", body);
      assert.equal(r.status, 400, JSON.stringify(r.json));
      assert.ok(Array.isArray(r.json.details), "details names the missing/invalid fields");
      for (const n of needles) {
        assert.ok(r.json.details.some((d) => d.includes(n)), `expected a detail mentioning ${n}: ${JSON.stringify(r.json.details)}`);
      }
    }
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/managed-infra")).json.objects.length, 0);
  } finally { await h.close(); }
});

test("managed-infra: register → no_data until probed; probe reads health/capacity/usage; ownership stays with owner", async () => {
  const h = await harness();
  const owner = await ownerServer({ health: { ok: true, status: "up" }, capacity: { slots: 18, free: 4 }, usage: { turns_24h: 12, cost_usd: 1.5 } });
  try {
    const reg = await call(h.base, "POST", "/api/fleet/v1/managed-infra", decl(owner.base));
    assert.equal(reg.status, 201);
    assert.equal(reg.json.id, "agent-runner-fleet");
    assert.equal(reg.json.status, "no_data");
    assert.equal(reg.json.status_reason, "not_probed_yet");
    assert.equal(reg.json.probed_at, null);
    assert.deepEqual(Object.keys(reg.json.readings).sort(), ["capacity", "cost", "health", "sla", "usage"]);
    assert.deepEqual(reg.json.readings.health, { state: "no_data", reason: "not_probed_yet" });
    assert.equal(reg.json.owner, "paas/agent-runner");
    assert.equal(reg.json.ownership, "owner-kept");
    assert.equal(reg.json.reads_only, true);

    // Before any probe the list says no_data — not healthy, and it does not probe behind the caller's back.
    const before = await call(h.base, "GET", "/api/fleet/v1/managed-infra");
    assert.equal(before.json.objects[0].status, "no_data");
    assert.equal(before.json.summary.no_data, 1);
    assert.equal(before.json.summary.healthy, 0);
    assert.equal(owner.calls.length, 0);

    const probed = await call(h.base, "POST", "/api/fleet/v1/managed-infra/agent-runner-fleet/probe");
    assert.equal(probed.status, 200);
    assert.equal(probed.json.status, "healthy");
    assert.equal(probed.json.status_reason, null);
    assert.equal(probed.json.probed_at, now());
    assert.equal(probed.json.readings.health.state, "ok");
    assert.deepEqual(probed.json.readings.health.data, { ok: true, status: "up" });
    assert.deepEqual(probed.json.readings.capacity.data, { slots: 18, free: 4 });
    assert.deepEqual(probed.json.readings.usage.data, { turns_24h: 12, cost_usd: 1.5 });
    // Reads only: every call to the owner was a GET.
    assert.deepEqual(owner.calls, ["GET /healthz", "GET /capacity", "GET /usage"]);
    assert.equal(probed.json.owner, "paas/agent-runner");
    assert.equal(probed.json.ownership, "owner-kept");
    assert.equal(probed.json.reads_only, true);

    const after = await call(h.base, "GET", "/api/fleet/v1/managed-infra");
    assert.equal(after.json.summary.total, 1);
    assert.equal(after.json.summary.healthy, 1);
    assert.equal(after.json.objects[0].readings.usage.data.turns_24h, 12);
  } finally { await owner.close(); await h.close(); }
});

test("managed-infra: re-declaring the same id re-points endpoints; caller-visible id unchanged", async () => {
  const h = await harness();
  const a = await ownerServer({ usage: { turns: 1 } });
  const b = await ownerServer({ usage: { turns: 2 } });
  try {
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/managed-infra", decl(a.base))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/managed-infra/agent-runner-fleet/probe")).json.readings.usage.data.turns, 1);
    const callsAfterA = a.calls.length;

    clock += 1000;
    const rep = await call(h.base, "POST", "/api/fleet/v1/managed-infra", decl(b.base));
    assert.equal(rep.status, 200, "update, not a new object");
    assert.equal(rep.json.id, "agent-runner-fleet");
    assert.equal(rep.json.registered_at, 1_800_001_234_567, "first registration time is preserved");
    assert.equal(rep.json.updated_at, now());

    const probed = await call(h.base, "POST", "/api/fleet/v1/managed-infra/agent-runner-fleet/probe");
    assert.equal(probed.json.status, "healthy");
    assert.equal(probed.json.readings.usage.data.turns, 2);
    assert.equal(a.calls.length, callsAfterA, "the old endpoint is not called again after the re-point");
    assert.ok(b.calls.includes("GET /usage"));
    const list = await call(h.base, "GET", "/api/fleet/v1/managed-infra");
    assert.equal(list.json.objects.length, 1, "same id = same object");
    assert.equal(list.json.objects[0].id, "agent-runner-fleet");
    assert.equal(list.json.objects[0].endpoints.usage, `${b.base}/usage`);
  } finally { await a.close(); await b.close(); await h.close(); }
});

test("managed-infra: unreachable object is reported with a reason, never silently healthy", async () => {
  const h = await harness();
  const owner = await ownerServer();
  await call(h.base, "POST", "/api/fleet/v1/managed-infra", decl(owner.base));
  await owner.close(); // the object goes away after registration
  const probed = await call(h.base, "POST", "/api/fleet/v1/managed-infra/agent-runner-fleet/probe");
  assert.equal(probed.status, 200);
  assert.equal(probed.json.status, "unreachable");
  assert.ok(probed.json.status_reason.startsWith("health: "), probed.json.status_reason);
  assert.equal(probed.json.readings.health.state, "unreachable");
  assert.equal(probed.json.readings.capacity.state, "unreachable");
  const snap = await call(h.base, "GET", "/api/fleet/v1/managed-infra");
  assert.equal(snap.json.summary.healthy, 0);
  assert.equal(snap.json.summary.unreachable, 1);
  await h.close();
});

test("managed-infra: undeclared optional endpoints read as no_data with a reason", async () => {
  const h = await harness();
  const owner = await ownerServer();
  try {
    const reg = await call(h.base, "POST", "/api/fleet/v1/managed-infra", decl(owner.base, {
      endpoints: { health: `${owner.base}/healthz` },
    }));
    assert.equal(reg.status, 201);
    const probed = await call(h.base, "POST", "/api/fleet/v1/managed-infra/agent-runner-fleet/probe");
    assert.equal(probed.json.status, "healthy");
    assert.deepEqual(probed.json.readings.capacity, { state: "no_data", reason: "endpoint_not_declared" });
    assert.deepEqual(probed.json.readings.usage, { state: "no_data", reason: "endpoint_not_declared" });
    assert.deepEqual(owner.calls, ["GET /healthz"]);
  } finally { await owner.close(); await h.close(); }
});

test("managed-infra: health ok=false → unhealthy; missing ok → unknown; non-JSON → unreachable", async () => {
  const h = await harness();
  const owner = await ownerServer({
    paths: {
      "/unhealthy": { body: { ok: false, reason: "quota exhausted" } },
      "/no-ok": { body: { status: "up" } },
      "/text": { contentType: "text/plain", raw: "ok" },
      "/http500": { status: 500, body: { ok: false } },
    },
  });
  try {
    const cases = [["u-unhealthy", "/unhealthy"], ["u-unknown", "/no-ok"], ["u-text", "/text"], ["u-500", "/http500"]];
    for (const [id, hp] of cases) {
      const body = decl(owner.base, { id, display_name: id, endpoints: { health: `${owner.base}${hp}` } });
      assert.equal((await call(h.base, "POST", "/api/fleet/v1/managed-infra", body)).status, 201);
    }
    const snap = await call(h.base, "GET", "/api/fleet/v1/managed-infra?refresh=1");
    const byId = Object.fromEntries(snap.json.objects.map((o) => [o.id, o]));
    assert.equal(byId["u-unhealthy"].status, "unhealthy");
    assert.equal(byId["u-unhealthy"].status_reason, "quota exhausted");
    assert.equal(byId["u-unknown"].status, "unknown");
    assert.match(byId["u-unknown"].status_reason, /no boolean "ok"/);
    assert.equal(byId["u-text"].status, "unreachable");
    assert.equal(byId["u-text"].status_reason, "health: invalid_json");
    assert.equal(byId["u-500"].status, "unreachable");
    assert.equal(byId["u-500"].status_reason, "health: http_500");
    assert.equal(snap.json.summary.healthy, 0);
    assert.equal(snap.json.summary.unhealthy, 1);
    assert.equal(snap.json.summary.unknown, 1);
    assert.equal(snap.json.summary.unreachable, 2);
  } finally { await owner.close(); await h.close(); }
});

test("managed-infra: registration and last readings survive an observer restart", async () => {
  const dataRoot = path.join(tmp, "restart");
  const h1 = await harness(dataRoot);
  const owner = await ownerServer({ usage: { turns: 7 } });
  try {
    await call(h1.base, "POST", "/api/fleet/v1/managed-infra", decl(owner.base));
    await call(h1.base, "POST", "/api/fleet/v1/managed-infra/agent-runner-fleet/probe");
    await h1.close();
    const h2 = await harness(dataRoot);
    try {
      const snap = await call(h2.base, "GET", "/api/fleet/v1/managed-infra");
      assert.equal(snap.json.objects.length, 1);
      const o = snap.json.objects[0];
      assert.equal(o.status, "healthy");
      assert.equal(o.readings.usage.data.turns, 7);
      assert.equal(o.owner, "paas/agent-runner");
    } finally { await h2.close(); }
  } finally { await owner.close(); }
});

test("managed-infra: single-object read, 404 on unknown id, GET ?refresh=1 probes on demand", async () => {
  const h = await harness();
  const owner = await ownerServer({ usage: { turns: 3 } });
  try {
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/managed-infra/nope")).status, 404);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/managed-infra/nope/probe")).status, 404);
    await call(h.base, "POST", "/api/fleet/v1/managed-infra", decl(owner.base));
    const got = await call(h.base, "GET", "/api/fleet/v1/managed-infra/agent-runner-fleet?refresh=1");
    assert.equal(got.status, 200);
    assert.equal(got.json.status, "healthy");
    assert.equal(got.json.readings.usage.data.turns, 3);
  } finally { await owner.close(); await h.close(); }
});

test("managed-infra: board carries the stored summary without probing; a timer refreshes readings on its own", async () => {
  // 1) Board read must reflect stored readings and must NOT call the owner.
  const h = await harness();
  const owner = await ownerServer({ usage: { turns: 5 } });
  try {
    await call(h.base, "POST", "/api/fleet/v1/managed-infra", decl(owner.base));
    const before = await call(h.base, "GET", "/api/fleet/v1/board");
    assert.equal(before.status, 200);
    assert.equal(before.json.managed_infra.summary.total, 1);
    assert.equal(before.json.managed_infra.summary.no_data, 1);
    assert.equal(owner.calls.length, 0, "a board read is not a probe");

    await call(h.base, "POST", "/api/fleet/v1/managed-infra/agent-runner-fleet/probe");
    const callsAfterProbe = owner.calls.length;
    const board = await call(h.base, "GET", "/api/fleet/v1/board");
    const mi = board.json.managed_infra;
    assert.equal(mi.summary.total, 1);
    assert.equal(mi.summary.healthy, 1);
    assert.equal(mi.objects[0].id, "agent-runner-fleet");
    assert.equal(mi.objects[0].kind, "runner-fleet");
    assert.equal(mi.objects[0].owner, "paas/agent-runner");
    assert.equal(mi.objects[0].status, "healthy");
    assert.equal(owner.calls.length, callsAfterProbe, "stored summary only — no upstream probe on read");
  } finally { await owner.close(); await h.close(); }

  // 2) A probe timer means health is refreshed without anyone opening a panel.
  const h2 = await harness(undefined, { managedInfraIntervalMs: 60 });
  const owner2 = await ownerServer({ usage: { turns: 9 } });
  try {
    await call(h2.base, "POST", "/api/fleet/v1/managed-infra", decl(owner2.base));
    const deadline = Date.now() + 3000;
    let snap = null;
    while (Date.now() < deadline) {
      snap = await call(h2.base, "GET", "/api/fleet/v1/managed-infra");
      if (snap.json?.objects?.[0]?.status === "healthy") break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(snap.json.objects[0].status, "healthy", "timer probed the object without a manual probe");
    assert.ok(owner2.calls.includes("GET /usage"), "all contract endpoints read by the scheduled pass");
  } finally { await owner2.close(); await h2.close(); }
});

test("managed-infra: pure helpers — declaration validation and status derivation", () => {
  assert.equal(validateDeclaration(null).ok, false);
  assert.equal(validateDeclaration(decl("http://127.0.0.1:9")).ok, true);
  // health is the only authority; no readings → no_data, never healthy
  assert.equal(evaluateStatus({ health: { state: "no_data", reason: "not_probed_yet" } }).status, "no_data");
  assert.equal(evaluateStatus({ health: { state: "ok", data: { ok: true } } }).status, "healthy");
  assert.equal(evaluateStatus({ health: { state: "ok", data: { status: "ok" } } }).status, "healthy");
  assert.equal(evaluateStatus({ health: { state: "ok", data: { ok: "yes" } } }).status, "unknown");
  assert.equal(evaluateStatus({ health: { state: "unreachable", reason: "timeout" } }).status, "unreachable");
});