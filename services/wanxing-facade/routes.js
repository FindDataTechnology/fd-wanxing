// ── Wanxing facade wiring — standalone unit (add-facade-extraction) ──────────
//
// ADR-0014's external front door, extracted from the paas gateway (program
// slice ②) into the Wanxing plane's own deployment: the A2A protocol face
// over the protocol-agnostic kernel and the ops usage view (service
// credential only). The registry stays internal — the facade reaches runtime
// routes through the registry proxy with the platform's own credentials.
// Deployment bookkeeping is read over HTTP (the packs surface's internal API,
// env-repointable). The gateway-mounted era's login-scoped caller-allowlist
// management routes did NOT move: they ride the Yizuo login session this unit
// does not have — the deployer product surface (slice ⑤) rebuilds them; the
// allowlist store and core admission checks are unchanged.

import path from "node:path";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { createWanxingStore } from "./store.js";
import { createWanxingCore, slugFor } from "./core.js";
import { resolve, resolveBase } from "./env.js";
import { createA2aFace, collectPackPages } from "./a2a.js";
import { createClusterFace } from "./cluster.js";
import { createChatFace } from "./chat.js";
import { createBookkeepingCache, diffDeployments } from "./bookkeeping.js";
import { createFleetReporter } from "./fleet-report.js";
import { fetchWithTimeout, timeoutFromEnv, OUTBOUND_TIMEOUT_DEFAULTS } from "./lib/fetchWithTimeout.js";
import { registerConsoleRoutes } from "./console.js";
import { registerOpsOverviewRoute } from "./ops-overview.js";
import { createDeviceFace } from "./devices.js";
import { createFleetRunnersFace } from "./fleet-runners.js";
import { createMailboxFace, newTaskId } from "./mailbox.js";
import { createWorkspaceSeam } from "./workspace.js";
import { createMissionsFace } from "./missions.js";
import { createSelfServiceFace } from "./selfservice.js";
import { registerPrefsRoutes } from "./prefs.js";
import { createCallbackDispatcher } from "./callbacks.js";
import { createLogtoAuth } from "./logto-auth.js";
import { createHash } from "node:crypto";
import { createSub2apiClient } from "./lib/sub2api-admin.js";
import { renderPrometheus } from "./lib/prometheus.js";

// Aggregate the resources read into per-deployer usage (openspec:
// meter-hosted-workspace-disk / deployer-resource-bill). Pure — unit-tested.
// A row's own `deployer` (hosted-workspace storage roots, which are not agents)
// wins; ordinary agent rows fall back to the agent→deployer bookkeeping map.
// Rows with no attributable deployer are dropped (never billed to "someone").
export function attributeResourceUsage(rows, ownerOf) {
  const byDeployer = new Map();
  for (const a of rows) {
    const email = String(a.deployer || "").toLowerCase() || ownerOf.get(a.agent);
    if (!email) continue;
    const e = byDeployer.get(email) ?? { memGbHours: 0, storageGbDays: 0, agents: 0 };
    e.memGbHours += Number(a.mem_gb_hours) || 0;
    e.storageGbDays += Number(a.storage_gb_days) || 0;
    e.agents += 1;
    byDeployer.set(email, e);
  }
  return byDeployer;
}

export function registerWanxingRoutes(app, {
  dataRoot,
  env = process.env,
  // Injection seams for tests.
  fetchImpl = null,
  store: storeOpt = null,
  sub2api: sub2apiOpt = null,
  log: logOpt = null,
}) {
  const store = storeOpt ?? createWanxingStore({ file: path.join(dataRoot, "wanxing.db") });

  // Every outbound address resolves through the declared table (env.js), so the
  // 借用契约's variable list and the code cannot disagree. The empty-string
  // shape is preserved: callers test truthiness, and absent must stay absent.
  const registryUrl = () => resolveBase("facade", "registry", env).value ?? "";
  const registryToken = () => resolve("facade", "registry", env).token ?? "";
  const backendToken = () => resolve("facade", "registryBackend", env).token ?? "";

  const sub2api =
    sub2apiOpt ??
    (resolve("facade", "sub2api", env).token
      ? createSub2apiClient({
          baseUrl: resolve("facade", "sub2api", env).value || "http://127.0.0.1:32080",
          adminKey: resolve("facade", "sub2api", env).token,
          ...(fetchImpl ? { fetchImpl } : {}),
        })
      : null);

  // The share hook resolves a turn's deployer through the bookkeeping
  // snapshot, which is defined below — the late-bound ref breaks the ordering
  // cycle the same way chatFaceRef does for the chat/a2a pair.
  let resolveDeploymentRef = null;
  const core = createWanxingCore({ store, sub2api, resolveDeployment: (slug) => resolveDeploymentRef?.(slug) });

  // Registry outbound is time-bounded (wanxing-contract-hardening 1.1/1.2):
  // a hung registry used to stall the turn path indefinitely. The abort
  // surfaces as the existing structured errors (TimeoutError carries its own
  // -32041 in the turn path; enumeration faces degrade through their stale
  // channels).
  const doFetch = (p, init = {}) =>
    fetchWithTimeout(`${registryUrl()}${p}`, {
      ...init,
      fetchImpl,
      timeoutMs: timeoutFromEnv(env, "WANXING_REGISTRY_TIMEOUT_MS", OUTBOUND_TIMEOUT_DEFAULTS.registry),
      headers: {
        ...(registryToken() ? { Authorization: `Bearer ${registryToken()}` } : {}),
        ...(init.headers ?? {}),
      },
    });

  // Dual internal credentials for runtime forwarding — the same pair the
  // platform's a2a client rides (registry service credential on
  // X-Authorization, deployment backend credential on Authorization).
  const forwardHeaders = () => ({
    "X-Authorization": `Bearer ${registryToken()}`,
    Authorization: `Bearer ${backendToken()}`,
  });

  // ── Deployment bookkeeping over the packs internal API (S0) ────────────────
  // Read-only, service-credential gated (the same registry token the runner
  // rides). Base URL is env-driven and read per call so S1's extraction (and
  // tests) repoint it without touching this module; the loopback default is
  // the marketplace mounted in this same process.
  const packsInternalBase = () =>
    // The loopback default is the marketplace mounted in this same process (a
    // mounting convenience, not a product default) — recorded as such in env.js.
    (resolveBase("facade", "packs", env).value || `http://127.0.0.1:${env.GATEWAY_PORT || 3080}`).replace(/\/+$/, "");
  const packsInternalCall = (p, init = {}) =>
    fetchWithTimeout(`${packsInternalBase()}${p}`, {
      ...init,
      fetchImpl,
      // Packs snapshot fresh/stale windows backstop the enumeration faces;
      // this bound stops a hung packs host from stalling turn-path callers.
      timeoutMs: timeoutFromEnv(env, "WANXING_PACKS_TIMEOUT_MS", OUTBOUND_TIMEOUT_DEFAULTS.packs),
      headers: { Authorization: `Bearer ${registryToken()}`, ...(init.headers ?? {}) },
    });
  const packsInternalFetch = async (p) => {
    let r;
    try {
      r = await packsInternalCall(p);
    } catch {
      throw Object.assign(new Error(`packs internal API unreachable (${p})`), { code: "PACKS_INTERNAL_UNAVAILABLE" });
    }
    if (!r.ok) {
      throw Object.assign(new Error(`packs internal API ${p} -> ${r.status}`), { code: "PACKS_INTERNAL_UNAVAILABLE" });
    }
    return r.json();
  };

  // Slug resolution and the catalog read the bookkeeping snapshot cache
  // (add-wanxing-deployments-cache): TTL refresh + single-flight, slug Map
  // for O(1) turns, stale-on-hiccup with a hard window for enumeration
  // faces. diffDeployments is re-exported for the fleet observer (fd-wanxing
  // slice ③ reuses it by minimal copy until slice ② converges the two).
  const bookkeeping = createBookkeepingCache({
    fetchRows: async () => (await packsInternalFetch("/api/packs/internal/deployments")).deployments ?? [],
    ttlMs: 15_000,
    hardStaleMs: 300_000,
    onRefresh: (diff) => {
      const n = diff.added.length + diff.removed.length + diff.changed.length;
      if (n) console.log(`[wanxing] bookkeeping diff: +${diff.added.length} -${diff.removed.length} ~${diff.changed.length}`);
    },
  });
  const resolveDeployment = (slug) => (slug ? bookkeeping.resolve(slug) : Promise.resolve(null));
  resolveDeploymentRef = resolveDeployment;
  const listDeployments = async () =>
    (await bookkeeping.rows()).map((d) => ({
      slug: slugFor(d.agentPath),
      agentPath: d.agentPath,
      packId: d.packId,
      agentId: d.agentId,
      // Owner of record (fix-wanxing-fleet-summary-scope): the fleet summary
      // scopes a verified identity to the deployments it made.
      deployedBy: d.deployedBy ?? null,
      // Published pack version — the catalog's `version` source
      // (root-cause-catalog-fanout): the registry entry's own version field is
      // stale for 24 of 45 entries while this matches metadata.packVersion
      // 34/34 on the deployed set.
      version: d.version ?? null,
    }));

  // Cross-process fleet reporting (add-fleet-event-backbone 6.3): the facade
  // reports admission/settlement toward the Wanxing observer while it still
  // lives here — slice ② replaces this with the in-process store write.
  const fleetReporter = createFleetReporter({
    url: resolve("facade", "observer", env).value ?? "",
    token: resolve("facade", "observer", env).token ?? "",
    source: "facade",
    fetchImpl: fetchImpl ?? undefined,
    // Disk spool (wanxing-contract-hardening 3.1): unconfirmed events survive
    // a restart; the file lives beside the store at the data root.
    spoolPath: path.join(dataRoot, "fleet-spool.jsonl"),
    log: (m) => console.warn(`[wanxing:fleet] ${m}`),
  });
  fleetReporter.start();

  // Console management surface (⑤ increment 1): token-gated for now — the
  // console credential is the ingest token the web face already holds; the
  // Logto identity increment replaces the gate, not the routes.
  // The console credential is the observer service token, with a self-config
  // override that belongs to THIS deployment (not a borrowed upstream).
  const consoleToken = () => resolve("facade", "observer", env).token || env.WANXING_CONSOLE_TOKEN || "";
  const logtoAuth = createLogtoAuth({
    endpoint: env.WANXING_LOGTO_ENDPOINT || "",
    appId: env.WANXING_LOGTO_APP_ID || "",
    allowlist: env.WANXING_CONSOLE_ALLOWLIST || "",
    // Embed lane (add-embed-copilot-lane D3): product-line SPA clients of the
    // same tenant whose host-relayed ID tokens the chat lane additionally
    // accepts. Console gates never use this list.
    embedAudiences: env.WANXING_EMBED_AUDIENCES || "",
    fetchImpl: fetchImpl ?? undefined,
  });
  // Line copilot bindings (unify-cross-line-copilot 1.2): the console reports
  // intent vs EFFECT, and the effect lives where the admission gates do — so
  // the chat face is referenced late-bound, exactly like chatability below.
  let chatFaceRef = null;
  // The a2a face is created below; its enumeration snapshot is late-bound the
  // same way so the console reads ONE registry list instead of one read per
  // deployment.
  let entrySnapshotRef = null;
  // Fleet-read forwarding (add-console-session-continuity): the browser face
  // brings an identity, the facade swaps in the observer service credential.
  // The same seam now also feeds the public sanitized ops overview consumed by
  // the wanxing-console Facet pack dashboard (ops-overview.js).
  const observerFetch = (() => {
    const observerUrl = () => resolveBase("facade", "observer", env).value ?? "";
    const observerToken = () => resolve("facade", "observer", env).token ?? "";
    return async (p, init = {}) => {
      const base = observerUrl();
      const tok = observerToken();
      if (!base || !tok) throw Object.assign(new Error("observer url/token not configured"), { status: 503 });
      return (fetchImpl ?? fetch)(`${base}${p}`, {
        ...init,
        headers: { ...(init.headers ?? {}), ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
      });
    };
  })();
  registerConsoleRoutes(app, {
    requireToken: (req) => {
      const t = consoleToken();
      return Boolean(t) && req.headers.authorization === `Bearer ${t}`;
    },
    logtoAuth,
    bookkeeping,
    store,
    // Pricing defaults for pending rows that predate frozen per-row rates; the
    // SAME config /status and the settlement path use.
    rates: core.config,
    sub2api,
    registryFetch: doFetch,
    // Enumeration snapshot (root-cause-catalog-fanout): late-bound below, after
    // the a2a face that owns the cache exists.
    snapshotEntries: () => (entrySnapshotRef ? entrySnapshotRef.snapshotEntries() : Promise.resolve(null)),
    enumerationEntry: (row) => (entrySnapshotRef ? entrySnapshotRef.enumerationEntry(row) : row),
    // A pause/resume written here must be visible on the next read (the console
    // promises exactly that); the other door's writes keep the TTL lag.
    invalidateEntrySnapshot: () => entrySnapshotRef?.invalidateEntrySnapshot(),
    // Service-config proxy (agent-service-config): raw pass-through so the
    // packs surface's status codes (403/400 MODEL_LANE_REJECTED/503) reach
    // the browser verbatim.
    packsInternalFetch: packsInternalCall,
    observerFetch,
    // Fleet-memory platform seam (add-memory-visibility-console): the browser
    // brings a verified identity, the facade swaps in the fd-memory platform
    // credential. Null when unconfigured — the console memory faces then
    // respond 503 MEMORY_LANE_UNCONFIGURED and the web hides the affordance.
    memoryFetch: (() => {
      // Both spellings resolve here and in memory.js through ONE table
      // (services/wanxing-facade/env.js). Before this, the chat lane accepted
      // CELL_MEMORY_URL while this face accepted only FD_MEMORY_URL — a
      // deployment configured the other way had a working chat lane and a 503
      // memory page, which reads as "not configured" when it was configured.
      const mem = () => resolveBase("facade", "memory", env);
      const memUrl = () => mem().value ?? "";
      const memToken = () => mem().token ?? "";
      if (!memUrl() || !memToken()) return null;
      return async (p, init = {}) =>
        (fetchImpl ?? fetch)(`${memUrl()}${p}`, {
          ...init,
          headers: { ...(init.headers ?? {}), Authorization: `Bearer ${memToken()}` },
        });
    })(),
    // Line copilot bindings (unify-cross-line-copilot 1.2): late-bound — the
    // chat face is created after this registration and owns the gates.
    resolveLineState: (line) =>
      chatFaceRef ? chatFaceRef.lineState(line) : Promise.resolve({ state: "closed", reason: "facade_not_ready" }),
    log: logOpt ?? ((m) => console.log(`[wanxing:console] ${m}`)),
  });
  // Public, anonymous, sanitized read plane for the wanxing-console Facet
  // pack dashboard. No credential is forwarded to the browser; only aggregate
  // counts and sanitized workload / managed-object readings are published.
  registerOpsOverviewRoute(app, {
    observerFetch,
    publicBaseUrl: env.WANXING_PUBLIC_BASE_URL || "https://wanxing.finddatatech.cloud",
    log: logOpt ?? ((m) => console.log(`[wanxing:ops-overview] ${m}`)),
  });

  // ── Desktop seat pairing (add-desktop-fleet-runner ③) ─────────────────────
  // Same dual gate as the console face; the ingest forward builds its own
  // observer POST (the console observerFetch is GET-shaped).
  const deviceGate = async (req, res) => {
    const t = consoleToken();
    if (t && req.headers.authorization === `Bearer ${t}`) return true;
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const ident = logtoAuth ? await logtoAuth.verifyIdToken(token).catch(() => null) : null;
    if (ident) {
      req.consoleIdentity = ident;
      return true;
    }
    res.status(401).json({ error: "console credential or verified identity required" });
    return false;
  };
  const observerPost = (() => {
    const observerUrl = () => resolveBase("facade", "observer", env).value ?? "";
    const observerToken = () => resolve("facade", "observer", env).token ?? "";
    return async (p, init = {}) => {
      const base = observerUrl();
      const tok = observerToken();
      if (!base || !tok) throw Object.assign(new Error("observer url/token not configured"), { status: 503 });
      return (fetchImpl ?? fetch)(`${base}${p}`, {
        ...init,
        headers: {
          ...(init.headers ?? {}),
          Authorization: `Bearer ${tok}`,
        },
      });
    };
  })();
  const deviceFace = createDeviceFace({
    store,
    gate: deviceGate,
    observerCall: observerPost,
    publicBase: () => (env.WANXING_PUBLIC_BASE_URL || "").replace(/\/+$/, ""),
    log: (m) => console.log(`[wanxing:devices] ${m}`),
  });
  deviceFace.register(app);

  // ── Fleet runners status face (Wanxing fleet runner) ──────────────────────
  // Ops-managed discovery for cloud/local `wanxing-fleet-runner` processes.
  // Profiles come from WANXING_FLEET_RUNNERS; this face only probes their
  // /status endpoints. Service credential (ops) always passes; Logto console
  // identities need to be listed in WANXING_FLEET_RUNNER_ADMINS so a
  // multi-tenant deployer never sees another customer's runner topology.
  const fleetRunnerGate = async (req, res) => {
    if (!(await deviceGate(req, res))) return false;
    if (!req.consoleIdentity) return true;
    const admins = String(env.WANXING_FLEET_RUNNER_ADMINS || "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    const email = String(req.consoleIdentity.email || "").toLowerCase();
    if (admins.includes(email)) return true;
    res.status(403).json({ error: "fleet runners are ops-managed; add this email to WANXING_FLEET_RUNNER_ADMINS to view them" });
    return false;
  };
  const fleetRunnersFace = createFleetRunnersFace({
    env,
    gate: fleetRunnerGate,
    fetchImpl,
    log: (m) => console.log(`[wanxing:fleet-runners] ${m}`),
  });
  fleetRunnersFace.register(app);

  // ── Desktop seat mailbox (add-desktop-fleet-runner ④) ─────────────────────
  // Same per-seat credential the telemetry forward checks (the wxdesk- token
  // handed out at pairing); the pull/result routes ride the fleet prefix so
  // the seat's runner needs only the one base URL it already reports through.
  const seatAuth = (req) => {
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!token.startsWith("wxdesk-")) return null;
    const row = store.deviceByTokenHash(createHash("sha256").update(token).digest("hex"));
    return row ? { runnerId: row.runner_id } : null;
  };
  const mailboxFace = createMailboxFace({
    store,
    gate: deviceGate,
    seatAuth,
    log: (m) => console.log(`[wanxing:mailbox] ${m}`),
  });
  mailboxFace.register(app);

  // Caller-preferences face (add-caller-preferences): caller-key authenticated
  // (the same billing gate the A2A door runs), and the completion-callback
  // dispatcher with its bounded retry ladder.
  const callbacks = createCallbackDispatcher({
    store,
    ...(fetchImpl ? { fetchImpl } : {}),
    log: (m) => console.log(`[wanxing:callbacks] ${m}`),
    auditFile: path.join(dataRoot, "callback-audit.jsonl"),
  });
  registerPrefsRoutes(app, { core, store, log: (m) => console.log(`[wanxing:prefs] ${m}`) });

  // Chat lane (add-agent-chat-lane): the a2a face owns agentState (registry
  // entry cache) and the chat face needs it, while the a2a face's catalog
  // marker needs the chat face's chatability — the late-bound ref breaks the
  // cycle without changing either face's shape.
  // Cluster units (add-cluster-service-unit): the composite face resolves
  // against the a2a face's index/entry cache/member-turn core, while the a2a
  // face's catalog marker names the unit's endpoint — the late-bound ref
  // breaks the cycle the same way chatFaceRef does.
  let clusterRef = null;
  const face = createA2aFace({
    core,
    resolveDeployment,
    listDeployments,
    hardStale: () => bookkeeping.hardStale(),
    ensureFresh: () => bookkeeping.poke(),
    // The instant the deployment snapshot behind a status was taken
    // (close-wanxing-domain-linkage D2). status_as_of reports THIS rather than
    // Date.now(), so a consumer can tell a fresh "idle" from a frozen
    // "unknown". Derived from stalenessMs() instead of adding an accessor to
    // bookkeeping.js: that module has a "minimal copy" twin in the observer,
    // and every method added there is one more thing both copies must agree on.
    snapshotAt: () => {
      const age = bookkeeping.stalenessMs();
      return Number.isFinite(age) ? Date.now() - age : null;
    },
    report: (ev) => fleetReporter.report(ev),
    forwardHeaders,
    registryFetch: doFetch,
    // Curated public status aggregate (wanxing-first-visitor 3.1): pending
    // settlements from the usage ledger — count + usd, nothing else exposed.
    settlementPending: () => store.usagePendingUsd(core.config),
    // The effective API-lane rate the settlement path actually uses (same
    // cfg the core bills with) — published on the status endpoint so the web
    // can state what serving costs (wanxing-vision-program P0).
    ratePerMin: core.config.ratePerMin,
    tokenRateUsd: core.config.tokenRateUsd,
    cpuRateUsd: core.config.cpuRateUsd,
    // Caller preferences (add-caller-preferences): the derived external
    // context carries the caller's reap window; a finished turn fires the
    // caller's completion callback (fire-and-forget, beside settlement).
    getReapWindow: (caller, slug) => store.prefsGet(caller.userId, slug)?.reapMinutes ?? null,
    // Mission attribution is bound to the mission owner: a caller cannot
    // inflate another account's mission spend (and cap) by tagging its context.
    missionOwnedBy: (missionId, caller) => {
      const m = store.missionGet(missionId);
      return Boolean(m) && Number(m.ownerId) === Number(caller.userId);
    },
    onTurnComplete: (turn) => callbacks.dispatch(turn),
    chatability: (state) => (chatFaceRef ? chatFaceRef.chatable(state) : false),
    config: {
      // Runtime route through the registry proxy (ADR-0004's distribution
      // plane) — the facade never addresses runner origins directly.
      agentUrlFor: (agentPath) => `${registryUrl()}/agent${agentPath}/`,
      // The turn's own budget (see lib/fetchWithTimeout.js: control-plane
      // bounds are seconds, a turn is minutes). The send face forwards with
      // THIS deadline instead of inheriting undici's 300 s headersTimeout,
      // which used to arrive as a bare `fetch failed` → -32032.
      turnTimeoutMs: timeoutFromEnv(env, "WANXING_TURN_TIMEOUT_MS", OUTBOUND_TIMEOUT_DEFAULTS.turn),
      // Desktop-seat targets (add-desktop-fleet-runner ④): resolves the
      // seat's runner id when the entry is marked desktop_seat — the A2A
      // face then deposits the turn in the seat's mailbox instead of
      // proxying to an origin that is unreachable by design.
      seatTargetFor: async (agentPath) => {
        try {
          const r = await doFetch(`/api/agents${agentPath}`);
          if (!r.ok) return null;
          const entry = await r.json();
          return entry?.metadata?.desktop_seat === true && entry?.metadata?.runner_id ? entry.metadata.runner_id : null;
        } catch {
          return null; // registry hiccup → the normal proxy path (which will fail loudly)
        }
      },
      mailboxEnqueue: ({ runnerId, agentPath, text, callerEmail }) => {
        const taskId = newTaskId();
        store.mailboxEnqueue({ id: taskId, runnerId, agentPath, text, callerEmail, now: Date.now() });
        return taskId;
      },
    },
    ...(fetchImpl ? { upstreamFetch: fetchImpl } : {}),
    // Catalog signals (add-catalog-facets): the facet packs browse. The API
    // caps a page at 100 rows, so read every page — a single page silently
    // dropped deployed packs whose category lived beyond row 100
    // (polish-wanxing-first-visit 4.0).
    packsBrowseFetch: () => collectPackPages((page) => packsInternalFetch(`/api/packs?pageSize=100&page=${page}`)),
    // 萬星侧策展兜底（polish-wanxing-first-visit 4.1）：私有/未列出 pack 对
    // 服务凭据不可见，其 category/featured 只能由本仓补。
    curationOverrides: (() => {
      try {
        return JSON.parse(readFileSync(new URL("./curation-overrides.json", import.meta.url), "utf8"));
      } catch {
        return null; // absent file = no fallback, never a boot failure
      }
    })(),
    // Cluster index (add-cluster-catalog-grouping): the public pack detail,
    // fetched only for multi-agent browse rows — the `cluster` declaration
    // lives in the manifest, which the browse row does not carry.
    packsDetailFetch: (id) => packsInternalFetch(`/api/packs/${encodeURIComponent(id)}`),
    usageTurnsByAgent: (sinceMs) => store.usageTurnsByAgent(sinceMs),
    // The unit endpoint on the cluster marker (add-cluster-service-unit):
    // late-bound so the two faces can be created in dependency order.
    clusterUnits: async () => (clusterRef ? clusterRef.units() : []),
  });
  const clusterFace = createClusterFace({
    core,
    a2a: {
      agentState: (slug) => face.agentState(slug),
      entryFor: (slug) => face.entryFor(slug),
      clusterMap: () => face.clusterMap(),
      runMemberTurn: (args) => face.runMemberTurn(args),
    },
    listDeployments,
    hardStale: () => bookkeeping.hardStale(),
    ensureFresh: () => bookkeeping.poke(),
    report: (ev) => fleetReporter.report(ev),
    env,
    log: (m) => console.log(`[wanxing:cluster] ${m}`),
  });
  clusterFace.register(app);
  clusterRef = clusterFace;
  face.register(app);
  entrySnapshotRef = face;

  const chatFace = createChatFace({
    core,
    store,
    logto: logtoAuth,
    agentState: (slug) => face.agentState(slug),
    resolveDeployment,
    forwardHeaders,
    // Visitor matters (matter-threads V2): the chat page's "我的事项" panel
    // reads the visitor's own matters through the packs internal surface —
    // scoped by the SAME opaque visitor scope the chat turns carry, so the
    // panel and the reception's tool face see exactly the same set.
    mattersList: async ({ packId, agentId, visitorScope }) => {
      const r = await packsInternalCall(
        `/api/packs/internal/matters/${encodeURIComponent(packId)}/${encodeURIComponent(agentId)}?visitor_scope=${encodeURIComponent(visitorScope)}`,
      );
      const doc = await r.json().catch(() => null);
      if (!r.ok) throw Object.assign(new Error(doc?.error || `matters ${r.status}`), { status: r.status });
      return doc.matters ?? [];
    },
    hostSettle: async ({ packId, agentId, usageId, minutes, rateUsdPerMin }) => {
      const r = await packsInternalCall(
        `/api/packs/internal/deployments/${encodeURIComponent(packId)}/${encodeURIComponent(agentId)}/host-settle`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ usage_id: usageId, minutes, rate_usd_per_min: rateUsdPerMin }),
        },
      );
      const doc = await r.json().catch(() => null);
      if (!r.ok) throw Object.assign(new Error(doc?.error || `host-settle ${r.status}`), { status: r.status });
      return doc;
    },
    // Mediated connector identity (paas add-served-agent-connector-access D3):
    // the facade registers who this turn is on the platform's internal face,
    // before the first tool call can fire. Only the scope crosses — the raw sub
    // stays here, which is the whole point of the hash (chat.js's own rule).
    // `actor: null` is a positive "this visitor has no identity" (anon tier);
    // the platform refuses an ABSENT registration but falls back visibly for a
    // null one, so the two must not be collapsed into "don't call".
    registerConnectorActor: async ({ packId, agentId, agentPath, scope, actor }) => {
      const r = await packsInternalCall(
        `/api/packs/internal/visitor-actor/${encodeURIComponent(packId)}/${encodeURIComponent(agentId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // `actor` MUST be sent even when null: the route rejects a body that
          // omits the key rather than reading silence as "no identity".
          body: JSON.stringify({ scope, actor, ...(agentPath ? { agent_path: agentPath } : {}) }),
        },
      );
      const doc = await r.json().catch(() => null);
      if (!r.ok) throw Object.assign(new Error(doc?.error || `visitor-actor ${r.status}`), { status: r.status });
      return doc;
    },
    sub2api,
    subsidyKey: env.WANXING_SUBSIDY_KEY || "",
    // Dedicated subsidy account (deploy decision 2026-10-09): the account
    // id configured directly — no key credential exists for it (upstream has
    // no admin-side key minting) and none is needed; wins over the key.
    subsidyUserId: Number(env.WANXING_SUBSIDY_USER_ID) || null,
    chat: {
      subsidyEnabled: /^(1|true|yes)$/i.test(String(env.WANXING_CHAT_SUBSIDY_ENABLED || "")),
      subsidyDailyMinutes: Number(env.WANXING_CHAT_SUBSIDY_DAILY_MINUTES || 10),
      rpmMax: Number(env.WANXING_CHAT_RPM || 6),
      // Embed lane (add-embed-copilot-lane): anonymous is double-gated — this
      // global switch AND the per-agent deployer switch (wanxing_embed_settings,
      // managed on the console face). No embedSecret = anonymous inert.
      embed: {
        anonEnabled: /^(1|true|yes)$/i.test(String(env.WANXING_CHAT_ANON_ENABLED || "")),
        anonDailyMinutes: Number(env.WANXING_CHAT_ANON_DAILY_MINUTES || 3),
        embedSecret: env.WANXING_EMBED_SECRET || "",
        embedOrigins: String(env.WANXING_EMBED_ORIGINS || "").split(","),
        embedTtlMs: Number(env.WANXING_EMBED_TTL_MS || 24 * 3600_000),
        mintRpmMax: Number(env.WANXING_EMBED_MINT_RPM || 10),
      },
    },
    report: (ev) => fleetReporter.report(ev),
    config: {
      agentUrlFor: (agentPath) => `${registryUrl()}/agent${agentPath}/`,
    },
    ...(fetchImpl ? { upstreamFetch: fetchImpl } : {}),
  });
  chatFaceRef = chatFace;
  chatFace.register(app);

  // Missions (add-mission-definitions): the M2 task-definition face — the
  // four-tuple store, the planner dispatch over the same agent lane the a2a
  // face forwards through, the epoch writeback, and the console missions
  // routes. Planner slug is env-driven; unconfigured degrades visibly (the
  // console list answers plannerConfigured:false, submit refuses 503).
  const publicBase = () => (env.WANXING_PUBLIC_BASE_URL || "").replace(/\/+$/, "");
  // Terminal-mission notification (the "morning report"): one webhook, inert
  // when unset, fired beside the transition (never blocking it). The planner
  // does not have to bind a channel of its own.
  const missionNotifyUrl = String(env.WANXING_MISSION_NOTIFY_URL || "").trim();
  const notifyMission = missionNotifyUrl
    ? (mission, { status, note }) => {
        const doFetch = fetchImpl ?? fetch;
        const summary = mission.report?.summary ?? note ?? "";
        void doFetch(missionNotifyUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(env.WANXING_MISSION_NOTIFY_TOKEN ? { Authorization: `Bearer ${env.WANXING_MISSION_NOTIFY_TOKEN}` } : {}),
          },
          body: JSON.stringify({
            text: `mission ${mission.id} ${status}: ${String(summary).slice(0, 500)} (spent ${store.missionSpent(mission.id)} min)`,
            mission: { id: mission.id, owner: mission.ownerEmail, status, summary, spentMinutes: store.missionSpent(mission.id) },
          }),
        }).catch(() => {});
      }
    : null;
  const missionsFace = createMissionsFace({
    store,
    core,
    resolveDeployment,
    forwardHeaders,
    config: {
      agentUrlFor: (agentPath) => `${registryUrl()}/agent${agentPath}/`,
      writebackUrlFor: (missionId) => `${publicBase()}/api/wanxing/v1/missions/${missionId}/writeback`,
    },
    report: (ev) => fleetReporter.report(ev),
    notify: notifyMission,
    env,
    ...(fetchImpl ? { upstreamFetch: fetchImpl } : {}),
    log: (m) => console.log(`[wanxing:missions] ${m}`),
  });
  missionsFace.register(app, {
    requireToken: (req) => {
      const t = consoleToken();
      return Boolean(t) && req.headers.authorization === `Bearer ${t}`;
    },
    logtoAuth,
    sub2api,
  });
  // Window watchdog (design D5): a live mission past its windowEnd is failed by
  // the system, so it never waits on a planner that may not wake again.
  // pkt-001: a dead store at boot must not crash liveness — the watchdog
  // retries on its interval and /readyz reports the store down meanwhile.
  try { missionsFace.sweepExpired(); } catch (e) { console.error(`[wanxing-facade] boot mission sweep deferred: ${String(e?.message ?? e)}`); }
  const missionWatchdog = setInterval(() => {
    try { missionsFace.sweepExpired(); } catch (e) { console.error(`[wanxing-facade] mission sweep deferred: ${String(e?.message ?? e)}`); }
  }, 5 * 60_000);
  missionWatchdog.unref?.();

  // Deployer self-service (add-deployer-self-service, M3 ①): the console's
  // "deploy my agent" flow — facet packs surface under the verified identity,
  // deploy forwarding, and the share card. Unconfigured channel degrades 503.
  const selfService = createSelfServiceFace({
    store,
    sub2api,
    logtoAuth,
    listDeployments,
    // The share card reads deployment truth from the same two sources as the
    // chat lane: the bookkeeping row (owner) and the a2a face's registry view.
    resolveDeployment,
    agentState: face.agentState,
    // Preflight evidence rides the existing fleet reporter (spool-backed).
    report: (ev) => fleetReporter.report(ev),
    requireToken: (req) => {
      const t = consoleToken();
      return Boolean(t) && req.headers.authorization === `Bearer ${t}`;
    },
    env,
    ...(fetchImpl ? { fetchImpl } : {}),
    subsidyOpen: () =>
      /^(1|true|yes)$/i.test(String(env.WANXING_CHAT_SUBSIDY_ENABLED || "")) &&
      Boolean(Number(env.WANXING_SUBSIDY_USER_ID) || env.WANXING_SUBSIDY_KEY) &&
      Boolean(sub2api && !sub2api.degraded()),
    usdRates: { tokenRateUsd: core.config.tokenRateUsd, cpuRateUsd: core.config.cpuRateUsd },
    log: (m) => console.log(`[wanxing:selfservice] ${m}`),
  });
  selfService.register(app);

  // ── Ops usage view (spec: the ops board shows both dimensions) ────────────
  // The extracted unit has no login session: the service credential (the
  // registry token, the same one the ops console rides) is the only door.
  app.get("/api/wanxing/v1/ops/usage", (req, res) => {
    const token = registryToken();
    if (!token || req.headers.authorization !== `Bearer ${token}`) {
      return res.status(401).json({ error: "service credential required" });
    }
    res.json(store.usageBoard(core.config));
  });

  // Per-turn lineage read (reconcile-turn-economics): the reconciliation probe
  // needs each settled turn's idem_key/context_id and token breakdown to join
  // its observer turn_ended. Additive, ops-gated, read-only; touches no shape
  // an external consumer relies on (unlike /ops/usage, which the cross-line
  // board consumes).
  app.get("/api/wanxing/v1/ops/turns", (req, res) => {
    const token = registryToken();
    if (!token || req.headers.authorization !== `Bearer ${token}`) {
      return res.status(401).json({ error: "service credential required" });
    }
    const since = Number.parseInt(String(req.query.since ?? "0"), 10) || 0;
    const limit = Math.min(Math.max(Number.parseInt(String(req.query.limit ?? "200"), 10) || 200, 1), 1000);
    res.json({ turns: store.usageRecentTurns({ since, limit }) });
  });

  // Deep health probe (unify-wanxing-a2a-face 3.3): the borrowed
  // dependencies each report under a bounded wait — the probe itself must
  // never hang on a dead upstream (its own AbortSignal timeout, well under
  // a second per dependency, raced against the whole answer). A degraded
  // dependency degrades the response, never 500s it: /healthz stays a
  // liveness truth ("process is up", HTTP 200) plus an honest dependency
  // appendix. /readyz (pkt-001) is the readiness gate built on the same probe.
  const PROBE_MS = 900;
  const probe = (label, fn) =>
    fn()
      .then((detail) => {
        const d = detail ?? {};
        const ok = d.ok !== false; // explicit ok:false wins (selfCheck's verdict)
        return { name: label, ok, ...(d.ok === false ? { error: String(d.reason || d.error || "refused").slice(0, 120) } : d) };
      })
      .catch((e) => ({ name: label, ok: false, error: String(e?.message || e).slice(0, 120) }));
  const within = (p) => {
    let timer;
    const timeout = new Promise((r) => {
      timer = setTimeout(() => r({ ok: false, error: "probe timeout" }), PROBE_MS);
      timer.unref?.();
    });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
  };
  // `packsLive` opts out of the cached bookkeeping snapshot: readiness must
  // see a packs outage even when a warm cache would still serve stale rows.
  const probeDependencies = async ({ packsLive = false } = {}) => {
    const [sub2apiState, registryState, packsState] = await Promise.all([
      sub2api && typeof sub2api.selfCheck === "function"
        ? within(probe("sub2api", () => sub2api.selfCheck()))
        : Promise.resolve(sub2api
            ? { name: "sub2api", ok: true, note: "probe seam without selfCheck" }
            : { name: "sub2api", ok: false, error: "not configured" }),
      within(
        probe("registry", () =>
          doFetch("/healthz", { signal: AbortSignal.timeout(PROBE_MS) }).then((r) =>
            // reachable = any HTTP answer (a 404 from an older registry is
            // still "the registry is up"); 5xx and transport errors degrade.
            r.status < 500 ? { ok: true, status: r.status } : { ok: false, error: `status ${r.status}` },
          ),
        ),
      ),
      within(
        probe("packs", async () => {
          if (packsLive) {
            await packsInternalFetch("/api/packs/internal/deployments");
            return { ok: true };
          }
          const rows = await bookkeeping.rows(); // cached snapshot — no live fetch
          return { ok: Array.isArray(rows) && rows.length >= 0, cached_rows: rows.length };
        }),
      ),
    ]);
    return [sub2apiState, registryState, packsState];
  };
  const probeOwnStore = () => {
    try {
      const r = typeof store.ping === "function" ? store.ping() : { ok: true };
      const ok = r?.ok !== false;
      return { name: "store", ok, ...(ok ? {} : { error: String(r?.error || "unavailable").slice(0, 120) }) };
    } catch (e) {
      return { name: "store", ok: false, error: String(e?.message || e).slice(0, 120) };
    }
  };
  const readinessChecks = async () => {
    const [storeCheck, dependencies] = await Promise.all([Promise.resolve(probeOwnStore()), probeDependencies({ packsLive: true })]);
    const checks = [storeCheck, ...dependencies];
    const ok = checks.every((c) => c.ok);
    const reasons = checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.error || "unavailable"}`);
    return { ok, checks, reasons };
  };

  app.get("/healthz", async (_req, res) => {
    const dependencies = await probeDependencies();
    const ok = dependencies.every((d) => d.ok);
    res.json({ ok, liveness: "alive", dependencies });
  });

  // Readiness gate for rolling upgrades (pkt-001): while a dependency (the
  // facade's own store / sub2api / registry / packs) is down, liveness stays
  // 200 and readiness answers 503 naming the failed checks — the scheduler
  // keeps the pod out of rotation instead of restarting it, and readiness
  // returns to 200 by itself once the dependency answers again.
  app.get("/readyz", async (_req, res) => {
    const r = await readinessChecks();
    res.status(r.ok ? 200 : 503).json({ ok: r.ok, checks: r.checks, reasons: r.reasons, checked_at: Date.now() });
  });

  // Prometheus scrape face (pkt-001; text format 0.0.4): process liveness /
  // readiness plus per-dependency check gauges. Lease / queue-depth / cold-wake
  // metrics belong to fleet-observer (it owns leases and hourly rollups).
  app.get("/metrics", async (_req, res) => {
    const r = await readinessChecks();
    const body = renderPrometheus([
      { name: "wanxing_facade_up", help: "wanxing-facade liveness (1 = process alive)", type: "gauge", value: 1 },
      { name: "wanxing_facade_ready", help: "wanxing-facade readiness (1 = all dependency checks ok)", type: "gauge", value: r.ok ? 1 : 0 },
      ...r.checks.map((c) => ({
        name: "wanxing_facade_check_ok",
        help: "Per-dependency readiness check (1 = ok, 0 = failed)",
        type: "gauge",
        value: c.ok ? 1 : 0,
        labels: { check: c.name },
      })),
    ]);
    res.set("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    res.status(200).send(body);
  });

  // Pending-settlement sweep: retries everything the turn path could not
  // settle inline (sub2api hiccup, process restart). Row ids are the
  // deduction idempotency keys, so a sweep is always safe to re-run. Rows the
  // sweep settles report to the fleet observer with the same deterministic
  // event id the inline path used — at most one lands either way.
  const sweepOnce = async () => {
    const before = store.usagePending(); // { id, agent_slug, minutes_billed, rate_usd, … }
    await core.settlePending((row) => chatFace.settleChatRow(row));
    const stillPending = new Set(store.usagePending().map((r) => r.id));
    for (const row of before) {
      if (stillPending.has(row.id)) continue;
      fleetReporter.report({
        kind: "settled",
        agent: row.agent_slug,
        payload: {
          minutes_billed: row.minutes_billed,
          usd: Number((row.minutes_billed * row.rate_usd).toFixed(4)),
          settlement_status: "settled",
          swept: true,
          ...(row.mission_id ? { mission_id: row.mission_id } : {}),
          ...(row.channel === "chat" ? { channel: "chat", settler: row.settler } : {}),
        },
        id: `facade-${row.id}`,
      });
    }
    // Pending settlement is a LIVE fact, not a 24h event window: report the
    // whole ledger's pending aggregate every pass so the observer never drops
    // a row that merely outlived the board's event window. One pricing truth
    // (usagePendingUsd) with /status and the console bill.
    const pending = store.usagePendingUsd(core.config);
    fleetReporter.report({
      kind: "settlement_pending",
      agent: "facade",
      payload: { count: pending.count, usd: pending.usd, unpriced: pending.unpriced },
      id: `pending-${Math.floor(Date.now() / 60_000)}`,
    });
    // Mission spend is the same live ledger fact: settled+pending, deduped by
    // idempotency key, all-time — the caliber the cost cap enforces. The board
    // reads the latest aggregate so a >24h mission cannot under-report.
    const missionSpend = store.missionSpentByMission();
    fleetReporter.report({
      kind: "mission_spend",
      agent: "facade",
      payload: { missions: missionSpend },
      id: `mspend-${Math.floor(Date.now() / 60_000)}`,
    });
  };
  const sweep = setInterval(() => void sweepOnce().catch(() => {}), 60_000);
  sweep.unref?.();
  void core.settlePending((row) => chatFace.settleChatRow(row)).catch(() => {});

  // Deployer resource collection (add-residency-resource-billing 3.3): OFF by
  // default. When WANXING_BILL_COLLECT=1, each run settles yesterday's
  // memory/storage bill per deployer from the observer's aggregates. The row is
  // written before the balance call (crash-safe), retried while pending, and a
  // failure NEVER pauses or degrades any agent — this is a bill, not a gate.
  const observerGet = async (p) => {
    const base = resolveBase("facade", "observer", env).value ?? "";
    if (!base) return null;
    const token = resolve("facade", "observer", env).token ?? "";
    const r = await fetch(`${base.replace(/\/+$/, "")}${p}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!r.ok) return null;
    return r.json().catch(() => null);
  };
  const resourceChargeUsd = (usage) => {
    const memRate = Number(env.WANXING_PRICE_MEM_GB_HOUR ?? 0.003);
    const storageRate = Number(env.WANXING_PRICE_STORAGE_GB_MONTH ?? 0.05);
    return Number(((Number(usage.memGbHours) || 0) * memRate + (Number(usage.storageGbDays) || 0) * (storageRate / 30)).toFixed(8));
  };
  const collectResourceOnce = async () => {
    if (String(env.WANXING_BILL_COLLECT || "0") !== "1") return;
    // Retry pending rows first (any day), then compute yesterday if absent.
    for (const row of store.resourceChargePending()) {
      try {
        await sub2api.adjustBalance({ userId: row.deployerId, amountUsd: row.amountUsd, operation: "subtract", idempotencyKey: `res:${row.deployerId}:${row.day}` });
        store.resourceChargeMarkSettled(row.deployerId, row.day);
      } catch { /* stay pending; next sweep retries */ }
    }
    const dayStart = Math.floor((Date.now() - 86_400_000) / 86_400_000) * 86_400_000;
    const day = new Date(dayStart).toISOString().slice(0, 10);
    const data = await observerGet(`/api/fleet/v1/resources?from=${dayStart}&to=${dayStart + 86_400_000}`);
    if (!data) return;
    let deps;
    try { deps = await bookkeeping.rows(); } catch { return; }
    const ownerOf = new Map(deps.map((d) => [d.agentPath, String(d.deployedBy || "").toLowerCase()]));
    const byDeployer = attributeResourceUsage(data.agents || [], ownerOf);
    for (const [email, usage] of byDeployer) {
      const amountUsd = resourceChargeUsd(usage);
      if (!(amountUsd > 0)) continue;
      let acct;
      try { acct = await sub2api.findUserByEmail(email); } catch { continue; }
      if (!acct?.userId) continue;
      const existing = store.resourceChargeGet(acct.userId, day);
      if (existing?.status === "settled") continue;
      if (!existing) store.resourceChargeInsertOrIgnore({ deployerId: acct.userId, day, usage, amountUsd });
      try {
        await sub2api.adjustBalance({ userId: acct.userId, amountUsd, operation: "subtract", idempotencyKey: `res:${acct.userId}:${day}` });
        store.resourceChargeMarkSettled(acct.userId, day);
      } catch { /* leave pending */ }
    }
  };
  const collectTimer = setInterval(() => void collectResourceOnce().catch(() => {}), 3_600_000);
  collectTimer.unref?.();

  // Retention tick (wanxing-storage-longevity 2.1/2.2): a low-frequency
  // maintenance pass beside the settlement sweep — idempotency rows past
  // their TTL, writebacks past theirs (usage is never touched), and
  // callback-audit day files past the audit retention. Deletion counts log
  // one line; env-tunable days, defaults per design.
  const dayMs = 86_400_000;
  const requestsTtlMs = Number(env.WANXING_REQUESTS_TTL_DAYS || 7) * dayMs;
  const writebacksTtlMs = Number(env.WANXING_WRITEBACKS_TTL_DAYS || 30) * dayMs;
  const auditRetentionDays = Number(env.WANXING_AUDIT_RETENTION_DAYS || 14);
  const maintenanceTick = () => {
    let requests = 0;
    let writebacks = 0;
    try {
      ({ requests, writebacks } = store.retentionSweep({ requestsTtlMs, writebacksTtlMs }));
    } catch (e) {
      // pkt-001: a dead store at boot must not crash liveness — retry next tick
      // (/readyz reports the store down meanwhile).
      console.error(`[wanxing-facade] retention sweep deferred: ${String(e?.message ?? e)}`);
      return;
    }
    let auditFiles = 0;
    try {
      const cutoff = Date.now() - auditRetentionDays * dayMs;
      for (const f of readdirSync(dataRoot)) {
        const m = /^callback-audit-(\d{8})\.jsonl$/.exec(f);
        if (!m) continue;
        const dayMsTs = Date.parse(`${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}T00:00:00Z`);
        if (Number.isFinite(dayMsTs) && dayMsTs < cutoff) {
          rmSync(path.join(dataRoot, f));
          auditFiles += 1;
        }
      }
    } catch { /* dataRoot listing hiccup — next tick */ }
    if (requests || writebacks || auditFiles) {
      console.log(`[wanxing:retention] requests=${requests} writebacks=${writebacks} auditFiles=${auditFiles}`);
    }
  };
  maintenanceTick(); // boot pass — old rows go even if the process lives < 15min
  const maintenance = setInterval(maintenanceTick, 15 * 60_000);
  maintenance.unref?.();

  return {
    core,
    store,
    face,
    chatFace,
    bookkeeping,
    // Addressed here, consumed by a later change (borrow-shared-agent-workspace 2.1).
    workspace: createWorkspaceSeam({ env }),
    diffDeployments,
    close() {
      clearInterval(sweep);
      clearInterval(missionWatchdog);
      fleetReporter.stop();
      if (!storeOpt) store.close();
    },
  };
}
