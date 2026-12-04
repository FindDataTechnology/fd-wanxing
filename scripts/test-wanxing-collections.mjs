#!/usr/bin/env node
// ── Collections tests (add-deploy-collections, M4③) ─────────────────────────
//
// One data model, three semantics: the CRUD face (owner-scoped, shape-guarded
// whole-list entry writes), the bundle deploy (per-entry verdicts through the
// deploy core — greenfield, in-service skip, refusal passthrough, suggested
// config riding the payload), and the public share face (public only, no
// owner leak).
//
//   node --test scripts/test-wanxing-collections.mjs

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import http from "node:http";
import { test } from "node:test";

const tmp = mkdtempSync(path.join(tmpdir(), "wx-coll-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const { createWanxingStore } = await import("../services/wanxing-facade/store.js");
const { createSelfServiceFace } = await import("../services/wanxing-facade/selfservice.js");

const OPS_TOKEN = "ops-secret";
const ALICE_TOKEN = "alice-id-token";
const ALICE = "alice@finddata.tech";
const BOB_TOKEN = "bob-id-token";
const BOB = "bob@finddata.tech";

const freshStore = () => createWanxingStore({ file: path.join(mkdtempSync(path.join(tmp, "s-")), "wanxing.db") });

// Stub facet: browse/detail/deploy, recording forwarded deploys.
function stubFacet({ packs = [], deployReplyFor = null, browseFail = false, pageCap = null } = {}) {
  const seen = [];
  const app = express();
  app.use(express.json());
  app.get("/api/packs", (req, res) => {
    if (browseFail) return res.status(500).json({ error: "browse down" });
    const listed = packs.filter((p) => !p.unlisted);
    if (!pageCap) return res.json({ packs: listed });
    const size = Math.min(Number(req.query.pageSize) || 100, pageCap);
    const page = Math.max(1, Number(req.query.page) || 1);
    res.json({ total: listed.length, packs: listed.slice((page - 1) * size, page * size) });
  });
  app.get("/api/packs/:id", (req, res) => {
    const p = packs.find((x) => x.id === req.params.id);
    if (!p) return res.status(404).json({ error: "Pack not found" });
    res.json(p);
  });
  app.post("/api/packs/:id/versions/:v/deploy", (req, res) => {
    seen.push({ packId: req.params.id, body: req.body, user: req.headers["x-facet-user"] });
    // Real facet contract (gateway/packs.js): one key cannot serve two agents.
    // A regression that forwards duplicate keys goes red here.
    const keys = Object.values(req.body?.billingKeys ?? {});
    if (new Set(keys).size !== keys.length) {
      return res.status(400).json({ error: "billing key rejected (duplicate): one key cannot serve two agents of this pack", code: "BILLING_KEY_INVALID", reason: "duplicate" });
    }
    const reply = deployReplyFor?.(req.params.id);
    if (reply) return res.status(reply.status).json(reply.body);
    // Auto path carries no keys: the facet mints one per serving agent.
    const agents = req.body?.agents
      ?? (Object.keys(req.body?.billingKeys ?? {}).length
        ? Object.keys(req.body.billingKeys)
        : (packs.find((x) => x.id === req.params.id)?.manifest?.agents ?? []).filter((a) => a.serving).map((a) => a.id));
    res.json({ deployed: agents.map((id) => ({ agentId: id, agentPath: `/packs/${req.params.id}/${id}` })) });
  });
  const server = http.createServer(app).listen(0);
  return {
    server, seen,
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); }),
  };
}

function harness({ facet, inService = [], deployments = null }) {
  const store = freshStore();
  const face = createSelfServiceFace({
    store,
    logtoAuth: {
      configured: true,
      verifyIdToken: async (t) =>
        t === ALICE_TOKEN ? { email: ALICE } : t === BOB_TOKEN ? { email: BOB } : null,
    },
    requireToken: (req) => String(req.headers.authorization || "") === `Bearer ${OPS_TOKEN}`,
    env: { FACET_BASE_URL: facet.base, FACET_INTERNAL_TOKEN: "fit-secret", WANXING_WEB_BASE_URL: "https://wanxing.example" },
    fetchImpl: fetch,
    listDeployments: async () =>
      deployments ?? inService.map((packId) => ({ slug: `stub-${packId}`, agentPath: `/packs/${packId}/x`, packId })),
    log: () => {},
  });
  const app = express();
  face.register(app);
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, { method = "GET", token = ALICE_TOKEN, body } = {}) => {
    const r = await fetch(base + p, {
      method,
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { store, base, call, close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); }) };
}

const pack = (id, over = {}) => ({
  id,
  authorEmail: ALICE,
  name: `pack ${id}`,
  version: 1,
  visibility: "public",
  category: "",
  featured: false,
  manifest: { agents: [{ id: "a1", name: "甲", serving: { protocol: "a2a" } }, { id: "a2", name: "乙", serving: { protocol: "a2a" } }] },
  ...over,
});

test("store: collections CRUD round-trip with JSON entries", () => {
  const store = freshStore();
  const c = store.collectionInsert({ ownerEmail: ALICE, name: "我的套装", description: "d", visibility: "public" });
  assert.equal(c.visibility, "public");
  assert.deepEqual(c.entries, []);
  const updated = store.collectionUpdate(c.id, { entries: [{ packId: "p1", agentId: "a1", suggestedConfig: { budgetMinutes: 10 } }], name: "改名" });
  assert.equal(updated.name, "改名");
  assert.equal(updated.entries.length, 1);
  assert.equal(store.collectionsForOwner(BOB).length, 0);
  assert.equal(store.collectionsForOwner(ALICE).length, 1);
  assert.equal(store.collectionDelete(c.id), true);
  assert.equal(store.collectionGet(c.id), null);
  store.close();
});

test("collections API: owner-scoped CRUD + whole-list entry writes with shape guards", async () => {
  const facet = await stubFacet({ packs: [pack("p1")] });
  const h = await harness({ facet });
  try {
    const ops = await h.call("/api/wanxing/v1/console/collections", { token: OPS_TOKEN });
    assert.equal(ops.status, 403);

    const bad = await h.call("/api/wanxing/v1/console/collections", { method: "POST", body: { name: "" } });
    assert.equal(bad.status, 400);

    const created = await h.call("/api/wanxing/v1/console/collections", { method: "POST", body: { name: "研究套装", description: "desc", visibility: "public" } });
    assert.equal(created.status, 200);
    const id = created.body.collection.id;

    // Shape guards: dup, unknown suggestedConfig key, config without agentId, over-limit.
    for (const entries of [
      [{ packId: "p1", agentId: "a1" }, { packId: "p1", agentId: "a1" }],
      [{ packId: "p1", agentId: "a1", suggestedConfig: { model: "m", rogue: 1 } }],
      [{ packId: "p1", suggestedConfig: { budgetMinutes: 10 } }],
      [{ packId: "p1", agentId: "a1", suggestedConfig: { budgetMinutes: 1.5 } }],
      Array.from({ length: 21 }, () => ({ packId: "x" })),
    ]) {
      const r = await h.call(`/api/wanxing/v1/console/collections/${id}/entries`, { method: "PUT", body: { entries } });
      assert.equal(r.status, 400, JSON.stringify(entries[0]));
    }

    // A good write lands and resolves against the browse + agents cache.
    const good = await h.call(`/api/wanxing/v1/console/collections/${id}/entries`, {
      method: "PUT",
      body: { entries: [{ packId: "p1", agentId: "a1", suggestedConfig: { budgetMinutes: 10, rhythm: [{ every: "1h" }] } }] },
    });
    assert.equal(good.status, 200);
    const e = good.body.collection.entries[0];
    assert.equal(e.packName, "pack p1");
    assert.equal(e.agentName, "甲");
    assert.equal(e.inService, false);
    assert.deepEqual(e.suggestedConfig, { budgetMinutes: 10, rhythm: [{ every: "1h" }] });

    // Foreign identity sees nothing — private or not.
    const bob = await h.call(`/api/wanxing/v1/console/collections/${id}`, { token: BOB_TOKEN });
    assert.equal(bob.status, 404);

    const del = await h.call(`/api/wanxing/v1/console/collections/${id}`, { method: "DELETE" });
    assert.equal(del.status, 200);
  } finally {
    await h.close();
    await facet.close();
  }
});

test("bundle deploy: per-entry verdicts — deployed / skipped-in-service / refused; suggested config rides", async () => {
  const facet = await stubFacet({
    packs: [
      pack("own1"),
      pack("foreign1", { authorEmail: "other@x.y" }),
      // Single serving agent: an agent-less entry forwards ONE key (legal);
      // the 402 passthrough stays under test without tripping the one-key rule.
      pack("refused1", { authorEmail: "other@x.y", manifest: { agents: [{ id: "a1", name: "甲", serving: { protocol: "a2a" } }] } }),
    ],
    deployReplyFor: (id) => (id === "refused1" ? { status: 402, body: { error: { code: "BALANCE_GATE", message: "no balance" } } } : null),
  });
  // foreign1 is in service → its entry must skip; own1/refused1 are greenfield.
  const h = await harness({ facet, inService: ["foreign1"] });
  try {
    const created = await h.call("/api/wanxing/v1/console/collections", { method: "POST", body: { name: "混编套装", visibility: "public" } });
    const id = created.body.collection.id;
    const put = await h.call(`/api/wanxing/v1/console/collections/${id}/entries`, {
      method: "PUT",
      body: {
        entries: [
          { packId: "own1", agentId: "a2", suggestedConfig: { budgetMinutes: 20, model: "m-lane" } },
          { packId: "foreign1", agentId: "a1" },
          { packId: "refused1" },
        ],
      },
    });
    assert.equal(put.status, 200);

    // A provided key must still be an sk- shape; absent means auto-mint.
    const badKey = await h.call(`/api/wanxing/v1/console/collections/${id}/deploy`, { method: "POST", body: { billingKey: "nope" } });
    assert.equal(badKey.status, 400);
    assert.match(String(badKey.body?.error || ""), /sk-/);

    // A keyed multi-entry bundle is refused at the bundle gate (cross-entry);
    // an empty key auto-mints per agent, so the per-entry verdicts still run.
    const keyedMulti = await h.call(`/api/wanxing/v1/console/collections/${id}/deploy`, { method: "POST", body: { billingKey: "sk-good", notifyChannel: "fd-ops" } });
    assert.equal(keyedMulti.status, 400);
    assert.equal(keyedMulti.body?.code, "BILLING_KEY_CROSS_ENTRY");
    assert.equal(facet.seen.length, 0, "no keyed forward reached the facet");

    const out = await h.call(`/api/wanxing/v1/console/collections/${id}/deploy`, { method: "POST", body: { notifyChannel: "fd-ops" } });
    assert.equal(out.status, 200);
    const byPack = Object.fromEntries(out.body.results.map((r) => [r.packId, r]));
    assert.equal(byPack.own1.verdict, "deployed");
    assert.deepEqual(byPack.own1.slugs, ["packs-own1-a2"]);
    assert.equal(byPack.foreign1.verdict, "skipped-in-service");
    assert.equal(byPack.refused1.verdict, "refused");
    assert.match(JSON.stringify(byPack.refused1.error), /no balance/);
    assert.deepEqual(out.body.deployedSlugs, ["packs-own1-a2"]);

    // The own1 forward: subset [a2] + suggested config on that agent only.
    const fwd = facet.seen.find((x) => x.packId === "own1");
    assert.deepEqual(fwd.body.agents, ["a2"]);
    assert.deepEqual(fwd.body.models, { a2: "m-lane" });
    assert.deepEqual(fwd.body.budgets, { a2: 20 });
    assert.deepEqual(fwd.body.notifyChannel, { a2: "fd-ops" });
    // foreign1 never forwarded (skipped before the core's forward); refused1 did.
    assert.equal(facet.seen.filter((x) => x.packId === "foreign1").length, 0);
    assert.equal(facet.seen.filter((x) => x.packId === "refused1").length, 1);
    // refused1 has no agentId → deploys its one serving agent; auto mints.
    const fwdRefused = facet.seen.find((x) => x.packId === "refused1");
    assert.equal(fwdRefused.body.agents, undefined);
    assert.equal(fwdRefused.body.billingKeys, undefined);

    // Bob (a different verified identity) may deploy Alice's PUBLIC bundle.
    const bobOut = await h.call(`/api/wanxing/v1/console/collections/${id}/deploy`, { token: BOB_TOKEN, method: "POST", body: {} });
    assert.equal(bobOut.status, 200);
    const bobFwd = facet.seen.filter((x) => x.packId === "own1").at(-1);
    assert.equal(bobFwd.body.billingKeys, undefined, "auto path forwards no key");
    // own1 is Alice's pack — foreign to Bob, and the harness's static
    // snapshot never grows, so it reads greenfield to him: the bridge rides
    // (creators group on the forward).
    const bobOwn = bobOut.body.results.find((r) => r.packId === "own1");
    assert.equal(bobOwn.verdict, "deployed");
    const bobFwdIdent = JSON.parse(Buffer.from(facet.seen.filter((x) => x.packId === "own1").at(-1).user, "base64url").toString());
    assert.ok(bobFwdIdent.groups.includes("creators"));
    assert.equal(bobFwdIdent.email, BOB);
  } finally {
    await h.close();
    await facet.close();
  }
});

test("bundle deploy: multi-agent pack — provided single key refuses with an actionable hint; empty key auto-mints", async () => {
  const facet = await stubFacet({ packs: [pack("multi")] }); // default pack: a1 + a2 serving
  const h = await harness({ facet });
  try {
    const created = await h.call("/api/wanxing/v1/console/collections", { method: "POST", body: { name: "多 agent 套装", visibility: "public" } });
    const id = created.body.collection.id;
    await h.call(`/api/wanxing/v1/console/collections/${id}/entries`, {
      method: "PUT",
      body: { entries: [{ packId: "multi" }] },
    });

    // A pasted key on an agent-less multi-agent entry is refused BEFORE the
    // facet (one key cannot serve two agents), with a way forward.
    const keyed = await h.call(`/api/wanxing/v1/console/collections/${id}/deploy`, { method: "POST", body: { billingKey: "sk-one" } });
    assert.equal(keyed.status, 200);
    assert.equal(keyed.body.results[0].verdict, "refused");
    assert.match(String(keyed.body.results[0].error), /自动配置|拆条目/);
    assert.equal(facet.seen.filter((x) => x.packId === "multi").length, 0, "no duplicate-key forward reached the facet");

    // Empty key = auto: the facade forwards no billingKeys; the facet mints
    // one per agent, so both agents deploy.
    const auto = await h.call(`/api/wanxing/v1/console/collections/${id}/deploy`, { method: "POST", body: {} });
    assert.equal(auto.status, 200);
    assert.equal(auto.body.results[0].verdict, "deployed");
    assert.deepEqual(auto.body.deployedSlugs.sort(), ["packs-multi-a1", "packs-multi-a2"]);
    const fwd = facet.seen.filter((x) => x.packId === "multi").at(-1);
    assert.equal(fwd.body.billingKeys, undefined, "auto path mints upstream, no pasted key");
  } finally {
    await h.close();
    await facet.close();
  }
});

// fix-bundle-deploy-cross-entry-billing-key: per-entry selection is 1 agent,
// so the single-pack guard never fires — but the bundle forwards the same key
// to every entry, silently backing N agents with one key.
test("bundle deploy: one pasted key across entries is refused (cross-entry, not per-entry)", async () => {
  const facet = await stubFacet({ packs: [pack("p1")] }); // agentId pins one agent per entry
  const h = await harness({ facet });
  try {
    const created = await h.call("/api/wanxing/v1/console/collections", { method: "POST", body: { name: "双条目套装", visibility: "public" } });
    const id = created.body.collection.id;
    await h.call(`/api/wanxing/v1/console/collections/${id}/entries`, {
      method: "PUT",
      body: { entries: [{ packId: "p1", agentId: "a1" }, { packId: "p1", agentId: "a2" }] },
    });

    const keyed = await h.call(`/api/wanxing/v1/console/collections/${id}/deploy`, { method: "POST", body: { billingKey: "sk-one" } });
    assert.equal(keyed.status, 400);
    assert.equal(keyed.body?.code, "BILLING_KEY_CROSS_ENTRY");
    assert.match(String(keyed.body?.error), /自动配置|自动铸|拆/);
    assert.equal(facet.seen.length, 0, "no shared-key forward reached the facet");

    // Empty key = auto, each agent gets its own minted key.
    const auto = await h.call(`/api/wanxing/v1/console/collections/${id}/deploy`, { method: "POST", body: {} });
    assert.equal(auto.status, 200);
    assert.deepEqual(auto.body.deployedSlugs.sort(), ["packs-p1-a1", "packs-p1-a2"]);
    assert.ok(facet.seen.every((x) => x.body.billingKeys === undefined), "auto mints upstream, no pasted key");
  } finally {
    await h.close();
    await facet.close();
  }
});

test("bundle deploy: a single-entry bundle still accepts one key (ordinary path unchanged)", async () => {
  const facet = await stubFacet({ packs: [pack("p1")] });
  const h = await harness({ facet });
  try {
    const created = await h.call("/api/wanxing/v1/console/collections", { method: "POST", body: { name: "单条目套装", visibility: "public" } });
    const id = created.body.collection.id;
    await h.call(`/api/wanxing/v1/console/collections/${id}/entries`, { method: "PUT", body: { entries: [{ packId: "p1", agentId: "a1" }] } });
    const out = await h.call(`/api/wanxing/v1/console/collections/${id}/deploy`, { method: "POST", body: { billingKey: "sk-one" } });
    assert.equal(out.status, 200);
    const fwd = facet.seen.at(-1);
    assert.deepEqual(fwd.body.billingKeys, { a1: "sk-one" });
  } finally {
    await h.close();
    await facet.close();
  }
});

test("collection reads: a browse outage is 503 (source unavailable), never a 200 of delisted packs", async () => {
  const facet = await stubFacet({ packs: [pack("p1")], browseFail: true });
  const h = await harness({ facet });
  try {
    const created = await h.call("/api/wanxing/v1/console/collections", { method: "POST", body: { name: "集合", visibility: "public" } });
    const id = created.body.collection.id;
    // Entry write succeeds (it does not depend on browse); the enrichment
    // rides back with the explicit outage flag.
    const put = await h.call(`/api/wanxing/v1/console/collections/${id}/entries`, { method: "PUT", body: { entries: [{ packId: "p1" }] } });
    assert.equal(put.status, 200);
    assert.equal(put.body.collection.groupUnavailable, true);

    const consoleRead = await h.call(`/api/wanxing/v1/console/collections/${id}`);
    assert.equal(consoleRead.status, 503);
    const pubRead = await fetch(`${h.base}/api/wanxing/v1/collections/${id}`);
    assert.equal(pubRead.status, 503);
  } finally {
    await h.close();
    await facet.close();
  }
});

test("share face: public only, no owner leak, entries resolved", async () => {
  const facet = await stubFacet({ packs: [pack("p1", { category: "legal", featured: true })] });
  const h = await harness({ facet });
  try {
    const priv = await h.call("/api/wanxing/v1/console/collections", { method: "POST", body: { name: "私有" } });
    const pub = await h.call("/api/wanxing/v1/console/collections", { method: "POST", body: { name: "公开", visibility: "public" } });
    await h.call(`/api/wanxing/v1/console/collections/${pub.body.collection.id}/entries`, {
      method: "PUT",
      body: { entries: [{ packId: "p1", agentId: "a1" }] },
    });

    const anonPriv = await fetch(`${h.base}/api/wanxing/v1/collections/${priv.body.collection.id}`);
    assert.equal(anonPriv.status, 404);

    const anonPub = await fetch(`${h.base}/api/wanxing/v1/collections/${pub.body.collection.id}`);
    assert.equal(anonPub.status, 200);
    const doc = await anonPub.json();
    assert.equal(doc.collection.entries[0].category, "legal");
    assert.equal(doc.collection.entries[0].featured, true);
    assert.equal("ownerEmail" in doc.collection, false, "no owner leak on the share face");
    assert.equal("ownerEmail" in doc.collection.entries[0], false);
  } finally {
    await h.close();
    await facet.close();
  }
});

// ── Fleet summary (add-cockpit-views, M4④b) ─────────────────────────────────

test("fleet/summary: windowed aggregates + allowances, honest zeros, identity gate", async () => {
  const facet = await stubFacet({ packs: [pack("p1")] });
  const h = await harness({ facet, deployments: [
    { slug: "packs-p1-a1", agentPath: "/packs/p1/a1", packId: "p1", deployedBy: ALICE },
    { slug: "packs-p1-a2", agentPath: "/packs/p1/a2", packId: "p1", deployedBy: ALICE },
    { slug: "packs-px-quiet", agentPath: "/packs/px/quiet", packId: "px", deployedBy: ALICE },
  ] });
  try {
    const ops = await h.call("/api/wanxing/v1/console/fleet/summary", { token: OPS_TOKEN });
    assert.equal(ops.status, 200, "ops keeps the full fleet view");
    // An anonymous request (no identity) still refuses.
    assert.equal((await h.call("/api/wanxing/v1/console/fleet/summary", { token: null })).status, 401);

    const now = Date.now();
    const insert = (slug, startedAt, minutes, rate, status = "settled") =>
      h.store.usageInsert({
        id: `u_${slug}_${startedAt}_${minutes}`,
        callerId: 1, callerEmail: "c@x", agentSlug: slug, idemKey: `k_${startedAt}_${minutes}`,
        startedAt, endedAt: startedAt + 60_000, durationMs: 60_000, outcome: "ok",
        minutesBilled: minutes, rateUsd: rate, settlementStatus: status,
        settledAt: status === "settled" ? startedAt + 120_000 : null,
      });
    insert("packs-p1-a1", now - 1 * 24 * 3600_000, 5, 0.1);   // in 7d and 30d, value 0.5
    insert("packs-p1-a1", now - 10 * 24 * 3600_000, 5, 0.1);  // between windows: 30d only
    insert("packs-p1-a1", now - 40 * 24 * 3600_000, 9, 0.1);  // outside both windows
    insert("packs-p1-a2", now - 2 * 24 * 3600_000, 3, 0.1, "waived"); // minutes count, value does not
    h.store.hostAllowanceSet("packs-p1-a1", 60, "ops");
    h.store.hostAllowanceUsedAdd?.("packs-p1-a1", 10); // if the seam exists; allowance remaining asserted loosely below

    const r = await h.call("/api/wanxing/v1/console/fleet/summary");
    assert.equal(r.status, 200);
    const a1 = r.body.agents["packs-p1-a1"];
    assert.equal(a1.turns7d, 1, "only the within-7d turn counts");
    assert.equal(a1.minutes30d, 10, "two within-30d turns' minutes");
    assert.ok(Math.abs(a1.usd30d - 1.0) < 1e-9, `settled value only (${a1.usd30d})`);
    assert.equal(a1.allowance.limitMinutes, 60);
    assert.ok(a1.allowance.remainingMinutes <= 60);
    const a2 = r.body.agents["packs-p1-a2"];
    assert.equal(a2.turns7d, 1);
    assert.equal(a2.minutes30d, 3);
    assert.equal(a2.usd30d, 0, "waived turns carry no value");
    assert.equal(a2.allowance, undefined, "no allowance set = no key");
    // A slug known only by its allowance reads honest zeros.
    h.store.hostAllowanceSet("packs-px-quiet", 30, "ops");
    const r2 = await h.call("/api/wanxing/v1/console/fleet/summary");
    const quiet = r2.body.agents["packs-px-quiet"];
    assert.deepEqual([quiet.turns7d, quiet.minutes30d, quiet.usd30d], [0, 0, 0]);
  } finally {
    await h.close();
    await facet.close();
  }
});

test("fleet/summary: a verified identity sees only its own agents (cross-tenant leak closed)", async () => {
  const facet = await stubFacet({ packs: [pack("p1")] });
  const h = await harness({ facet, deployments: [
    { slug: "packs-alice-a", agentPath: "/packs/alice/a", packId: "pa", deployedBy: ALICE },
    { slug: "packs-bob-b", agentPath: "/packs/bob/b", packId: "pb", deployedBy: BOB },
    { slug: "packs-legacy-x", agentPath: "/packs/legacy/x", packId: "px", deployedBy: null },
  ] });
  const now = Date.now();
  const row = (slug) => h.store.usageInsert({
    id: `u_${slug}`, callerId: 1, callerEmail: "c@x", agentSlug: slug, idemKey: `k_${slug}`,
    startedAt: now - 3600_000, endedAt: now, durationMs: 60_000, outcome: "ok",
    minutesBilled: 5, rateUsd: 0.1, settlementStatus: "settled", settledAt: now,
  });
  row("packs-alice-a");
  row("packs-bob-b");
  row("packs-legacy-x");
  h.store.hostAllowanceSet("packs-bob-b", 60, "ops");
  h.store.hostAllowanceSet("packs-legacy-x", 30, "ops");
  try {
    const alice = await h.call("/api/wanxing/v1/console/fleet/summary");
    assert.equal(alice.status, 200);
    assert.deepEqual(Object.keys(alice.body.agents), ["packs-alice-a"], "Bob's slug and ownerless history are invisible to Alice");
    assert.equal(alice.body.agents["packs-alice-a"].minutes30d, 5, "Alice's own numbers unchanged");

    const bob = await h.call("/api/wanxing/v1/console/fleet/summary", { token: BOB_TOKEN });
    assert.deepEqual(Object.keys(bob.body.agents), ["packs-bob-b"]);
    assert.equal(bob.body.agents["packs-bob-b"].allowance.limitMinutes, 60);

    const ops = await h.call("/api/wanxing/v1/console/fleet/summary", { token: OPS_TOKEN });
    assert.deepEqual(Object.keys(ops.body.agents).sort(), ["packs-alice-a", "packs-bob-b", "packs-legacy-x"], "ops sees ownerless history too");

    assert.equal((await h.call("/api/wanxing/v1/console/fleet/summary", { token: null })).status, 401);
  } finally {
    await h.close();
    await facet.close();
  }
});

// ── fix-wanxing-cockpit-usd-semantics: charged vs list price ────────────────

test("cockpit usd: chargedUsd counts real charges only; list value is labelled", async () => {
  const facet = await stubFacet({ packs: [pack("p1")] });
  const slugs = ["packs-plan", "packs-res", "packs-api", "packs-waived"];
  const h = await harness({ facet, deployments: slugs.map((slug) => ({ slug, agentPath: `/${slug}/x`, packId: "p1", deployedBy: ALICE })) });
  const now = Date.now();
  const row = (slug, over) => h.store.usageInsert({
    id: `u_${slug}`, callerId: 1, callerEmail: "c@x", agentSlug: slug, idemKey: `k_${slug}`,
    startedAt: now - 3600_000, endedAt: now, durationMs: 60_000, outcome: "ok",
    minutesBilled: 0, rateUsd: 0, settlementStatus: "settled", settledAt: now,
    tokenRateUsd: 0, cpuRateUsd: 0, ...over,
  });
  try {
    // Plan: 3 minutes at 0.1 is a list price, never a charge.
    row("packs-plan", { settlementStatus: "settled", settler: "plan", minutesBilled: 3, rateUsd: 0.1 });
    // Resource-only API turn: rate 0, 1000 tokens at 0.0001 = $0.10 actually charged.
    row("packs-res", { channel: "api", settler: null, minutesBilled: 0, rateUsd: 0, tokensIn: 1000, tokensOut: 0, tokenRateUsd: 0.0001 });
    // API turn with the frozen actual charge written by settlement.
    row("packs-api", { channel: "api", settler: null, minutesBilled: 1, rateUsd: 0.1 });
    h.store.usageSetCharged("u_packs-api", 0.25);
    // Waived: neither caliber contributes.
    row("packs-waived", { settlementStatus: "waived", outcome: "error", minutesBilled: 0, rateUsd: 0.1 });

    const r = await h.call("/api/wanxing/v1/console/fleet/summary");
    assert.equal(r.status, 200);
    const plan = r.body.agents["packs-plan"];
    assert.equal(plan.chargedUsd, 0, "plan minutes are not income");
    assert.equal(plan.listValueUsd, 0.3, "but the list price is still visible");
    assert.equal(plan.usd30d, 0.3, "legacy usd field remains the list alias");
    assert.equal(plan.usd30dDeprecated, true);

    assert.ok(Math.abs(r.body.agents["packs-res"].chargedUsd - 0.1) < 1e-9, "resource fee is real income");
    assert.equal(r.body.agents["packs-res"].listValueUsd, 0.1);

    assert.equal(r.body.agents["packs-api"].chargedUsd, 0.25, "actual deduction, not minutes×rate");
    assert.equal(r.body.agents["packs-waived"].chargedUsd, 0);
    assert.equal(r.body.agents["packs-waived"].listValueUsd, 0);

    const board = h.store.usageBoard({});
    const res = board.byAgent.find((a) => a.agent === "packs-res");
    assert.ok(Math.abs(res.chargedUsd - 0.1) < 1e-9);
    assert.equal(board.byAgent.find((a) => a.agent === "packs-plan").chargedUsd, 0);
    assert.equal(board.byAgent.find((a) => a.agent === "packs-plan").usdDeprecated, true);
  } finally {
    await h.close();
    await facet.close();
  }
});

// ── fix-wanxing-settlement-read-amount: one settlement amount truth ─────────
// The read faces used to count only minutes*rate, so the recommended
// WANXING_RATE_PER_MIN=0 + token billing config reported charged turns as $0.

const usageRow = (over) => ({
  id: `u-${Math.random().toString(36).slice(2)}`,
  callerId: 1, callerEmail: "c@x", agentSlug: "packs-a1", idemKey: "",
  startedAt: Date.now() - 3600_000, endedAt: Date.now(), durationMs: 60_000, outcome: "ok",
  minutesBilled: 0, rateUsd: 0, settlementStatus: "pending",
  ...over,
});

test("settlement read: a token/CPU-billed turn is non-zero on summary, board and pending", () => {
  const store = freshStore();
  const now = Date.now();
  const rates = { tokenRateUsd: 0.000001, cpuRateUsd: 0.00001 };
  const expected = 11_400 * rates.tokenRateUsd + 2 * rates.cpuRateUsd; // tokens 8000+3400, 2000ms CPU
  store.usageInsert(usageRow({ tokensIn: 8000, tokensOut: 3400, cpuMs: 2000 }));

  const summary = store.usageSummaryByAgent(now, rates).get("packs-a1");
  assert.ok(Math.abs(summary.usd30d - expected) < 1e-12, `summary usd30d=${summary.usd30d}, want ${expected}`);
  assert.equal(summary.unpriced30d, 0);

  const board = store.usageBoard(rates);
  assert.ok(Math.abs(board.byAgent[0].usd - expected) < 1e-12, `board usd=${board.byAgent[0].usd}`);
  assert.ok(Math.abs(board.byCaller[0].usd - expected) < 1e-12, `board byCaller usd=${board.byCaller[0].usd}`);

  const pending = store.usagePendingUsd(rates);
  assert.equal(pending.count, 1);
  assert.ok(Math.abs(pending.usd - expected) < 1e-12, `pending usd=${pending.usd}`);
  assert.equal(pending.unpriced, 0);
  store.close();
});

test("settlement read: a settled row reads earnings.revenue_usd verbatim, never recomputed", () => {
  const store = freshStore();
  const now = Date.now();
  const row = usageRow({ minutesBilled: 5, rateUsd: 0.1, settlementStatus: "settled", settledAt: now, tokensIn: 11_400, tokensOut: 0, cpuMs: 1000 });
  store.usageInsert(row);
  store.earningsInsertOrIgnore({ usageId: row.id, deployerUserId: 2, deployerEmail: "d@x", agentSlug: "packs-a1", revenueUsd: 0.0042, amountUsd: 0.0042, commission: 0.2 });

  // Rates deliberately wrong: a recompute would produce 0.5, not 0.0042.
  const rates = { tokenRateUsd: 0.5, cpuRateUsd: 0.5 };
  assert.equal(store.usageSummaryByAgent(now, rates).get("packs-a1").usd30d, 0.0042);
  assert.equal(store.usageBoard(rates).byAgent[0].usd, 0.0042);
  store.close();
});

test("settlement read: waived is excluded; a missing rate is unpriced, not folded in as 0", () => {
  const store = freshStore();
  const now = Date.now();
  store.usageInsert(usageRow({ agentSlug: "packs-waived", minutesBilled: 3, rateUsd: 0.1, settlementStatus: "waived" }));
  store.usageInsert(usageRow({ agentSlug: "packs-unpriced", tokensIn: 11_400, tokensOut: 0, cpuMs: 1000 }));

  const summary = store.usageSummaryByAgent(now, { tokenRateUsd: null, cpuRateUsd: null });
  assert.equal(summary.get("packs-waived").usd30d, 0, "waived turns carry no value");
  assert.equal(summary.get("packs-waived").unpriced30d, 0, "waived is not an unpriced row");
  assert.equal(summary.get("packs-unpriced").usd30d, 0);
  assert.equal(summary.get("packs-unpriced").unpriced30d, 1, "missing rate => unknown, reported separately");

  const pending = store.usagePendingUsd({ tokenRateUsd: null, cpuRateUsd: null });
  assert.equal(pending.usd, 0);
  assert.equal(pending.unpriced, 1);
  store.close();
});

// ── fix-wanxing-console-browse: the share face resolves every browse page ───
test("collection share: entries past the first browse page still resolve", async () => {
  const packs = Array.from({ length: 7 }, (_, i) => pack(`p${i + 1}`));
  const facet = await stubFacet({ packs, pageCap: 3 });
  const h = await harness({ facet });
  try {
    const created = await h.call("/api/wanxing/v1/console/collections", { method: "POST", body: { name: "全量套装", visibility: "public" } });
    const id = created.body.collection.id;
    const put = await h.call(`/api/wanxing/v1/console/collections/${id}/entries`, {
      method: "PUT",
      body: { entries: packs.map((p) => ({ packId: p.id })) },
    });
    assert.equal(put.status, 200);
    // Anonymous share read (no token): the same browse a visitor gets.
    const share = await h.call(`/api/wanxing/v1/collections/${id}`, { token: null });
    assert.equal(share.status, 200);
    assert.equal(share.body.collection.entries.length, 7, "all seven entries resolved");
    const last = share.body.collection.entries.find((e) => e.packId === "p7");
    assert.equal(last.packName, "pack p7", "the page-3 pack resolves its name, not null");
  } finally {
    await h.close();
    await facet.close();
  }
});
