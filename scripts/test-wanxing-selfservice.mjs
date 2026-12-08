#!/usr/bin/env node
// ── Deployer self-service tests (add-deployer-self-service 1.1–3.1) ────────
//
// The M3 slice-① face: the facet forwarding channel (configured vs visibly
// degraded), author-scoped pack listing, ownership-checked deploy forwarding
// with billing-key requirement and verbatim error passthrough, and the share
// card assembly (chat URL + chatability verdict + allowance).
//
//   node --test scripts/test-wanxing-selfservice.mjs

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import http from "node:http";
import { test } from "node:test";

const tmp = mkdtempSync(path.join(tmpdir(), "wx-selfsvc-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const { createWanxingStore } = await import("../services/wanxing-facade/store.js");
const { createSelfServiceFace } = await import("../services/wanxing-facade/selfservice.js");

const OPS_TOKEN = "ops-secret";
const DEPLOYER_TOKEN = "deployer-id-token";
const DEPLOYER = "creator@finddata.tech";
const OTHER_TOKEN = "other-id-token";
const OTHER = "other@finddata.tech";

const freshStore = () => createWanxingStore({ file: path.join(mkdtempSync(path.join(tmp, "s-")), "wanxing.db") });

// A stub facet: browse/detail/deploy over the forwarded identity, recording
// the x-facet-user header so the tests prove identity forwarding.
function stubFacet({ packs = [], deployReply = null, deployExtra = {}, detailFail = new Set(), pageCap = null } = {}) {
  const seen = [];
  const app = express();
  app.use(express.json());
  app.get("/api/packs", (req, res) => {
    seen.push({ path: "/api/packs", user: req.headers["x-facet-user"], token: req.headers["x-facet-token"] ? "present" : "absent", page: req.query.page ?? "1" });
    const listed = packs.filter((p) => req.query.includeUnlisted || !p.unlisted);
    if (!pageCap) return res.json({ packs: listed });
    // Mirror the real surfaces' page-size cap: ignore a bigger ask, honor page.
    const size = Math.min(Number(req.query.pageSize) || 100, pageCap);
    const page = Math.max(1, Number(req.query.page) || 1);
    res.json({ total: listed.length, packs: listed.slice((page - 1) * size, page * size) });
  });
  app.get("/api/packs/:id", (req, res) => {
    if (detailFail.has(req.params.id)) return res.status(503).json({ error: "facet detail unavailable" });
    const p = packs.find((x) => x.id === req.params.id);
    if (!p) return res.status(404).json({ error: "Pack not found" });
    res.json(p);
  });
  app.post("/api/packs/:id/versions/:v/deploy", (req, res) => {
    seen.push({ path: "/deploy", body: req.body, user: req.headers["x-facet-user"], ops: req.headers["x-wanxing-ops"] ?? null });
    if (deployReply) return res.status(deployReply.status).json(deployReply.body);
    res.json({ deployed: [{ agentId: "chat-agent", agentPath: `/packs/${req.params.id}/chat-agent` }], ...deployExtra });
  });
  const server = http.createServer(app).listen(0);
  return {
    server,
    seen,
    detailFail,
    base: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((r) => {
        server.close(() => r());
        server.closeAllConnections?.();
      }),
  };
}

function harness({
  facet,
  channel = true,
  subsidyOpen = () => false,
  inService = [],
  extraEnv = {},
  sub2api = null,
  // fix-share-card-deployment-state: the bookkeeping row (ownership) and the
  // registry-derived deployment state the real facade receives.
  resolveDeployment = async (slug) => ({ agentPath: `/packs/${slug}`, deployedBy: DEPLOYER }),
  agentState = async (slug) => ({ exists: true, slug, visibility: "public", paused: false }),
} = {}) {
  const store = freshStore();
  const env = channel
    ? { FACET_BASE_URL: facet.base, FACET_INTERNAL_TOKEN: "fit-secret", WANXING_WEB_BASE_URL: "https://wanxing.example", WANXING_DEPLOY_PREFLIGHT: "0", ...extraEnv }
    : { ...extraEnv };
  const face = createSelfServiceFace({
    store,
    sub2api,
    logtoAuth: {
      configured: true,
      verifyIdToken: async (t) => (t === DEPLOYER_TOKEN ? { email: DEPLOYER } : t === OTHER_TOKEN ? { email: OTHER } : null),
    },
    requireToken: (req) => String(req.headers.authorization || "") === `Bearer ${OPS_TOKEN}`,
    env,
    fetchImpl: fetch,
    subsidyOpen,
    resolveDeployment,
    agentState,
    // add-catalog-facets: the deployments snapshot seam (packId set).
    listDeployments: async () => inService.map((packId) => ({ slug: `stub-${packId}`, agentPath: `/packs/${packId}/x`, packId })),
    log: () => {},
  });
  const app = express();
  face.register(app);
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, opts = {}) => {
    const r = await fetch(base + p, { ...opts, headers: { "Content-Type": "application/json", ...(opts.headers ?? {}) } });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const asDeployer = (p, opts = {}) => call(p, { ...opts, headers: { Authorization: `Bearer ${DEPLOYER_TOKEN}`, ...(opts.headers ?? {}) } });
  const asOther = (p, opts = {}) => call(p, { ...opts, headers: { Authorization: `Bearer ${OTHER_TOKEN}`, ...(opts.headers ?? {}) } });
  const asOps = (p, opts = {}) => call(p, { ...opts, headers: { Authorization: `Bearer ${OPS_TOKEN}`, ...(opts.headers ?? {}) } });
  return { store, face, base, call, asDeployer, asOther, asOps, close: () => new Promise((r) => server.close(() => r())) };
}

const pack = (over = {}) => ({
  id: "p1",
  authorEmail: DEPLOYER,
  name: "聊天小助手",
  version: 3,
  visibility: "public",
  unlisted: false,
  publishedAt: 1,
  manifest: { agents: [{ id: "chat-agent", name: "小助手", serving: { protocol: "a2a" } }] },
  ...over,
});

test("1.1 the channel degrades visibly when unconfigured; identity forwards when it is", async () => {
  const facet = await stubFacet({ packs: [pack()] });
  const h = await harness({ facet, channel: false });
  try {
    const down = await h.asDeployer("/api/wanxing/v1/console/my/packs");
    assert.equal(down.status, 503);
    assert.match(down.body.error, /FACET_BASE_URL/);

    const h2 = await harness({ facet, channel: true });
    const up = await h2.asDeployer("/api/wanxing/v1/console/my/packs");
    assert.equal(up.status, 200);
    // The facet saw the deployer's identity, not a service identity.
    const fwd = JSON.parse(Buffer.from(facet.seen[0].user, "base64url").toString());
    assert.equal(fwd.email, DEPLOYER);
    assert.equal(facet.seen[0].token, "present");
    await h2.close();
  } finally {
    await h.close();
    await facet.close();
  }
});

test("harness selection: deployer payload forwards verbatim; ops probe carries the ops header", async () => {
  const facet = await stubFacet({ packs: [pack()] });
  const h = await harness({ facet });
  try {
    const body = { billingKey: "sk-testkey", agents: ["chat-agent"], harnesses: { "chat-agent": "acp-claude-code" } };
    const ok = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", { method: "POST", body: JSON.stringify(body) });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const seen = facet.seen.filter((x) => x.path === "/deploy").at(-1);
    assert.deepEqual(seen.body.harnesses, { "chat-agent": "acp-claude-code" });
    assert.equal(seen.ops, null, "a deployer call carries no ops header");

    const ops = await h.call("/api/wanxing/v1/console/ops/packs/p1/deploy", {
      method: "POST",
      headers: { Authorization: `Bearer ${OPS_TOKEN}` },
      body: JSON.stringify({ ...body, email: DEPLOYER }),
    });
    assert.equal(ops.status, 200, JSON.stringify(ops.body));
    const probe = facet.seen.filter((x) => x.path === "/deploy").at(-1);
    assert.equal(probe.ops, "1", "the ops probe marks itself for the facet's declared-set exception");
  } finally {
    await h.close();
    await facet.close();
  }
});

test("1.1 my/packs filters by author and marks deployability; empty reads as []", async () => {
  const facet = await stubFacet({ packs: [pack(), pack({ id: "p2", authorEmail: "someone-else@x.y" }), pack({ id: "p3", manifest: { agents: [{ id: "a", name: "b" }] } })] });
  const h = await harness({ facet });
  try {
    const r = await h.asDeployer("/api/wanxing/v1/console/my/packs");
    assert.equal(r.status, 200);
    assert.equal(r.body.packs.length, 2); // p2 (foreign) excluded
    const byId = Object.fromEntries(r.body.packs.map((p) => [p.id, p]));
    assert.equal(byId.p1.deployable, true);
    assert.deepEqual(byId.p1.deployableAgents.map((a) => a.id), ["chat-agent"]);
    assert.equal(byId.p3.deployable, false); // no serving contract
    assert.equal(byId.p3.deployableAgents.length, 0);
  } finally {
    await h.close();
    await facet.close();
  }
});

test("2.1 deploy: billing key required, foreign pack 404, facet refusals pass through, success maps slugs", async () => {
  const facet = await stubFacet({ packs: [pack(), pack({ id: "p8", authorEmail: "other@x.y", visibility: "private" }), pack({ id: "p9", authorEmail: "other@x.y" })] });
  const h = await harness({ facet });
  try {
    // No pasted key = auto-mint upstream; the facade forwards no billingKeys.
    const noKey = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", { method: "POST", body: JSON.stringify({}) });
    assert.equal(noKey.status, 200, JSON.stringify(noKey.body));
    const noKeyFwd = facet.seen.find((s) => s.path === "/deploy").body;
    assert.equal(noKeyFwd.billingKeys, undefined, "absent key lets the packs surface mint one");

    // Foreign PRIVATE keeps the not-found answer (probing teaches nothing).
    const foreignPrivate = await h.asDeployer("/api/wanxing/v1/console/my/packs/p8/deploy", { method: "POST", body: JSON.stringify({ billingKey: "sk-x" }) });
    assert.equal(foreignPrivate.status, 404);
    // Foreign public but IN SERVICE: refused naming the author path.
    const h2 = await harness({ facet, inService: ["p9"] });
    const foreignLive = await h2.asDeployer("/api/wanxing/v1/console/my/packs/p9/deploy", { method: "POST", body: JSON.stringify({ billingKey: "sk-x" }) });
    assert.equal(foreignLive.status, 400);
    assert.match(foreignLive.body.error, /在役/);
    await h2.close();
    assert.equal(facet.seen.filter((s) => s.path === "/deploy").length, 1); // only the auto-mint deploy forwarded

    const r = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", { method: "POST", body: JSON.stringify({ billingKey: "sk-good" }) });
    assert.equal(r.status, 200);
    assert.equal(r.body.deployed[0].slug, "packs-p1-chat-agent");
    assert.equal(r.body.version, 3); // latest as default
    const fwdBody = facet.seen.filter((s) => s.path === "/deploy").at(-1).body;
    assert.equal(fwdBody.billingKeys["chat-agent"], "sk-good");
  } finally {
    await h.close();
    await facet.close();
  }
});

test("2.1 auto-mint: the facet-reported minted key id is recorded, never a same-named user key", async () => {
  // The user already owns a key whose name is byte-identical to the mint name
  // — the collision the name/delta guess got wrong. The server-reported id is
  // the only record.
  const facet = await stubFacet({
    packs: [pack()],
    deployExtra: { mintedKeyIds: [41] },
  });
  let listings = 0;
  const sub2api = {
    degraded: () => false,
    async findUserByEmail(email) { return { userId: 7, email }; },
    async listUserApiKeys() {
      listings += 1;
      return [
        { id: 40, name: "user-own", key: "sk-user-own" },
        { id: 41, name: "wanxing:p1:chat-agent", key: "sk-minted" },
        { id: 42, name: "wanxing:p1:chat-agent", key: "sk-user-same-name" },
      ];
    },
  };
  const h = await harness({ facet, sub2api });
  try {
    const auto = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", { method: "POST", body: JSON.stringify({}) });
    assert.equal(auto.status, 200, JSON.stringify(auto.body));
    assert.deepEqual(h.store.mintedKeyIds(7), [41], "only the owned facet-reported mint id enters the ledger");
    assert.equal(listings, 1, "the account's key list is read to verify ownership, not to match names");

    // A pasted key is BYOK, never a mint: the facet mints nothing, nothing is recorded.
    const byok = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", { method: "POST", body: JSON.stringify({ billingKey: "sk-good" }) });
    assert.equal(byok.status, 200, JSON.stringify(byok.body));
    assert.deepEqual(h.store.mintedKeyIds(7), [41]);
  } finally {
    await h.close();
    await facet.close();
  }
});

test("2.1 auto-mint: a deploy response without minted ids records nothing (fail closed)", async () => {
  const facet = await stubFacet({
    packs: [pack()],
    deployExtra: {},
  });
  const sub2api = {
    degraded: () => false,
    async findUserByEmail(email) { return { userId: 7, email }; },
    async listUserApiKeys() {
      return [{ id: 41, name: "wanxing:p1:chat-agent", key: "sk-looks-minted" }];
    },
  };
  const h = await harness({ facet, sub2api });
  try {
    const auto = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", { method: "POST", body: JSON.stringify({}) });
    assert.equal(auto.status, 200, JSON.stringify(auto.body));
    assert.deepEqual(h.store.mintedKeyIds(7), [], "no server-reported id means no mint record");
  } finally {
    await h.close();
    await facet.close();
  }
});

test("2.1 auto-mint: a reported id outside the account's key list is dropped, the deploy still succeeds", async () => {
  const facet = await stubFacet({ packs: [pack()], deployExtra: { mintedKeyIds: [99] } });
  const sub2api = {
    degraded: () => false,
    async findUserByEmail(email) { return { userId: 7, email }; },
    async listUserApiKeys() { return [{ id: 41, name: "wanxing:p1:chat-agent", key: "sk-minted" }]; },
  };
  const h = await harness({ facet, sub2api });
  try {
    const auto = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", { method: "POST", body: JSON.stringify({}) });
    assert.equal(auto.status, 200, JSON.stringify(auto.body));
    assert.deepEqual(h.store.mintedKeyIds(7), [], "a foreign key id is never attributed to this account");
  } finally {
    await h.close();
    await facet.close();
  }
});

test("2.1 auto-mint: an unreadable key list records nothing (fail closed)", async () => {
  const facet = await stubFacet({ packs: [pack()], deployExtra: { mintedKeyIds: [41] } });
  const sub2api = {
    degraded: () => false,
    async findUserByEmail(email) { return { userId: 7, email }; },
    async listUserApiKeys() { throw new Error("list unavailable"); },
  };
  const h = await harness({ facet, sub2api });
  try {
    const auto = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", { method: "POST", body: JSON.stringify({}) });
    assert.equal(auto.status, 200, JSON.stringify(auto.body));
    assert.deepEqual(h.store.mintedKeyIds(7), [], "an unreadable list proves no ownership, so nothing is recorded");
  } finally {
    await h.close();
    await facet.close();
  }
});

test("2.1 facet's structured refusal reaches the deployer verbatim", async () => {
  const facet = await stubFacet({
    packs: [pack()],
    deployReply: { status: 402, body: { error: { code: "BALANCE_GATE", message: "billing key has no balance" } } },
  });
  const h = await harness({ facet });
  try {
    const r = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", { method: "POST", body: JSON.stringify({ billingKey: "sk-broke" }) });
    assert.equal(r.status, 402);
    assert.equal(r.body.error.code, "BALANCE_GATE");
  } finally {
    await h.close();
    await facet.close();
  }
});

// ── add-deploy-wizard: subset forwarding + config passthrough + hints ───────

const twoAgentPack = pack({
  manifest: {
    agents: [
      { id: "chat-agent", name: "小助手", serving: { protocol: "a2a", modelWhitelist: ["deepseek-v4-flash", "m-alt"] } },
      { id: "report-agent", name: "研报员", serving: { protocol: "a2a" } },
    ],
  },
});

test("wizard: agents selection maps keys over the selection; config rides verbatim; default stays full", async () => {
  const facet = await stubFacet({ packs: [twoAgentPack] });
  const h = await harness({ facet });
  try {
    // A subset deploy: billingKeys/notifyChannel map over the SELECTION only,
    // agents + per-agent config ride the forward untouched (facet validates).
    const r = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", {
      method: "POST",
      body: JSON.stringify({
        billingKey: "sk-good",
        notifyChannel: "fd-ops",
        agents: ["chat-agent"],
        models: { "chat-agent": "m-alt" },
        budgets: { "chat-agent": 20 },
        rhythms: { "chat-agent": [{ every: "1h" }] },
      }),
    });
    assert.equal(r.status, 200);
    const fwd = facet.seen.find((s) => s.path === "/deploy").body;
    assert.deepEqual(fwd.agents, ["chat-agent"]);
    assert.deepEqual(Object.keys(fwd.billingKeys), ["chat-agent"]);
    assert.equal(fwd.billingKeys["chat-agent"], "sk-good");
    assert.deepEqual(Object.keys(fwd.notifyChannel), ["chat-agent"]);
    assert.deepEqual(fwd.models, { "chat-agent": "m-alt" });
    assert.deepEqual(fwd.budgets, { "chat-agent": 20 });
    assert.deepEqual(fwd.rhythms, { "chat-agent": [{ every: "1h" }] });

    // A whole-pack (no agents key) multi-agent deploy with ONE pasted key is
    // refused before the facet — the facet rejects one key across two agents.
    const r2 = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", {
      method: "POST",
      body: JSON.stringify({ billingKey: "sk-good" }),
    });
    assert.equal(r2.status, 400);
    assert.match(String(r2.body.error), /自动配置|拆条目/);

    // The auto path (no key) maps over every serving agent and lets the facet
    // mint one key per agent — the fix for the old duplicate-key forward.
    const r3 = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", {
      method: "POST",
      body: JSON.stringify({}),
    });
    assert.equal(r3.status, 200);
    const fwd3 = facet.seen.filter((s) => s.path === "/deploy").at(-1).body;
    assert.equal(fwd3.agents, undefined);
    assert.equal(fwd3.billingKeys, undefined, "auto path leaves minting to the facet");
  } finally {
    await h.close();
    await facet.close();
  }
});

test("wizard: cheap shape guards refuse before forwarding; facet's selection refusals pass through", async () => {
  const facet = await stubFacet({ packs: [twoAgentPack] });
  const h = await harness({ facet });
  try {
    for (const [name, body] of [
      ["agents not an array", { billingKey: "sk-x", agents: "chat-agent" }],
      ["agents empty", { billingKey: "sk-x", agents: [] }],
      ["agents non-string entry", { billingKey: "sk-x", agents: [42] }],
      ["models not an object", { billingKey: "sk-x", models: ["m"] }],
      ["budgets null", { billingKey: "sk-x", budgets: null }],
      ["rhythms array", { billingKey: "sk-x", rhythms: [{ every: "1h" }] }],
    ]) {
      const r = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", { method: "POST", body: JSON.stringify(body) });
      assert.equal(r.status, 400, name);
      assert.match(r.body.error, /agents|models|budgets|rhythms/, name);
    }
    assert.equal(facet.seen.filter((s) => s.path === "/deploy").length, 0, "shape guards refuse before any forward");

    // Facet remains the selection's validation authority — its refusal (e.g.
    // a non-serving id) passes through verbatim, not re-derived facade-side.
    const facet2 = await stubFacet({
      packs: [twoAgentPack],
      deployReply: { status: 400, body: { error: "agents entry 'ghost' is not a serving agent of this pack (serving: chat-agent, report-agent)" } },
    });
    const h2 = await harness({ facet: facet2 });
    try {
      const r = await h2.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", {
        method: "POST",
        body: JSON.stringify({ billingKey: "sk-x", agents: ["ghost"] }),
      });
      assert.equal(r.status, 400);
      assert.match(r.body.error, /ghost/);
    } finally {
      await h2.close();
      await facet2.close();
    }
  } finally {
    await h.close();
    await facet.close();
  }
});

test("wizard: my/packs carries the declared model whitelist; absent stays absent", async () => {
  const facet = await stubFacet({ packs: [twoAgentPack] });
  const h = await harness({ facet });
  try {
    const r = await h.asDeployer("/api/wanxing/v1/console/my/packs");
    assert.equal(r.status, 200);
    const agents = r.body.packs[0].deployableAgents;
    const byId = Object.fromEntries(agents.map((a) => [a.id, a]));
    assert.deepEqual(byId["chat-agent"].modelWhitelist, ["deepseek-v4-flash", "m-alt"]);
    assert.equal("modelWhitelist" in byId["report-agent"], false, "undeclared carries no key — never a fake empty array");
  } finally {
    await h.close();
    await facet.close();
  }
});

test("3.1 the share card assembles URL, chatability, and allowance", async () => {
  const facet = await stubFacet({ packs: [pack()] });
  const h = await harness({ facet, subsidyOpen: () => false });
  try {
    const bare = await h.asDeployer("/api/wanxing/v1/console/my/deployments/packs-p1-chat-agent/share");
    assert.equal(bare.status, 200);
    assert.equal(bare.body.chatUrl, "https://wanxing.example/#/chat/packs-p1-chat-agent");
    assert.equal(bare.body.chatable, false); // no subsidy, no allowance
    assert.match(bare.body.chatableReason, /额度/);
    assert.equal(bare.body.allowance, null);

    h.store.hostAllowanceSet("packs-p1-chat-agent", 60, "ops");
    const withCap = await h.asDeployer("/api/wanxing/v1/console/my/deployments/packs-p1-chat-agent/share");
    assert.equal(withCap.body.chatable, true);
    assert.equal(withCap.body.allowance.remainingMinutes, 60);
    assert.match(withCap.body.chatableReason, /60/);
  } finally {
    await h.close();
    await facet.close();
  }
});

// ── fix-share-card-deployment-state: the share card reads real deployment
// state; paused/private never advertise as chatable, and ownership is
// enforced (other's slug 403, nonexistent 404, ops any). ─────────────────────
test("3.2 share card: a paused deployment is not chatable even with subsidy open", async () => {
  const facet = await stubFacet({ packs: [pack()] });
  const h = await harness({
    facet,
    subsidyOpen: () => true,
    agentState: async (slug) => ({ exists: true, slug, visibility: "public", paused: true }),
  });
  try {
    const r = await h.asDeployer("/api/wanxing/v1/console/my/deployments/packs-p1-chat-agent/share");
    assert.equal(r.status, 200);
    assert.equal(r.body.chatable, false);
    assert.match(r.body.chatableReason, /暂停/);
  } finally {
    await h.close();
    await facet.close();
  }
});

test("3.3 share card: a private deployment is not chatable even with subsidy open", async () => {
  const facet = await stubFacet({ packs: [pack()] });
  const h = await harness({
    facet,
    subsidyOpen: () => true,
    agentState: async (slug) => ({ exists: true, slug, visibility: "private", paused: false }),
  });
  try {
    const r = await h.asDeployer("/api/wanxing/v1/console/my/deployments/packs-p1-chat-agent/share");
    assert.equal(r.status, 200);
    assert.equal(r.body.chatable, false);
    assert.match(r.body.chatableReason, /私有/);
  } finally {
    await h.close();
    await facet.close();
  }
});

// ── make-deployment-outcome-honest: a registry-disabled deployment is never
// advertised as chatable on the share card (same disabled consumption as the
// fleet list). ────────────────────────────────────────────────────────────────
test("3.3b share card: a registry-disabled deployment is not chatable even with subsidy open", async () => {
  const facet = await stubFacet({ packs: [pack()] });
  const h = await harness({
    facet,
    subsidyOpen: () => true,
    agentState: async (slug) => ({ exists: true, slug, visibility: "public", paused: false, disabled: true }),
  });
  try {
    const r = await h.asDeployer("/api/wanxing/v1/console/my/deployments/packs-p1-chat-agent/share");
    assert.equal(r.status, 200);
    assert.equal(r.body.chatable, false);
    assert.match(r.body.chatableReason, /禁用/);
  } finally {
    await h.close();
    await facet.close();
  }
});

test("3.3c share card: disabled wins over paused (both set => 禁用 reason)", async () => {
  const facet = await stubFacet({ packs: [pack()] });
  const h = await harness({
    facet,
    subsidyOpen: () => true,
    agentState: async (slug) => ({ exists: true, slug, visibility: "public", paused: true, disabled: true }),
  });
  try {
    const r = await h.asDeployer("/api/wanxing/v1/console/my/deployments/packs-p1-chat-agent/share");
    assert.match(r.body.chatableReason, /禁用/);
  } finally {
    await h.close();
    await facet.close();
  }
});

test("3.4 share card: other's deployment 403, nonexistent 404, ops may read any", async () => {
  const facet = await stubFacet({ packs: [pack()] });
  const h = await harness({
    facet,
    subsidyOpen: () => true,
    resolveDeployment: async (slug) => (slug === "missing" ? null : { agentPath: `/packs/${slug}`, deployedBy: DEPLOYER }),
  });
  try {
    const other = await h.asOther("/api/wanxing/v1/console/my/deployments/packs-p1-chat-agent/share");
    assert.equal(other.status, 403);
    assert.equal(other.body.chatable, undefined, "no chatability leaks to a non-owner");

    const missing = await h.asDeployer("/api/wanxing/v1/console/my/deployments/missing/share");
    assert.equal(missing.status, 404);

    const ops = await h.asOps("/api/wanxing/v1/console/my/deployments/packs-p1-chat-agent/share");
    assert.equal(ops.status, 200);
    assert.equal(ops.body.chatable, true);
  } finally {
    await h.close();
    await facet.close();
  }
});

test("3.5 share card: public unpaused + subsidy stays chatable (positive arm)", async () => {
  const facet = await stubFacet({ packs: [pack()] });
  const h = await harness({ facet, subsidyOpen: () => true });
  try {
    const r = await h.asDeployer("/api/wanxing/v1/console/my/deployments/packs-p1-chat-agent/share");
    assert.equal(r.status, 200);
    assert.equal(r.body.chatable, true);
    assert.match(r.body.chatableReason, /补贴/);
  } finally {
    await h.close();
    await facet.close();
  }
});


//
// Identity-scoped rows + totals for the verified deployer; ops refused (no
// attributable identity); no billing account reads as honestly empty; a
// billing-plane outage is an explicit 502, never a silent empty list.

test("3.1 my/earnings: rows and totals for the deployer; ops refused; no-account empty; outage 502", async () => {
  const facet = await stubFacet({ packs: [pack()] });
  const sub2api = {
    degraded: () => false,
    findUserByEmail: async (mail) => (mail === DEPLOYER ? { userId: 42, email: mail } : null),
  };
  const store = freshStore();
  const face = createSelfServiceFace({
    store,
    sub2api,
    logtoAuth: { configured: true, verifyIdToken: async (t) => (t === DEPLOYER_TOKEN ? { email: DEPLOYER } : null) },
    requireToken: (req) => String(req.headers.authorization || "") === `Bearer ${OPS_TOKEN}`,
    env: { FACET_BASE_URL: facet.base, FACET_INTERNAL_TOKEN: "fit-secret" },
    fetchImpl: fetch,
    log: () => {},
  });
  const app = express();
  face.register(app);
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, headers = {}) => (await fetch(base + p, { headers })).json();
  try {
    // Seeded ledger for the deployer's user id.
    store.earningsInsertOrIgnore({ usageId: "wu_1", deployerUserId: 42, deployerEmail: DEPLOYER, agentSlug: "packs-p1-chat-agent", revenueUsd: 0.2, amountUsd: 0.14, commission: 0.3 });
    store.earningsMarkSettled("wu_1");
    store.earningsInsertOrIgnore({ usageId: "wu_2", deployerUserId: 42, deployerEmail: DEPLOYER, agentSlug: "packs-p1-chat-agent", revenueUsd: 0.3, amountUsd: 0.24, commission: 0.3, serviceRevenueUsd: 0.2, tokenCostUsd: 0.1 });
    store.earningsInsertOrIgnore({ usageId: "wu_3", deployerUserId: 7, deployerEmail: "other@x", agentSlug: "packs-p1-chat-agent", revenueUsd: 0.1, amountUsd: 0.07, commission: 0.3 });

    const ops = await fetch(base + "/api/wanxing/v1/console/my/earnings", { headers: { Authorization: `Bearer ${OPS_TOKEN}` } });
    assert.equal(ops.status, 403, "ops carries no attributable identity");

    const r = await fetch(base + "/api/wanxing/v1/console/my/earnings", { headers: { Authorization: `Bearer ${DEPLOYER_TOKEN}` } });
    assert.equal(r.status, 200);
    const d = await r.json();
    assert.equal(d.rows.length, 2, "only the deployer's rows");
    assert.equal(d.rows[0].usageId, "wu_2", "newest first");
    // The mixed row carries its own split so the display can name the
    // commission base instead of dividing amount by the full revenue.
    assert.equal(d.rows[0].serviceRevenueUsd, 0.2);
    assert.equal(d.rows[0].tokenCostUsd, 0.1);
    assert.equal(d.rows[0].amountUsd, 0.24);
    assert.deepEqual(d.totals, { settledUsd: 0.14, pendingUsd: 0.24, turns: 2 });

    // No sub2api account for this identity: honestly empty, still 200.
    sub2api.findUserByEmail = async () => null;
    const r2 = await fetch(base + "/api/wanxing/v1/console/my/earnings", { headers: { Authorization: `Bearer ${DEPLOYER_TOKEN}` } });
    assert.equal(r2.status, 200);
    assert.deepEqual((await r2.json()).totals, { settledUsd: 0, pendingUsd: 0, turns: 0 });

    // Billing plane outage: explicit 502.
    sub2api.findUserByEmail = async () => { throw new Error("connection refused"); };
    const r3 = await fetch(base + "/api/wanxing/v1/console/my/earnings", { headers: { Authorization: `Bearer ${DEPLOYER_TOKEN}` } });
    assert.equal(r3.status, 502);
  } finally {
    await new Promise((r) => server.close(() => r()));
    await facet.close();
    store.close();
  }
});

// ── add-catalog-facets: the directory source + greenfield foreign deploy ────

test("catalog/packs: browse joined with agents and in-service state; greenfield foreign deploy bridges creators", async () => {
  const facet = await stubFacet({
    packs: [
      pack(),
      pack({ id: "p2", name: "外部好货", authorEmail: "someone@x.y", visibility: "public", category: "legal", featured: true }),
      pack({ id: "p3", authorEmail: "someone@x.y", manifest: { agents: [{ id: "a", name: "b" }] } }),
    ],
  });
  const h = await harness({ facet, inService: ["p1"] });
  try {
    // The directory source: public listed packs with serving agents + state.
    const r = await h.asDeployer("/api/wanxing/v1/console/catalog/packs");
    assert.equal(r.status, 200);
    const byId = Object.fromEntries(r.body.packs.map((p) => [p.id, p]));
    assert.equal(byId.p1.deployed, true); // own, in service
    assert.equal(byId.p1.deployable, true);
    assert.equal(byId.p2.category, "legal");
    assert.equal(byId.p2.featured, true);
    assert.equal(byId.p2.deployed, false); // greenfield
    assert.equal(byId.p2.deployable, true);
    assert.equal(byId.p3.deployable, false); // no serving contract

    // A greenfield foreign deploy forwards WITH the creators group bridged.
    const dep = await h.asDeployer("/api/wanxing/v1/console/my/packs/p2/deploy", {
      method: "POST",
      body: JSON.stringify({ billingKey: "sk-good" }),
    });
    assert.equal(dep.status, 200);
    assert.equal(dep.body.deployed[0].slug, "packs-p2-chat-agent");
    const fwd = facet.seen.filter((s) => s.path === "/deploy").at(-1);
    assert.deepEqual(fwd.body.billingKeys, { "chat-agent": "sk-good" });
    const ident = JSON.parse(Buffer.from(fwd.user, "base64url").toString());
    assert.equal(ident.email, DEPLOYER);
    assert.ok(ident.groups.includes("creators"), "the greenfield bridge carries the creators group");

    // The own-pack path forwards WITHOUT the bridge (author authority only).
    const own = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", {
      method: "POST",
      body: JSON.stringify({ billingKey: "sk-good" }),
    });
    assert.equal(own.status, 200);
    const ownIdent = JSON.parse(Buffer.from(facet.seen.filter((s) => s.path === "/deploy").at(-1).user, "base64url").toString());
    assert.deepEqual(ownIdent.groups, []);
  } finally {
    await h.close();
    await facet.close();
  }
});

test("catalog/packs: ops refused; a failed snapshot refuses rather than mislabeling greenfield", async () => {
  const facet = await stubFacet({ packs: [pack()] });
  const h = await harness({ facet, inService: ["p1"] });
  try {
    const ops = await h.call("/api/wanxing/v1/console/catalog/packs", { headers: { Authorization: `Bearer ${OPS_TOKEN}` } });
    assert.equal(ops.status, 403);
  } finally {
    await h.close();
    await facet.close();
  }
  // Snapshot failure on the deploy gate: explicit 503, never a silent pass.
  const facet2 = await stubFacet({ packs: [pack({ id: "p9", authorEmail: "other@x.y" })] });
  const store = freshStore();
  const face = createSelfServiceFace({
    store,
    logtoAuth: { configured: true, verifyIdToken: async (t) => (t === DEPLOYER_TOKEN ? { email: DEPLOYER } : null) },
    requireToken: (req) => String(req.headers.authorization || "") === `Bearer ${OPS_TOKEN}`,
    env: { FACET_BASE_URL: facet2.base, FACET_INTERNAL_TOKEN: "fit-secret" },
    fetchImpl: fetch,
    listDeployments: async () => {
      throw new Error("snapshot down");
    },
    log: () => {},
  });
  const app = express();
  face.register(app);
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await fetch(`${base}/api/wanxing/v1/console/my/packs/p9/deploy`, {
      method: "POST",
      headers: { Authorization: `Bearer ${DEPLOYER_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ billingKey: "sk-x" }),
    });
    assert.equal(r.status, 503);
    assert.match((await r.json()).error, /snapshot/);
    assert.equal(facet2.seen.filter((s) => s.path === "/deploy").length, 0);
  } finally {
    server.close(() => {});
    server.closeAllConnections?.();
    await facet2.close();
    store.close();
  }
});

// ── Desktop seat deploy targets (add-desktop-fleet-runner ③) ────────────────
// Ownership is checked against the device registry here; the forward carries
// the facade-signed seat grant the packs surface re-verifies. Non-seat ids
// pass through untouched for the fleet-table check.
const SEAT_SECRET = "seat-secret";
const mkHarness = async ({ facet, devices = [] }) => {
  const h = await harness({ facet, extraEnv: { WANXING_SEAT_DEPLOY_SECRET: SEAT_SECRET } });
  for (const d of devices) {
    h.store.deviceUpsert({ runnerId: d, ownerEmail: DEPLOYER, name: d, tokenHash: `h-${d}`, now: 1 });
  }
  return h;
};
const { createHmac: hmacOf } = await import("node:crypto");

test("seat target: owned seat forwards runnerId + a verifiable grant", async () => {
  const facet = await stubFacet({ packs: [pack()] });
  const h = await mkHarness({ facet, devices: ["desktop-ab12cd34"] });
  try {
    const r = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", {
      method: "POST",
      body: JSON.stringify({ billingKey: "sk-good", runnerId: "desktop-ab12cd34" }),
    });
    assert.equal(r.status, 200);
    const fwd = facet.seen.find((s) => s.path === "/deploy").body;
    assert.equal(fwd.runnerId, "desktop-ab12cd34");
    const [exp, mac] = String(fwd.seatGrant).split(".");
    assert.ok(Number(exp) > Date.now(), "grant is future-dated");
    const expect = hmacOf("sha256", SEAT_SECRET).update(`desktop-ab12cd34|${DEPLOYER}|${exp}`).digest("hex");
    assert.equal(mac, expect, "the grant is the facade's HMAC over seat|email|exp");
  } finally {
    await h.close();
    await facet.close();
  }
});

test("seat target: a seat you do NOT own is refused before the forward", async () => {
  const facet = await stubFacet({ packs: [pack()] });
  const h = await mkHarness({ facet, devices: ["desktop-mine0001"] });
  try {
    const r = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", {
      method: "POST",
      body: JSON.stringify({ billingKey: "sk-good", runnerId: "desktop-someoneelses" }),
    });
    assert.equal(r.status, 403);
    assert.match(r.body.error, /不是你配对/);
    assert.equal(facet.seen.filter((s) => s.path === "/deploy").length, 0);
  } finally {
    await h.close();
    await facet.close();
  }
});

test("non-seat runnerId passes through untouched (fleet-table path)", async () => {
  const facet = await stubFacet({ packs: [pack()] });
  const h = await mkHarness({ facet });
  try {
    const r = await h.asDeployer("/api/wanxing/v1/console/my/packs/p1/deploy", {
      method: "POST",
      body: JSON.stringify({ billingKey: "sk-good", runnerId: "runner-b" }),
    });
    assert.equal(r.status, 200);
    const fwd = facet.seen.find((s) => s.path === "/deploy").body;
    assert.equal(fwd.runnerId, "runner-b");
    assert.equal(fwd.seatGrant, undefined, "cloud targets carry no seat grant");
  } finally {
    await h.close();
    await facet.close();
  }
});

// ── add-cluster-catalog-grouping: the cluster declaration rides the pack lists ──

test("A my/packs + catalog/packs carry the cluster declaration; a declaration never implies deployability", async () => {
  const declared = { name: "投研三镜头", description: "三镜头并行审读", defaultAgents: ["m", "v"], optionalAgents: ["ic"] };
  const facet = await stubFacet({
    packs: [
      pack({
        id: "c1",
        name: "集群包·可部署",
        manifest: {
          agents: [
            { id: "m", name: "宏观", serving: { protocol: "a2a" } },
            { id: "v", name: "估值", serving: { protocol: "a2a" } },
            { id: "ic", name: "投委会", serving: { protocol: "a2a" } },
          ],
          cluster: declared,
        },
      }),
      pack({
        id: "c2",
        name: "集群包·无 serving",
        manifest: { agents: [{ id: "m", name: "宏观" }, { id: "v", name: "估值" }], cluster: { ...declared, optionalAgents: [] } },
      }),
      pack(), // p1: no declaration
    ],
  });
  const h = await harness({ facet });
  try {
    for (const route of ["/api/wanxing/v1/console/my/packs", "/api/wanxing/v1/console/catalog/packs"]) {
      const r = await h.asDeployer(route);
      assert.equal(r.status, 200, route);
      const byId = Object.fromEntries(r.body.packs.map((p) => [p.id, p]));
      assert.deepEqual(byId.c1.cluster, declared, `${route}: declaration rides verbatim`);
      assert.deepEqual(byId.c1.deployableAgents.map((a) => a.id), ["m", "v", "ic"]);
      assert.deepEqual(byId.c2.cluster, { ...declared, optionalAgents: [] });
      assert.equal(byId.c2.deployable, false, `${route}: a declaration without serving contracts is still not deployable`);
      assert.deepEqual(byId.c2.deployableAgents, []);
      assert.equal("cluster" in byId.p1, false, `${route}: no declaration, no field`);
    }
  } finally {
    await h.close();
    await facet.close();
  }
});

// fix-deploy-wizard-detail-failure: a per-pack detail 5xx must not read as
// "no serving contract" (which silently drops the author's pack from the
// deployable list). The row carries detailUnavailable, stays in the list, and
// a later retry succeeds (failures are not cached).
test("detail failure: a 5xx detail read is flagged detailUnavailable, not 'no contract'; retry recovers", async () => {
  const contractless = { id: "p3", authorEmail: DEPLOYER, name: "无契约包", version: 1, visibility: "public", unlisted: false, publishedAt: 1,
    manifest: { agents: [{ id: "plain", name: "plain" }] } };
  const facet = stubFacet({ packs: [pack(), contractless], detailFail: new Set(["p1"]) });
  const h = harness({ facet });
  try {
    // Author's own list: the failing pack is flagged, not marked contractless.
    const mine = await h.asDeployer("/api/wanxing/v1/console/my/packs");
    const failing = mine.body.packs.find((p) => p.id === "p1");
    assert.equal(failing.detailUnavailable, true, "a read failure is flagged");
    assert.equal(failing.deployable, false, "deployability is unknown, not confirmed");
    // Genuine no-contract pack: detail read succeeded, agents empty → no flag.
    const genuine = mine.body.packs.find((p) => p.id === "p3");
    assert.equal(genuine.detailUnavailable, undefined);
    assert.equal(genuine.deployable, false);
    // Directory keeps the failing pack visible with the flag.
    const dir = await h.asDeployer("/api/wanxing/v1/console/catalog/packs");
    const drow = dir.body.packs.find((p) => p.id === "p1");
    assert.equal(drow.detailUnavailable, true);
    assert.equal(dir.body.packs.find((p) => p.id === "p3").detailUnavailable, undefined);
    // Retry after the facet recovers: the failure was not cached.
    facet.detailFail.delete("p1");
    const healed = await h.asDeployer("/api/wanxing/v1/console/catalog/packs");
    const hrow = healed.body.packs.find((p) => p.id === "p1");
    assert.equal(hrow.detailUnavailable, undefined, "a recovered read clears the flag");
    assert.equal(hrow.deployable, true, "the pack is deployable again after retry");
  } finally {
    await h.close();
    await facet.close();
  }
});

// ── fix-wanxing-console-browse: the console reads every browse page ─────────
test("browse: my/packs and catalog/packs see packs past the first page", async () => {
  // Seven authored packs, a surface that caps every page at 3 rows. A single
  // page read (the bug) returns only p1..p3; the last pack is invisible.
  const packs = Array.from({ length: 7 }, (_, i) => pack({ id: `p${i + 1}`, name: `包${i + 1}` }));
  const facet = await stubFacet({ packs, pageCap: 3 });
  const h = await harness({ facet });
  try {
    const mine = await h.asDeployer("/api/wanxing/v1/console/my/packs");
    assert.equal(mine.status, 200);
    assert.equal(mine.body.packs.length, 7, "all authored packs, not just the first page");
    assert.ok(mine.body.packs.some((p) => p.id === "p7"), "the 7th pack (page 3) is reachable");

    const cat = await h.asDeployer("/api/wanxing/v1/console/catalog/packs");
    assert.equal(cat.status, 200);
    assert.equal(cat.body.packs.length, 7, "the directory is not cut at page one either");
    assert.ok(cat.body.packs.some((p) => p.id === "p7"));
    assert.ok(facet.seen.some((s) => Number(s.page) > 1), "the facade actually requested a later page");
  } finally {
    await h.close();
    await facet.close();
  }
});
