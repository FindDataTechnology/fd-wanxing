#!/usr/bin/env node
// ── Deploy credential preflight: denial-path evidence (no production writes) ──
//
//   SUB2API_ADMIN_KEY=... node scripts/evidence-deploy-preflight-deny.mjs
//
// What this proves, without touching production:
//   1. A REAL pack descriptor (captured verbatim from fd-prod facet
//      pack_versions, see scripts/fixtures/*.manifest.json) whose agent asks
//      for acp-claude-code is refused when the credential lane's REAL metadata
//      says allow_messages_dispatch=false — 400 + PREFLIGHT_LANE_MISMATCH.
//   2. The fake facade below is the only deploy target. It records every
//      deployment attempt it sees, so `deploy_records: 0` is a direct
//      observation, not an inference: no facet forward, no record, no mint.
//   3. Turning WANXING_DEPLOY_PREFLIGHT=0 forwards the same descriptor to the
//      same fake facade (one record appears) — the gate, not the descriptor,
//      is what refused.
//
// The facet is fake on purpose: a real deploy would write a production record
// and mint a key, which this lane is not allowed to do. The lane metadata IS
// real (read from token.finddatatech.cloud admin API). The test key is read
// from /tmp/harness_rig_key.txt and never printed, logged, or stored — only
// its prefix and sha256 are reported.
import express from "express";
import http from "node:http";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { createSelfServiceFace } = await import(`${ROOT}/services/wanxing-facade/selfservice.js`);
const { createWanxingStore } = await import(`${ROOT}/services/wanxing-facade/store.js`);
const { createSub2apiClient } = await import(`${ROOT}/services/wanxing-facade/lib/sub2api-admin.js`);

const BASE = process.env.SUB2API_BASE_URL || "https://token.finddatatech.cloud";
const ADMIN_KEY = String(process.env.SUB2API_ADMIN_KEY || "").trim();
const KEY_FILE = process.env.HARNESS_RIG_KEY_FILE || "/tmp/harness_rig_key.txt";
const DESCRIPTOR_FILE = path.join(ROOT, "scripts/fixtures/pack-g_zslHvsh-9LgomV6rP6PQ.v1.manifest.json");
const EMAIL = "creator@finddata.tech";
const TOKEN = "local-evidence-token";

if (!ADMIN_KEY) {
  console.error("SUB2API_ADMIN_KEY is required (read it from the cluster secret; never write it to disk)");
  process.exit(2);
}

const TEST_KEY = readFileSync(KEY_FILE, "utf8").trim();
const manifest = JSON.parse(readFileSync(DESCRIPTOR_FILE, "utf8"));
const agentId = manifest.agents[0].id;
const harness = manifest.agents[0].serving.harness;
const declared = manifest.agents[0].serving.harnesses;

// ── fake facade: the would-be deployment record lives here, in memory ───────
function fakeFacade() {
  const records = [];
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.get("/api/packs/:id", (req, res) => res.json({
    id: req.params.id,
    authorEmail: EMAIL,
    version: 1,
    visibility: "private",
    manifest,
  }));
  app.post("/api/packs/:id/versions/:v/deploy", (req, res) => {
    const record = { at: Date.now(), agent_id: agentId, harness: harness, keys: Object.keys(req.body || {}) };
    records.push(record);
    res.json({ deployed: [{ agentId, agentPath: `/packs/${req.params.id}/${agentId}` }], version: Number(req.params.v), mintedKeyIds: [] });
  });
  const server = http.createServer(app);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    base: `http://127.0.0.1:${server.address().port}`,
    records,
    close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); }),
  })));
}

async function runCase({ name, preflight, laneGroup }) {
  const facade = await fakeFacade();
  const dbFile = path.join("/tmp", `preflight-deny-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
  const store = createWanxingStore({ file: dbFile });
  const events = [];
  const sub2api = createSub2apiClient({ baseUrl: BASE, adminKey: ADMIN_KEY });
  const env = {
    FACET_BASE_URL: facade.base,
    FACET_INTERNAL_TOKEN: "facet-internal",
    SUB2API_BASE_URL: BASE,
    // The lane under test: the real group id whose metadata the gateway serves.
    SUB2API_MINT_GROUP_ID_ACP: String(laneGroup),
    WANXING_DEPLOY_PREFLIGHT: preflight,
    WANXING_PREFLIGHT_PROBE_KEY: TEST_KEY,
    WANXING_PREFLIGHT_DEFAULT_MODEL: "claude-sonnet-4-5",
    WANXING_DEPLOY_PREFLIGHT_TIMEOUT_MS: "10000",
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
    agentState: async () => ({ exists: true, visibility: "private", paused: false }),
    listDeployments: async () => [],
    report: (ev) => events.push(ev),
    log: () => {},
  });
  const app = express();
  face.register(app);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));

  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/wanxing/v1/console/my/packs/g_zslHvsh-9LgomV6rP6PQ/deploy`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({}), // no harness override: the real descriptor decides
  });
  const doc = await res.json().catch(() => null);

  await new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); });
  await facade.close();
  const minted = store.mintedKeyIds(88);
  store.close();

  return {
    case: name,
    preflight_switch: preflight,
    lane_group: laneGroup,
    status: res.status,
    code: doc?.code ?? null,
    preflight_full: doc?.preflight ?? null,
    preflight: doc?.preflight
      ? {
        verdict: doc.preflight.verdict,
        harness: doc.preflight.harness,
        protocol: doc.preflight.protocol,
        lane: doc.preflight.lane,
        checks: doc.preflight.checks,
        latency_ms: doc.preflight.latency_ms,
      }
      : null,
    facet_forwarded: facade.records.length,
    deploy_records: facade.records.length,
    minted_keys: minted,
    events: events.map((e) => ({ kind: e.kind, verdict: e.payload?.verdict ?? null })),
    body_leaks_key: /sk-[A-Za-z0-9]/.test(JSON.stringify(doc)),
  };
}

const cases = [];
cases.push(await runCase({ name: "real-descriptor/deny-lane", preflight: "1", laneGroup: 1 }));
cases.push(await runCase({ name: "real-descriptor/switch-off", preflight: "0", laneGroup: 1 }));
// Second lane shape: same descriptor, same gate, a lane whose metadata allows
// dispatch. If the refusal were hardcoded to group 1, this would still refuse.
cases.push(await runCase({ name: "real-descriptor/allow-lane", preflight: "1", laneGroup: 2 }));

const hash = createHash("sha256").update(TEST_KEY).digest("hex");
console.log(JSON.stringify({
  base: BASE,
  descriptor: {
    file: path.relative(ROOT, DESCRIPTOR_FILE),
    pack_id: "g_zslHvsh-9LgomV6rP6PQ",
    version: 1,
    source: "fd-prod facet packs.db pack_versions (read-only, verbatim)",
    agent_id: agentId,
    harness,
    declared,
  },
  admin_key_present: Boolean(ADMIN_KEY),
  test_key: { prefix: TEST_KEY.slice(0, 8), sha256_12: hash.slice(0, 12) },
  cases,
}, null, 2));