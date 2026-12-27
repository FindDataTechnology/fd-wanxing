// ── Console management surface (⑤ increment 1: actions before identity) ────
//
// The deployer console's management routes, token-gated for now (the same
// console credential the web face already holds; Logto identity replaces the
// gate later — the route shapes stay). Pause/resume rides the registry entry
// metadata (the runner polls it, ADR: the flag is the single source of
// truth); allowlist management mirrors the paas packs-surface semantics the
// extraction stripped (add resolves email → sub2api user at add time).

import express from "express";
import { slugFor } from "./identity.js";
import { pausedEntryFor } from "./lifecycle.js";


const ok = (res, body) => res.status(200).json(body);

export function registerConsoleRoutes(app, {
  requireToken, // (req) => boolean service-token gate
  logtoAuth = null, // createLogtoAuth() — the identity gate (⑤ increment 2)
  bookkeeping, // { rows(), resolve(slug) } — the snapshot cache
  store, // wanxing store (allowlist*)
  rates = {}, // pricing defaults for pending rows without frozen rates (core.config)
  sub2api, // client or null
  registryFetch, // (path, init) → Response against the registry
  // Enumeration reads (root-cause-catalog-fanout): the registry entry snapshot
  // keyed by agentPath — ONE list read instead of one single read per deploy.
  // Late-bound (wired after the a2a face exists). Absent = fall back to the
  // per-agent read, never a failure.
  snapshotEntries = null,
  enumerationEntry = (row) => row,
  invalidateEntrySnapshot = null, // () → void, after this process writes a pause/resume
  packsInternalFetch = null, // (path, init) → Response against the packs surface (config proxy)
  observerFetch = null, // (path) → Response against fleet-observer (service credential inside)
  memoryFetch = null, // (path, init) → Response against fd-memory (platform seam inside); null = lane unconfigured
  env = process.env, // deployment config (line roster lives here, not in code)
  log = null,
  // Line copilot bindings (unify-cross-line-copilot 1.2): late-bound resolver
  // from the chat face — the console shows intent vs EFFECT, and the effect
  // can only be computed where the admission gates live.
  resolveLineState = null,
}) {
  const say = log ?? (() => {});

  // Pause/resume: registry metadata is the truth (runner polls ≤pollSecs).
  // The PAYLOAD rule lives in ./lifecycle.js and is pinned by
  // contracts/lifecycle-write.fixture.json, because 壹座's packs surface writes
  // the same field from another door — two copies of this rule drifting apart is
  // invisible until the two doors disagree. What stays here is only the HTTP
  // write and its update→register fallback.
  const setPaused = async (agentPath, paused) => {
    const r = await registryFetch(`/api/agents${agentPath}`);
    if (!r.ok) throw Object.assign(new Error(`registry GET ${agentPath} failed (${r.status})`), { status: 502 });
    const entry = await r.json();
    if (!entry || typeof entry !== "object") throw Object.assign(new Error(`registry entry unreadable`), { status: 502 });
    const payload = pausedEntryFor(entry, paused === true);
    const up = await registryFetch(`/api/agents${agentPath}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!up.ok) {
      // The register route is the create-side twin of the upsert.
      const reg = await registryFetch("/api/agents/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!reg.ok) throw Object.assign(new Error(`registry write failed (${up.status}/${reg.status})`), { status: 502 });
    }
    // This process's own write must be readable immediately (the enumeration
    // snapshot would otherwise show it as not having happened for up to 60s).
    invalidateEntrySnapshot?.();
    return { agentPath, paused: paused === true };
  };

  // Dual gate: the ops service token, or a verified Logto identity (email
  // allowlist, fail-closed — see logto-auth.js).
  const gate = async (req, res) => {
    if (requireToken(req)) return true;
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const ident = logtoAuth ? await logtoAuth.verifyIdToken(token).catch(() => null) : null;
    if (ident) {
      req.consoleIdentity = ident;
      return true;
    }
    res.status(401).json({ error: "console credential or verified identity required" });
    return false;
  };

  // Deployer-or-ops gate (fix-fleet-scope-and-owner-gates): every
  // per-deployment management face — pause/resume, allowlist, records, host
  // allowance, embed settings — enforces the same ownership: the ops service
  // token (no actor) may touch any deployment; a verified identity may touch
  // only the rows it deployed (case-insensitive email match on the
  // bookkeeping's deployedBy).
  const ownerGate = async (req, res) => {
    if (!(await gate(req, res))) return null;
    const row = await bookkeeping.resolve(req.params.slug).catch(() => null);
    if (!row) {
      res.status(404).json({ error: "deployment not found" });
      return null;
    }
    const isOps = !req.consoleIdentity; // the token path carries no actor
    if (!isOps && String(row.deployedBy || "").toLowerCase() !== String(req.consoleIdentity.email || "").toLowerCase()) {
      res.status(403).json({ error: "only this deployment's deployer (or the ops credential) may read or change it" });
      return null;
    }
    return { row, isOps };
  };

  // PKCE exchange proxy: the static face cannot call the tenant token
  // endpoint cross-origin; the facade exchanges and returns the verified
  // identity bound to the ID token. Body gate: absent/"console" (default)
  // keeps the fail-closed email allowlist; "chat" verifies without it — the
  // chat lane's visitors are any tenant identity, and every console-surface
  // gate re-verifies with the allowlist on each call anyway, so the chat
  // session cannot ride into console routes.
  if (logtoAuth?.configured) {
    app.post("/api/wanxing/v1/console/auth/exchange", express.json({ limit: "4kb" }), async (req, res) => {
      const { code, verifier, redirect_uri: redirectUri, gate } = req.body ?? {};
      if (!code || !verifier || !redirectUri) return res.status(400).json({ error: "code, verifier, redirect_uri required" });
      if (gate !== undefined && gate !== "console" && gate !== "chat") return res.status(400).json({ error: "gate must be console or chat" });
      try {
        const out = await logtoAuth.exchangeCode({
          code,
          verifier,
          redirectUri,
          ...(gate === "chat" ? { allowlist: false } : {}),
        });
        res.json(out);
      } catch (e) {
        res.status(Number.isInteger(e?.status) ? e.status : 502).json({ error: String(e?.message || e) });
      }
    });
    app.get("/api/wanxing/v1/console/auth/config", (_req, res) => {
      res.json({ configured: true, app_id: logtoAuth.appId, endpoint: logtoAuth.endpoint });
    });
  }
  // Session endpoints are a stable surface: registered always, 503 when
  // identity is not configured on this deployment.
  const needIdentity = (res) => {
    if (logtoAuth?.configured) return false;
    res.status(503).json({ error: "identity not configured on this deployment" });
    return true;
  };
  // Silent renewal: same fail-closed gate as login (the refreshed id_token
  // is re-verified — a refresh grant never lowers the door). Rotation-aware
  // response: whichever refresh_token the tenant issued is the one returned;
  // absent means the tenant did not rotate and the client keeps its current.
  //
  // Failures are LOGGED (2026-11-16). They were completely silent before: a
  // dead refresh token produced a 502, the SPA fell back to "sign in again",
  // and the operator had nothing to grep — this is why "every upgrade needs a
  // re-login" read as a UI quirk for weeks. One line per failure, carrying the
  // tenant's own error string, is the difference between a support report and
  // a five-minute diagnosis. The token itself is NEVER logged.
  app.post("/api/wanxing/v1/console/auth/refresh", express.json({ limit: "4kb" }), async (req, res) => {
    if (needIdentity(res)) return;
    const { refresh_token: refreshToken } = req.body ?? {};
    if (!refreshToken) return res.status(400).json({ error: "refresh_token required" });
    try {
      const doc = await logtoAuth.refreshGrant({ refreshToken });
      const ident = await logtoAuth.verifyIdToken(doc.id_token);
      if (!ident) throw Object.assign(new Error("identity refused (allowlist or verification)"), { status: 403 });
      res.json({ id_token: doc.id_token, refresh_token: doc.refresh_token ?? refreshToken, email: ident.email });
    } catch (e) {
      const status = Number.isInteger(e?.status) ? e.status : 502;
      console.warn(`[wanxing:console] auth/refresh FAILED status=${status} reason=${String(e?.message || e)}`);
      res.status(status).json({ error: String(e?.message || e), code: "refresh_failed" });
    }
  });
  // Logout hygiene (RFC 7009): revocation is cleanup, never a gate — an
  // unreachable tenant still lets the client clear local state.
  app.post("/api/wanxing/v1/console/auth/revoke", express.json({ limit: "4kb" }), async (req, res) => {
    if (needIdentity(res)) return;
    const { token } = req.body ?? {};
    if (!token) return res.status(400).json({ error: "token required" });
    try {
      await logtoAuth.revokeToken(token);
    } catch { /* best-effort by contract */ }
    res.json({ ok: true });
  });

  // ── Fleet reads under the console gate (add-console-session-continuity) ───
  //
  // The web face's nginx forwards /api/fleet/ here; the observer stays
  // credential-only. Browser identity is verified, then swapped for the
  // observer service credential. An upstream 401 must NOT leak (the SPA would
  // misread the observer's credential challenge as "session expired"), so
  // upstream failures become 502 diagnostics.
  const fleetForward = (upstreamPathOf) => async (req, res) => {
    if (!(await gate(req, res))) return;
    let r;
    try {
      r = await observerFetch(upstreamPathOf(req));
    } catch (e) {
      const status = Number.isInteger(e?.status) ? e.status : 502;
      return res.status(status === 503 ? 503 : 502).json({ error: `fleet observer unavailable: ${e?.message || e}` });
    }
    const body = Buffer.from(await r.arrayBuffer());
    res.status(r.status).type(r.headers.get("content-type") || "application/json").send(body);
  };
  if (observerFetch) {
    app.get("/api/fleet/v1/board", fleetForward(() => "/api/fleet/v1/board"));
    app.get("/api/fleet/v1/agents/:slug/timeline", fleetForward((req) => {
      const q = new URL(req.originalUrl, "http://local").search;
      return `/api/fleet/v1/agents/${encodeURIComponent(req.params.slug)}/timeline${q}`;
    }));
    // Stats plane (add-stats-plane-v1): same console gate, same credential
    // swap; caliber labels pass through verbatim — the console never merges.
    for (const p of ["overview", "by-agent", "by-model", "daily", "by-harness"]) {
      app.get(`/api/fleet/v1/stats/${p}`, fleetForward((req) => {
        const q = new URL(req.originalUrl, "http://local").search;
        return `/api/fleet/v1/stats/${p}${q}`;
      }));
    }
    // Deployer resource bill (add-residency-resource-billing): reads the
    // observer's hourly/daily AGGREGATES (not raw events) and prices them at the
    // configured SKU rates. Visible by default; collection is a separate gate.
    app.get("/api/wanxing/v1/console/resource-bill", async (req, res) => {
      if (!(await gate(req, res))) return;
      const to = Number(req.query.to) || Date.now();
      const from = Number(req.query.from) || to - 30 * 86_400_000;
      let r;
      try {
        r = await observerFetch(`/api/fleet/v1/resources?from=${from}&to=${to}`);
      } catch (e) {
        return res.status(502).json({ error: `fleet observer unavailable: ${e?.message || e}` });
      }
      if (!r.ok) return res.status(502).json({ error: `observer refused the resource read (${r.status})` });
      const body = await r.json().catch(() => ({}));
      const memRate = Number(process.env.WANXING_PRICE_MEM_GB_HOUR ?? 0.003);
      const storageRate = Number(process.env.WANXING_PRICE_STORAGE_GB_MONTH ?? 0.05);
      // Idle compute (not part of any billed turn) is the deployer's cost.
      const cpuRate = Number(process.env.WANXING_PRICE_RESIDENT_CPU_HOUR ?? 0.01);
      const round = (n) => Number(n.toFixed(6));
      // Tenant scoping: a verified identity sees only its own deployments'
      // resources; the ops credential (no actor) keeps the fleet view. Same
      // rule as /console/deployments — without it this endpoint would leak
      // other deployers' usage.
      let allowed = null;
      let allowedSlugs = null;
      let viewerEmail = "";
      if (req.consoleIdentity) {
        let deps;
        try { deps = await bookkeeping.rows(); } catch (e) {
          return res.status(503).json({ error: { code: "DEPLOYMENT_SOURCE_UNAVAILABLE", message: String(e?.message || e) } });
        }
        viewerEmail = String(req.consoleIdentity.email || "").toLowerCase();
        const mine = deps.filter((d) => String(d.deployedBy || "").toLowerCase() === viewerEmail);
        allowed = new Set(mine.map((d) => d.agentPath));
        // Usage rows key on the catalog slug, not the agentPath. Derive it the
        // SAME way listDeployments does (slugFor), never from a row's optional
        // `slug` — two derivations here would silently hide a tenant's pending.
        allowedSlugs = new Set(mine.map((d) => slugFor(d.agentPath)));
      }
      // Hosted-workspace storage rows carry their deployer directly (they are
      // not agents, so the agentPath allowlist cannot match them). Include
      // them for their own deployer — the collection path bills those GB, so
      // excluding them here would make the visible bill disagree with the
      // charged bill. Orphan workspace rows (no deployer) stay ops-only.
      const agents = (body.agents || [])
        .filter((a) => !allowed || allowed.has(a.agent) || (viewerEmail && String(a.deployer || "").toLowerCase() === viewerEmail))
        .map((a) => {
        const hours = a.hours_with_data ?? 0;
        const days = a.days_with_data ?? 0;
        // Unknown is not zero: a SKU with no samples in the window reports null,
        // so the bill never pretends "no data" means "no usage".
        const memGbHours = hours > 0 ? Number(a.mem_gb_hours) || 0 : null;
        const storageGbMonth = days > 0 ? (Number(a.storage_gb_days) || 0) / 30 : null;
        const cpuHours = hours > 0 ? Number(a.cpu_hours) || 0 : null;
        return {
          agent: a.agent,
          memGbHours,
          memUsd: memGbHours == null ? null : round(memGbHours * memRate),
          cpuHours,
          cpuUsd: cpuHours == null ? null : round(cpuHours * cpuRate),
          storageGbMonth: storageGbMonth == null ? null : round(storageGbMonth),
          storageUsd: storageGbMonth == null ? null : round(storageGbMonth * storageRate),
          hoursWithData: hours,
          daysWithData: days,
        };
      });
      // A missing sample is NOT zero: the total sums only sampled SKUs and
      // reports its coverage, so "no data" never reads as "cheap".
      const sumSampled = (key) => agents.reduce((s, a) => (a[key] == null ? s : s + a[key]), 0);
      const totalUsd = round(sumSampled("memUsd") + sumSampled("cpuUsd") + sumSampled("storageUsd"));
      const coverage = Object.fromEntries(
        ["mem", "cpu", "storage"].map((k) => {
          const key = k === "mem" ? "memUsd" : k === "cpu" ? "cpuUsd" : "storageUsd";
          return [k, { have: agents.filter((a) => a[key] != null).length, total: agents.length }];
        }),
      );
      // Turn-settlement pending: the SAME ledger, pricing helper and caliber as
      // /status (settledUsdFor → minutes + tokens + cpu, unpriced counted
      // separately), scoped to the viewer's own agents. Ops (token, no actor)
      // keeps the fleet view.
      const pendingUsd = store.usagePendingUsd(
        rates,
        allowedSlugs ? (r) => allowedSlugs.has(r.agent_slug) : null,
      );
      const pending = { ...pendingUsd, status: "pending" };
      return res.json({
        from, to, memRate, cpuRate, storageRate, agents, totalUsd, coverage, pending,
        collectEnabled: String(process.env.WANXING_BILL_COLLECT || "0") === "1",
      });
    });
    // Cockpit projection (add-fleet-cockpit-projection): the ops mirror of
    // paas agent fleets — query string (`hours`) forwards verbatim.
    app.get("/api/fleet/v1/cell-fleets", fleetForward((req) => {
      const q = new URL(req.originalUrl, "http://local").search;
      return `/api/fleet/v1/cell-fleets${q}`;
    }));
    // Managed infra plane (契约纳管 v0): list/detail under the console gate.
    // The browser read drops any `refresh` query — a panel opening must never
    // turn into upstream probes; v8 adds explicit console register/re-point and
    // probe writes below (observer stays the single validator/auditor).
    app.get("/api/fleet/v1/managed-infra", fleetForward(() => "/api/fleet/v1/managed-infra"));
    app.get("/api/fleet/v1/managed-infra/:id", fleetForward((req) => `/api/fleet/v1/managed-infra/${encodeURIComponent(req.params.id)}`));

    // Runtime plane (AI 运行面 v1): reads under the console gate; lifecycle
    // actions (pause/resume/retire) forward to the observer with the console
    // identity recorded as the actor. The observer stays the single source of
    // truth for state + audit events.
    app.get("/api/fleet/v1/runtime/contract", fleetForward(() => "/api/fleet/v1/runtime/contract"));
    app.get("/api/fleet/v1/workloads", fleetForward(() => "/api/fleet/v1/workloads"));
    app.get("/api/fleet/v1/workloads/:id/events", fleetForward((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/events`));
    app.get("/api/fleet/v1/workloads/:id/invocations", fleetForward((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/invocations${new URL(req.originalUrl, "http://local").search}`));
    // Runtime plane v19: invocation caller/error aggregation under the console gate.
    app.get("/api/fleet/v1/workloads/:id/invocations/stats", fleetForward((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/invocations/stats${new URL(req.originalUrl, "http://local").search}`));
    app.get("/api/wanxing/v1/console/workloads/:id/invocations/stats", fleetForward((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/invocations/stats${new URL(req.originalUrl, "http://local").search}`));
    app.get("/api/fleet/v1/workloads/:id/sla", fleetForward((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/sla${new URL(req.originalUrl, "http://local").search}`));
    app.get("/api/fleet/v1/workloads/:id/settlements", fleetForward((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/settlements${new URL(req.originalUrl, "http://local").search}`));
    app.get("/api/fleet/v1/workloads/:id/settlements/:settlementId", fleetForward((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/settlements/${encodeURIComponent(req.params.settlementId)}`));
    app.get("/api/fleet/v1/workloads/:id/versions", fleetForward((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/versions`));
    app.get("/api/fleet/v1/workloads/:id/rollout", fleetForward((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/rollout`));
    app.get("/api/fleet/v1/workloads/:id/keys", fleetForward((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/keys`));
    // Runtime plane v20: expiring caller keys under the console gate.
    app.get("/api/fleet/v1/workloads/:id/keys/expiring", fleetForward((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/keys/expiring${new URL(req.originalUrl, "http://local").search}`));
    app.get("/api/wanxing/v1/console/workloads/:id/keys/expiring", fleetForward((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/keys/expiring${new URL(req.originalUrl, "http://local").search}`));
    app.get("/api/fleet/v1/workloads/:id/maintenance", fleetForward((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/maintenance`));
    app.get("/api/fleet/v1/workloads/:id", fleetForward((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}`));
    // Runtime plane v6: listing review queue + catalog reads under the console gate.
    app.get("/api/fleet/v1/listings", fleetForward((req) => `/api/fleet/v1/listings${new URL(req.originalUrl, "http://local").search}`));
    app.get("/api/fleet/v1/catalog/workloads", fleetForward(() => "/api/fleet/v1/catalog/workloads"));
    app.get("/api/fleet/v1/catalog/workloads/:id", fleetForward((req) => `/api/fleet/v1/catalog/workloads/${encodeURIComponent(req.params.id)}`));
    app.get("/api/fleet/v1/leases", fleetForward((req) => `/api/fleet/v1/leases${new URL(req.originalUrl, "http://local").search}`));
    // Runtime plane v20: stale-heartbeat leases under the console gate.
    app.get("/api/fleet/v1/leases/stale", fleetForward((req) => `/api/fleet/v1/leases/stale${new URL(req.originalUrl, "http://local").search}`));
    app.get("/api/wanxing/v1/console/leases/stale", fleetForward((req) => `/api/fleet/v1/leases/stale${new URL(req.originalUrl, "http://local").search}`));
    app.get("/api/fleet/v1/tenants/:tenant/quota", fleetForward((req) => `/api/fleet/v1/tenants/${encodeURIComponent(req.params.tenant)}/quota`));

    // Self-service declaration under the console gate: the provider submits one
    // declaration (same fields as observer POST /workloads); the observer stays
    // the single validator and records the console identity as the actor.
    app.post("/api/wanxing/v1/console/workloads", express.json({ limit: "16kb" }), async (req, res) => {
      if (!(await gate(req, res))) return;
      const actor = req.consoleIdentity?.email || "console";
      let r;
      try {
        r = await observerFetch("/api/fleet/v1/workloads", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-wanxing-actor": actor },
          body: JSON.stringify(req.body ?? {}),
        });
      } catch (e) {
        return res.status(502).json({ error: { code: "OBSERVER_UNAVAILABLE", message: `fleet observer unavailable: ${e?.message || e}` } });
      }
      const body = Buffer.from(await r.arrayBuffer());
      return res.status(r.status).type(r.headers.get("content-type") || "application/json").send(body);
    });

    const workloadAction = (action) => async (req, res) => {
      if (!(await gate(req, res))) return;
      const actor = req.consoleIdentity?.email || "console";
      let r;
      try {
        r = await observerFetch(`/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/${action}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-wanxing-actor": actor },
          body: JSON.stringify({
            reason: typeof req.body?.reason === "string" ? req.body.reason : null,
            ...(typeof req.body?.migration_advice === "string" ? { migration_advice: req.body.migration_advice } : {}),
          }),
        });
      } catch (e) {
        return res.status(502).json({ error: `fleet observer unavailable: ${e?.message || e}` });
      }
      const body = Buffer.from(await r.arrayBuffer());
      return res.status(r.status).type(r.headers.get("content-type") || "application/json").send(body);
    };
    for (const action of ["pause", "resume", "retire"]) {
      app.post(`/api/wanxing/v1/console/workloads/:id/${action}`, express.json({ limit: "4kb" }), workloadAction(action));
    }

    // Runtime plane v4: version publish/retire and caller-key issue/revoke under
    // the console gate; the observer remains the single validator/auditor.
    const workloadConsolePost = (pathFor, method = "POST") => async (req, res) => {
      if (!(await gate(req, res))) return;
      const actor = req.consoleIdentity?.email || "console";
      let r;
      try {
        r = await observerFetch(pathFor(req), {
          method,
          headers: { "Content-Type": "application/json", "x-wanxing-actor": actor },
          body: JSON.stringify(req.body ?? {}),
        });
      } catch (e) {
        return res.status(502).json({ error: { code: "OBSERVER_UNAVAILABLE", message: `fleet observer unavailable: ${e?.message || e}` } });
      }
      const body = Buffer.from(await r.arrayBuffer());
      return res.status(r.status).type(r.headers.get("content-type") || "application/json").send(body);
    };
    app.post("/api/wanxing/v1/console/workloads/:id/versions", express.json({ limit: "8kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/versions`));
    app.post("/api/wanxing/v1/console/workloads/:id/versions/:version/retire", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/versions/${encodeURIComponent(req.params.version)}/retire`));
    // Runtime plane v11: explicit activate / rollback to a non-retired version.
    app.post("/api/wanxing/v1/console/workloads/:id/versions/:version/activate", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/versions/${encodeURIComponent(req.params.version)}/activate`));
    // Runtime plane v12: canary rollout start / promote / abort under the
    // console gate; observer stays single validator/auditor/routing authority.
    app.post("/api/wanxing/v1/console/workloads/:id/rollout", express.json({ limit: "8kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/rollout`));
    app.post("/api/wanxing/v1/console/workloads/:id/rollout/weight", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/rollout/weight`));
    app.post("/api/wanxing/v1/console/workloads/:id/rollout/promote", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/rollout/promote`));
    app.post("/api/wanxing/v1/console/workloads/:id/rollout/abort", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/rollout/abort`));
    app.post("/api/wanxing/v1/console/workloads/:id/keys", express.json({ limit: "8kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/keys`));
    // Runtime plane v19: bulk revoke every active caller key of one workload.
    app.post("/api/wanxing/v1/console/workloads/:id/keys/revoke-all", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/keys/revoke-all`));
    app.post("/api/wanxing/v1/console/workloads/:id/keys/:keyId/revoke", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/keys/${encodeURIComponent(req.params.keyId)}/revoke`));
    // Runtime plane v14: caller key rotation under the console gate.
    app.post("/api/wanxing/v1/console/workloads/:id/keys/:keyId/rotate", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/keys/${encodeURIComponent(req.params.keyId)}/rotate`));
    // Runtime plane v18: online update of a caller key's non-secret policy.
    app.post("/api/wanxing/v1/console/workloads/:id/keys/:keyId/update", express.json({ limit: "8kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/keys/${encodeURIComponent(req.params.keyId)}`, "PATCH"));
    // Runtime plane v5: settlement statement generation and per-invocation
    // dispute marking under the console gate.
    app.post("/api/wanxing/v1/console/workloads/:id/settlements", express.json({ limit: "8kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/settlements`));
    app.post("/api/wanxing/v1/console/workloads/:id/invocations/:invocationId/dispute", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/invocations/${encodeURIComponent(req.params.invocationId)}/dispute`));
    // Runtime plane v6: listing submission + operator review under the console
    // gate; the observer is still the only validator/auditor.
    app.post("/api/wanxing/v1/console/workloads/:id/listing/submit", express.json({ limit: "16kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/listing/submit`));
    app.post("/api/wanxing/v1/console/workloads/:id/listing/approve", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/listing/approve`));
    app.post("/api/wanxing/v1/console/workloads/:id/listing/reject", express.json({ limit: "8kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/listing/reject`));
    // Runtime plane v7: admission allowlist + spend budget guard under the
    // console gate; observer stays the single validator/auditor/enforcer.
    app.post("/api/wanxing/v1/console/workloads/:id/admission", express.json({ limit: "8kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/admission`));
    app.post("/api/wanxing/v1/console/workloads/:id/budget", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/budget`));
    app.post("/api/wanxing/v1/console/workloads/:id/budget/clear", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/budget/clear`));
    // Runtime plane v14: per-workload capacity ceilings (PUT replaces both).
    app.post("/api/wanxing/v1/console/workloads/:id/limits", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/limits`, "PUT"));
    // Runtime plane v17: adjust a declared workload's SLA target online.
    app.post("/api/wanxing/v1/console/workloads/:id/sla-target", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/sla-target`));
    // Runtime plane v17: administrative reclaim of an active lease.
    app.post("/api/wanxing/v1/console/leases/:id/reclaim", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/leases/${encodeURIComponent(req.params.id)}/reclaim`));
    // Runtime plane v19: administrative extend of an active lease.
    app.post("/api/wanxing/v1/console/leases/:id/extend", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/leases/${encodeURIComponent(req.params.id)}/extend`));
    // Runtime plane v18: bulk reclaim every active lease of one workload.
    app.post("/api/wanxing/v1/console/workloads/:id/leases/reclaim", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/leases/reclaim`));
    // Runtime plane v15: planned maintenance windows (schedule / cancel).
    app.post("/api/wanxing/v1/console/workloads/:id/maintenance", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/maintenance`));
    app.post("/api/wanxing/v1/console/workloads/:id/maintenance/:maintenanceId/cancel", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/maintenance/${encodeURIComponent(req.params.maintenanceId)}/cancel`));
    // Runtime plane v8: tenant spend budget + budget-alert read + console
    // managed-infra registration/re-pointing and probe. Observer stays the
    // single validator/auditor; writes carry the console identity as actor.
    app.get("/api/fleet/v1/budget-alerts", fleetForward(() => "/api/fleet/v1/budget-alerts"));
    app.get("/api/fleet/v1/tenant-budgets", fleetForward(() => "/api/fleet/v1/tenant-budgets"));
    app.get("/api/fleet/v1/tenants/:tenant/budget", fleetForward((req) => `/api/fleet/v1/tenants/${encodeURIComponent(req.params.tenant)}/budget`));
    // Runtime plane v22: tenant operating overview (fleet + console gate).
    app.get("/api/fleet/v1/tenants/:tenant/overview", fleetForward((req) => `/api/fleet/v1/tenants/${encodeURIComponent(req.params.tenant)}/overview${new URL(req.originalUrl, "http://local").search}`));
    app.get("/api/wanxing/v1/console/tenants/:tenant/overview", fleetForward((req) => `/api/fleet/v1/tenants/${encodeURIComponent(req.params.tenant)}/overview${new URL(req.originalUrl, "http://local").search}`));
    app.post("/api/wanxing/v1/console/tenants/:tenant/budget", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/tenants/${encodeURIComponent(req.params.tenant)}/budget`, "PUT"));
    app.post("/api/wanxing/v1/console/tenants/:tenant/budget/clear", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/tenants/${encodeURIComponent(req.params.tenant)}/budget/clear`));
    app.post("/api/wanxing/v1/console/managed-infra", express.json({ limit: "16kb" }),
      workloadConsolePost(() => "/api/fleet/v1/managed-infra"));
    app.post("/api/wanxing/v1/console/managed-infra/:id/probe", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/managed-infra/${encodeURIComponent(req.params.id)}/probe`));

    // Runtime plane v9: tenant quota console management, managed-infra removal,
    // outbound alert webhook management, delivery log + global audit read.
    // Reads stay under the console gate through fleetForward; every write
    // carries the console identity as actor and is validated by the observer.
    app.get("/api/fleet/v1/audit", fleetForward((req) => `/api/fleet/v1/audit${new URL(req.originalUrl, "http://local").search}`));
    // Runtime plane v17: CSV audit export through the console gate; pass the
    // download filename and count headers through verbatim.
    app.get("/api/wanxing/v1/console/audit/export", async (req, res) => {
      if (!(await gate(req, res))) return;
      let r;
      try {
        r = await observerFetch(`/api/fleet/v1/audit/export${new URL(req.originalUrl, "http://local").search}`);
      } catch (e) {
        const status = Number.isInteger(e?.status) ? e.status : 502;
        return res.status(status === 503 ? 503 : 502).json({ error: `fleet observer unavailable: ${e?.message || e}` });
      }
      const body = Buffer.from(await r.arrayBuffer());
      res.status(r.status);
      res.set("Content-Type", r.headers.get("content-type") || "text/csv; charset=utf-8");
      for (const h of ["content-disposition", "x-wanxing-audit-total", "x-wanxing-audit-shown", "x-wanxing-audit-limit"]) {
        const v = r.headers.get(h);
        if (v) res.set(h, v);
      }
      return res.send(body);
    });
    // Runtime plane v18: invocation trace CSV export through the console gate;
    // pass filename/count headers through verbatim and keep the BOM bytes intact.
    app.get("/api/wanxing/v1/console/workloads/:id/invocations/export", async (req, res) => {
      if (!(await gate(req, res))) return;
      let r;
      try {
        r = await observerFetch(`/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/invocations/export${new URL(req.originalUrl, "http://local").search}`);
      } catch (e) {
        const status = Number.isInteger(e?.status) ? e.status : 502;
        return res.status(status === 503 ? 503 : 502).json({ error: `fleet observer unavailable: ${e?.message || e}` });
      }
      const body = Buffer.from(await r.arrayBuffer());
      res.status(r.status);
      res.set("Content-Type", r.headers.get("content-type") || "text/csv; charset=utf-8");
      for (const h of ["content-disposition", "x-wanxing-invocations-total", "x-wanxing-invocations-shown", "x-wanxing-invocations-limit"]) {
        const v = r.headers.get(h);
        if (v) res.set(h, v);
      }
      return res.send(body);
    });
    app.get("/api/fleet/v1/tenant-audit", fleetForward((req) => `/api/fleet/v1/tenant-audit${new URL(req.originalUrl, "http://local").search}`));
    // Runtime plane v22: tenant audit CSV export through the console gate;
    // pass filename/count headers through verbatim and keep BOM bytes intact.
    app.get("/api/wanxing/v1/console/tenant-audit/export", async (req, res) => {
      if (!(await gate(req, res))) return;
      let r;
      try {
        r = await observerFetch(`/api/fleet/v1/tenant-audit/export${new URL(req.originalUrl, "http://local").search}`);
      } catch (e) {
        const status = Number.isInteger(e?.status) ? e.status : 502;
        return res.status(status === 503 ? 503 : 502).json({ error: `fleet observer unavailable: ${e?.message || e}` });
      }
      const body = Buffer.from(await r.arrayBuffer());
      res.status(r.status);
      res.set("Content-Type", r.headers.get("content-type") || "text/csv; charset=utf-8");
      for (const h of ["content-disposition", "x-wanxing-tenant-audit-total", "x-wanxing-tenant-audit-shown", "x-wanxing-tenant-audit-limit"]) {
        const v = r.headers.get(h);
        if (v) res.set(h, v);
      }
      return res.send(body);
    });
    // Runtime plane v22: settlement detail CSV export through the console
    // gate; keep filename, count headers and BOM bytes intact.
    app.get("/api/wanxing/v1/console/workloads/:id/settlements/:settlementId/export", async (req, res) => {
      if (!(await gate(req, res))) return;
      let r;
      try {
        r = await observerFetch(`/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/settlements/${encodeURIComponent(req.params.settlementId)}/export${new URL(req.originalUrl, "http://local").search}`);
      } catch (e) {
        const status = Number.isInteger(e?.status) ? e.status : 502;
        return res.status(status === 503 ? 503 : 502).json({ error: `fleet observer unavailable: ${e?.message || e}` });
      }
      const body = Buffer.from(await r.arrayBuffer());
      res.status(r.status);
      res.set("Content-Type", r.headers.get("content-type") || "text/csv; charset=utf-8");
      for (const h of ["content-disposition", "x-wanxing-settlement-items-total", "x-wanxing-settlement-items-shown", "x-wanxing-settlement-items-limit"]) {
        const v = r.headers.get(h);
        if (v) res.set(h, v);
      }
      return res.send(body);
    });
    app.get("/api/fleet/v1/alert-webhooks", fleetForward(() => "/api/fleet/v1/alert-webhooks"));
    app.get("/api/fleet/v1/alert-silences", fleetForward((req) => `/api/fleet/v1/alert-silences${new URL(req.originalUrl, "http://local").search}`));
    app.get("/api/fleet/v1/alert-deliveries/stats", fleetForward((req) => `/api/fleet/v1/alert-deliveries/stats${new URL(req.originalUrl, "http://local").search}`));
    app.get("/api/wanxing/v1/console/alert-deliveries/stats", fleetForward((req) => `/api/fleet/v1/alert-deliveries/stats${new URL(req.originalUrl, "http://local").search}`));
    // Runtime plane v21: alert delivery CSV export through the console gate;
    // keep BOM bytes and total/shown/limit headers intact.
    app.get("/api/wanxing/v1/console/alert-deliveries/export", async (req, res) => {
      if (!(await gate(req, res))) return;
      let r;
      try {
        r = await observerFetch(`/api/fleet/v1/alert-deliveries/export${new URL(req.originalUrl, "http://local").search}`);
      } catch (e) {
        const status = Number.isInteger(e?.status) ? e.status : 502;
        return res.status(status === 503 ? 503 : 502).json({ error: `fleet observer unavailable: ${e?.message || e}` });
      }
      const body = Buffer.from(await r.arrayBuffer());
      res.status(r.status);
      res.set("Content-Type", r.headers.get("content-type") || "text/csv; charset=utf-8");
      for (const h of ["content-disposition", "x-wanxing-alert-deliveries-total", "x-wanxing-alert-deliveries-shown", "x-wanxing-alert-deliveries-limit"]) {
        const v = r.headers.get(h);
        if (v) res.set(h, v);
      }
      return res.send(body);
    });
    app.get("/api/fleet/v1/alert-deliveries", fleetForward((req) => `/api/fleet/v1/alert-deliveries${new URL(req.originalUrl, "http://local").search}`));
    app.post("/api/wanxing/v1/console/tenants/:tenant/quota", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/tenants/${encodeURIComponent(req.params.tenant)}/quota`, "PUT"));
    // Runtime plane v10: reset a tenant's quota override back to defaults
    // (DELETE forwarded under the console gate so the observer records the
    // console identity as actor and writes a quota_reset tenant audit event).
    app.post("/api/wanxing/v1/console/tenants/:tenant/quota/reset", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/tenants/${encodeURIComponent(req.params.tenant)}/quota`, "DELETE"));
    app.post("/api/wanxing/v1/console/managed-infra/:id/remove", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/managed-infra/${encodeURIComponent(req.params.id)}`, "DELETE"));
    app.post("/api/wanxing/v1/console/alert-webhooks", express.json({ limit: "8kb" }),
      workloadConsolePost(() => "/api/fleet/v1/alert-webhooks"));
    app.post("/api/wanxing/v1/console/alert-webhooks/dispatch", express.json({ limit: "4kb" }),
      workloadConsolePost(() => "/api/fleet/v1/alert-webhooks/dispatch"));
    app.post("/api/wanxing/v1/console/alert-webhooks/:id/test", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/alert-webhooks/${encodeURIComponent(req.params.id)}/test`));
    app.post("/api/wanxing/v1/console/alert-webhooks/:id/delete", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/alert-webhooks/${encodeURIComponent(req.params.id)}`, "DELETE"));
    // Runtime plane v11: alert silences (maintenance windows).
    app.post("/api/wanxing/v1/console/alert-silences", express.json({ limit: "8kb" }),
      workloadConsolePost(() => "/api/fleet/v1/alert-silences"));
    app.post("/api/wanxing/v1/console/alert-silences/:id/cancel", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/alert-silences/${encodeURIComponent(req.params.id)}`, "DELETE"));
    // Runtime plane v12: manual replay of a dead-letter / failed alert delivery.
    app.post("/api/wanxing/v1/console/alert-deliveries/:id/replay", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/alert-deliveries/${encodeURIComponent(req.params.id)}/replay`));
    // Runtime plane v13: batch replay unreplayed dead letters for one webhook.
    app.post("/api/wanxing/v1/console/alert-webhooks/:id/replay-dead-letters", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/alert-webhooks/${encodeURIComponent(req.params.id)}/replay-dead-letters`));
    // Runtime plane v14: edit webhook config (PATCH) and rotate signing secret.
    app.post("/api/wanxing/v1/console/alert-webhooks/:id/update", express.json({ limit: "8kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/alert-webhooks/${encodeURIComponent(req.params.id)}`, "PATCH"));
    app.post("/api/wanxing/v1/console/alert-webhooks/:id/rotate-secret", express.json({ limit: "4kb" }),
      workloadConsolePost((req) => `/api/fleet/v1/alert-webhooks/${encodeURIComponent(req.params.id)}/rotate-secret`));

    // Runtime plane v6: public catalog + playground trial. These two faces are
    // deliberately ungated (a developer evaluating a service does not need a
    // console session); the facade only swaps in its service credential and
    // never exposes it. The observer applies listing/credential/billing rules.
    const publicRuntimeForward = async (req, res, upstreamPath) => {
      let r;
      try {
        const init = { method: req.method, headers: {} };
        if (req.method === "POST") {
          init.headers["Content-Type"] = "application/json";
          init.headers["x-wanxing-actor"] = "public-playground";
          init.body = JSON.stringify(req.body ?? {});
        }
        r = await observerFetch(upstreamPath, init);
      } catch (e) {
        return res.status(502).json({ error: { code: "OBSERVER_UNAVAILABLE", message: `fleet observer unavailable: ${e?.message || e}` } });
      }
      const body = Buffer.from(await r.arrayBuffer());
      return res.status(r.status).type(r.headers.get("content-type") || "application/json").send(body);
    };
    app.get("/api/wanxing/v1/catalog/workloads", (req, res) => publicRuntimeForward(req, res, "/api/fleet/v1/catalog/workloads"));
    app.get("/api/wanxing/v1/catalog/workloads/:id", (req, res) => publicRuntimeForward(req, res, `/api/fleet/v1/catalog/workloads/${encodeURIComponent(req.params.id)}`));
    app.post("/api/wanxing/v1/catalog/workloads/:id/playground", express.json({ limit: "48kb" }), (req, res) =>
      publicRuntimeForward(req, res, `/api/fleet/v1/workloads/${encodeURIComponent(req.params.id)}/playground`));
  }

  // ── Auto-minted key lifecycle (auto-billing-key 5.1b) ───────────────────
  // Ops-only: list a deployer's keys and delete one and one. The key name is
  // user-writable, so "minted by the platform" comes from the facade's own
  // mint ledger — a key with no row there is a user key.
  app.get("/api/wanxing/v1/console/ops/keys", async (req, res) => {
    if (!(await gate(req, res))) return;
    if (!requireToken(req)) return res.status(403).json({ error: "ops credential required" });
    const email = String(req.query.email || "").trim().toLowerCase();
    if (!email) return res.status(400).json({ error: "email is required" });
    if (!sub2api || sub2api.degraded()) return res.status(503).json({ error: "billing plane not configured" });
    let acct;
    try { acct = await sub2api.findUserByEmail(email); } catch (e) { return res.status(502).json({ error: e.message }); }
    if (!acct) return res.status(404).json({ error: "no sub2api account for this email" });
    let keys;
    try { keys = await sub2api.listUserApiKeys(acct.userId); } catch (e) { return res.status(502).json({ error: e.message }); }
    const minted = new Set(store.mintedKeyIds(acct.userId));
    return ok(res, {
      email, userId: acct.userId,
      keys: keys.map((k) => ({
        id: k.id, name: k.name, status: k.status, createdAt: k.created_at,
        autoMinted: minted.has(Number(k.id)),
      })),
    });
  });

  app.delete("/api/wanxing/v1/console/ops/keys/:id", async (req, res) => {
    if (!(await gate(req, res))) return;
    if (!requireToken(req)) return res.status(403).json({ error: "ops credential required" });
    if (!sub2api || sub2api.degraded()) return res.status(503).json({ error: "billing plane not configured" });
    // The id alone is not authority: scope the delete to the account the caller
    // names and refuse user-created keys unless forced. "Auto-minted" is the
    // facade's ledger, never the name (see the list face above).
    const email = String(req.query.email || req.body?.email || "").trim().toLowerCase();
    if (!email) return res.status(400).json({ error: "email is required to scope the deletion" });
    const force = String(req.query.force || "") === "1";
    let acct;
    try { acct = await sub2api.findUserByEmail(email); } catch (e) { return res.status(502).json({ error: e.message }); }
    if (!acct) return res.status(404).json({ error: "no sub2api account for this email" });
    let keys;
    try { keys = await sub2api.listUserApiKeys(acct.userId); } catch (e) { return res.status(502).json({ error: e.message }); }
    const key = keys.find((k) => String(k.id) === String(req.params.id));
    if (!key) return res.status(404).json({ error: "api key not found for this account" });
    const autoMinted = store.mintedKeyIds(acct.userId).map(Number).includes(Number(key.id));
    const audit = { actor: "ops", email, userId: acct.userId, keyId: key.id, name: key.name, createdAt: key.created_at, autoMinted };
    if (!autoMinted && !force) {
      say(`console: ops refused to delete user-created key ${key.id} (${key.name || "unnamed"}) for ${email}`);
      return res.status(409).json({ error: "refusing to delete a user-created key without force", code: "KEY_NOT_AUTO_MINTED" });
    }
    try { await sub2api.deleteUserApiKey(key.id); } catch (e) { return res.status(502).json({ error: e.message }); }
    say(`console: ops deleted key ${key.id} (${key.name || "unnamed"}, autoMinted=${autoMinted}) for ${email} (userId ${acct.userId})`);
    return ok(res, { deleted: true, id: Number(key.id), audit });
  });

  app.get("/api/wanxing/v1/console/deployments", async (req, res) => {
    if (!(await gate(req, res))) return;
    let rows;
    try {
      rows = await bookkeeping.rows();
    } catch (e) {
      return res.status(503).json({ error: { code: "DEPLOYMENT_SOURCE_UNAVAILABLE", message: String(e?.message || e) } });
    }
    // Fleet scoping (fix-fleet-scope-and-owner-gates): a verified identity
    // sees only the deployments it owns; the ops credential (no actor) keeps
    // the full fleet view, including rows that predate deployer bookkeeping.
    const scoped = req.consoleIdentity
      ? rows.filter((d) => String(d.deployedBy || "").toLowerCase() === String(req.consoleIdentity.email || "").toLowerCase())
      : rows;
    const out = [];
    // One list read for the whole page (see the a2a face's snapshot note).
    // Falls back to the per-agent read only when the snapshot is not wired
    // (tests) or cannot be loaded on a cold cache.
    let byPath = null;
    try { byPath = snapshotEntries ? await snapshotEntries() : null; } catch { byPath = null; }
    // No silent row cap: every scoped deployment is returned. `paused` starts
    // null so a missing snapshot row + failed registry read stays unknown —
    // never the false "running" a default `false` would claim.
    for (const d of scoped) {
      let name = null, visibility = null, paused = null, harness = null, disabled = null;
      const row = byPath?.get(d.agentPath);
      if (row) {
        const e = enumerationEntry(row);
        name = e?.name ?? null;
        visibility = e?.visibility === "private" ? "private" : "public";
        paused = e?.metadata?.paused === true;
        harness = typeof e?.metadata?.harness === "string" ? e.metadata.harness : null;
        disabled = e?.is_enabled === false;
      } else {
        try {
          const r = await registryFetch(`/api/agents${d.agentPath}`);
          if (r.ok) {
            const e = await r.json();
            name = e?.name ?? null;
            visibility = e?.visibility === "private" ? "private" : "public";
            paused = e?.metadata?.paused === true;
            harness = typeof e?.metadata?.harness === "string" ? e.metadata.harness : null;
            disabled = e?.is_enabled === false;
          }
        } catch { /* best-effort enrichment */ }
      }
      out.push({
        slug: slugFor(d.agentPath),
        agentPath: d.agentPath,
        packId: d.packId,
        agentId: d.agentId,
        version: d.version ?? null,
        name, visibility, paused, disabled,
        // Harness selection (add-harness-selection): actual harness + whether a
        // successful turn has happened since the deployment. Null harness means
        // the platform default (no badge); non-default unverified gets the mark.
        harness,
        harnessVerified: harness ? store.hasOkTurnSince(slugFor(d.agentPath), Number(d.deployedAt ?? d.createdAt ?? 0) || 0, harness) : true,
        // the web hides the memory affordance when the seam is unconfigured
        memory: Boolean(memoryLane()),
      });
    }
    // Deploy attempts (make-deployment-outcome-honest): the deployer sees their
    // own recent deploy outcome (success/failure + code), so "tried but failed"
    // is queryable instead of only the moment of the HTTP response.
    const recentAttempts = req.consoleIdentity
      ? store.deployAttemptsSince(String(req.consoleIdentity.email || "").toLowerCase(), Date.now() - 90 * 86_400_000)
      : [];
    return ok(res, { deployments: out, deployAttempts: recentAttempts });
  });

  const pauseAction = (paused) => async (req, res) => {
    const who = await ownerGate(req, res);
    if (!who) return;
    const { row } = who;
    try {
      const out = await setPaused(row.agentPath, paused);
      say(`console: ${req.params.slug} ${paused ? "paused" : "resumed"}`);
      return ok(res, { ...out, effectiveWithinSecs: 300 });
    } catch (e) {
      return res.status(Number.isInteger(e?.status) ? e.status : 502).json({ error: String(e?.message || e) });
    }
  };
  app.post("/api/wanxing/v1/console/deployments/:slug/pause", pauseAction(true));
  app.post("/api/wanxing/v1/console/deployments/:slug/resume", pauseAction(false));

  // ── Service config proxy (agent-service-config) ───────────────────────────
  // The console is a thin door: it verifies the browser's identity, then calls
  // the packs surface's INTERNAL twin with the acting user — deployer-or-admin
  // enforcement, shape validation, and model lane checks all live there (the
  // manifest is only readable on the packs side, so nothing is duplicated
  // here). The ops service token has no actor: it may read, never write.
  const configForward = (method) => async (req, res) => {
    if (!(await gate(req, res))) return;
    // Both methods need an actor: reads carry it for the deploys' deployer
    // rule on the packs side, writes for the same rule plus audit. The ops
    // service token has no actor — the config face is identity-only.
    if (!req.consoleIdentity) {
      return res.status(400).json({ error: "a verified identity is required for service config (the ops token carries no actor)" });
    }
    const row = await bookkeeping.resolve(req.params.slug).catch(() => null);
    if (!row) return res.status(404).json({ error: "deployment not found" });
    let r;
    try {
      r = await packsInternalFetch(
        `/api/packs/internal/deployments/${encodeURIComponent(row.packId)}/${encodeURIComponent(row.agentId)}/config`,
        {
          method,
          headers: {
            ...(req.consoleIdentity?.email ? { "x-acting-user": req.consoleIdentity.email } : {}),
            // The tenant issues no groups claim today (username-only tokens,
            // live finding); passed through the moment it does — until then
            // the packs-side admin path needs an actor with groups.
            ...(Array.isArray(req.consoleIdentity?.groups) ? { "x-acting-groups": req.consoleIdentity.groups.join(",") } : {}),
            ...(method === "PUT" ? { "Content-Type": "application/json" } : {}),
          },
          ...(method === "PUT" ? { body: JSON.stringify(req.body ?? {}) } : {}),
        },
      );
    } catch (e) {
      return res.status(503).json({ error: `packs surface unavailable: ${String(e?.message || e)}` });
    }
    const body = await r.json().catch(() => ({}));
    if (method === "PUT" && r.ok) say(`console: ${req.params.slug} config updated by ${req.consoleIdentity?.email} (${Object.keys(req.body ?? {}).join(", ") || "no-op"})`);
    return res.status(r.status).json(body);
  };
  if (packsInternalFetch) {
    app.get("/api/wanxing/v1/console/deployments/:slug/config", configForward("GET"));
    app.put("/api/wanxing/v1/console/deployments/:slug/config", express.json({ limit: "64kb" }), configForward("PUT"));
  }

  app.get("/api/wanxing/v1/console/deployments/:slug/callers", async (req, res) => {
    if (!(await ownerGate(req, res))) return;
    return ok(res, { callers: store.allowlistList(req.params.slug) });
  });

  app.post("/api/wanxing/v1/console/deployments/:slug/callers", express.json({ limit: "16kb" }), async (req, res) => {
    if (!(await ownerGate(req, res))) return;
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    if (!email || !/^[^@\s]+@[^@\s]+$/.test(email)) return res.status(400).json({ error: "email required" });
    if (!sub2api || sub2api.degraded()) return res.status(503).json({ error: "billing plane not configured — allowlists are inactive" });
    let account;
    try {
      account = await sub2api.findUserByEmail(email);
    } catch (e) {
      return res.status(502).json({ error: `billing account lookup failed: ${e.message}` });
    }
    if (!account) {
      return res.status(404).json({
        error: "no sub2api account for that email yet — the caller signs in once at the billing panel (Logto) to create it",
        code: "NO_SUB2API_ACCOUNT",
      });
    }
    store.allowlistAdd(req.params.slug, account.userId, email);
    return ok(res, { ok: true, caller: { userId: account.userId, email } });
  });

  app.delete("/api/wanxing/v1/console/deployments/:slug/callers", express.json({ limit: "16kb" }), async (req, res) => {
    if (!(await ownerGate(req, res))) return;
    const userId = Number(req.body?.userId ?? req.query?.userId);
    if (!Number.isInteger(userId)) return res.status(400).json({ error: "userId required" });
    store.allowlistRemove(req.params.slug, userId);
    return ok(res, { ok: true });
  });

  // ── Invocation records + host allowance (add-agent-chat-lane 4.1/4.2) ──────
  //
  // Owner scoping rides the shared ownerGate above (fix-fleet-scope-and-
  // owner-gates): records and the allowance cap belong to the agent's owner,
  // not the console at large. Visitor emails are masked for everyone (ops
  // may pass ?unmasked=1); API callers' key-holder emails are not secrets to
  // the owner (the allowlist relationship is already theirs).
  const maskEmail = (email) => {
    const s = String(email || "");
    const at = s.indexOf("@");
    if (at <= 0) return s ? "…" : s;
    return `${s.slice(0, 1)}***${s.slice(at)}`;
  };

  app.get("/api/wanxing/v1/console/deployments/:slug/usage", async (req, res) => {
    const who = await ownerGate(req, res);
    if (!who) return;
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
    const sinceMs = Date.now() - days * 86_400_000;
    const unmasked = who.isOps && req.query.unmasked === "1";
    const mask = (r) => (r.channel === "chat" && !unmasked ? { ...r, email: maskEmail(r.email) } : r);
    return ok(res, {
      byCaller: store.usageByCaller(req.params.slug, sinceMs).map(mask),
      activity: store.usageActivity(req.params.slug, 50).map(mask),
    });
  });

  app.get("/api/wanxing/v1/console/deployments/:slug/host-allowance", async (req, res) => {
    const who = await ownerGate(req, res);
    if (!who) return;
    const cap = store.hostAllowanceGet(req.params.slug);
    const used = store.hostAllowanceUsed(req.params.slug);
    return ok(res, {
      limitMinutes: cap?.limitMinutes ?? 0,
      remainingMinutes: cap ? Math.max(0, cap.limitMinutes - used) : 0,
      updatedBy: cap?.updatedBy ?? null,
      updatedAt: cap?.updatedAt ?? null,
    });
  });

  app.put("/api/wanxing/v1/console/deployments/:slug/host-allowance", express.json({ limit: "2kb" }), async (req, res) => {
    const who = await ownerGate(req, res);
    if (!who) return;
    const limit = Number(req.body?.limitMinutes);
    if (!Number.isInteger(limit) || limit < 0 || limit > 1_000_000) {
      return res.status(400).json({ error: "limitMinutes must be an integer in [0, 1000000]" });
    }
    const by = who.isOps ? "ops" : req.consoleIdentity.email;
    store.hostAllowanceSet(req.params.slug, limit, by);
    say(`console: ${req.params.slug} host allowance set to ${limit} min by ${by}`);
    const cap = store.hostAllowanceGet(req.params.slug);
    const used = store.hostAllowanceUsed(req.params.slug);
    return ok(res, {
      limitMinutes: cap.limitMinutes,
      remainingMinutes: Math.max(0, cap.limitMinutes - used),
      updatedBy: cap.updatedBy,
      updatedAt: cap.updatedAt,
    });
  });

  // ── Embed settings (add-embed-copilot-lane 3.2): the per-agent embed
  // policy — the anonymous switch (deployer opt-in; the platform's global
  // switch must ALSO be on for anonymous to open) and the allowed embedding
  // origins enforced at the ephemeral-mint gate. Same deployer-or-ops gate
  // as the host allowance.
  const originShape = /^https?:\/\/[a-z0-9.-]+(:\d+)?$/;
  app.get("/api/wanxing/v1/console/deployments/:slug/embed-settings", async (req, res) => {
    const who = await ownerGate(req, res);
    if (!who) return;
    const s = store.embedSettingsGet(req.params.slug);
    return ok(res, {
      anonymous: s?.anonymous ?? false,
      origins: s?.origins ?? [],
      updatedBy: s?.updatedBy ?? null,
      updatedAt: s?.updatedAt ?? null,
    });
  });

  app.put("/api/wanxing/v1/console/deployments/:slug/embed-settings", express.json({ limit: "8kb" }), async (req, res) => {
    const who = await ownerGate(req, res);
    if (!who) return;
    const { anonymous, origins } = req.body ?? {};
    if (anonymous !== undefined && typeof anonymous !== "boolean") {
      return res.status(400).json({ error: "anonymous must be a boolean" });
    }
    let nextOrigins;
    if (origins !== undefined) {
      if (!Array.isArray(origins) || origins.length > 20 || origins.some((o) => typeof o !== "string" || o.length > 200)) {
        return res.status(400).json({ error: "origins must be an array of at most 20 origin strings" });
      }
      nextOrigins = origins.map((o) => o.trim().toLowerCase().replace(/\/+$/, ""));
      if (nextOrigins.some((o) => !originShape.test(o))) {
        return res.status(400).json({ error: "each origin must be scheme://host[:port] (http/https)" });
      }
    }
    const by = who.isOps ? "ops" : req.consoleIdentity.email;
    const s = store.embedSettingsSet(req.params.slug, { anonymous, origins: nextOrigins, updatedBy: by });
    say(`console: ${req.params.slug} embed settings (anonymous=${s.anonymous}, origins=${s.origins.length}) by ${by}`);
    return ok(res, { anonymous: s.anonymous, origins: s.origins, updatedBy: s.updatedBy, updatedAt: s.updatedAt });
  });

  // ── Serving plans (add-serving-plans 3.1) — ops credential only ───────────
  // Plans are caller-side money policy on the API lane: issued and adjusted
  // by the ops credential alone; any verified console identity (deployer or
  // otherwise) is refused per the spec's ops gate. Email-first like allowlist
  // add — the caller must already hold a sub2api account.
  const opsOnly = (req, res) => {
    if (requireToken(req)) return true;
    res.status(403).json({ error: "serving plans are managed by the ops credential only" });
    return false;
  };

  // ── deployment memory (add-memory-visibility-console): transparent proxy to
  // fd-memory's platform-seam visibility lane. The rootKey derives from the
  // OWNER-VERIFIED bookkeeping row — a caller can never name an arbitrary
  // root. Unconfigured seam → 503 MEMORY_LANE_UNCONFIGURED (the web hides the
  // affordance); forward failures degrade visibly, never as an empty list.
  const memoryLane = () => (typeof memoryFetch === "function" ? memoryFetch : null);
  app.get("/api/wanxing/v1/console/deployments/:slug/memory", async (req, res) => {
    const who = await ownerGate(req, res);
    if (!who) return;
    const lane = memoryLane();
    if (!lane) {
      return res.status(503).json({ error: { code: "MEMORY_LANE_UNCONFIGURED", message: "fleet memory seam is not configured on this facade" } });
    }
    const rootKey = `d-${who.row.packId}`;
    const q = new URLSearchParams();
    for (const k of ["layer", "scope", "since", "until", "limit", "offset"]) {
      if (req.query[k] !== undefined) q.set(k, String(req.query[k]));
    }
    q.set("rootKey", rootKey);
    try {
      const r = await lane(`/memory?${q.toString()}`);
      const body = await r.text();
      res.status(r.status).type("application/json").send(body);
    } catch (e) {
      res.status(503).json({ error: { code: "MEMORY_LANE_UNREACHABLE", message: String(e?.message || e) } });
    }
  });
  app.post("/api/wanxing/v1/console/deployments/:slug/memory/forget", express.json({ limit: "4kb" }), async (req, res) => {
    const who = await ownerGate(req, res);
    if (!who) return;
    const lane = memoryLane();
    if (!lane) {
      return res.status(503).json({ error: { code: "MEMORY_LANE_UNCONFIGURED", message: "fleet memory seam is not configured on this facade" } });
    }
    const rootKey = `d-${who.row.packId}`;
    try {
      const r = await lane("/forget", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rootKey, path: String(req.body?.path ?? ""), confirm: req.body?.confirm === true }),
      });
      const body = await r.text();
      res.status(r.status).type("application/json").send(body);
    } catch (e) {
      res.status(503).json({ error: { code: "MEMORY_LANE_UNREACHABLE", message: String(e?.message || e) } });
    }
  });

  app.get("/api/wanxing/v1/console/plans", async (req, res) => {
    if (!opsOnly(req, res)) return;
    return ok(res, { plans: store.planList() });
  });

  // ── Line copilot bindings (unify-cross-line-copilot 1.2) ─────────────────
  // Ops-only governance of "which public deployment is a line's OUTWARD
  // copilot". A binding is INTENT, not admission: the effective anonymous
  // tier still comes from the chat face's own gates, so every row reports
  // both and flags the gap — an unopened gate must read as a visible
  // configuration gap, never as a silent trap for the line's visitors.
  const LINE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
  const ACCENT_RE = /^#[0-9a-fA-F]{6}$/;

  // ── Line roster (line-reception-copilot「未绑定是显式缺口」) ──────────────
  // 未绑定的对外线在绑定列表里根本不出现，运营面因此看不见缺口。名册把「该有副驾
  // 的线」声明出来：已绑定的照旧列；没有绑定但属于对外线的判 `missing`；孵化态
  // （无商业面）的判 `not_applicable`——两者必须是不同的判词，不能合并成一种沉默。
  // 名册是**部署配置**（各部署的对外线不同），不是硬编码的产品事实。
  const LINE_ROSTER = String(env.WANXING_COPILOT_LINES || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => LINE_RE.test(s));
  const INCUBATING = String(env.WANXING_COPILOT_INCUBATING_LINES || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => LINE_RE.test(s));

  app.get("/api/wanxing/v1/console/line-copilots", async (req, res) => {
    if (!opsOnly(req, res)) return;
    const out = [];
    for (const b of store.lineCopilotList()) {
      let state = { state: "closed", reason: "resolver_unavailable" };
      if (typeof resolveLineState === "function") {
        state = await resolveLineState(b.line).catch(() => ({ state: "closed", reason: "deployment_source_unavailable" }));
      }
      out.push({
        ...b,
        state: state.state,
        reason: state.reason ?? null,
        agentName: state.agent?.name ?? null,
        effective: state.state === "ready" ? state.anonymous : "closed",
        // intent says anonymous should be open, effect says a visitor without
        // host identity will be asked to log in (or is refused outright)
        gap: b.anonymousIntent === true && state.state === "ready" && state.anonymous !== "open",
      });
    }
    // Roster rows that have no binding: visible gaps, never silent omissions.
    const bound = new Set(store.lineCopilotList().map((b) => b.line));
    for (const line of LINE_ROSTER) {
      if (bound.has(line)) continue;
      out.push({
        line,
        agentSlug: null,
        accent: null,
        anonymousIntent: null,
        updatedBy: null,
        updatedAt: null,
        state: "unbound",
        reason: null,
        agentName: null,
        effective: "closed",
        gap: false,
        missing: true,
        notApplicable: false,
      });
    }
    for (const line of INCUBATING) {
      if (bound.has(line)) continue;
      out.push({
        line,
        agentSlug: null,
        accent: null,
        anonymousIntent: null,
        updatedBy: null,
        updatedAt: null,
        state: "unbound",
        reason: null,
        agentName: null,
        effective: "closed",
        gap: false,
        missing: false,
        notApplicable: true,
      });
    }
    return ok(res, { bindings: out });
  });

  app.put("/api/wanxing/v1/console/line-copilots/:line", express.json({ limit: "4kb" }), async (req, res) => {
    if (!opsOnly(req, res)) return;
    const line = String(req.params.line || "");
    if (!LINE_RE.test(line)) return res.status(400).json({ error: "line must be a slug of 1-32 chars [a-z0-9-]" });
    const agentSlug = typeof req.body?.agentSlug === "string" ? req.body.agentSlug.trim() : "";
    const accent = typeof req.body?.accent === "string" ? req.body.accent.trim() : "";
    if (!agentSlug) return res.status(400).json({ error: "agentSlug required" });
    if (accent && !ACCENT_RE.test(accent)) return res.status(400).json({ error: "accent must be #rrggbb" });

    // Validation is against the deployment ledger SNAPSHOT only (read-only;
    // nothing is ever written back into the sibling packs surface).
    const row = await bookkeeping.resolve(agentSlug).catch(() => null);
    if (!row) {
      return res.status(404).json({ error: { code: "AGENT_NOT_FOUND", message: "no deployment with that slug in the bookkeeping snapshot" } });
    }
    let visibility = null;
    try {
      const r = await registryFetch(`/api/agents${row.agentPath}`);
      if (r.ok) {
        const e = await r.json();
        visibility = e?.visibility === "private" ? "private" : "public";
      }
    } catch { /* best-effort: an unreachable registry cannot prove public */ }
    if (visibility === "private") {
      return res.status(400).json({ error: { code: "AGENT_NOT_PUBLIC", message: "only public deployments can be a line's outward copilot" } });
    }
    if (visibility === null) {
      return res.status(503).json({ error: { code: "AGENT_VISIBILITY_UNKNOWN", message: "registry unreachable — cannot confirm the deployment is public" } });
    }

    const binding = store.lineCopilotSet(line, {
      agentSlug,
      accent,
      anonymousIntent: req.body?.anonymousIntent === true,
      updatedBy: "ops",
    });
    say(`console: line copilot ${line} → ${agentSlug} (anonymous intent ${binding.anonymousIntent})`);
    return ok(res, { binding });
  });

  app.delete("/api/wanxing/v1/console/line-copilots/:line", async (req, res) => {
    if (!opsOnly(req, res)) return;
    const line = String(req.params.line || "");
    if (!LINE_RE.test(line)) return res.status(400).json({ error: "line must be a slug of 1-32 chars [a-z0-9-]" });
    if (!store.lineCopilotDelete(line)) {
      return res.status(404).json({ error: { code: "BINDING_NOT_FOUND", message: "no binding for that line" } });
    }
    say(`console: line copilot ${line} unbound`);
    return ok(res, { line, deleted: true });
  });

  app.put("/api/wanxing/v1/console/plans", express.json({ limit: "4kb" }), async (req, res) => {
    if (!opsOnly(req, res)) return;
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const limitMinutes = Number(req.body?.limitMinutes);
    const note = typeof req.body?.note === "string" ? req.body.note.slice(0, 200) : "";
    if (!email || !/^[^@\s]+@[^@\s]+$/.test(email)) return res.status(400).json({ error: "email required" });
    if (!Number.isInteger(limitMinutes) || limitMinutes < 0 || limitMinutes > 1_000_000) {
      return res.status(400).json({ error: "limitMinutes must be an integer in [0, 1000000]" });
    }
    if (!sub2api || sub2api.degraded()) return res.status(503).json({ error: "billing plane not configured — plans are inactive" });
    let account;
    try {
      account = await sub2api.findUserByEmail(email);
    } catch (e) {
      return res.status(502).json({ error: `billing account lookup failed: ${e.message}` });
    }
    if (!account) {
      return res.status(404).json({
        error: "no sub2api account for that email yet — the caller signs in once at the billing panel (Logto) to create it",
        code: "NO_SUB2API_ACCOUNT",
      });
    }
    const plan = store.planSet(account.userId, limitMinutes, "ops", note, email);
    say(`console: serving plan for ${email} set to ${limitMinutes} min (ref ${plan.planRef})`);
    const used = store.planUsed(account.userId);
    return ok(res, { plan: { ...plan, usedMinutes: used, remainingMinutes: Math.max(0, plan.limitMinutes - used) } });
  });

  // ── Caller self-statement (add-serving-plans 4.1) ──────────────────────────
  // A verified console identity reads ONLY their own statement — the caller is
  // resolved from the identity's email, and this surface has no other-caller
  // parameter at all. The ops token carries no identity: it gets pointed at
  // the plans list. No key material exists on this surface by construction.
  app.get("/api/wanxing/v1/console/my/statement", async (req, res) => {
    if (!(await gate(req, res))) return;
    const email = String(req.consoleIdentity?.email || "").toLowerCase();
    if (!email) return res.status(403).json({ error: "the ops token has no identity — use the plans list" });
    if (!sub2api || sub2api.degraded()) return res.status(503).json({ error: "billing plane not configured" });
    let account = null;
    try {
      account = await sub2api.findUserByEmail(email);
    } catch (e) {
      // A lookup failure is NOT "no account": surface it the way every other
      // billing-plane read on this surface does. Only a null account reads as
      // planless-with-zero-usage.
      return res.status(502).json({ error: `billing account lookup failed: ${e.message}` });
    }
    if (!account) {
      return ok(res, { email, plan: null, usage: { planMinutes: 0, planTurns: 0, legacyMinutes: 0, legacyTurns: 0 } });
    }
    const plan = store.planGet(account.userId);
    const usage = store.callerUsageSummary(account.userId);
    return ok(res, {
      email,
      plan: plan ? {
        planRef: plan.planRef,
        limitMinutes: plan.limitMinutes,
        usedMinutes: usage.planMinutes,
        remainingMinutes: Math.max(0, plan.limitMinutes - usage.planMinutes),
        updatedAt: plan.updatedAt,
      } : null,
      usage,
    });
  });

  // ── Plan requests (add-plan-requests-and-move-statement) ─────────────────
  // "Ask ops for a plan" as a console queue instead of an out-of-band shout.
  // A verified identity submits for itself and lists only its own rows
  // (scoped by the identity's email — the my/statement seam; there is no
  // other-caller parameter on this surface); the ops credential lists the
  // whole queue and is the ONLY adjudicator. Approval top-ups the caller's
  // plan by the requested minutes (a prepaid-bundle renewal), so a request by
  // itself never grants a minute; rejection records the note and issues
  // nothing.
  const PLAN_REQUEST_MIN = 60;
  const PLAN_REQUEST_MAX = 1_000_000;

  app.post("/api/wanxing/v1/console/plan-requests", express.json({ limit: "4kb" }), async (req, res) => {
    if (!(await gate(req, res))) return;
    const email = String(req.consoleIdentity?.email || "").toLowerCase();
    if (!email) return res.status(403).json({ error: "the ops token has no identity — a plan request is submitted by the caller themself" });
    const limitMinutes = Number(req.body?.limitMinutes);
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 200) : "";
    if (!Number.isInteger(limitMinutes) || limitMinutes < PLAN_REQUEST_MIN || limitMinutes > PLAN_REQUEST_MAX) {
      return res.status(400).json({ error: `limitMinutes must be an integer in [${PLAN_REQUEST_MIN}, ${PLAN_REQUEST_MAX}]` });
    }
    // The request is keyed on the caller's sub2api account up front — that is
    // what the eventual plan hangs off — so an identity without one learns
    // it now (the allowlist-shaped 404) rather than at approval time.
    if (!sub2api || sub2api.degraded()) return res.status(503).json({ error: "billing plane not configured — plans are inactive" });
    let account;
    try {
      account = await sub2api.findUserByEmail(email);
    } catch (e) {
      return res.status(502).json({ error: `billing account lookup failed: ${e.message}` });
    }
    if (!account) {
      return res.status(404).json({
        error: "no sub2api account for your identity yet — sign in once at the billing panel (Logto) to create it, then request a plan",
        code: "NO_SUB2API_ACCOUNT",
      });
    }
    const request = store.planRequestAdd(account.userId, email, limitMinutes, note);
    say(`console: plan request ${request.ref} by ${email} for ${limitMinutes} min`);
    return ok(res, { request });
  });

  app.get("/api/wanxing/v1/console/plan-requests", async (req, res) => {
    if (!(await gate(req, res))) return;
    const requests = req.consoleIdentity
      ? store.planRequestList({ email: String(req.consoleIdentity.email || "").toLowerCase() })
      : store.planRequestList();
    return ok(res, { requests, pending: requests.filter((r) => r.status === "pending").length });
  });

  app.put("/api/wanxing/v1/console/plan-requests/:ref", express.json({ limit: "4kb" }), async (req, res) => {
    if (!opsOnly(req, res)) return;
    const status = req.body?.status;
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 200) : "";
    if (status !== "approved" && status !== "rejected") return res.status(400).json({ error: "status must be approved or rejected" });
    const existing = store.planRequestGet(req.params.ref);
    if (!existing) return res.status(404).json({ error: "plan request not found" });
    if (existing.status !== "pending") return res.status(409).json({ error: `plan request already ${existing.status}` });
    let plan = null;
    let request;
    if (status === "approved") {
      // Approval is a TOP-UP: the requested minutes add to the caller's
      // existing cap, so a renewal at the same amount after exhaustion is not
      // a silent no-op. The top-up and the stamp ride ONE transaction (a
      // top-up is not idempotent like the old absolute planSet, so a crash
      // between them could double-credit on retry).
      const approved = store.planRequestApproveTopUp(existing.ref, note);
      if (!approved) return res.status(409).json({ error: "plan request was decided concurrently" });
      plan = approved.plan;
      request = approved.request;
    } else {
      request = store.planRequestDecide(existing.ref, "rejected", "ops", note);
      if (!request) return res.status(409).json({ error: "plan request was decided concurrently" });
    }
    say(`console: plan request ${existing.ref} ${status} by ops${plan ? ` (plan ${plan.planRef} → ${plan.limitMinutes} min for ${existing.email})` : ""}`);
    const used = plan ? store.planUsed(existing.userId) : 0;
    return ok(res, {
      request,
      plan: plan ? { ...plan, usedMinutes: used, remainingMinutes: Math.max(0, plan.limitMinutes - used) } : null,
    });
  });
}
