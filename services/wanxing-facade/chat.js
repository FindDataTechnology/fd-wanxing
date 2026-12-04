// ── Wanxing facade, chat lane face (add-agent-chat-lane D1/D4/D7;
//    add-embed-copilot-lane D1/D2) ───────────────────────────────────────────
//
// The browser conversation surface: logged-in visitors (tenant identity,
// no console allowlist) chat with chatable public agents, billed by the
// allowance waterfall — platform subsidy first, then the host's allowance,
// never the visitor's own money (the own-key overflow bridge rides the
// EXISTING /a2a route with the pasted key, so this module never sees it).
// Admission, slots, idempotency, and forwarding reuse the same kernel as the
// API lane; the differences are the credential class (ID token vs sk- key),
// the tighter chat-only rate bound, and the settler-resolved ledger rows.
//
// Embed lane (add-embed-copilot-lane): the same turn surface additionally
// accepts two credential shapes — facade-minted ephemeral tokens (anonymous
// visitors, per-agent slug-scoped, HMAC-signed; their own tighter daily
// allowance, NEVER the host allowance, settled by the platform subsidy key)
// and tenant ID tokens from product-line clients on the embed audience
// allowlist (host-relayed identity). verifyVisitor stays the single seam:
// everything downstream keys on visitorSub, with visitor_tier separating the
// two daily buckets in the ledger.

import express from "express";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const sha256 = (v) => createHash("sha256").update(String(v)).digest("hex");
const oneShotTail = () => randomBytes(8).toString("hex");

// ── Ephemeral visitor credentials (embed lane D1) ───────────────────────────
// Stateless HMAC: base64url(payload).base64url(hmac-sha256). The secret is a
// facade env (rotation = new secret; in-flight tokens fail closed and the
// widget re-mints). The payload is slug-scoped — one anonymous identity is
// replayable on exactly the agent it was minted for, so a cleared-storage
// refresh costs scale per-agent, not globally.
const b64uJson = (v) => Buffer.from(JSON.stringify(v), "utf8").toString("base64url");

export function signEphemeral(payload, secret) {
  const body = b64uJson(payload);
  const mac = createHmac("sha256", String(secret)).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function verifyEphemeral(token, secret, now = Date.now()) {
  if (!secret || typeof token !== "string") return null;
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const expect = createHmac("sha256", String(secret)).update(body).digest();
  let got;
  try { got = Buffer.from(mac, "base64url"); } catch { return null; }
  if (got.length !== expect.length || !timingSafeEqual(got, expect)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!p || typeof p.vid !== "string" || typeof p.slug !== "string") return null;
    if (!Number.isFinite(p.exp) || p.exp <= now) return null;
    return p;
  } catch {
    return null;
  }
}

// Visitors have no sub2api user id, but the kernel's RPM/slot/idempotency
// machinery keys on a numeric caller id — derive a stable 48-bit one from the
// tenant subject (far outside sub2api's small-integer id space, so the two
// lanes can never collide on a bucket or slot).
export function visitorCallerId(sub) {
  return Number(BigInt(`0x${sha256(String(sub)).slice(0, 12)}`) & 0xffffffffffffn);
}

const textOf = (message) => {
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  const text = parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join("").trim();
  return text || null;
};

const jsonRpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

// The subsidy day window (platform timezone Asia/Shanghai, design D3):
// returns [startMs, startMs + 24h) containing t.
export function shDayWindow(t = Date.now()) {
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(t));
  const start = Date.parse(`${date}T00:00:00+08:00`);
  return [start, start + 86_400_000];
}

// Stable anonymous identity (fix-wanxing-anon-quota-reid): the daily allowance
// used to key on a per-mint random vid, so clearing local storage minted a
// fresh bucket and reset the free minutes. The id is now a server-side HMAC of
// origin + client IP + User-Agent within the Shanghai day window — it survives
// storage clears, resets across days (by design), and never merges different
// embedding origins. Trade-off: visitors sharing one NAT IP with an identical
// UA on the same origin collapse into one bucket (the conservative direction:
// fewer free minutes, never more); we do not ship device fingerprinting.
export function anonVisitorId({ origin, ip, userAgent, secret, now = Date.now() }) {
  const day = shDayWindow(now)[0];
  return createHmac("sha256", String(secret))
    .update(`${origin}|${ip}|${userAgent}|${day}`)
    .digest("hex")
    .slice(0, 32);
}

import { createMemorySeam } from "./memory.js";
import { callerContextTag } from "./a2a.js";

export function createChatFace({
  core,
  store,
  logto = null, // { verifyIdToken } — the tenant gate (allowlist OFF for visitors)
  agentState, // (slug) → { exists, visibility, paused, entry, agentPath } — from the a2a face
  resolveDeployment, // (slug) → { packId, agentId } | null — for host settlement addressing
  forwardHeaders,
  config, // { agentUrlFor(agentPath) }
  hostSettle = null, // ({ packId, agentId, usageId, minutes, rateUsdPerMin }) → { settled, duplicate } | throws (D5)
  mattersList = null, // ({ packId, agentId, visitorScope }) → matter rows (visitor-scoped; V2 panel)
  registerConnectorActor = null, // ({ packId, agentId, agentPath, scope, actor }) → { ok } | throws
  // Mediated connector identity (paas add-served-agent-connector-access D3): the
  // facade is the only side that KNOWS who is talking, and the only side allowed
  // to say so — the raw sub never travels to the serving plane, so the runner and
  // the profile carry nothing. This registers `visitor_scope → actor` on the
  // platform's internal face for the life of the turn. `actor: null` is a
  // positive statement ("this visitor has no identity"): the platform falls back
  // to the deployment binding VISIBLY for it, while an unregistered scope is
  // refused outright — the two must never be confused.
  sub2api = null, // the platform's admin client — subsidy settlement resolves WANXING_SUBSIDY_KEY's holder
  subsidyKey = "", // the platform settlement key value (env; never logged)
  subsidyUserId = null, // dedicated subsidy account id (env WANXING_SUBSIDY_USER_ID — wins over the key: the dedicated account needs no key credential at all, upstream has no admin-side key minting)
  chat = {}, // { subsidyEnabled, subsidyDailyMinutes, rpmMax, embed: {...} }
  report = null,
  upstreamFetch = fetch,
  // A peer that never terminates an SSE line would grow the line scanner
  // without bound (OOM). Share the a2a face's cap; on overflow drop the
  // stream and bill the turn as error.
  sseBufferMaxBytes = Number(process.env.WANXING_SSE_BUFFER_MAX_BYTES) || 4 * 1024 * 1024,
  // Memory seam (paas add-unified-memory-and-outputs D7): the facade's chat
  // surface reads the same fd-memory digest face as 壹座 chat. Injected by
  // tests; production builds it from env. Off/unconfigured = "" for every turn.
  memory = null,
}) {
  const memorySeam = memory ?? createMemorySeam();
  const embed = chat.embed ?? {};
  const cfg = {
    subsidyEnabled: chat.subsidyEnabled ?? false,
    subsidyDailyMinutes: chat.subsidyDailyMinutes ?? 10,
    rpmMax: chat.rpmMax ?? 6,
    // Embed lane (add-embed-copilot-lane D1/D2/D5): anonymous is double-gated
    // (this global switch AND the per-agent deployer switch), settles on the
    // platform subsidy machinery under its own tighter daily allowance, and
    // its credential minting is origin-gated. No embedSecret = the whole
    // anonymous shape is inert (mint refuses, ephemeral tokens unverifiable).
    anonEnabled: embed.anonEnabled ?? false,
    anonDailyMinutes: embed.anonDailyMinutes ?? 3,
    embedSecret: embed.embedSecret || "",
    embedOrigins: [...new Set((embed.embedOrigins ?? []).map((o) => String(o).trim().toLowerCase().replace(/\/+$/, "")).filter(Boolean))],
    embedTtlMs: embed.embedTtlMs ?? 24 * 3600_000,
    mintRpmMax: embed.mintRpmMax ?? 10,
  };

  const note = (kind, agent, payload = {}, id = null) => {
    try {
      report?.({ kind, agent, payload, id });
    } catch { /* observability never breaks a turn */ }
  };

  // Subsidy is admissible only when the switch is on AND a settlement party
  // is wired — half a subsidy config admits no subsidy turns.
  const subsidyOpen = () =>
    cfg.subsidyEnabled && Boolean(subsidyUserId || subsidyKey) && Boolean(sub2api && !sub2api.degraded());

  const hostRemaining = (slug) => {
    const cap = store.hostAllowanceGet(slug);
    if (!cap) return 0;
    return Math.max(0, cap.limitMinutes - store.hostAllowanceUsed(slug));
  };

  const subsidyRemainingToday = (visitorSub) => {
    if (!subsidyOpen()) return 0;
    const [from, to] = shDayWindow();
    return Math.max(0, cfg.subsidyDailyMinutes - store.chatSubsidyUsed(visitorSub, from, to, "tenant"));
  };

  // ── Anonymous admission (embed lane D2) ────────────────────────────────────
  // Settlement readiness mirrors subsidyOpen's wiring check but WITHOUT the
  // tenant subsidy switch — anonymous has its own global gate. The per-agent
  // switch is deployer-managed (store); both default closed.
  const anonSettleReady = () =>
    Boolean(cfg.embedSecret) && Boolean(subsidyUserId || subsidyKey) && Boolean(sub2api && !sub2api.degraded());
  const anonOpenFor = (slug) =>
    cfg.anonEnabled && anonSettleReady() && store.embedSettingsGet(slug)?.anonymous === true;
  // The anon daily bucket needs both the slug (per-agent gate) and the sub —
  // callers from the routes always have both.
  const anonRemainingFor = (slug, visitorSub) => {
    if (!anonOpenFor(slug)) return 0;
    const [from, to] = shDayWindow();
    return Math.max(0, cfg.anonDailyMinutes - store.chatSubsidyUsed(visitorSub, from, to, "anon"));
  };
  // Origins allowed to mint for an agent: the deployer's per-agent list ∪ the
  // platform fallback list. Unconfigured = closed (fail-closed by shape).
  const embedOriginsFor = (slug) => {
    const perAgent = store.embedSettingsGet(slug)?.origins ?? [];
    return new Set([...perAgent.map((o) => String(o).toLowerCase()), ...cfg.embedOrigins]);
  };

  // Servability is the gate every lane shares: the agent exists, is public,
  // and is neither paused nor registry-disabled.
  const servable = (state) =>
    Boolean(state?.exists) && state.visibility !== "private" && !state.paused &&
    // A disabled entry is not servable (same rule as the API lane's admit).
    // Without this the /status probe answered chatAble:true for an agent the
    // registry had switched off (measured 2026-11-24).
    !state.disabled;

  const chatable = (state) => servable(state) && (subsidyOpen() || hostRemaining(state.slug) > 0);

  // The waterfall (D4): subsidy first, host allowance second; a chat turn
  // must resolve a settler BEFORE it starts or it is refused with the
  // own-key hint. Waived-visibility nuance: neither level is open.
  const settlerFor = (slug, visitorSub) => {
    if (subsidyRemainingToday(visitorSub) > 0) return "subsidy";
    if (hostRemaining(slug) > 0) return "host";
    return null;
  };

  // Chat-only rolling RPM (mirrors core.checkRpm's semantics, tighter bound).
  const rpmBuckets = new Map(); // callerId → { windowStart, count }
  function checkChatRpm(callerId) {
    const nowTs = Date.now();
    let b = rpmBuckets.get(callerId);
    if (!b || nowTs - b.windowStart >= 60_000) {
      b = { windowStart: nowTs, count: 0 };
      rpmBuckets.set(callerId, b);
    }
    b.count += 1;
    return b.count <= cfg.rpmMax;
  }

  // ── In-flight ask bookkeeping (add-copilot-control-surface D1) ────────────
  // askId → { visitorSub, slug, agentPath, deadlineAt }: minted while
  // relaying an `ask` frame so the answer route can bind the submission to
  // the visitor whose stream carried it, evicted at the ask's deadline.
  // Memory-only by design — an ask lives minutes, and a restart costs one
  // "ask no longer valid" on the widget (the runner deadline-cancels its
  // side either way).
  const relayedAsks = new Map();
  const sweepRelayedAsks = () => {
    const nowTs = Date.now();
    for (const [askId, a] of relayedAsks) if (!(a.deadlineAt > nowTs)) relayedAsks.delete(askId);
  };

  // ── Chat settlement (3.2) ──────────────────────────────────────────────────
  // host rows: the packs internal contract, idempotent by the row id (D5).
  // subsidy rows: deduct the platform settlement key's holder, same shape as
  // the API lane's trySettle. Only a success (fresh or 200 replay) is settled;
  // failures leave the row pending — the sweep retries; visitors are never
  // suspended for a settlement that is not theirs.
  let subsidyHolderCache = null; // { at, userId }
  // Accepts both row shapes: the inline path (finish) passes the camelCase
  // row from recordUsage, the sweep passes raw snake_case ledger rows.
  async function settleChatRow(rowIn) {
    const row = {
      ...rowIn,
      minutes_billed: rowIn.minutes_billed ?? rowIn.minutesBilled ?? 0,
      rate_usd: rowIn.rate_usd ?? rowIn.rateUsd ?? 0,
      agent_slug: rowIn.agent_slug ?? rowIn.agentSlug,
    };
    if (row.outcome !== "ok" || !row.minutes_billed) {
      store.usageMarkSettled(row.id);
      return true;
    }
    // Zero-amount guard (fix-zero-amount-settlement): a free/zero-priced turn has
    // nothing to move. Asking the billing plane to subtract 0 is refused and
    // leaves the row pending forever (the sweep retries every 60s). Same rule
    // the API lane adopted; computed from the AMOUNT so a discounted or
    // rounded-to-zero rate is covered too. Host and subsidy share this guard.
    const amount = Number((row.minutes_billed * row.rate_usd).toFixed(4));
    if (!(amount > 0)) {
      store.usageMarkSettled(row.id);
      return true;
    }
    if (row.settler === "host") {
      if (!hostSettle) return false;
      const dep = await resolveDeployment(row.agent_slug);
      if (!dep) throw Object.assign(new Error(`deployment vanished before host settlement: ${row.agent_slug}`), { retryable: true });
      const out = await hostSettle({
        packId: dep.packId,
        agentId: dep.agentId,
        usageId: row.id,
        minutes: row.minutes_billed,
        rateUsdPerMin: row.rate_usd,
      });
      if (out?.settled) store.usageMarkSettled(row.id);
      return Boolean(out?.settled);
    }
    if (row.settler === "subsidy") {
      if (!subsidyOpen()) throw Object.assign(new Error("subsidy settlement requested but the subsidy is not configured"), { retryable: false });
      let userId = subsidyUserId;
      if (!userId) {
        if (!subsidyHolderCache || Date.now() - subsidyHolderCache.at > 300_000) {
          const holder = await sub2api.findUserByKey(subsidyKey);
          if (!holder) throw Object.assign(new Error("the platform subsidy key no longer resolves to an account"), { retryable: false });
          subsidyHolderCache = { at: Date.now(), userId: holder.userId };
        }
        userId = subsidyHolderCache.userId;
      }
      // A replay is 200 + X-Idempotency-Replayed (a normal success). Any
      // thrown error means the deduction did not land — leave the row pending
      // for the sweep; never treat an error code as "already charged".
      await sub2api.adjustBalance({
        userId,
        amountUsd: amount,
        operation: "subtract",
        idempotencyKey: row.id,
      });
      store.usageMarkSettled(row.id);
      store.usageSetCharged(row.id, amount); // actual subsidy deduction
      return true;
    }
    return false;
  }

  // The single identity seam (embed lane D1/D3): a bearer is a tenant ID
  // token (console client OR an embed-allowlist product-line client) or a
  // facade-minted ephemeral token. Tenant shape wins when both could apply.
  // The ephemeral's slug travels with the credential — the routes check it
  // against the addressed agent (cross-agent replay refuses).
  async function verifyVisitor(req) {
    const bearer = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!bearer) return null;
    if (logto?.configured) {
      try {
        const ident = await logto.verifyIdToken(bearer, { allowlist: false, acceptEmbedAudiences: true });
        if (ident) return { ...ident, tier: "tenant" };
      } catch { /* allowlist diagnostics never apply on this call shape */ }
    }
    const anon = verifyEphemeral(bearer, cfg.embedSecret);
    if (anon) return { email: "", sub: `anon:${anon.vid}`, tier: "anon", slug: anon.slug };
    return null;
  }

  // Mint-rate bound per source (origin × peer IP): a hostile page must not
  // be able to churn anonymous identities. Rolling 60s, same shape as the
  // chat RPM bucket.
  const mintBuckets = new Map();
  function checkMintRpm(source) {
    const nowTs = Date.now();
    let b = mintBuckets.get(source);
    if (!b || nowTs - b.windowStart >= 60_000) {
      b = { windowStart: nowTs, count: 0 };
      mintBuckets.set(source, b);
    }
    b.count += 1;
    return b.count <= cfg.mintRpmMax;
  }

  // ── Line copilot resolution (unify-cross-line-copilot 1.3/1.4) ────────────
  // One resolver for both faces: the public projection a product-line loader
  // cold-starts on, and the console's intent-vs-effect view. It decides
  // nothing — it reports what the existing gates already say, so a binding can
  // never become a second admission path. States:
  //   unknown  — not a line id at all (answerable, never a 404 a host could
  //              mistake for success)
  //   unbound  — a well-formed line with no binding row
  //   closed   — bound, but no visitor tier can be served (paused / private /
  //              vanished / neither anonymous nor any allowance is open)
  //   ready    — at least one tier can chat; `anonymous` says which
  const lineState = async (line) => {
    const id = String(line || "");
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) return { state: "unknown" };
    const binding = store.lineCopilotGet(id);
    if (!binding) return { state: "unbound" };
    let st;
    try {
      st = await agentState(binding.agentSlug);
    } catch {
      return { state: "closed", reason: "deployment_source_unavailable" };
    }
    if (!st?.exists) return { state: "closed", reason: "agent_missing" };
    if (st.visibility === "private") return { state: "closed", reason: "agent_private" };
    if (st.paused) return { state: "closed", reason: "agent_paused" };
    const tenantPossible = chatable(st);
    // An anonymous lane is only "open" when the agent is servable at all —
    // the same disabled/paused/private gate the tenant lane passes (its own
    // allowance is checked by anonOpenFor, not the tenant subsidy).
    const anonymousOpen = anonOpenFor(binding.agentSlug) && servable(st);
    if (!anonymousOpen && !tenantPossible) return { state: "closed", reason: "chat_not_open" };
    return {
      state: "ready",
      agent: {
        slug: st.slug ?? binding.agentSlug,
        name: st.entry?.name ?? binding.agentSlug,
        description: st.entry?.description ?? "",
      },
      accent: binding.accent,
      anonymous: anonymousOpen ? "open" : "login_required",
    };
  };

  function register(app) {
    // ── Embed-lane CORS (visitor-token-cors) ───────────────────────────────
    // The copilot widget runs cross-origin (official site → wanxing) and calls
    // several /chat/:slug* endpoints (status, embed-config, visitor-token, the
    // turn, ask-answer) — GET and POST. Reflect the Origin ONLY when it is on
    // that agent's embed allowlist (same trust as the mint); bearer-based, so
    // never Allow-Credentials. OPTIONS preflight is answered here, once.
    app.use("/api/wanxing/v1/chat", (req, res, next) => {
      const o = String(req.headers.origin || "").trim().toLowerCase().replace(/\/+$/, "");
      const slug = String(req.params?.agentSlug || (req.path.match(/^\/([a-z0-9][a-z0-9-]{0,31})/i)?.[1] || ""));
      const allowed = o && slug && embedOriginsFor(slug).has(o);
      res.set("Vary", "Origin");
      if (allowed) res.set("Access-Control-Allow-Origin", o);
      if (req.method === "OPTIONS") {
        if (allowed) {
          res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
          res.set("Access-Control-Allow-Headers", "content-type, authorization, idempotency-key");
          res.set("Access-Control-Max-Age", "600");
        }
        return res.status(204).end();
      }
      return next();
    });
    // ── Chat status (D7): the page's pre-flight. Anonymous callers get the
    // public shape only; a verified visitor additionally sees their own
    // remaining allowance (minutes, never a claim on the host's money).
    app.get("/api/wanxing/v1/chat/:agentSlug/status", async (req, res) => {
      let state;
      try {
        state = await agentState(req.params.agentSlug);
      } catch (e) {
        return res.status(503).json({ error: { code: "DEPLOYMENT_SOURCE_UNAVAILABLE", message: `deployment source unreachable (${String(e?.message || e)})` } });
      }
      if (!state.exists || state.visibility === "private") {
        return res.status(404).json({ error: { code: "AGENT_NOT_FOUND", message: "no public agent at this route" } });
      }
      const slug = state.slug;
      const out = {
        chatAble: chatable(state),
        reason: state.paused
          ? "agent_paused"
          // A disabled agent says SO. Reporting chatAble:false with no reason
          // reads as "chat is just not open yet" — a different, wrong story.
          : state.disabled
            ? "agent_disabled"
            : !subsidyOpen() && hostRemaining(slug) <= 0
              ? "chat_not_open"
              : null,
        subsidy: subsidyOpen() ? "on" : "off",
        agent: { name: state.entry?.name ?? slug, description: state.entry?.description ?? "" },
      };
      const visitor = await verifyVisitor(req);
      if (!visitor) return res.json(out);
      if (visitor.tier === "anon") {
        return res.json({
          ...out,
          tier: "anon",
          // An anonymous credential scoped to another agent still answers
          // status (read-only) — the turn surface is where scope refuses.
          anonymousRemainingToday: visitor.slug === slug ? anonRemainingFor(slug, visitor.sub) : 0,
        });
      }
      res.json({
        ...out,
        tier: "tenant",
        subsidyRemainingToday: subsidyRemainingToday(visitor.sub),
        hostPoolRemaining: hostRemaining(slug),
      });
    });

    // ── Embed cold-start config (embed lane D5): the widget's first fetch.
    // Public and secret-free — chatability, anonymous availability, agent
    // display fields. No quota internals, no subsidy state, no keys.
    // ── The visitor's own matters (matter-threads V2 panel): the same
    // visitor scope the chat turns carry, so the panel shows exactly what the
    // reception's tool face would show — no more, no less. Visitor-gated
    // (no login → same 401 as the turn surface); slug-scoped by the same
    // deployment resolution. Owner fields (deployer email) never leave.
    app.get("/api/wanxing/v1/chat/:agentSlug/matters", async (req, res) => {
      const slug = req.params.agentSlug;
      const visitor = await verifyVisitor(req);
      if (!visitor) {
        return res.status(401).json({ error: { code: "VISITOR_AUTH_REQUIRED", message: "a verified tenant login is required" } });
      }
      if (!mattersList) return res.status(503).json({ error: { code: "MATTERS_UNAVAILABLE", message: "the matters plane is not configured" } });
      const dep = await resolveDeployment(slug);
      if (!dep) return res.json({ matters: [] });
      try {
        const visitorScope = sha256(`visitor:${visitor.sub}`).slice(0, 32);
        const rows = await mattersList({ packId: dep.packId, agentId: dep.agentId, visitorScope });
        res.json({
          matters: rows.map((m) => ({
            id: m.id,
            summary: m.summary,
            status: m.status,
            updatedAt: m.updatedAt,
            lastReply: [...(m.timeline ?? [])].reverse().find((e) => e.kind === "reply")?.text ?? null,
          })),
        });
      } catch (e) {
        note("refused", slug, { stage: "matters", code: "MATTERS_LIST_FAILED", channel: "chat", caller: visitor.email || visitor.sub });
        res.status(502).json({ error: { code: "MATTERS_LIST_FAILED", message: `matters list failed (${String(e?.message || e)})` } });
      }
    });

    app.get("/api/wanxing/v1/chat/:agentSlug/embed-config", async (req, res) => {
      let state;
      try {
        state = await agentState(req.params.agentSlug);
      } catch (e) {
        return res.status(503).json({ error: { code: "DEPLOYMENT_SOURCE_UNAVAILABLE", message: `deployment source unreachable (${String(e?.message || e)})` } });
      }
      if (!state.exists || state.visibility === "private") {
        return res.status(404).json({ error: { code: "AGENT_NOT_FOUND", message: "no public agent at this route" } });
      }
      res.json({
        chatAble: chatable(state),
        reason: state.paused ? "agent_paused" : (!subsidyOpen() && hostRemaining(state.slug) <= 0 ? "chat_not_open" : null),
        // Anonymous is open only if the agent is servable: a disabled or
        // paused agent never claims an anonymous lane.
        anonymous: anonOpenFor(state.slug) && servable(state),
        agent: { name: state.entry?.name ?? state.slug, description: state.entry?.description ?? "" },
        theme: {},
        // The lane relays in-flight asks and answers them on the side route
        // (add-copilot-control-surface): hosts read this to know an intent
        // confirmation round trip is possible.
        features: { asks: true },
      });
    });

    // ── Line copilot resolution (unify-cross-line-copilot 1.3) ───────────────
    // The public cold-start answer for a product line's loader: which agent
    // serves the line, and whether any visitor tier can be served at all.
    // Projection only — the binding's ops metadata stays in the console.
    app.get("/api/wanxing/v1/lines/:line/copilot", async (req, res) => {
      // Public cross-origin read (D7): any embedding origin may fetch the
      // projection. Never pair the wildcard with Allow-Credentials — this
      // endpoint must stay credential-free, forever.
      res.set("Access-Control-Allow-Origin", "*");
      res.set("Cache-Control", "public, max-age=60");
      const line = String(req.params.line || "");
      let resolved;
      try {
        resolved = await lineState(line);
      } catch (e) {
        return res.status(503).json({ line, state: "closed", reason: "deployment_source_unavailable" });
      }
      if (resolved.state !== "ready") {
        return res.status(200).json({
          line,
          state: resolved.state,
          ...(resolved.reason ? { reason: resolved.reason } : {}),
        });
      }
      return res.status(200).json({
        line,
        state: "ready",
        agent: resolved.agent,
        theme: { accent: resolved.accent || "" },
        anonymous: resolved.anonymous,
        features: { asks: true },
      });
    });

    // ── Ephemeral visitor-token mint (embed lane D1): origin-gated, source
    // rate-bounded, slug-scoped. The mint refuses (rather than issues-then-
    // fails-at-turn) when the anonymous lane is closed — the widget reads
    // that as "show login" instead of "anonymous then 403".
    // (CORS for the embed lane is handled once by the middleware in register();
    // no per-route preflight needed here.)
    app.post("/api/wanxing/v1/chat/:agentSlug/visitor-token", express.json({ limit: "4kb" }), async (req, res) => {
      const slug = req.params.agentSlug;
      if (!cfg.embedSecret) {
        return res.status(503).json({ error: { code: "EMBED_NOT_CONFIGURED", message: "the embed lane is not configured on this facade" } });
      }
      let state;
      try {
        state = await agentState(slug);
      } catch (e) {
        return res.status(503).json({ error: { code: "DEPLOYMENT_SOURCE_UNAVAILABLE", message: `deployment source unreachable (${String(e?.message || e)})` } });
      }
      if (!state.exists || state.visibility === "private") {
        return res.status(404).json({ error: { code: "AGENT_NOT_FOUND", message: "no public agent at this route" } });
      }
      if (state.paused) {
        return res.status(423).json({ error: { code: "AGENT_PAUSED", message: "this agent is paused" } });
      }
      if (state.disabled) {
        return res.status(403).json({ error: { code: "AGENT_DISABLED", message: "this agent is disabled in the registry" } });
      }
      // The widget passes its attested embedding origin in the body; a
      // FOREIGN browser-set Origin header (a cross-origin direct call)
      // always wins over the claim. But browsers set Origin on EVERY POST —
      // including the widget's own same-origin mint (live finding 2026-10-22:
      // the old "same-origin carries no Origin header" premise was wrong and
      // blocked every widget-minted anonymous credential). The widget's own
      // origin is our trusted code, so when the header's host equals this
      // request's host the call is same-origin and the body claim stands.
      const headerOrigin = String(req.headers.origin || "").trim().toLowerCase().replace(/\/+$/, "");
      const headerHost = (() => { try { return new URL(headerOrigin).host; } catch { return null; } })();
      const sameOriginCall = Boolean(headerOrigin) && headerHost === String(req.headers.host || "").toLowerCase();
      const trustedHeader = headerOrigin && !sameOriginCall ? headerOrigin : "";
      const claimedOrigin = String(req.body?.origin || "").trim().toLowerCase().replace(/\/+$/, "");
      const origin = trustedHeader || (/^https?:\/\/[a-z0-9.-]+(:\d+)?$/.test(claimedOrigin) ? claimedOrigin : "");
      if (!origin || !embedOriginsFor(slug).has(origin)) {
        note("refused", slug, { stage: "mint", code: "EMBED_ORIGIN_NOT_ALLOWED", origin: origin || "(none)" });
        return res.status(403).json({ error: { code: "EMBED_ORIGIN_NOT_ALLOWED", message: "this origin is not allowed to embed that agent" } });
      }
      // CORS: the widget mints cross-origin (official site → wanxing). The
      // origin above is already allowlist-validated, so reflecting it is safe;
      // without this the browser blocks the POST ("Failed to fetch") and the
      // copilot renders blank. No credentials are used, so never pair with
      // Allow-Credentials. (visitor-token-cors)
      res.set("Access-Control-Allow-Origin", origin);
      res.set("Vary", "Origin");
      // Same servability gate as the tenant lane: anonymous is not a way
      // around a disabled/paused/private agent.
      if (!anonOpenFor(slug) || !servable(state)) {
        note("refused", slug, { stage: "mint", code: "ANON_NOT_OPEN", origin });
        return res.status(403).json({
          error: { code: "ANON_NOT_OPEN", message: "anonymous conversations are not enabled for this agent", hint: "login to continue", loginUpgrade: true },
        });
      }
      const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket?.remoteAddress || "";
      if (!checkMintRpm(`${origin}|${ip}`)) {
        note("refused", slug, { stage: "mint", code: "RATE_LIMITED", origin });
        return res.status(429).json({ error: { code: "RATE_LIMITED", message: "visitor credential mint rate limit exceeded" } });
      }
      const vid = anonVisitorId({
        origin,
        ip,
        userAgent: String(req.headers["user-agent"] || ""),
        secret: cfg.embedSecret,
      });
      const exp = Date.now() + cfg.embedTtlMs;
      const token = signEphemeral({ vid, slug, iat: Date.now(), exp }, cfg.embedSecret);
      note("minted", slug, { origin, tier: "anon" });
      res.status(201).json({ token, tier: "anon", expiresAt: exp, anonymousDailyMinutes: cfg.anonDailyMinutes });
    });

    // ── The chat turn surface. Same admission order as the API lane with the
    // chat substitutions: visitor credential → chatability → chat RPM → slot
    // → settler waterfall → forward (kernel-identical from the slot down).
    app.post("/api/wanxing/v1/chat/:agentSlug", express.json({ limit: "1mb" }), async (req, res) => {
      const slug = req.params.agentSlug;
      // Cross-origin embed turn: reflect an allowlisted Origin so the browser
      // reads the response (SSE/JSON). Bearer-based, so no Allow-Credentials.
      // (visitor-token-cors)
      {
        const o = String(req.headers.origin || "").trim().toLowerCase().replace(/\/+$/, "");
        res.set("Vary", "Origin");
        if (o && embedOriginsFor(slug).has(o)) res.set("Access-Control-Allow-Origin", o);
      }
      const visitor = await verifyVisitor(req);
      if (!visitor) {
        note("refused", slug, { stage: "visitor", code: "VISITOR_AUTH_REQUIRED" });
        return res.status(401).json({ error: { code: "VISITOR_AUTH_REQUIRED", message: "a verified tenant login is required to chat" } });
      }
      // Ephemeral credentials are slug-scoped (embed lane D1): a token minted
      // for one agent never opens another's lane.
      if (visitor.tier === "anon" && visitor.slug !== slug) {
        note("refused", slug, { stage: "visitor", code: "VISITOR_AUTH_REQUIRED", tier: "anon" });
        return res.status(401).json({ error: { code: "VISITOR_AUTH_REQUIRED", message: "this visitor credential was not minted for that agent" } });
      }
      const caller = { userId: visitorCallerId(visitor.sub), email: visitor.email, visitorSub: visitor.sub };

      const { id, method, params } = req.body ?? {};
      if (req.body?.jsonrpc !== "2.0" || typeof method !== "string") {
        return res.status(200).json(jsonRpcError(id, -32600, "Invalid Request"));
      }
      if (method !== "message/send" && method !== "message/stream") {
        return res.status(200).json(jsonRpcError(id, -32601, `Method not found: ${method}`));
      }
      const message = params?.message ?? params;
      const asked = textOf(message);
      if (!asked) return res.status(200).json(jsonRpcError(id, -32604, "empty message"));
      // Signed-in visitors answer with their own memory; anonymous ones (no
      // email, tier=anon) never touch it. Degrade open: any failure leaves the
      // turn byte-identical to the memory-off baseline.
      const text = visitor.tier === "anon" ? asked : await memorySeam.promptWithMemory({ email: visitor.email, text: asked });

      let state;
      try {
        state = await agentState(slug);
      } catch (e) {
        note("refused", slug, { stage: "source", code: "DEPLOYMENT_SOURCE_UNAVAILABLE", channel: "chat" });
        return res.status(503).json({ error: { code: "DEPLOYMENT_SOURCE_UNAVAILABLE", message: `deployment source unreachable (${String(e?.message || e)})` } });
      }
      if (!state.exists || state.visibility === "private") {
        return res.status(404).json({ error: { code: "AGENT_NOT_FOUND", message: "no public agent at this route" } });
      }
      if (state.paused) {
        note("refused", slug, { stage: "admission", code: "AGENT_PAUSED", channel: "chat", caller: visitor.email || visitor.sub });
        return res.status(423).json({ error: { code: "AGENT_PAUSED", message: "this agent is paused" } });
      }

      // Tier-split admission (embed lane D2): anonymous visitors never draw
      // the host allowance — their only settler is the (tighter) anonymous
      // subsidy bucket, and every refusal names the login-upgrade path.
      // Tenant visitors keep the chatability gate and waterfall unchanged.
      let settler = null;
      if (visitor.tier === "anon") {
        // Anonymous admission passes the SAME servability gate as the tenant
        // lane: an agent the registry disabled must not serve anonymous turns
        // (or bill the platform subsidy) just because anonOpenFor is true.
        if (state.disabled) {
          note("refused", slug, { stage: "admission", code: "AGENT_DISABLED", channel: "chat", tier: "anon" });
          return res.status(403).json({ error: { code: "AGENT_DISABLED", message: "this agent is disabled in the registry" } });
        }
        if (!anonOpenFor(slug) || !servable(state)) {
          note("refused", slug, { stage: "admission", code: "ANON_NOT_OPEN", channel: "chat", tier: "anon" });
          return res.status(403).json({
            error: {
              code: "ANON_NOT_OPEN",
              message: "anonymous conversations are not enabled for this agent",
              hint: "login to continue this conversation",
              loginUpgrade: true,
            },
          });
        }
      } else if (!chatable(state)) {
        note("refused", slug, { stage: "admission", code: "CHAT_NOT_OPEN", channel: "chat", caller: visitor.email || visitor.sub });
        return res.status(403).json({ error: { code: "CHAT_NOT_OPEN", message: "this agent is not open for conversations (no subsidy and no host allowance)" } });
      }

      if (!checkChatRpm(caller.userId)) {
        note("refused", slug, { stage: "rate", code: "RATE_LIMITED", channel: "chat", caller: visitor.email || visitor.sub });
        return res.status(429).json({ error: { code: "RATE_LIMITED", message: "visitor chat rate limit exceeded" } });
      }

      // Settler resolves BEFORE the slot: an exhausted waterfall must not
      // even occupy the concurrency machinery. Anonymous resolves to the
      // subsidy settler only (host money is never spent on anonymous
      // traffic); exhaustion answers the login-upgrade 402.
      settler = visitor.tier === "anon" ? (anonRemainingFor(slug, visitor.sub) > 0 ? "subsidy" : null) : settlerFor(slug, visitor.sub);
      if (!settler) {
        if (visitor.tier === "anon") {
          note("refused", slug, { stage: "settler", code: "ANON_ALLOWANCE_EXHAUSTED", channel: "chat", tier: "anon" });
          return res.status(402).json({
            error: {
              code: "ANON_ALLOWANCE_EXHAUSTED",
              // Honest scope: the bucket keys on origin+IP(+UA) for the day, so
              // re-minting cannot reset it — say "this network, today".
              message: "the anonymous daily allowance from this network is used up for today",
              hint: "login to continue with a full allowance",
              loginUpgrade: true,
            },
          });
        }
        note("refused", slug, { stage: "settler", code: "CHAT_ALLOWANCE_EXHAUSTED", channel: "chat", caller: visitor.email || visitor.sub });
        return res.status(402).json({
          error: {
            code: "CHAT_ALLOWANCE_EXHAUSTED",
            message: "your free allowance for this agent is used up",
            hint: `continue with your own sub2api key at /api/wanxing/v1/a2a/${slug}`,
          },
        });
      }

      const idemKey = (() => {
        const h = req.headers["idempotency-key"];
        return typeof h === "string" && h.trim() ? h.trim().slice(0, 200) : null;
      })();
      // Streams are NOT replayed through the idempotency ledger (the SSE body
      // cannot be replayed and the turn bills on completion). A keyed stream
      // used to be silently treated as `new`, so a retry re-forwarded and
      // double-charged. Refuse explicitly instead of pretending it is safe.
      if (method === "message/stream" && idemKey) {
        note("refused", slug, { stage: "idempotency", code: "STREAM_NOT_IDEMPOTENT", channel: "chat", caller: visitor.email || visitor.sub });
        return res.status(409).json({
          error: {
            code: "STREAM_NOT_IDEMPOTENT",
            message: "message/stream does not support idempotent replay; resend without an Idempotency-Key, or use message/send to retry safely",
          },
        });
      }
      const prior = method === "message/send" ? core.idempotencyState({ callerId: caller.userId, slug, idemKey }) : "new";
      let holdsSlot = false;
      if (prior === "new") {
        if (!core.acquireSlot(caller.userId, slug)) {
          note("refused", slug, { stage: "slot", code: "TURN_IN_FLIGHT", channel: "chat", caller: visitor.email || visitor.sub });
          res.set("Retry-After", "5");
          return res.status(409).json({ error: { code: "TURN_IN_FLIGHT", message: "a turn for this visitor and agent is already running; retry after the hint" } });
        }
        holdsSlot = true;
      }

      // Conversation continuity: the browser supplies the conversation's
      // context_id; a first message without one derives it from the idem key
      // (stable across replays), same as the API lane. The id is a real runner
      // session name, so it MUST be scoped by visitor — the chat lane is the
      // other external context producer beside the A2A lane, and an unscoped
      // supplied id would let one visitor enter another's session
      // (fix-a2a-context-caller-scoping). Same visitor still continues.
      const visitorTag = callerContextTag(caller.userId);
      const ownScoped = (s) => String(s).replace(/^wx:/, "").replace(/^\d{1,6}x-/, "").replace(/^chat-/, "").startsWith(`${visitorTag}-`);
      const supplied = message?.context_id ?? message?.contextId ?? null;
      const contextId = supplied
        ? ownScoped(supplied)
          ? String(supplied)
          : `wx:chat-${visitorTag}-${sha256(`${slug}|${supplied}`).slice(0, 16)}`
        : `wx:chat-${visitorTag}-${idemKey ? sha256(`${slug}|${idemKey}`).slice(0, 16) : oneShotTail()}`;
      const startedAt = Date.now();
      if (prior !== "done") note("admitted", slug, { caller: visitor.email || visitor.sub, idem_key: idemKey || "", transport: method, channel: "chat", settler, ...(visitor.tier === "anon" ? { tier: "anon" } : {}) });

      const finish = (outcome, usage = null) => {
        core.releaseSlot(caller.userId, slug);
        const row = core.recordUsage({ caller, slug, idemKey, startedAt, endedAt: Date.now(), outcome, channel: "chat", settler, visitorSub: visitor.sub, visitorTier: visitor.tier, contextId, ...(usage ? { usage } : {}) });
        if (row.settlementStatus === "waived") {
          note("settled", slug, { minutes_billed: 0, usd: 0, settlement_status: "waived", outcome, channel: "chat", settler }, `facade-${row.id}`);
          return;
        }
        void settleChatRow(row)
          .then((ok) => note("settled", slug, {
            minutes_billed: row.minutesBilled,
            usd: Number((row.minutesBilled * row.rateUsd).toFixed(4)),
            settlement_status: ok ? "settled" : "pending",
            outcome, channel: "chat", settler,
          }, `facade-${row.id}`))
          .catch(() => note("settled", slug, {
            minutes_billed: row.minutesBilled,
            usd: Number((row.minutesBilled * row.rateUsd).toFixed(4)),
            settlement_status: "pending",
            outcome, channel: "chat", settler,
          }, `facade-${row.id}`));
      };
      const exitReadonly = () => {
        if (holdsSlot) core.releaseSlot(caller.userId, slug);
      };

      // Visitor scope (matter-threads visitor boundary): the logged-in
      // visitor's opaque scope rides message metadata — the runner prefers it
      // over its session derivation, so the same visitor sees their matters
      // across conversations and different visitors never collide. Hashed
      // here; the raw sub never travels to the serving plane.
      const visitorScope = sha256(`visitor:${visitor.sub}`).slice(0, 32);
      // Mediated connector identity (paas add-served-agent-connector-access D3):
      // register who this turn is BEFORE the first tool call can fire. Awaited on
      // purpose — the platform refuses an unregistered scope (fail closed), so a
      // fire-and-forget race would show the visitor a refusal that is really our
      // own latency. A failure never blocks the turn: connectors are optional,
      // the registration is not the conversation.
      if (registerConnectorActor && state.packId && state.agentId) {
        try {
          await registerConnectorActor({
            packId: state.packId,
            agentId: state.agentId,
            agentPath: state.agentPath ?? null,
            scope: visitorScope,
            // null = a POSITIVE "this visitor has no identity" (anon tier): the
            // platform falls back to the deployment binding and says so, instead
            // of failing closed the way an absent registration does.
            actor: visitor.tier === "tenant" ? visitor.sub : null,
          });
        } catch (e) {
          // Write down WHY, not just that: a 400 here (bad scope, missing actor
          // key) is a bug in this file, a 503 is the packs plane being down, and
          // they get fixed by different people. Both leave the turn running —
          // the connector call will fail closed with actor_registration_missing,
          // which reads confusingly unless this line exists.
          note("connector_identity_unregistered", slug, {
            code: e?.code || "register_failed",
            status: e?.status ?? null,
            tier: visitor.tier,
          });
        }
      }
      const rpcBody = (m) => JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: m,
        params: { message: { role: "user", parts: [{ kind: "text", text }], context_id: contextId, metadata: { visitor_scope: visitorScope } } },
      });

      try {
        if (method === "message/stream") {
          // Ask opt-in (add-copilot-control-surface): streamed turns declare
          // themselves answer-capable so the serving plane forwards in-flight
          // asks as `ask` events instead of declining them. Synchronous turns
          // never opt in — a message/send caller cannot answer anything.
          const upstream = await upstreamFetch(config.agentUrlFor(state.agentPath), {
            method: "POST",
            headers: { ...forwardHeaders(), "Content-Type": "application/json", "X-Serving-Ask": "1" },
            body: rpcBody("message/stream"),
          });
          const ctype = upstream.headers.get("content-type") || "";
          if (!upstream.ok || !ctype.includes("text/event-stream")) {
            const body = await upstream.text().catch(() => "");
            finish("error");
            return res.status(502).json({ error: { code: "UPSTREAM_FAILED", message: `agent route refused the turn: ${body.slice(0, 200) || upstream.status}` } });
          }
          res.status(200).set("Content-Type", "text/event-stream").set("Cache-Control", "no-cache");
          let outcome = "ok";
          let msgUsage = null;
          try {
            const reader = upstream.body.getReader();
            const decoder = new TextDecoder();
            // Byte-verbatim relay with a line scanner riding alongside (the
            // old whole-chunk error regex tolerated torn frames; the scanner
            // does not): `event: ask` frames bind the ask id to THIS visitor
            // so the answer route can refuse everyone else. Keepalive comment
            // frames pass through untouched and land nowhere.
            let sseBuf = "";
            let inAskEvent = false;
            let inMsgEvent = false;
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              const frame = decoder.decode(value, { stream: true });
              res.write(frame);
              sseBuf += frame;
              let nl;
              while ((nl = sseBuf.indexOf("\n")) >= 0) {
                const line = sseBuf.slice(0, nl).trim();
                sseBuf = sseBuf.slice(nl + 1);
                if (/^event:\s*error/.test(line)) {
                  outcome = "error";
                } else if (/^event:\s*ask\s*$/.test(line)) {
                  inAskEvent = true;
                } else if (/^event:\s*message\s*$/.test(line)) {
                  inMsgEvent = true;
                } else if ((inAskEvent || inMsgEvent) && line.startsWith("data:")) {
                  const wasAsk = inAskEvent;
                  inAskEvent = false;
                  inMsgEvent = false;
                  try {
                    const doc = JSON.parse(line.slice(5).trim());
                    if (wasAsk) {
                      const deadlineAt = Number(doc?.deadlineAt);
                      if (typeof doc?.askId === "string" && doc.askId && Number.isFinite(deadlineAt) && deadlineAt > Date.now()) {
                        relayedAsks.set(doc.askId, { visitorSub: visitor.sub, slug, agentPath: state.agentPath, deadlineAt });
                      }
                    } else if (doc?.metadata?.usage) {
                      msgUsage = doc.metadata.usage;
                    }
                  } catch { /* a torn ask/message frame binds nothing */ }
                }
              }
              if (Buffer.byteLength(sseBuf) > sseBufferMaxBytes) {
                // No newline = no line to scan and no bound on the buffer.
                // Stop, drop the partial line, and record an error turn.
                outcome = "error";
                sseBuf = "";
                try { await reader.cancel(); } catch { /* upstream already gone */ }
                break;
              }
            }
          } catch {
            outcome = "error";
          } finally {
            res.end();
            finish(outcome, msgUsage);
          }
          return;
        }

        // Fingerprint = same discipline as the API lane (unify-wanxing-a2a-face
        // 2.1): method + params over the turn's own body, id excluded — a chat
        // key reused with different text is key reuse, refused.
        const out = await core.idempotentSend({
          callerId: caller.userId,
          slug,
          idemKey,
          requestHash: idemKey
            ? sha256(JSON.stringify({ method, params: { message: { role: "user", parts: [{ kind: "text", text }] }, context_id: contextId } }))
            : null,
          exec: async () => {
            const upstream = await upstreamFetch(config.agentUrlFor(state.agentPath), {
              method: "POST",
              headers: { ...forwardHeaders(), "Content-Type": "application/json" },
              body: rpcBody("message/send"),
            });
            const doc = await upstream.json().catch(() => null);
            if (!upstream.ok) {
              throw Object.assign(new Error(`agent route refused the turn (${upstream.status})`), { code: -32033 });
            }
            return { response: doc ?? { jsonrpc: "2.0", id: id ?? null, error: { code: -32001, message: "agent route returned an unreadable response" } } };
          },
        });
        // Same outcome derivation as the API lane (fix-error-turn-billing):
        // the A2A transport carries model-failed turns as HTTP 200 + a
        // JSON-RPC error object — error turns are recorded but waived, and
        // the channel settler is never invoked for them.
        if (!out.replayed) finish(out.response?.error ? "error" : "ok", out.response?.result?.metadata?.usage ?? null);
        else exitReadonly();
        res.status(200).json(out.response);
      } catch (e) {
        // Admission refusals are not turn outcomes (paas fix-agent-serving-
        // stability D2): 409, no usage row, slot simply released.
        if (e?.code === "IDEMPOTENCY_KEY_REUSE" || e?.code === "TURN_IN_FLIGHT") {
          if (holdsSlot) core.releaseSlot(caller.userId, slug);
          note("refused", slug, { stage: "idempotency", code: e.code, channel: "chat", caller: visitor.email || visitor.sub });
          if (e.code === "TURN_IN_FLIGHT") res.set("Retry-After", "5");
          return res.status(409).json({ error: { code: e.code, message: String(e?.message || e) } });
        }
        if (holdsSlot) finish("error");
        else exitReadonly();
        res.status(200).json(jsonRpcError(id, Number.isInteger(e?.code) ? e.code : -32032, String(e?.message || e)));
      }
    });

    // ── Ask answers (add-copilot-control-surface D1): the widget answers an
    // in-flight ask through the same visitor gate as the turn itself. The
    // facade binds each relayed ask to the visitor whose stream carried it —
    // unknown, expired, or foreign ask ids are a structured not-found and
    // nothing is forwarded. First-wins at the facade too: one accepted
    // submission per ask (the runner's own empty-table semantics stay the
    // second gate). Answers ride the chat RPM bound but are NOT metered —
    // the answered turn is already metered by its stream.
    app.post("/api/wanxing/v1/chat/:agentSlug/ask-answer", express.json({ limit: "16kb" }), async (req, res) => {
      const slug = req.params.agentSlug;
      const visitor = await verifyVisitor(req);
      if (!visitor) {
        note("refused", slug, { stage: "visitor", code: "VISITOR_AUTH_REQUIRED", channel: "ask-answer" });
        return res.status(401).json({ error: { code: "VISITOR_AUTH_REQUIRED", message: "a verified visitor credential is required to answer" } });
      }
      if (visitor.tier === "anon" && visitor.slug !== slug) {
        note("refused", slug, { stage: "visitor", code: "VISITOR_AUTH_REQUIRED", tier: "anon", channel: "ask-answer" });
        return res.status(401).json({ error: { code: "VISITOR_AUTH_REQUIRED", message: "this visitor credential was not minted for that agent" } });
      }
      const body = req.body ?? {};
      const askId = typeof body.askId === "string" ? body.askId : "";
      const cancelled = body.cancelled === true;
      if (!askId || (!cancelled && !Array.isArray(body.answers))) {
        return res.status(400).json({ error: { code: "ASK_BAD_REQUEST", message: "askId plus answers[] or cancelled:true required" } });
      }
      if (!checkChatRpm(visitorCallerId(visitor.sub))) {
        return res.status(429).json({ error: { code: "RATE_LIMITED", message: "visitor chat rate limit exceeded" } });
      }
      sweepRelayedAsks();
      const ask = relayedAsks.get(askId);
      if (!ask || ask.slug !== slug || ask.visitorSub !== visitor.sub) {
        return res.status(404).json({ error: { code: "ASK_UNKNOWN", message: "no pending ask for this visitor and agent (it may have expired, been answered, or belong to another visitor)" } });
      }
      relayedAsks.delete(askId);
      let state;
      try {
        state = await agentState(slug);
      } catch (e) {
        return res.status(503).json({ error: { code: "DEPLOYMENT_SOURCE_UNAVAILABLE", message: `deployment source unreachable (${String(e?.message || e)})` } });
      }
      if (!state?.exists || state.paused) {
        return res.status(404).json({ error: { code: "ASK_UNKNOWN", message: "the agent behind this ask is no longer serving" } });
      }
      try {
        const base = config.agentUrlFor(state.agentPath);
        const url = /\/$/.test(base) ? `${base}ask-answer` : `${base}/ask-answer`;
        const upstream = await upstreamFetch(url, {
          method: "POST",
          headers: { ...forwardHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify(cancelled ? { askId, cancelled: true } : { askId, answers: body.answers }),
        });
        const doc = await upstream.json().catch(() => null);
        if (!upstream.ok || !doc || typeof doc !== "object" || typeof doc.accepted !== "boolean") {
          return res.status(502).json({ error: { code: "UPSTREAM_FAILED", message: `agent route refused the answer (${upstream.status})` } });
        }
        note("ask_answered", slug, { ask_id: askId, cancelled, channel: "chat", caller: visitor.email || visitor.sub });
        return res.status(200).json(doc);
      } catch (e) {
        return res.status(502).json({ error: { code: "UPSTREAM_FAILED", message: `agent route refused the answer (${String(e?.message || e)})` } });
      }
    });
  }

  return { register, chatable, hostRemaining, subsidyRemainingToday, settlerFor, settleChatRow, subsidyOpen, anonOpenFor, anonRemainingFor, verifyVisitor, lineState };
}
