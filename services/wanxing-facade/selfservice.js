// ── Deployer self-service (add-deployer-self-service, M3 slice ①) ───────────
//
// The 场景B story "部署 → 得到可分享的对话页 URL" as a console flow: the
// facade speaks to the facet packs surface AS the verified console identity
// (the same forwarded-identity semantics 壹座's gateway proxy uses), lists
// the deployer's own published packs, deploys on their instruction, and
// assembles the share card (chat URL + chatability + allowance guidance).
// The facet contract is consumed, never modified; the channel degrades
// visibly when unconfigured — never a silent empty list.

import { createHmac } from "node:crypto";
import express from "express";
import { slugFor } from "./identity.js";
import { resolve, resolveBase } from "./env.js";
import { collectPackPages } from "./a2a.js";
import { createDeployPreflight, nonDefaultHarnessSelection, preflightEnabled } from "./deploy-preflight.js";

export function createSelfServiceFace({
  store,
  sub2api = null,
  logtoAuth,
  requireToken,
  env = process.env,
  fetchImpl = fetch,
  // Fleet reporter seam (deploy-credential-preflight): optional event sink,
  // same shape as the chat face's. Preflight events carry NO key material.
  report = () => {},
  // Deployments snapshot (add-catalog-facets): async () → [{ slug, agentPath,
  // packId }] — the in-service signal for the directory source and the
  // greenfield gate.
  listDeployments = null,
  // Deployment truth for the share card (fix-share-card-deployment-state):
  // resolve(slug) → the bookkeeping row (deployer identity); agentState(slug)
  // → { exists, visibility, paused } from the registry entry cache — the same
  // definition the chat lane admits on.
  resolveDeployment = null,
  agentState = null,
  // Chatability inputs (chat face's own derivation, re-composed here from the
  // same store/env facts — one definition each side, same inputs).
  subsidyOpen = () => false,
  webBase = "",
  // Settlement-amount inputs (fix-wanxing-settlement-read-amount): passed from
  // the routes' core config so this face prices pending turns with the same
  // token/CPU rates trySettle bills. Omitted ⇒ 0 (minutes-only, legacy).
  usdRates = {},
  log = () => {},
}) {
  const facetBase = () => resolveBase("facade", "facet", env).value ?? "";
  const facetToken = () => resolve("facade", "facet", env).token ?? "";
  const channelReady = () => Boolean(facetBase() && facetToken());
  const shareBase = () => webBase || String(env.WANXING_WEB_BASE_URL || "https://wanxing.finddatatech.cloud").replace(/\/+$/, "");
  const preflight = createDeployPreflight({ sub2api, env, fetchImpl, log });

  // The forwarded-identity call: facet trusts the internal credential and
  // treats the forwarded user as the caller (facet/identity.js semantics).
  const facetCall = async (identity, path, init = {}) => {
    const headers = {
      "x-facet-user": Buffer.from(JSON.stringify({ email: identity.email, groups: identity.groups ?? [] })).toString("base64url"),
      "x-facet-token": facetToken(),
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    };
    return fetchImpl(`${facetBase()}${path}`, { ...init, headers });
  };

  const gate = async (req, res) => {
    if (requireToken(req)) return { ops: true };
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const ident = logtoAuth ? await logtoAuth.verifyIdToken(token).catch(() => null) : null;
    if (ident) {
      req.consoleIdentity = ident;
      return { ops: false, email: String(ident.email || "").toLowerCase(), identity: ident };
    }
    res.status(401).json({ error: "console credential or verified identity required" });
    return null;
  };


  // Serving-agent summary shared by my/packs and the directory source
  // (add-catalog-facets): one definition of deployability + the wizard's
  // model hint. modelWhitelist rides only when declared — an empty array
  // would read as "no model allowed".
  const deployableAgentsOf = (detail) =>
    (detail?.manifest?.agents ?? [])
      .filter((a) => a?.serving)
      .map((a) => ({
        id: a.id,
        name: a.name,
        ...(a.serving.modelWhitelist ? { modelWhitelist: a.serving.modelWhitelist } : {}),
        // Harness selection (add-harness-selection): the declared set is the
        // only thing a deployer may pick from; null means "platform default
        // only" and the wizard shows no choice.
        ...(Array.isArray(a.serving.harnesses) && a.serving.harnesses.length ? { harnesses: a.serving.harnesses } : {}),
        ...(typeof a.serving.harness === "string" && a.serving.harness ? { servingHarness: a.serving.harness } : {}),
      }));

  // The pack's cluster declaration (add-cluster-catalog-grouping), read off
  // the same detail: informational for the wizard (pre-check defaults, label
  // optionals) — deployability stays `agents[].serving` above, so a declared
  // member without a serving contract is still not deployable.
  const clusterOf = (detail) => {
    const c = detail?.manifest?.cluster;
    if (!c || typeof c !== "object" || !Array.isArray(c.defaultAgents) || c.defaultAgents.length === 0) return null;
    return {
      name: String(c.name || detail?.manifest?.name || ""),
      description: String(c.description ?? ""),
      defaultAgents: c.defaultAgents.map(String),
      optionalAgents: Array.isArray(c.optionalAgents) ? c.optionalAgents.map(String) : [],
    };
  };

  // Directory detail cache (add-catalog-facets): pack id → deployable agents
  // (+ the cluster declaration), 60s TTL — the per-pack detail fetch is the
  // same call my/packs makes per request; the directory source makes it once
  // per window instead.
  const dirCache = new Map(); // packId → { at, agents, cluster, detailUnavailable }
  const directoryDetail = async (identity, packId) => {
    const cached = dirCache.get(packId);
    if (cached && Date.now() - cached.at < 60_000) return cached;
    const hit = await facetCall(identity, `/api/packs/${encodeURIComponent(packId)}`)
      .then(async (r) => {
        if (!r.ok) return { agents: [], cluster: null, detailUnavailable: true };
        const detail = await r.json();
        return { agents: deployableAgentsOf(detail), cluster: clusterOf(detail), detailUnavailable: false };
      })
      .catch(() => ({ agents: [], cluster: null, detailUnavailable: true })); // read failure ≠ no contract
    // A failed read is never cached: the wizard's retry must be a real retry.
    if (!hit.detailUnavailable) dirCache.set(packId, { at: Date.now(), ...hit });
    return { at: Date.now(), ...hit };
  };

  // Chatability verdict for the share card: public + unpaused + the chat
  // waterfall open (platform subsidy or the deployer's own allowance).
  const chatVerdict = (entry) => {
    if (!entry) return { chatable: false, reason: "未部署或部署信息不可达" };
    if (entry.visibility === "private") return { chatable: false, reason: "pack 为私有——公开后才可对话（在壹座重新发布可见性）" };
    if (entry.disabled === true) return { chatable: false, reason: "agent 已被禁用（registry 条目未启用）——重新启用后开放对话" };
    if (entry.paused === true) return { chatable: false, reason: "agent 已暂停——恢复后即可对话" };
    if (subsidyOpen()) return { chatable: true, reason: "平台补贴支付访客对话" };
    const cap = store.hostAllowanceGet(entry.slug);
    if (!cap) return { chatable: false, reason: "平台补贴未开且未配置部署者额度——设置 host allowance 后开放对话" };
    const remaining = Math.max(0, cap.limitMinutes - store.hostAllowanceUsed(entry.slug));
    if (remaining <= 0) return { chatable: false, reason: "部署者额度已用尽——补充后开放对话" };
    return { chatable: true, reason: `部署者额度支付访客对话（余 ${remaining} 分钟）` };
  };

  // Auto-mint attribution: the facet reports the sub2api key ids it minted
  // (deploy response `mintedKeyIds`) — server truth, so a user-created key
  // with the same `wanxing:<pack>:<agent>` name can never be mistaken for a
  // mint. No ids (paste flow / degraded minting / old facet) ⇒ record
  // nothing; that key stays in the force-required bucket (fail closed).
  const recordMintedKeys = async (email, mintedKeyIds) => {
    if (!sub2api || sub2api.degraded() || typeof sub2api.findUserByEmail !== "function" || typeof sub2api.listUserApiKeys !== "function") return;
    const ids = (Array.isArray(mintedKeyIds) ? mintedKeyIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (ids.length === 0) return;
    try {
      const acct = await sub2api.findUserByEmail(email);
      if (!acct) return;
      // The facet's id claim alone is not ownership: only ids present in the
      // account's own key list enter the ledger; the rest are dropped (never
      // block the deploy). An unreadable list records nothing (fail closed).
      const owned = new Set((await sub2api.listUserApiKeys(Number(acct.userId))).map((k) => Number(k?.id)));
      for (const keyId of ids) {
        if (owned.has(keyId)) store.mintedKeyRecord({ keyId, userId: Number(acct.userId) });
        else log(`selfservice: dropped minted key id ${keyId} not owned by ${email}`);
      }
    } catch { /* fail closed: no record, the key reads as user-owned */ }
  };

  // The deploy core (add-deploy-collections extraction): everything between
  // the request gate and the response — validation, ownership/greenfield,
  // payload assembly, forward, slug mapping. Returns {status, body}; the
  // single-pack route and the bundle deploy both ride it.
  const deployPackCore = async (who, packId, body, opts = {}) => {
    // Billing key is OPTIONAL (auto-billing-key): absent means the packs
    // surface mints one under the deployer's own 词元 account. A provided key
    // must still look like sk- (BYOK override).
    const billingKey = String(body?.billingKey || "").trim();
    if (billingKey && !/^sk-/.test(billingKey)) {
      return { status: 400, body: { error: "billingKey must be a sub2api key (sk-…) when provided — leave it empty to auto-mint" } };
    }
    const notifyChannel = typeof body?.notifyChannel === "string" && body.notifyChannel.trim() ? body.notifyChannel.trim() : null;

    // Wizard payload (add-deploy-wizard / M4①): `agents` names the serving
    // agents to deploy (subset selection — facet validates membership);
    // models/budgets/rhythms are per-agent deploy-time initial config.
    // Facet is the single validation authority: these ride the forward
    // verbatim, its structured refusals pass through. The facade's own gate
    // is only the cheap shape guard — a non-object or array would otherwise
    // sail through JSON.stringify into a confusing facet 400.
    for (const key of ["models", "budgets", "rhythms"]) {
      const v = body?.[key];
      if (v !== undefined && (v === null || typeof v !== "object" || Array.isArray(v))) {
        return { status: 400, body: { error: `${key} must be an object of { agentId: value }` } };
      }
    }
    // Harness selection (add-harness-selection): { agentId: harnessName } rides
    // verbatim; facet is the declared-set authority. Cheap shape guard only.
    const harnesses = body?.harnesses;
    if (harnesses !== undefined) {
      if (!harnesses || typeof harnesses !== "object" || Array.isArray(harnesses)) {
        return { status: 400, body: { error: "harnesses must map agentId to a harness name" } };
      }
      for (const [agentId, name] of Object.entries(harnesses)) {
        if (typeof name !== "string" || !name.trim() || name.length > 64) {
          return { status: 400, body: { error: `harnesses.${agentId}: harness must be a non-empty name` } };
        }
      }
    }
    const agentsBody = body?.agents;
    if (agentsBody !== undefined && (!Array.isArray(agentsBody) || agentsBody.length === 0 || agentsBody.some((a) => typeof a !== "string" || !a))) {
      return { status: 400, body: { error: "agents must be a non-empty array of serving agent ids" } };
    }

    // Ownership: the facet detail is the truth (browse rows can lag).
    let detail;
    try {
      const r = await facetCall(who.identity, `/api/packs/${encodeURIComponent(packId)}`);
      if (r.status === 404) return { status: 404, body: { error: "pack not found" } };
      if (!r.ok) throw Object.assign(new Error(`facet detail ${r.status}`), { status: 502 });
      detail = await r.json();
    } catch (e) {
      return { status: Number.isInteger(e?.status) ? e.status : 502, body: { error: `packs surface unreachable: ${e?.message || e}` } };
    }
    let foreignGreenfield = false;
    if (String(detail?.authorEmail || "").toLowerCase() !== who.email) {
      // Foreign packs (add-catalog-facets, M4②): private/unlisted keep the
      // not-found answer — foreign means public listed here. A public
      // foreign pack deploys GREENFIELD-only: already-in-service refuses,
      // so this face can never take over someone's live deployment
      // (upgrades belong to the author's my/packs path by construction).
      if (detail.visibility === "private" || detail.unlisted === true) {
        return { status: 404, body: { error: "pack not found" } };
      }
      if (!listDeployments) {
        return { status: 503, body: { error: "deployment snapshot not wired — foreign deploys cannot be gated greenfield" } };
      }
      let inService = false;
      try {
        inService = (await listDeployments()).some((d) => d.packId === packId);
      } catch (e) {
        return { status: 503, body: { error: `deployment snapshot unavailable — greenfield cannot be verified: ${e?.message || e}` } };
      }
      if (inService) {
        return { status: 400, body: { error: "该 pack 已在役——升级/重部署走作者侧（「我的 pack」路径），本面不接管他人在役部署", code: "IN_SERVICE" } };
      }
      foreignGreenfield = true;
    }
    const serving = (detail?.manifest?.agents ?? []).filter((a) => a?.serving);
    if (serving.length === 0) {
      return { status: 400, body: { error: "no serving-contract agent in this pack — 只有带 serving 契约的 agent 可部署为服务" } };
    }
    const version = Number.isInteger(body?.version) && body.version > 0 ? body.version : (detail.version ?? null);
    if (!version) return { status: 400, body: { error: "version could not be resolved" } };

    // Deploy target (add-desktop-fleet-runner ③): a desktop- runnerId names
    // one of the deployer's OWN paired seats — verified against the device
    // registry here (the packs surface cannot know it) and authorized by a
    // short-lived HMAC seat grant the packs surface re-verifies against the
    // shared secret. Any other runnerId passes through untouched for the
    // fleet-table check.
    let seatGrant = null;
    const runnerIdBody = typeof body?.runnerId === "string" && body.runnerId.trim() ? body.runnerId.trim() : null;
    if (runnerIdBody && /^desktop-/i.test(runnerIdBody)) {
      const seatSecret = String(env.WANXING_SEAT_DEPLOY_SECRET || "");
      const owned = store.deviceListByEmail(who.email).some((d) => d.runner_id === runnerIdBody);
      if (!owned) {
        return { status: 403, body: { error: `runnerId '${runnerIdBody}' 不是你配对的桌面机位——先在设备面配对` } };
      }
      if (!seatSecret) {
        return { status: 503, body: { error: "seat deploy secret not configured (WANXING_SEAT_DEPLOY_SECRET)" } };
      }
      const exp = String(Date.now() + 5 * 60_000);
      seatGrant = `${exp}.${createHmac("sha256", seatSecret).update(`${runnerIdBody}|${who.email}|${exp}`).digest("hex")}`;
    }

    // One key backs every DEPLOYED agent (the deployer's own account). The
    // mapping follows the selection — an absent `agents` maps over every
    // serving agent exactly as before (self-service v1 contract).
    const selected = Array.isArray(agentsBody) ? agentsBody.map(String) : serving.map((a) => a.id);
    // Fix-bundle-deploy-multi-agent-key: the facet rejects one key serving two
    // agents (gateway/packs.js duplicate check). Refuse here with an actionable
    // hint instead of a bare facet 400 — auto (empty key) mints one per agent.
    if (billingKey && selected.length > 1) {
      return {
        status: 400,
        body: {
          error: `该条目会部署 ${selected.length} 个 agent，但一个计费键只能绑一个 agent——留空走自动配置（每个 agent 自动铸一把键），或按 agent 拆条目分批部署`,
        },
      };
    }
    const fwdBody = {
      ...(runnerIdBody ? { runnerId: runnerIdBody } : {}),
      ...(seatGrant ? { seatGrant } : {}),
      ...(agentsBody !== undefined ? { agents: selected } : {}),
      ...(billingKey ? { billingKeys: Object.fromEntries(selected.map((id) => [id, billingKey])) } : {}),
      ...(notifyChannel ? { notifyChannel: Object.fromEntries(selected.map((id) => [id, notifyChannel])) } : {}),
      ...(body?.models !== undefined ? { models: body.models } : {}),
      ...(body?.budgets !== undefined ? { budgets: body.budgets } : {}),
      ...(body?.rhythms !== undefined ? { rhythms: body.rhythms } : {}),
      ...(harnesses !== undefined ? { harnesses } : {}),
    };
    // Auto path only: an absent billingKey is what makes the facet mint.
    const autoMint = !billingKey;

    // ── Deploy credential preflight (deploy-credential-preflight D2) ────────
    // Only non-default harnesses are gated. Runs BEFORE the facet forward, so
    // a refusal creates no deployment record, mints no key, and provisions
    // nothing. WANXING_DEPLOY_PREFLIGHT=0 reproduces the old behavior verbatim.
    const preflightRuns = [];
    if (preflightEnabled(env)) {
      const requested = nonDefaultHarnessSelection({
        serving,
        selected,
        harnesses,
        models: body?.models,
        opsProbe: Boolean(opts.opsProbe),
      });
      for (const item of requested) {
        preflightRuns.push(await preflight.run({ ...item, billingKey }));
      }
      const refused = preflightRuns.find((r) => r.verdict !== "pass");
      if (refused) {
        log(`selfservice: ${who.email} deploy ${packId} refused by credential preflight (${refused.code})`);
        return {
          status: 400,
          body: {
            error: `部署预检未通过：${refused.detail}`,
            code: refused.code,
            preflight: refused,
          },
        };
      }
    }

    try {
      // A greenfield foreign deploy bridges the console's operator-granted
      // deployer credential into the facet's creator gate: the allowlisted
      // identity vouches, the facet's own author-or-creator rule still
      // applies (and its structured refusal passes through verbatim below).
      const fwdIdentity = foreignGreenfield
        ? { ...who.identity, groups: [...new Set([...(who.identity.groups ?? []), "creators"])] }
        : who.identity;
      const r = await facetCall(fwdIdentity, `/api/packs/${encodeURIComponent(packId)}/versions/${version}/deploy`, {
        method: "POST",
        body: JSON.stringify(fwdBody),
        // Ops probe (add-harness-selection): trusted only because this request
        // already carries the facet-internal credential; a browser cannot set it.
        ...(opts.opsProbe ? { headers: { "x-wanxing-ops": "1" } } : {}),
      });
      const doc = await r.json().catch(() => ({}));
      if (!r.ok) {
        // Facet's structured refusal passes through verbatim (balance gate,
        // model lane validation, …) — the deployer sees the real reason.
        return { status: r.status, body: doc ?? { error: `facet deploy ${r.status}` } };
      }
      log(`selfservice: ${who.email} deployed ${packId} v${version} (${selected.join(",")})`);
      await recordMintedKeys(who.email, autoMint ? doc?.mintedKeyIds : null);
      // Preflight evidence: one event per gated agent, payload only — never a
      // key, token, or request body. An event flush failure must not fail the
      // deploy (the reporter is already spool-backed and non-blocking).
      for (const p of preflightRuns) {
        try {
          report({
            id: `deploy-preflight:${packId}:${version}:${p.agent_id}:${Date.now()}`,
            source: "facade",
            agent: slugFor(`/packs/${packId}/${p.agent_id}`),
            kind: "deploy_preflight",
            ts: Date.now(),
            payload: {
              pack_id: packId,
              version,
              harness: p.harness,
              model: p.model,
              lane: p.lane,
              verdict: p.verdict,
              checks: p.checks,
              latency_ms: p.latency_ms,
              timeout_ms: p.timeout_ms,
            },
          });
        } catch { /* observability never blocks a deploy */ }
      }
      return {
        status: 200,
        body: {
          deployed: (doc?.deployed ?? []).map((d) => ({
            agentId: d.agentId,
            agentPath: d.agentPath,
            slug: slugFor(d.agentPath),
          })),
          version,
          effectiveWithinSecs: doc?.effectiveWithinSecs ?? null,
          ...(preflightRuns.length
            ? { preflight: preflightRuns.length === 1 ? preflightRuns[0] : { verdict: "pass", agents: preflightRuns } }
            : {}),
        },
      };
    } catch (e) {
      return { status: 502, body: { error: `deploy forward failed: ${e?.message || e}` } };
    }
  };

  // ── Collections (add-deploy-collections, M4③) ──────────────────────────────
  // A collection is a REFERENCE list — {packId, agentId?, suggestedConfig?}
  // entries, pack stays the atomic supply unit — never a content copy and
  // never an execution surface. Cheap shape guards here; the facet remains
  // the validation authority when an entry actually deploys.
  const ENTRY_LIMIT = 20;
  const SUGGESTED_KEYS = new Set(["model", "budgetMinutes", "rhythm"]);
  const entriesError = (msg) => ({ status: 400, body: { error: msg } });
  const validateEntries = (list) => {
    if (!Array.isArray(list)) return "entries must be an array of { packId, agentId?, suggestedConfig? }";
    if (list.length > ENTRY_LIMIT) return `entries exceed the ${ENTRY_LIMIT}-entry bound`;
    const seen = new Set();
    for (const e of list) {
      if (!e || typeof e !== "object" || Array.isArray(e)) return "each entry must be an object";
      if (typeof e.packId !== "string" || !e.packId) return "each entry needs a packId string";
      if (e.agentId !== undefined && (typeof e.agentId !== "string" || !e.agentId)) return "entry.agentId must be a non-empty string when present";
      const key = `${e.packId}\u0000${e.agentId ?? ""}`;
      if (seen.has(key)) return `entry ${e.packId}${e.agentId ? "/" + e.agentId : ""} is listed twice — references are unique`;
      seen.add(key);
      if (e.suggestedConfig !== undefined) {
        if (!e.agentId) return `entry ${e.packId}: suggestedConfig requires agentId — name the agent it configures`;
        if (!e.suggestedConfig || typeof e.suggestedConfig !== "object" || Array.isArray(e.suggestedConfig)) {
          return `entry ${e.packId}: suggestedConfig must be an object of { model?, budgetMinutes?, rhythm? }`;
        }
        for (const k of Object.keys(e.suggestedConfig)) {
          if (!SUGGESTED_KEYS.has(k)) return `entry ${e.packId}: suggestedConfig has unknown key '${k}' (model / budgetMinutes / rhythm only)`;
        }
        const sc = e.suggestedConfig;
        if (sc.model !== undefined && (typeof sc.model !== "string" || !sc.model)) return `entry ${e.packId}: suggestedConfig.model must be a model identifier string`;
        if (sc.budgetMinutes !== undefined && (!Number.isInteger(sc.budgetMinutes) || sc.budgetMinutes < 1 || sc.budgetMinutes > 120)) {
          return `entry ${e.packId}: suggestedConfig.budgetMinutes must be a whole number of minutes (1–120)`;
        }
        if (sc.rhythm !== undefined && !Array.isArray(sc.rhythm)) return `entry ${e.packId}: suggestedConfig.rhythm must be a rhythm entries array`;
      }
    }
    return null;
  };

  // Entry resolution for detail/share views: cached browse (name, version,
  // curation), cached serving agents (agent names), snapshot (in-service).
  // Returns { entries, groupUnavailable } — a browse failure is a source
  // outage, not "every pack vanished" (fix-collection-source-unavailable):
  // the read faces answer 503 instead of rendering null names as delisted.
  const resolveEntries = async (identity, entries) => {
    // Read every browse page: pageSize is capped at 100, so a single read
    // silently dropped entries past the first 100 packs.
    let browsePacks = null;
    let groupUnavailable = false;
    try {
      browsePacks = await collectPackPages(async (page) => {
        const r = await facetCall(identity, `/api/packs?pageSize=100&page=${page}`);
        if (!r.ok) throw new Error(`facet browse ${r.status}`);
        return r.json();
      });
    } catch {
      groupUnavailable = true;
    }
    const byId = new Map((browsePacks ?? []).map((p) => [p.id, p]));
    let inServiceIds = new Set();
    try {
      if (listDeployments) inServiceIds = new Set((await listDeployments()).map((d) => d.packId));
    } catch { /* snapshot failure: no in-service answer rather than a wrong one */ }
    const out = [];
    for (const e of entries) {
      const pack = byId.get(e.packId) ?? null;
      let agentName = null;
      if (pack) {
        const { agents } = await directoryDetail(identity, e.packId).catch(() => ({ agents: [] }));
        agentName = e.agentId ? (agents.find((a) => a.id === e.agentId)?.name ?? null) : null;
      }
      out.push({
        packId: e.packId,
        ...(e.agentId ? { agentId: e.agentId } : {}),
        packName: pack?.name ?? null,
        packVersion: pack?.version ?? null,
        ...(pack?.category ? { category: pack.category } : {}),
        ...(pack?.featured ? { featured: true } : {}),
        inService: inServiceIds.has(e.packId),
        ...(e.agentId && agentName ? { agentName } : {}),
        ...(e.suggestedConfig ? { suggestedConfig: e.suggestedConfig } : {}),
      });
    }
    return { entries: out, groupUnavailable };
  };

  function register(app) {
    const needChannel = (res) => {
      if (channelReady()) return false;
      res.status(503).json({ error: "deployer self-service is not configured (FACET_BASE_URL / FACET_INTERNAL_TOKEN) — ask the operator" });
      return true;
    };

    app.get("/api/wanxing/v1/console/my/packs", async (req, res) => {
      const who = await gate(req, res);
      if (!who) return;
      if (who.ops) return res.status(403).json({ error: "the ops token carries no identity — my/packs is for a verified deployer" });
      if (needChannel(res)) return;

      let packs;
      try {
        // Every page: an author's own pack past row 100 must still be here.
        packs = await collectPackPages(async (page) => {
          const r = await facetCall(who.identity, `/api/packs?includeUnlisted=1&pageSize=100&page=${page}`);
          if (!r.ok) throw Object.assign(new Error(`facet browse ${r.status}`), { status: 502 });
          return r.json();
        });
      } catch (e) {
        return res.status(Number.isInteger(e?.status) ? e.status : 502).json({ error: `packs surface unreachable: ${e?.message || e}` });
      }
      const mine = packs.filter((p) => String(p.authorEmail || "").toLowerCase() === who.email);

      // Serving-agent summary needs each pack's manifest (agents[].serving);
      // the cluster declaration rides off the same read.
      const out = [];
      for (const p of mine) {
        let agents = [];
        let cluster = null;
        let detailUnavailable = false;
        try {
          const r = await facetCall(who.identity, `/api/packs/${encodeURIComponent(p.id)}`);
          if (r.ok) {
            const detail = await r.json();
            agents = deployableAgentsOf(detail);
            cluster = clusterOf(detail);
          } else {
            detailUnavailable = true;
          }
        } catch { detailUnavailable = true; }
        out.push({
          id: p.id, name: p.name, version: p.version, visibility: p.visibility,
          unlisted: p.unlisted === true, updatedAt: p.publishedAt ?? p.createdAt ?? null,
          deployableAgents: agents,
          deployable: agents.length > 0,
          ...(detailUnavailable ? { detailUnavailable: true } : {}),
          ...(cluster ? { cluster } : {}),
        });
      }
      res.json({ packs: out });
    });

    // The deploy wizard's directory source (add-catalog-facets, M4② 挑得准):
    // public listed packs joined with serving agents and their in-service
    // state. Same facet browse the market renders, seen through the deployer
    // console — discovery feeding deployment.
    app.get("/api/wanxing/v1/console/catalog/packs", async (req, res) => {
      const who = await gate(req, res);
      if (!who) return;
      if (who.ops) return res.status(403).json({ error: "the ops token carries no identity — the directory source is for a verified deployer" });
      if (needChannel(res)) return;
      if (!listDeployments) return res.status(503).json({ error: "deployment snapshot not wired on this deployment" });

      let packs;
      try {
        packs = await collectPackPages(async (page) => {
          const r = await facetCall(who.identity, `/api/packs?pageSize=100&page=${page}`);
          if (!r.ok) throw Object.assign(new Error(`facet browse ${r.status}`), { status: 502 });
          return r.json();
        });
      } catch (e) {
        return res.status(Number.isInteger(e?.status) ? e.status : 502).json({ error: `packs surface unreachable: ${e?.message || e}` });
      }
      // collectPackPages stops at 20 pages; say so if that bound was reached.
      if (packs.length >= 2000) log(`selfservice: directory browse reached the 20-page bound (${packs.length} listed)`);
      let rows;
      try {
        rows = await listDeployments();
      } catch (e) {
        // The in-service badge is load-bearing (it gates selection); a failed
        // snapshot would mislabel every pack as greenfield — refuse instead.
        return res.status(503).json({ error: `deployment snapshot unavailable: ${e?.message || e}` });
      }
      const inService = new Set(rows.map((d) => d.packId));

      const out = [];
      for (const p of packs) {
        const { agents, cluster, detailUnavailable } = await directoryDetail(who.identity, p.id);
        out.push({
          id: p.id,
          name: p.name,
          version: p.version,
          category: p.category ?? "",
          featured: p.featured === true,
          deployableAgents: agents,
          deployable: agents.length > 0,
          ...(detailUnavailable ? { detailUnavailable: true } : {}),
          deployed: inService.has(p.id),
          ...(cluster ? { cluster } : {}),
        });
      }
      res.json({ packs: out });
    });

    app.post("/api/wanxing/v1/console/my/packs/:id/deploy", express.json({ limit: "16kb" }), async (req, res) => {
      const who = await gate(req, res);
      if (!who) return;
      if (who.ops) return res.status(403).json({ error: "the ops token carries no identity — deploy is for a verified deployer" });
      if (needChannel(res)) return;

      const out = await deployPackCore(who, req.params.id, req.body ?? {});
      try {
        store.recordDeployAttempt(who.email, req.params.id, out.body?.version ?? null,
          out.status === 200 ? "ok" : "error", out.body?.error?.code ?? null);
      } catch { /* attempt ledger must never fail the deploy */ }
      res.status(out.status).json(out.body);
    });

    // Ops harness probe (add-harness-selection): the ONLY path allowed to pick
    // a harness outside a pack's declared set, so portability can be tested
    // before it is offered to deployers. Requires the ops credential and an
    // acting deployer identity (the deployment must still belong to someone).
    app.post("/api/wanxing/v1/console/ops/packs/:id/deploy", express.json({ limit: "16kb" }), async (req, res) => {
      const who = await gate(req, res);
      if (!who) return;
      if (!who.ops) return res.status(403).json({ error: "ops credential required for an undeclared-harness probe" });
      if (needChannel(res)) return;
      const email = String(req.body?.email || "").trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+$/.test(email)) return res.status(400).json({ error: "email (acting deployer) is required" });
      const identity = { email, groups: [] };
      const out = await deployPackCore({ ops: true, email, identity }, req.params.id, req.body ?? {}, { opsProbe: true });
      res.status(out.status).json(out.body);
    });

    // Cockpit summary (add-cockpit-views, M4④b): the fleet cards' signal
    // column, store-local by construction — one usage-ledger pass plus every
    // host allowance. No registry call: the deployments list's enrichment
    // joins client-side, so an unreachable anything never degrades this.
    app.get("/api/wanxing/v1/console/fleet/summary", async (req, res) => {
      const who = await gate(req, res);
      if (!who) return;
      // Owner scoping (fix-wanxing-fleet-summary-scope): the deployments list
      // has been owner-filtered since fix-fleet-scope-and-owner-gates; this
      // endpoint leaked every agent's usage/allowance to any verified identity.
      // The ops credential keeps the full view (it carries no actor).
      let owned = null; // null = unrestricted (ops)
      if (!who.ops) {
        if (!listDeployments) return res.json({ agents: {} }); // no owner source ⇒ leak nothing
        let rows;
        try { rows = await listDeployments(); } catch (e) {
          return res.status(503).json({ error: { code: "DEPLOYMENT_SOURCE_UNAVAILABLE", message: String(e?.message || e) } });
        }
        const email = String(who.email || "").toLowerCase();
        owned = new Set(
          rows.filter((d) => String(d.deployedBy || "").toLowerCase() === email).map((d) => d.slug),
        );
      }
      const usage = store.usageSummaryByAgent(undefined, usdRates);
      const agents = {};
      for (const [slug, sum] of usage) {
        if (owned && !owned.has(slug)) continue;
        agents[slug] = { ...sum };
      }
      for (const a of store.hostAllowanceList()) {
        if (owned && !owned.has(a.slug)) continue;
        if (!agents[a.slug]) agents[a.slug] = { turns7d: 0, minutes30d: 0, usd30d: 0 };
        const used = store.hostAllowanceUsed(a.slug);
        agents[a.slug].allowance = {
          limitMinutes: a.limitMinutes,
          remainingMinutes: Math.max(0, a.limitMinutes - used),
        };
      }
      res.json({ agents });
    });

    // The share card: everything a fresh deployer asks next — where is my
    // page, can visitors talk, who pays. Assembled from live faces, no store.
    app.get("/api/wanxing/v1/console/my/deployments/:slug/share", async (req, res) => {
      const who = await gate(req, res);
      if (!who) return;
      if (!resolveDeployment) return res.status(503).json({ error: "deployment source unavailable" });
      const slug = String(req.params.slug || "");
      // Same ownership semantics as every per-deployment management face:
      // ops may read any; an identity only the deployments it made.
      const row = await resolveDeployment(slug).catch(() => null);
      if (!row) return res.status(404).json({ error: "deployment not found" });
      if (!who.ops && String(row.deployedBy || "").toLowerCase() !== String(who.email || "").toLowerCase()) {
        return res.status(403).json({ error: "only this deployment's deployer (or the ops credential) may read it" });
      }
      // Real state, not a written-in "public/unpaused": an unreachable
      // deployment is never advertised as chattable.
      const state = agentState ? await agentState(slug).catch(() => null) : null;
      const verdict = state?.exists
        ? chatVerdict({ slug, visibility: state.visibility, paused: state.paused, disabled: state.disabled })
        : { chatable: false, reason: "未部署或部署信息不可达" };
      const cap = store.hostAllowanceGet(slug);
      res.json({
        slug,
        chatUrl: `${shareBase()}/#/chat/${encodeURIComponent(slug)}`,
        chatable: verdict.chatable,
        chatableReason: verdict.reason,
        allowance: cap ? {
          limitMinutes: cap.limitMinutes,
          remainingMinutes: Math.max(0, cap.limitMinutes - store.hostAllowanceUsed(slug)),
          updatedBy: cap.updatedBy,
        } : null,
      });
    });

    // ── Collections: console CRUD (add-deploy-collections, M4③) ─────────────
    app.get("/api/wanxing/v1/console/collections", async (req, res) => {
      const who = await gate(req, res);
      if (!who) return;
      if (who.ops) return res.status(403).json({ error: "the ops token carries no identity — collections are for a verified deployer" });
      res.json({
        collections: store.collectionsForOwner(who.email).map((c) => ({
          id: c.id, name: c.name, description: c.description, visibility: c.visibility,
          entries: c.entries.length, updatedAt: c.updatedAt,
        })),
      });
    });

    app.post("/api/wanxing/v1/console/collections", express.json({ limit: "16kb" }), async (req, res) => {
      const who = await gate(req, res);
      if (!who) return;
      if (who.ops) return res.status(403).json({ error: "the ops token carries no identity — collections are for a verified deployer" });
      const name = String(req.body?.name || "").trim();
      if (!name || name.length > 60) return res.status(400).json({ error: "name is required (≤60 chars)" });
      const description = String(req.body?.description ?? "").slice(0, 300);
      const visibility = req.body?.visibility === "public" ? "public" : "private";
      const c = store.collectionInsert({ ownerEmail: who.email, name, description, visibility });
      log(`selfservice: ${who.email} created collection ${c.id} (${visibility})`);
      res.json({ collection: c });
    });

    app.get("/api/wanxing/v1/console/collections/:id", async (req, res) => {
      const who = await gate(req, res);
      if (!who) return;
      if (who.ops) return res.status(403).json({ error: "the ops token carries no identity" });
      const c = store.collectionGet(req.params.id);
      if (!c || c.ownerEmail !== who.email) return res.status(404).json({ error: "collection not found" });
      if (needChannel(res)) return;
      const { entries, groupUnavailable } = await resolveEntries(who.identity, c.entries);
      if (groupUnavailable) return res.status(503).json({ error: "packs surface unreachable — collection entries cannot be resolved, try again shortly" });
      res.json({ collection: { ...c, entries } });
    });

    app.put("/api/wanxing/v1/console/collections/:id", express.json({ limit: "32kb" }), async (req, res) => {
      const who = await gate(req, res);
      if (!who) return;
      if (who.ops) return res.status(403).json({ error: "the ops token carries no identity" });
      const c = store.collectionGet(req.params.id);
      if (!c || c.ownerEmail !== who.email) return res.status(404).json({ error: "collection not found" });
      const { name, description, visibility } = req.body ?? {};
      if (name !== undefined && (!String(name).trim() || String(name).length > 60)) {
        return res.status(400).json({ error: "name must be 1–60 chars when provided" });
      }
      if (visibility !== undefined && visibility !== "private" && visibility !== "public") {
        return res.status(400).json({ error: "visibility must be private or public" });
      }
      const updated = store.collectionUpdate(c.id, {
        ...(name !== undefined ? { name: String(name).trim() } : {}),
        ...(description !== undefined ? { description: String(description ?? "").slice(0, 300) } : {}),
        ...(visibility !== undefined ? { visibility } : {}),
      });
      res.json({ collection: updated });
    });

    app.put("/api/wanxing/v1/console/collections/:id/entries", express.json({ limit: "64kb" }), async (req, res) => {
      const who = await gate(req, res);
      if (!who) return;
      if (who.ops) return res.status(403).json({ error: "the ops token carries no identity" });
      const c = store.collectionGet(req.params.id);
      if (!c || c.ownerEmail !== who.email) return res.status(404).json({ error: "collection not found" });
      const err = validateEntries(req.body?.entries);
      if (err) return res.status(400).json({ error: err });
      const updated = store.collectionUpdate(c.id, { entries: req.body.entries });
      log(`selfservice: ${who.email} set ${req.body.entries.length} entries on ${c.id}`);
      const { entries, groupUnavailable } = await resolveEntries(who.identity, updated.entries);
      res.json({ collection: { ...updated, entries, ...(groupUnavailable ? { groupUnavailable: true } : {}) } });
    });

    app.delete("/api/wanxing/v1/console/collections/:id", async (req, res) => {
      const who = await gate(req, res);
      if (!who) return;
      if (who.ops) return res.status(403).json({ error: "the ops token carries no identity" });
      const c = store.collectionGet(req.params.id);
      if (!c || c.ownerEmail !== who.email) return res.status(404).json({ error: "collection not found" });
      store.collectionDelete(c.id);
      res.json({ deleted: true });
    });

    // Bundle deploy (M4③b): one billing key, every entry rides the deploy
    // core sequentially — per-entry verdicts, in-service skips never block.
    app.post("/api/wanxing/v1/console/collections/:id/deploy", express.json({ limit: "4kb" }), async (req, res) => {
      const who = await gate(req, res);
      if (!who) return;
      if (who.ops) return res.status(403).json({ error: "the ops token carries no identity — bundle deploys are for a verified deployer" });
      if (needChannel(res)) return;
      const c = store.collectionGet(req.params.id);
      if (!c || (c.ownerEmail !== who.email && c.visibility !== "public")) {
        return res.status(404).json({ error: "collection not found" });
      }
      if (c.entries.length === 0) return res.status(400).json({ error: "the collection is empty — add entries first" });
      const billingKey = String(req.body?.billingKey || "").trim();
      if (billingKey && !/^sk-/.test(billingKey)) {
        return res.status(400).json({ error: "billingKey must be a sub2api key (sk-…) when provided — leave it empty to auto-mint" });
      }
      // fix-bundle-deploy-cross-entry-billing-key: each entry's own selection is
      // one agent, so the single-pack guard never sees the siblings — but this
      // loop forwards the same key to every entry. More than one entry means
      // more than one agent: refuse the shared key here, same verdict as the
      // single-pack guard (auto mints one per agent).
      if (billingKey && c.entries.length > 1) {
        return res.status(400).json({
          error: `套装含 ${c.entries.length} 个条目，会部署不止一个 agent，但一个计费键只能绑一个 agent——留空计费键走自动配置（每个 agent 自动铸一把键），或按 agent 拆成每次只部署一个`,
          code: "BILLING_KEY_CROSS_ENTRY",
        });
      }
      const notifyChannel = typeof req.body?.notifyChannel === "string" && req.body.notifyChannel.trim() ? req.body.notifyChannel.trim() : null;

      const results = [];
      const deployedSlugs = [];
      for (const e of c.entries) {
        const sc = e.suggestedConfig ?? {};
        const out = await deployPackCore(who, e.packId, {
          billingKey,
          ...(notifyChannel ? { notifyChannel } : {}),
          ...(e.agentId ? { agents: [e.agentId] } : {}),
          // suggestedConfig is agent-scoped by construction (validateEntries)
          // — an agent-less entry deploys under declaration defaults.
          ...(e.agentId && (sc.model || sc.budgetMinutes || sc.rhythm)
            ? {
                ...(sc.model ? { models: { [e.agentId]: sc.model } } : {}),
                ...(sc.budgetMinutes ? { budgets: { [e.agentId]: sc.budgetMinutes } } : {}),
                ...(sc.rhythm ? { rhythms: { [e.agentId]: sc.rhythm } } : {}),
              }
            : {}),
        });
        if (out.status === 200) {
          for (const d of out.body.deployed ?? []) deployedSlugs.push(d.slug);
          results.push({ packId: e.packId, ...(e.agentId ? { agentId: e.agentId } : {}), verdict: "deployed", slugs: (out.body.deployed ?? []).map((d) => d.slug) });
        } else if (out.status === 400 && out.body?.code === "IN_SERVICE") {
          // A bundle commonly mixes in already-deployed packs — a re-deploy
          // of a live entry is a no-op-by-policy skip, not a refusal.
          results.push({ packId: e.packId, ...(e.agentId ? { agentId: e.agentId } : {}), verdict: "skipped-in-service" });
        } else {
          results.push({
            packId: e.packId,
            ...(e.agentId ? { agentId: e.agentId } : {}),
            verdict: out.status === 400 || out.status === 402 ? "refused" : "error",
            error: typeof out.body?.error === "string" ? out.body.error : JSON.stringify(out.body?.error ?? out.body ?? {}),
          });
        }
      }
      log(`selfservice: ${who.email} bundle-deployed ${c.id} — ${deployedSlugs.length} agent(s) live`);
      res.json({ results, deployedSlugs });
    });

    // ── Public discovery face (public-collection-discovery): public only ────
    // 摘要列表，不解析条目、不带 owner。发现通道与单条分享面共用同一条
    // 「public 才存在」的语义。
    app.get("/api/wanxing/v1/collections", async (req, res) => {
      if (needChannel(res)) return;
      try {
        res.json({ collections: store.collectionListPublic() });
      } catch (e) {
        res.status(500).json({ error: `collection store read failed: ${e?.message || e}` });
      }
    });

    // ── Public share face (M4③b): public collections only, no credential ────
    app.get("/api/wanxing/v1/collections/:id", async (req, res) => {
      if (needChannel(res)) return;
      const c = store.collectionGet(req.params.id);
      if (!c || c.visibility !== "public") return res.status(404).json({ error: "collection not found" });
      // The share face resolves against the anonymous browse — the same view
      // any visitor gets; owner email never rides.
      const { entries, groupUnavailable } = await resolveEntries({ email: "", groups: [] }, c.entries);
      if (groupUnavailable) return res.status(503).json({ error: "packs surface unreachable — try again shortly" });
      res.json({ collection: { id: c.id, name: c.name, description: c.description, entries, updatedAt: c.updatedAt } });
    });

    // Deployer earnings view (add-deployer-revenue-share D5): the ADR-0022
    // ledger read back for the verified deployer. Identity email → sub2api
    // userId → earnings rows + settled/pending totals; no sub2api account
    // means the deployer has never been on the billing plane (a serving
    // deployment requires one), which is honestly empty — while a billing
    // plane outage is an explicit 502, never a silent empty list.
    app.get("/api/wanxing/v1/console/my/earnings", async (req, res) => {
      const who = await gate(req, res);
      if (!who) return;
      if (who.ops) return res.status(403).json({ error: "the ops token carries no identity — my/earnings is for a verified deployer" });

      let userId = null;
      if (sub2api && !sub2api.degraded()) {
        let acct;
        try {
          acct = await sub2api.findUserByEmail(who.email);
        } catch (e) {
          return res.status(502).json({ error: `billing plane unreachable: ${e?.message || e}` });
        }
        userId = acct?.userId ?? null;
      } else {
        return res.status(502).json({ error: "billing plane not configured on this deployment" });
      }
      if (userId == null) {
        return res.json({ rows: [], totals: { settledUsd: 0, pendingUsd: 0, turns: 0 } });
      }
      res.json({
        rows: store.earningsForDeployer(userId, 50),
        totals: store.earningsTotals(userId),
      });
    });
  }

  return { register, chatVerdict, channelReady };
}
