#!/usr/bin/env node
// ── Deploy credential preflight tests (deploy-credential-preflight) ─────────
//
//   node --test scripts/test-deploy-credential-preflight.mjs
//
// Unit: the three checks, fail-closed unknowns, the one overall deadline.
// Integration: deployPackCore refuses a real ACP descriptor on a lane whose
// metadata says allow_messages_dispatch=false — with NO facet forward (so no
// deployment record, no mint) — and the same descriptor forwards verbatim
// when WANXING_DEPLOY_PREFLIGHT=0.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import http from "node:http";
import { test } from "node:test";

const { createDeployPreflight, protocolForHarness, PREFLIGHT_CODES } = await import("../services/wanxing-facade/deploy-preflight.js");
const { createSelfServiceFace } = await import("../services/wanxing-facade/selfservice.js");
const { createWanxingStore } = await import("../services/wanxing-facade/store.js");

const tmp = mkdtempSync(path.join(tmpdir(), "wx-preflight-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "deployer-token";
const EMAIL = "creator@finddata.tech";

const GROUP_ALLOW = { id: 2, name: "dev-sandbox", platform: "composite", allow_messages_dispatch: true };
const GROUP_DENY = { id: 1, name: "legacy-claude", platform: "anthropic", allow_messages_dispatch: false };

function stubSub2api({ group = GROUP_ALLOW, models = ["claude-sonnet-4-5"], groupCalls = null, hang = false } = {}) {
  const calls = { getGroup: 0, listModels: 0, resolveKeyGroup: 0 };
  return {
    calls,
    degraded: () => false,
    async findUserByEmail() { return { userId: 88, email: EMAIL }; },
    async listUserApiKeys() { return [{ id: 501, key: "sk-minted-test" }]; },
    async resolveKeyGroup() { calls.resolveKeyGroup += 1; return { userId: 88, groupId: group.id }; },
    async getGroup(id) {
      calls.getGroup += 1;
      groupCalls?.push(id);
      if (hang) return new Promise(() => {});
      return Number(id) === Number(group.id) ? group : null;
    },
    async listModelsForKey() { calls.listModels += 1; return models; },
  };
}

test("unit: ACP maps to /v1/messages, dsh to chat", () => {
  assert.equal(protocolForHarness("acp-claude-code"), "/v1/messages");
  assert.equal(protocolForHarness("ACP-OTHER"), "/v1/messages");
  assert.equal(protocolForHarness("dsh"), "/chat/completions");
  assert.equal(protocolForHarness(""), null);
});

test("unit: happy path checks declared + model + lane without any key in the result", async () => {
  const sub2api = stubSub2api();
  const p = createDeployPreflight({ sub2api, env: { WANXING_PREFLIGHT_PROBE_KEY: "sk-test-probe" } });
  const out = await p.run({
    harness: "acp-claude-code",
    declaredHarnesses: ["dsh", "acp-claude-code"],
    model: "claude-sonnet-4-5",
    billingKey: "sk-test-caller",
  });
  assert.equal(out.verdict, "pass");
  assert.deepEqual(out.checks.map((c) => c.name), ["harness_declared", "credential_lane_protocol", "model_resolvable"]);
  assert.equal(out.lane.group_id, 2);
  assert.equal(out.lane.allow_messages_dispatch, true);
  assert.ok(out.latency_ms >= 0);
  assert.doesNotMatch(JSON.stringify(out), /sk-test/);
});

test("unit: a lane that does not allow /v1/messages is a structured refusal", async () => {
  const sub2api = stubSub2api({ group: GROUP_DENY });
  const p = createDeployPreflight({ sub2api, env: { WANXING_PREFLIGHT_PROBE_KEY: "sk-test-probe" } });
  const out = await p.run({
    harness: "acp-claude-code",
    declaredHarnesses: ["acp-claude-code"],
    model: "claude-sonnet-4-5",
    billingKey: "sk-test-caller",
  });
  assert.equal(out.verdict, "reject");
  assert.equal(out.code, PREFLIGHT_CODES.LANE_MISMATCH);
  assert.match(out.detail, /does not allow \/v1\/messages/);
});

test("unit: undeclared harness refuses before any lane read", async () => {
  const sub2api = stubSub2api();
  const p = createDeployPreflight({ sub2api, env: {} });
  const out = await p.run({ harness: "acp-claude-code", declaredHarnesses: ["dsh"], model: "m", billingKey: "sk-x" });
  assert.equal(out.verdict, "reject");
  assert.equal(out.code, PREFLIGHT_CODES.HARNESS_UNDECLARED);
  assert.equal(sub2api.calls.getGroup, 0);
});

test("unit: an unresolvable model is MODEL_UNRESOLVED, never a zero/unknown pass", async () => {
  const sub2api = stubSub2api({ models: ["some-other-model"] });
  const p = createDeployPreflight({ sub2api, env: { WANXING_PREFLIGHT_PROBE_KEY: "sk-test-probe" } });
  const out = await p.run({ harness: "acp-claude-code", declaredHarnesses: ["acp-claude-code"], model: "claude-sonnet-4-5", billingKey: "sk-x" });
  assert.equal(out.verdict, "reject");
  assert.equal(out.code, PREFLIGHT_CODES.MODEL_UNRESOLVED);
  assert.match(out.detail, /not in the lane's catalog/);
});

test("unit: one overall deadline bounds a hung metadata read", async () => {
  const sub2api = stubSub2api({ hang: true });
  const p = createDeployPreflight({ sub2api, env: { WANXING_DEPLOY_PREFLIGHT_TIMEOUT_MS: "25" } });
  const started = Date.now();
  const out = await p.run({ harness: "acp-claude-code", declaredHarnesses: ["acp-claude-code"], model: "m", billingKey: "sk-x" });
  assert.equal(out.verdict, "reject");
  assert.equal(out.code, PREFLIGHT_CODES.UPSTREAM_UNREACHABLE);
  assert.match(out.detail, /timed out/);
  assert.ok(Date.now() - started < 500, "the deadline must actually stop the wait");
});

// ── Integration: the deploy core is the gate ────────────────────────────────

function stubFacet({ manifest = null } = {}) {
  const seen = [];
  const app = express();
  app.use(express.json());
  app.get("/api/packs/:id", (req, res) => {
    if (req.params.id !== "p1") return res.status(404).json({ error: "Pack not found" });
    res.json({
      id: "p1",
      authorEmail: EMAIL,
      version: 3,
      visibility: "public",
      manifest: manifest ?? {
        agents: [{
          id: "a1",
          name: "ACP helper",
          serving: {
            protocol: "a2a",
            harness: "dsh",
            harnesses: ["dsh", "acp-claude-code"],
            modelWhitelist: ["claude-sonnet-4-5"],
          },
        }],
      },
    });
  });
  app.post("/api/packs/:id/versions/:v/deploy", (req, res) => {
    seen.push({ body: req.body, ops: req.headers["x-wanxing-ops"] ?? null });
    res.json({ deployed: [{ agentId: "a1", agentPath: "/packs/p1/a1" }], version: 3, mintedKeyIds: [501] });
  });
  const server = http.createServer(app);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    base: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); }),
  })));
}

async function harness({ preflight, sub2api, manifest = null }) {
  const facet = await stubFacet({ manifest });
  const events = [];
  const store = createWanxingStore({ file: path.join(mkdtempSync(path.join(tmp, "s-")), "wanxing.db") });
  const env = {
    FACET_BASE_URL: facet.base,
    FACET_INTERNAL_TOKEN: "facet-internal",
    SUB2API_BASE_URL: "http://127.0.0.1:1",
    WANXING_DEPLOY_PREFLIGHT: preflight,
    WANXING_PREFLIGHT_PROBE_KEY: "sk-test-probe",
    WANXING_PREFLIGHT_TIMEOUT_MS: "2000",
  };
  const face = createSelfServiceFace({
    store,
    sub2api,
    logtoAuth: { configured: true, verifyIdToken: async (t) => (t === TOKEN ? { email: EMAIL, groups: [] } : null) },
    requireToken: () => false,
    env,
    fetchImpl: fetch,
    subsidyOpen: () => false,
    resolveDeployment: async () => null,
    agentState: async () => ({ exists: true, visibility: "public", paused: false }),
    listDeployments: async () => [],
    report: (ev) => events.push(ev),
    log: () => {},
  });
  const app = express();
  face.register(app);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (body) => {
    const r = await fetch(`${base}/api/wanxing/v1/console/my/packs/p1/deploy`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return {
    facet, events, store, call,
    close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); facet.close().then(r); }),
  };
}

const ACP_BODY = {
  billingKey: "sk-test-caller",
  harnesses: { a1: "acp-claude-code" },
  models: { a1: "claude-sonnet-4-5" },
};

test("integration: a disallowed-messages lane is refused with no record and no mint", async () => {
  const h = await harness({ preflight: "1", sub2api: stubSub2api({ group: GROUP_DENY }) });
  try {
    const out = await h.call(ACP_BODY);
    assert.equal(out.status, 400);
    assert.equal(out.body.code, PREFLIGHT_CODES.LANE_MISMATCH);
    assert.equal(out.body.preflight.verdict, "reject");
    assert.equal(h.facet.seen.length, 0, "facet must never be called");
    assert.deepEqual(h.store.mintedKeyIds(88), [], "no key may be recorded as minted");
    assert.equal(h.events.length, 0, "a refusal emits no deploy_preflight pass event");
    assert.doesNotMatch(JSON.stringify(out), /sk-test|sk-/, "the refusal body must not carry a key");
  } finally { await h.close(); }
});

test("integration: the same descriptor forwards when WANXING_DEPLOY_PREFLIGHT=0", async () => {
  const sub2api = stubSub2api({ group: GROUP_DENY });
  const h = await harness({ preflight: "0", sub2api });
  try {
    const out = await h.call(ACP_BODY);
    assert.equal(out.status, 200);
    assert.equal(h.facet.seen.length, 1, "switch off reproduces the old forward");
    assert.deepEqual(h.facet.seen[0].body.harnesses, { a1: "acp-claude-code" });
    assert.equal(out.body.preflight, undefined, "no preflight evidence when the gate is off");
    assert.equal(sub2api.calls.getGroup, 0, "switch off adds zero group reads");
    assert.equal(sub2api.calls.listModels, 0, "switch off adds zero model reads");
    assert.equal(sub2api.calls.resolveKeyGroup, 0, "switch off adds zero key reads");
  } finally { await h.close(); }
});

test("integration: an allowing lane deploys and emits evidence with no secrets", async () => {
  const h = await harness({ preflight: "1", sub2api: stubSub2api({ group: GROUP_ALLOW }) });
  try {
    const out = await h.call(ACP_BODY);
    assert.equal(out.status, 200);
    assert.equal(out.body.preflight.verdict, "pass");
    assert.equal(out.body.preflight.lane.group_id, 2);
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].kind, "deploy_preflight");
    assert.equal(h.events[0].payload.verdict, "pass");
    assert.doesNotMatch(JSON.stringify(h.events[0]), /sk-test|sk-/, "event must not carry a key");
    assert.deepEqual(h.store.mintedKeyIds(88), [], "BYOK deploy mints nothing");
  } finally { await h.close(); }
});

test("integration: default-dsh deploys skip the gate entirely (one existing key path)", async () => {
  const sub2api = stubSub2api();
  const h = await harness({ preflight: "1", sub2api });
  try {
    const out = await h.call({
      billingKey: "sk-test-caller",
      agents: ["acp-alpha"],
      models: { "acp-alpha": "claude-sonnet-4-5" },
    });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.preflight, undefined);
    assert.equal(sub2api.calls.getGroup, 0, "no lane read for a dsh deploy");
    assert.equal(sub2api.calls.resolveKeyGroup, 0, "no key read for a dsh deploy");
    assert.equal(sub2api.calls.listModels, 0, "no model read for a dsh deploy");
  } finally { await h.close(); }
});

// The descriptor below is not invented for the test: it is the manifest of a
// real fd-prod pack (g_zslHvsh-9LgomV6rP6PQ v1) captured verbatim from facet
// pack_versions — two agents declaring acp-claude-code. Feeding it to a lane
// whose metadata denies /v1/messages must refuse before the facet forward.
const REAL_DESCRIPTOR = JSON.parse(readFileSync(
  new URL("./fixtures/pack-g_zslHvsh-9LgomV6rP6PQ.v1.manifest.json", import.meta.url), "utf8",
));

test("integration: the real captured ACP descriptor is refused on a denying lane", async () => {
  const h = await harness({ preflight: "1", sub2api: stubSub2api({ group: GROUP_DENY }), manifest: REAL_DESCRIPTOR });
  try {
    const out = await h.call({ billingKey: "sk-test-caller", agents: ["acp-alpha"] });
    assert.equal(out.status, 400);
    assert.equal(out.body.code, PREFLIGHT_CODES.LANE_MISMATCH);
    assert.equal(out.body.preflight.harness, "acp-claude-code");
    assert.equal(out.body.preflight.lane.allow_messages_dispatch, false);
    assert.equal(h.facet.seen.length, 0, "no facet forward, so no deployment record");
    assert.deepEqual(h.store.mintedKeyIds(88), []);
    assert.equal(h.events.length, 0);
    assert.doesNotMatch(JSON.stringify(out), /sk-/);
  } finally { await h.close(); }
});

// Second lane shape: the same real descriptor against a lane that DOES allow
// /v1/messages must pass and forward. If the refusal above were keyed to one
// group id, this case would fail.
test("integration: the same real descriptor passes on an allowing lane", async () => {
  const h = await harness({ preflight: "1", sub2api: stubSub2api({ group: GROUP_ALLOW }), manifest: REAL_DESCRIPTOR });
  try {
    const out = await h.call({
      billingKey: "sk-test-caller",
      agents: ["acp-alpha"],
      models: { "acp-alpha": "claude-sonnet-4-5" },
    });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.preflight.verdict, "pass");
    assert.equal(out.body.preflight.lane.group_id, 2);
    assert.equal(out.body.preflight.lane.allow_messages_dispatch, true);
    assert.equal(h.facet.seen.length, 1, "an allowed lane forwards exactly once");
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].payload.verdict, "pass");
  } finally { await h.close(); }
});
