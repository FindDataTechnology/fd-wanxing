#!/usr/bin/env node
// ── runtime plane v4 tests: versions & caller credentials ───────────────────
//
//   node --test scripts/test-runtime-versions.mjs
//
// Covers us-wx-version-pin end-to-end against a real observer app:
//   - declare v1 → issue caller key pinned v1 → publish v2
//   - pinned key keeps hitting v1, trace.version stays v1
//   - retiring v1 while a pinned key is active is refused (pinned_by listed)
//   - revoking the key allows retirement; retired version answers 410
//   - workload keys are per-workload, revocable, bind caller/tenant/pin
//   - rejection reasons (INVALID_CALLER_KEY, VERSION_NOT_FOUND, etc.) enter trace

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const { createObserver } = await import("../services/fleet-observer/observer.js");
const { RUNTIME_CONTRACT } = await import("../services/fleet-observer/workload-plane.js");

const tmp = mkdtempSync(path.join(tmpdir(), "runtime-versions-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "runtime-versions-token";

function makeClock(start = 1_800_200_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; return t; } };
}

async function harness({ dataRoot = path.join(tmp, `d-${Math.random().toString(36).slice(2)}`), clock = makeClock(), extra = {} } = {}) {
  const obs = createObserver({
    dataRoot,
    ingestToken: TOKEN,
    now: clock.now,
    leaseSweepIntervalMs: 25,
    workloadHealthIntervalMs: 3_600_000,
    managedInfraIntervalMs: 3_600_000,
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
  return { obs, srv, base, dataRoot, clock, close };
}

async function upstream(label) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      hits.push({ method: req.method, url: req.url, headers: req.headers });
      if (req.url.startsWith("/health")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: true }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ from: label, ok: true }));
    });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    hits,
    base: `http://127.0.0.1:${srv.address().port}`,
    async close() {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    },
  };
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

test("runtime plane v4: pinned caller keeps v1 after v2 publish; retiring v1 with pinned caller is refused", async () => {
  const v1 = await upstream("V1");
  const v2 = await upstream("V2");
  const h = await harness();
  try {
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-ver", v1.base))).status, 201);

    // Fresh workload starts on synthesized v1; no fabricated extra versions.
    const initial = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-ver/versions");
    assert.equal(initial.status, 200);
    assert.equal(initial.json.active_version, "v1");
    assert.equal(initial.json.versions.length, 1);
    assert.equal(initial.json.versions[0].version, "v1");
    assert.equal(initial.json.versions[0].active, true);
    assert.equal(initial.json.versions[0].pinned_keys, 0);

    // Issue a caller key pinned to v1, scoped to tenant-b.
    const issued = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-ver/keys", {
      label: "locked-caller", tenant: "tenant-b", pinned_version: "v1",
    });
    assert.equal(issued.status, 201);
    assert.match(issued.json.key, /^wxk_[A-Za-z0-9_-]{20,}$/);
    assert.equal(issued.json.key_prefix, issued.json.key.slice(0, 16));
    assert.equal(issued.json.pinned_version, "v1");
    assert.equal(issued.json.tenant, "tenant-b");
    assert.equal(issued.json.active, true);
    const keyId = issued.json.key_id;
    const rawKey = issued.json.key;

    // List never leaks the raw key or hash; it counts the pin on v1.
    const listedKeys = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-ver/keys");
    assert.equal(listedKeys.status, 200);
    assert.equal(listedKeys.json.keys.length, 1);
    assert.equal(listedKeys.json.keys[0].key, undefined);
    assert.equal(listedKeys.json.keys[0].key_hash, undefined);
    assert.equal(JSON.stringify(listedKeys.json).includes(rawKey), false);
    const afterKey = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-ver/versions");
    assert.equal(afterKey.json.versions[0].pinned_keys, 1);

    // Publish v2 → active switches to v2; v1 stays immutable and pinned count intact.
    const pub = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-ver/versions", { version: "v2", entry_url: v2.base });
    assert.equal(pub.status, 201);
    assert.equal(pub.json.active_version, "v2");
    assert.equal(pub.json.changed, true);
    assert.equal(pub.json.workload.active_version, "v2");
    assert.equal(pub.json.workload.entry.upstream_url, v2.base);
    assert.equal(pub.json.workload.health.status, "no_data");
    assert.equal(pub.json.workload.health.reason, "version_published");
    const versionsAfter = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-ver/versions")).json;
    assert.equal(versionsAfter.versions.length, 2);
    const v1View = versionsAfter.versions.find((v) => v.version === "v1");
    const v2View = versionsAfter.versions.find((v) => v.version === "v2");
    assert.equal(v1View.active, false);
    assert.equal(v1View.pinned_keys, 1);
    assert.equal(v1View.entry_url, v1.base);
    assert.equal(v2View.active, true);
    assert.equal(v2View.entry_url, v2.base);

    // Platform token with no version header follows active v2.
    const platformV2 = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-ver/entry/echo", { n: 1 }, {
      headers: { "x-wanxing-holder": "platform-caller" },
    });
    assert.equal(platformV2.status, 200);
    assert.equal(platformV2.json.from, "V2");
    assert.equal(platformV2.headers.get("x-wanxing-version"), "v2");
    assert.equal(v2.hits.at(-1).headers["x-wanxing-version"], "v2");

    // Pinned key keeps calling v1 even after v2 is active; header spoofing cannot override.
    const pinnedCall = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-ver/entry/echo", { n: 2 }, {
      token: rawKey,
      headers: {
        "x-wanxing-holder": "spoofed", "x-wanxing-tenant": "tenant-a", "x-wanxing-version": "v2",
      },
    });
    assert.equal(pinnedCall.status, 200);
    assert.equal(pinnedCall.json.from, "V1");
    assert.equal(pinnedCall.headers.get("x-wanxing-version"), "v1");
    assert.equal(v1.hits.at(-1).headers["x-wanxing-version"], "v1");

    // Platform token can select v1 explicitly per call.
    const explicitV1 = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-ver/entry/echo", undefined, {
      headers: { "x-wanxing-holder": "explicit-caller", "x-wanxing-version": "v1" },
    });
    assert.equal(explicitV1.status, 200);
    assert.equal(explicitV1.json.from, "V1");

    // Trace: pinned call is attributed to key label/tenant and version v1.
    const trace = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-ver/invocations")).json;
    assert.equal(trace.summary.ok, 3);
    assert.equal(trace.summary.rejected, 0);
    const pinnedRow = trace.invocations.find((i) => i.caller === "locked-caller");
    assert.equal(pinnedRow.tenant, "tenant-b");
    assert.equal(pinnedRow.caller_kind, "workload-key");
    assert.equal(pinnedRow.key_id, keyId);
    assert.equal(pinnedRow.version, "v1");
    assert.equal(pinnedRow.error_code, null);
    const platformRow = trace.invocations.find((i) => i.caller === "platform-caller");
    assert.equal(platformRow.caller_kind, "platform");
    assert.equal(platformRow.version, "v2");
    assert.equal(platformRow.key_id, null);
    assert.equal(trace.reconciliation.matches_usage, true);

    // Retiring v1 while a pinned key is active is refused with the pinned caller listed.
    const refuse = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-ver/versions/v1/retire", {});
    assert.equal(refuse.status, 409);
    assert.equal(refuse.json.error.code, "VERSION_IN_USE");
    assert.equal(refuse.json.error.version, "v1");
    assert.equal(refuse.json.error.pinned_by.length, 1);
    assert.equal(refuse.json.error.pinned_by[0].label, "locked-caller");
    assert.equal(refuse.json.error.pinned_by[0].key_prefix, issued.json.key_prefix);
    assert.equal((await call(h.base, "GET", "/api/fleet/v1/workloads/wx-ver/versions")).json.versions.find((v) => v.version === "v1").status, "active");

    // Revoke key → pinned call with revoked key is rejected and traced.
    const revoked = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-ver/keys/${keyId}/revoke`, {});
    assert.equal(revoked.status, 200);
    assert.equal(revoked.json.changed, true);
    assert.equal(revoked.json.key.active, false);
    const revokedAgain = await call(h.base, "POST", `/api/fleet/v1/workloads/wx-ver/keys/${keyId}/revoke`, {});
    assert.equal(revokedAgain.status, 200);
    assert.equal(revokedAgain.json.changed, false);
    const deadCall = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-ver/entry/echo", undefined, { token: rawKey });
    assert.equal(deadCall.status, 401);
    assert.equal(deadCall.json.error.code, "INVALID_CALLER_KEY");
    const afterDead = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-ver/invocations")).json;
    const deadRow = afterDead.invocations.find((i) => i.error_code === "INVALID_CALLER_KEY");
    assert.equal(deadRow.outcome, "rejected");
    assert.equal(deadRow.caller_kind, "invalid-key");
    assert.equal(deadRow.lease_id, null);
    assert.equal(deadRow.cost.usd, null);
    assert.equal(afterDead.summary.rejected, 1);

    // With no active pin, v1 can be retired; explicit v1 calls then fail with 410 VERSION_RETIRED.
    const retired = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-ver/versions/v1/retire", {});
    assert.equal(retired.status, 200);
    assert.equal(retired.json.changed, true);
    assert.equal(retired.json.version.status, "retired");
    assert.ok(retired.json.version.retired_at > 0);
    const retiredCall = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-ver/entry/echo", undefined, {
      headers: { "x-wanxing-holder": "late-caller", "x-wanxing-version": "v1" },
    });
    assert.equal(retiredCall.status, 410);
    assert.equal(retiredCall.json.error.code, "VERSION_RETIRED");
    const afterRetired = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-ver/invocations")).json;
    const retiredRow = afterRetired.invocations.find((i) => i.error_code === "VERSION_RETIRED");
    assert.equal(retiredRow.caller, "late-caller");
    assert.equal(retiredRow.version, "v1");
    assert.equal(retiredRow.outcome, "rejected");
    assert.equal(retiredRow.lease_id, null);
    assert.equal(afterRetired.reconciliation.matches_usage, true);

    // Active v2 cannot be retired; re-publishing same spec is idempotent; different spec is refused.
    const retireActive = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-ver/versions/v2/retire", {});
    assert.equal(retireActive.status, 409);
    assert.equal(retireActive.json.error.code, "VERSION_ACTIVE");
    const idem = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-ver/versions", { version: "v2", entry_url: v2.base });
    assert.equal(idem.status, 200);
    assert.equal(idem.json.changed, false);
    const immutable = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-ver/versions", { version: "v2", entry_url: v1.base });
    assert.equal(immutable.status, 409);
    assert.equal(immutable.json.error.code, "VERSION_ALREADY_PUBLISHED");

    // Retired version cannot be re-published; cannot issue a key pinned to it.
    const republishOld = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-ver/versions", { version: "v1", entry_url: v1.base });
    assert.equal(republishOld.status, 409);
    assert.equal(republishOld.json.error.code, "VERSION_RETIRED");
    const pinOld = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-ver/keys", { label: "late-key", pinned_version: "v1" });
    assert.equal(pinOld.status, 410);
    assert.equal(pinOld.json.error.code, "VERSION_RETIRED");

    // Audit trail records version + key events.
    const events = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-ver/events")).json.events;
    const actions = events.map((e) => e.action);
    for (const a of ["declared", "key_created", "version_published", "version_retired", "key_revoked"]) {
      assert.ok(actions.includes(a), `missing audit event ${a}`);
    }

    // Contract advertises v4 fields/error codes.
    const contract = (await call(h.base, "GET", "/api/fleet/v1/runtime/contract")).json;
    assert.equal(contract.contract, RUNTIME_CONTRACT);
    assert.ok(contract.fields.workload.includes("active_version"));
    assert.ok(contract.fields.invocation.includes("version"));
    assert.ok(contract.fields.invocation.includes("caller_kind"));
    for (const code of ["INVALID_CALLER_KEY", "VERSION_IN_USE", "VERSION_RETIRED", "VERSION_PINNED"]) {
      assert.ok(contract.error_codes.includes(code), `contract missing error code ${code}`);
    }
  } finally {
    await h.close();
    await v1.close();
    await v2.close();
  }
});

test("runtime plane v4: key/version validation, per-workload key scope, declare pin guard and error traces", async () => {
  const up = await upstream("UP");
  const h = await harness();
  try {
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-guard", up.base))).status, 201);
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-guard/versions", { version: "v2", entry_url: up.base })).status, 201);

    // Pin guard: redeclaring active version with changed entry/requirements is refused while pinned.
    const k = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-guard/keys", { label: "pin-guard", pinned_version: "v2" });
    assert.equal(k.status, 201);
    const redeclareEntry = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-guard", `${up.base}/changed`));
    assert.equal(redeclareEntry.status, 409);
    assert.equal(redeclareEntry.json.error.code, "VERSION_PINNED");
    assert.equal(redeclareEntry.json.error.pinned_by[0].label, "pin-guard");
    const redeclareTimeout = await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-guard", up.base, {
      requirements: { health_url: "/health", timeout_ms: 7000, concurrency: 4, replicas: 1 },
    }));
    assert.equal(redeclareTimeout.status, 409);
    assert.equal(redeclareTimeout.json.error.code, "VERSION_PINNED");

    // Publishing validation.
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-guard/versions", { version: "bad/ver", entry_url: up.base })).status, 400);
    const badEntry = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-guard/versions", { version: "v3", entry_url: "ftp://x" });
    assert.equal(badEntry.status, 400);
    assert.equal(badEntry.json.error.code, "INVALID_VERSION");
    const extraField = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-guard/versions", { version: "v3", entry_url: up.base, requirements: {} });
    assert.equal(extraField.status, 400);
    assert.equal(extraField.json.error.code, "INVALID_VERSION");
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/nope/versions", { version: "v2", entry_url: up.base })).status, 404);
    const unknownRetire = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-guard/versions/v9/retire", {});
    assert.equal(unknownRetire.status, 404);
    assert.equal(unknownRetire.json.error.code, "VERSION_NOT_FOUND");
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-guard/versions/bad%2Fver/retire", {})).status, 400);

    // Key request validation.
    for (const [body, expected] of [
      [{}, "INVALID_KEY_REQUEST"],
      [{ label: "" }, "INVALID_KEY_REQUEST"],
      [{ label: "x", pinned_version: "bad/ver" }, "INVALID_KEY_REQUEST"],
      [{ label: "x", unknown: true }, "INVALID_KEY_REQUEST"],
    ]) {
      const r = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-guard/keys", body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.json.error.code, expected);
    }
    const unknownPin = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-guard/keys", { label: "x", pinned_version: "v9" });
    assert.equal(unknownPin.status, 404);
    assert.equal(unknownPin.json.error.code, "VERSION_NOT_FOUND");
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads/wx-guard/keys/nope/revoke", {})).status, 404);

    // Per-workload key scope: wx-guard key cannot call another workload, unknown wxk is refused too.
    assert.equal((await call(h.base, "POST", "/api/fleet/v1/workloads", decl("wx-other", up.base))).status, 201);
    const foreign = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-other/entry/run", undefined, { token: k.json.key });
    assert.equal(foreign.status, 401);
    assert.equal(foreign.json.error.code, "INVALID_CALLER_KEY");
    const unknownKey = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-other/entry/run", undefined, { token: "wxk_does-not-exist" });
    assert.equal(unknownKey.status, 401);
    assert.equal(unknownKey.json.error.code, "INVALID_CALLER_KEY");

    // Version resolution failures are traced as rejected with requested version.
    const notFound = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-other/entry/run", { a: 1 }, {
      headers: { "x-wanxing-holder": "version-tester", "x-wanxing-version": "v9" },
    });
    assert.equal(notFound.status, 404);
    assert.equal(notFound.json.error.code, "VERSION_NOT_FOUND");
    const badVersion = await call(h.base, "GET", "/api/fleet/v1/workloads/wx-other/entry/run", undefined, {
      headers: { "x-wanxing-version": "bad/ver" },
    });
    assert.equal(badVersion.status, 400);
    assert.equal(badVersion.json.error.code, "INVALID_VERSION");

    const trace = (await call(h.base, "GET", "/api/fleet/v1/workloads/wx-other/invocations")).json;
    assert.equal(trace.summary.ok, 0);
    assert.equal(trace.summary.rejected, 4);
    const rows = trace.invocations;
    const nf = rows.find((i) => i.error_code === "VERSION_NOT_FOUND");
    assert.equal(nf.caller, "version-tester");
    assert.equal(nf.version, "v9");
    assert.equal(nf.caller_kind, "platform");
    const bv = rows.find((i) => i.error_code === "INVALID_VERSION");
    assert.equal(bv.version, "bad/ver");
    assert.equal(rows.filter((i) => i.error_code === "INVALID_CALLER_KEY").length, 2);
    assert.equal(rows.every((i) => i.lease_id === null && i.cost.usd === null), true);
    assert.equal(trace.reconciliation.matches_usage, true);

    // Health probe after publish hits the active version's URL (v2 here) and resets health.
    const probe = await call(h.base, "POST", "/api/fleet/v1/workloads/wx-guard/probe", {});
    assert.equal(probe.status, 200);
    assert.equal(probe.json.health.status, "healthy");
  } finally {
    await h.close();
    await up.close();
  }
});