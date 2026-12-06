// ── Wanxing facade kernel (add-wanxing-serving-api design D3/D6–D9) ──────────
//
// The protocol-agnostic core of the external front door (ADR-0014): caller-key
// authentication, per-caller rate bounds, (caller, agent) turn slots,
// Idempotency-Key deduplication, and boundary settlement of the caller's
// sub2api key by duration. It knows nothing about A2A — the protocol faces
// (a2a.js today, other protocols later) only call into it.
//
// Settlement direction (probed live 2026-10-03, scripts/probe-wanxing-settle.mjs):
// negative "add" is rejected by sub2api's validation; `operation: "subtract"`
// with a positive amount is the deduction form. The usage-row id rides the
// Idempotency-Key so a retried deduction lands exactly once.

import { createHash, randomBytes } from "node:crypto";

const sha256 = (v) => createHash("sha256").update(String(v)).digest("hex");
// null/undefined and non-numeric stay null — "absent" must never become 0.
const numOrNull = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
// Billed tokens = input + output (the same 合计口径 the runner's own meter
// uses; cache counters are informational and never double-counted here).
const tokenCountOf = (row) => (numOrNull(row.tokensIn ?? row.tokens_in) ?? 0) + (numOrNull(row.tokensOut ?? row.tokens_out) ?? 0);
const cpuSecondsOf = (row) => (numOrNull(row.cpuMs ?? row.cpu_ms) ?? 0) / 1000;
// Settlement inputs are frozen on the usage row at record time. A retry MUST
// price from them, not live config: changing a rate between attempts changes
// the upstream idempotency payload (=> KEY_CONFLICT) and the amount. Rows from
// before the freeze have NULL and fall back to config (the only available
// price); that legacy window ends at the migration.
const frozenRate = (row, camel, snake, fallback) => {
  const v = row[camel] ?? row[snake];
  return v == null || !Number.isFinite(Number(v)) ? fallback : Number(v);
};
// Upstream codes that mean "not decided yet" (the first attempt is still
// processing / in backoff / the store blipped): retry later, do not walk the
// caller toward suspension. Every other error is a real refusal.
const TRANSIENT_SETTLE_CODES = new Set([
  "IDEMPOTENCY_IN_PROGRESS",
  "IDEMPOTENCY_RETRY_BACKOFF",
  "IDEMPOTENCY_STORE_UNAVAILABLE",
]);

export function maskKey(key) {
  const s = String(key || "");
  return s ? `…${s.slice(-4)}` : "";
}

// ── Client-address identity for per-IP admission ────────────────────────────
//
// The gate sits behind the edge proxy, so the trustworthy client address is the
// RIGHTMOST X-Forwarded-For entry (the one the nearest proxy appended); anything
// to its left is client-supplied and spoofable. IPv6 callers get a /64 bucket —
// one host normally owns a whole /64, so masking the interface bits keeps a
// single caller from minting fresh addresses to dodge the bound. Unparseable
// entries are skipped, falling back to the socket peer.
export function maskIp(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    if (end > 0) s = s.slice(1, end);
  }
  s = s.split("%")[0]; // drop an IPv6 zone id
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s);
  if (mapped) s = mapped[1];
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4) {
    if (v4.slice(1).some((o) => Number(o) > 255)) return "";
    return v4.slice(1).map((o) => String(Number(o))).join(".");
  }
  if (!s.includes(":")) return "";
  const halves = s.split("::");
  if (halves.length > 2) return "";
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if ([...left, ...right].some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return "";
  if (halves.length === 1 && left.length !== 8) {
    // Already an IPv6 prefix (clientIp output, e.g. "2001:db8:1:2"): keep the
    // first four groups. Idempotence matters because authenticate re-masks the
    // address the route already derived.
    return left.length >= 1 && left.length <= 4 ? left.map((g) => parseInt(g, 16).toString(16)).join(":") : "";
  }
  if (left.length + right.length > 8) return "";
  const groups = halves.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":");
}

/** The masked client address of an Express request (rightmost XFF, then peer). */
export function clientIp(req) {
  const header = req?.headers?.["x-forwarded-for"];
  const chain = (Array.isArray(header) ? header.join(",") : String(header || ""))
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  const candidates = [...chain].reverse();
  if (req?.socket?.remoteAddress) candidates.push(req.socket.remoteAddress);
  for (const c of candidates) {
    const ip = maskIp(c);
    if (ip) return ip;
  }
  return "";
}

// The public agent identity lives in ./identity.js (unify-wanxing-shared-semantics
// D1: one implementation inside this repo). Re-exported here because three
// existing importers reach it through this module.
export { slugFor } from "./identity.js";

// ── Live instance status (close-wanxing-domain-linkage D2) ──────────────────
//
// The supply spine has always been REQUIRED to carry a serving plane's live
// status (paas spec supply-catalog: "Live instance status reported by the
// serving plane SHALL be included when present") and has always fallen back to
// an explicit "unknown", because this facade never reported one. This is the
// derivation it reports now.
//
// Two rules keep it honest rather than decorative:
//   · silence is NOT health — zero recent turns is `idle`, never `serving`;
//   · a stale snapshot is NOT the last known state — it is `unknown`, because
//     we genuinely do not know right now.
// The only inputs are facts this process already holds: the deployment's pause
// flag and its own usage ledger. No second health source is consulted — that
// would introduce a third vocabulary into a surface that must stay a
// projection of the first.
export const INSTANCE_STATUSES = ["serving", "idle", "paused", "unknown"];

export function statusFor({ paused = false, turns7d = 0, hardStale = false, turns7dUnavailable = false } = {}) {
  // Pause wins over staleness: an administratively paused deployment is a KNOWN
  // state even when the snapshot behind it is old.
  if (paused === true) return "paused";
  if (hardStale === true) return "unknown";
  // An unreadable ledger is not "zero turns": unknown is the only honest answer.
  if (turns7dUnavailable === true) return "unknown";
  return Number(turns7d) > 0 ? "serving" : "idle";
}

export function createWanxingCore({ store, sub2api, resolveDeployment = null, config = {} }) {
  // The share commission knob (ADR-0022 ①): revenue × (1 − commission) is the
  // deployer's share. Valid range is the half-open [0, 1) — anything else
  // falls back to the ADR default with a boot-time warning, never silently.
  const commissionFromEnv = () => {
    const raw = process.env.WANXING_SHARE_COMMISSION;
    if (raw == null || raw === "") return 0.30;
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 0 || v >= 1) {
      console.warn(`[wanxing] WANXING_SHARE_COMMISSION=${raw} out of range [0,1) — falling back to 0.30`);
      return 0.30;
    }
    return v;
  };
  const cfg = {
    ratePerMin: config.ratePerMin ?? Number(process.env.WANXING_RATE_PER_MIN ?? 0.1),
    // Model pass-through (wanxing resource billing): USD per token, settled to
    // the caller and credited straight back to the deployer (whose key already
    // paid the provider). 0 = off, the pre-resource-billing behavior.
    tokenRateUsd: Math.max(0, Number(config.tokenRateUsd ?? process.env.WANXING_RATE_PER_TOKEN_USD ?? 0) || 0),
    // Compute pass-through (cloud-style): USD per CPU-second the turn actually
    // ran. Fair to short/cheap turns — a turn waiting on the model burns almost
    // no CPU and is charged almost nothing. $0.0000083/s ≈ $0.03/core-hour.
    cpuRateUsd: Math.max(0, Number(config.cpuRateUsd ?? process.env.WANXING_RATE_PER_CPU_SEC ?? 0) || 0),
    rpmMax: config.rpmMax ?? Number(process.env.WANXING_RPM_MAX ?? 30),
    keyCacheTtlMs: config.keyCacheTtlMs ?? 60_000,
    negCacheTtlMs: config.negCacheTtlMs ?? 15_000,
    // Bounded verdict cache: arbitrary sk- values reach this Map, so it MUST
    // have a ceiling. 4096 verified callers ≈ a few hundred KB.
    keyCacheMax: (() => {
      const n = Number(config.keyCacheMax ?? process.env.WANXING_KEY_CACHE_MAX ?? 4096);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 4096;
    })(),
    // Per-IP admission bound for unverified sk- shaped keys. Each distinct key
    // costs one upstream GET /v1/models; the 15s negative cache only absorbs a
    // repeat of the SAME key, so a random-key flood would otherwise amplify
    // straight through to sub2api. Conservative by default; 0/absent is NOT
    // read as "off" — an unbounded probe is the defect.
    keyProbeRpmMax: (() => {
      const n = Number(config.keyProbeRpmMax ?? process.env.WANXING_KEY_PROBE_RPM_MAX ?? 10);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 10;
    })(),
    keyProbeWindowMs: (() => {
      const n = Number(config.keyProbeWindowMs ?? process.env.WANXING_KEY_PROBE_WINDOW_MS ?? 60_000);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 60_000;
    })(),
    suspendAfterFailures: config.suspendAfterFailures ?? Number(process.env.WANXING_SUSPEND_AFTER_FAILURES ?? 3),
    idemWindowMs: config.idemWindowMs ?? 86_400_000,
    shareCommission: config.shareCommission ?? commissionFromEnv(),
  };

  // In-memory verdict cache keyed by sha256(key) — the key itself is never a
  // Map key or a stored value (log/audit surfaces only ever see maskKey()).
  // Bounded LRU: random sk- values are attacker-controlled, so an unbounded
  // Map here is a memory leak and an upstream-probe amplifier.
  const verdicts = new Map();
  const verdictTtlMs = Math.max(cfg.keyCacheTtlMs, cfg.negCacheTtlMs);
  let lastVerdictSweep = 0;
  const sweepVerdicts = (now) => {
    // Expired entries are freed even when their keys never come back.
    if (now - lastVerdictSweep < Math.min(verdictTtlMs, 60_000)) return;
    lastVerdictSweep = now;
    for (const [digest, entry] of verdicts) {
      if (now - entry.at >= (entry.ok ? cfg.keyCacheTtlMs : cfg.negCacheTtlMs)) verdicts.delete(digest);
    }
  };
  const rememberVerdict = (digest, entry) => {
    sweepVerdicts(Date.now());
    // Re-insert moves the entry to the newest position (Map preserves order).
    verdicts.delete(digest);
    verdicts.set(digest, entry);
    while (verdicts.size > cfg.keyCacheMax) verdicts.delete(verdicts.keys().next().value);
  };
  const rpmBuckets = new Map(); // userId → { windowStart, count }
  const keyProbeBuckets = new Map(); // masked ip → { windowStart, count }
  let lastKeyProbeSweep = 0;
  // One tick per key that is about to probe upstream. Over the bound, the
  // request is refused before any probe leaves the facade.
  function checkKeyProbeRpm(ip, nowTs = Date.now()) {
    if (nowTs - lastKeyProbeSweep >= cfg.keyProbeWindowMs) {
      lastKeyProbeSweep = nowTs;
      for (const [k, b] of keyProbeBuckets) {
        if (nowTs - b.windowStart >= cfg.keyProbeWindowMs) keyProbeBuckets.delete(k);
      }
    }
    let b = keyProbeBuckets.get(ip);
    if (!b || nowTs - b.windowStart >= cfg.keyProbeWindowMs) {
      b = { windowStart: nowTs, count: 0 };
      keyProbeBuckets.set(ip, b);
    }
    b.count += 1;
    if (b.count <= cfg.keyProbeRpmMax) return { ok: true };
    const retryAfter = Math.max(1, Math.ceil((b.windowStart + cfg.keyProbeWindowMs - nowTs) / 1000));
    return { ok: false, retryAfter };
  }
  const inflightSlots = new Set(); // `${userId}|${slug}`
  const flights = new Map(); // `${userId}|${slug}|${idemKey}` → promise (single-flight)

  const authError = (status, code, message, extra = {}) => ({ ok: false, status, code, message, ...extra });

  async function authenticate(rawKey, opts = {}) {
    // Fail-closed: without the billing plane the facade has no admission
    // rule (same philosophy as the deploy-time balance gate).
    if (!sub2api || sub2api.degraded()) {
      return authError(503, "WANXING_BILLING_UNAVAILABLE", "the billing plane is not configured on this deployment");
    }
    const key = String(rawKey || "").trim();
    if (!/^sk-/.test(key) || key.length > 256) return authError(401, "INVALID_KEY", "a sub2api caller key (sk-…) is required");

    const digest = sha256(key);
    const cached = verdicts.get(digest);
    if (cached && Date.now() - cached.at < (cached.ok ? cfg.keyCacheTtlMs : cfg.negCacheTtlMs)) {
      // LRU touch: a repeatedly used key must not be evicted before one-shots.
      verdicts.delete(digest);
      verdicts.set(digest, cached);
      return cached.verdict;
    }
    if (cached) verdicts.delete(digest);

    // Admission bound BEFORE the probe: a random-key flood from one address
    // must not turn into an equal number of upstream /v1/models calls. Only
    // requests that would actually probe are counted (a cache hit above
    // returns without touching the upstream, so it needs no tick). An absent
    // ip (direct core callers/tests) leaves the legacy behavior untouched.
    const ip = maskIp(opts.ip);
    if (ip) {
      const limit = checkKeyProbeRpm(ip);
      if (!limit.ok) {
        return authError(429, "KEY_PROBE_RATE_LIMITED", "too many unverified caller keys from this address; retry after the hint", {
          retryAfter: limit.retryAfter,
        });
      }
    }

    // The liveness probe IS the billing gate: GET /v1/models runs the full
    // balance/group/quota check at zero cost, and returns the gateway's own
    // refusal code when the key is dead or broke.
    // Transport-level failures (probeKeyLiveness reports status 0 on
    // timeout/unreachable; findUserByKey throws the same class —
    // wanxing-contract-hardening 1.3) are the billing plane being DOWN, not
    // the key being bad: degrade to the existing structured 503 and never
    // cache the verdict (the next request should retry). Gateway refusals
    // (a real status from the gate) keep the 401/402 mapping below.
    let probe;
    let holder;
    try {
      probe = await sub2api.probeKeyLiveness(key);
      if (probe.ok) holder = await sub2api.findUserByKey(key);
    } catch {
      probe = { ok: false, status: 0, code: null, message: "billing plane unreachable" };
    }
    if (!probe.ok && Number(probe.status) === 0) {
      return authError(503, "WANXING_BILLING_UNAVAILABLE", "the billing plane is unreachable right now; retry shortly");
    }
    if (!probe.ok) {
      const broke = /BALANCE/i.test(String(probe.code || "") + String(probe.message || ""));
      const verdict = authError(broke ? 402 : 401, broke ? "INSUFFICIENT_BALANCE" : (probe.code || "INVALID_KEY"), probe.message || "the caller key was refused by the billing gate");
      rememberVerdict(digest, { at: Date.now(), ok: false, verdict });
      return verdict;
    }
    if (!holder || !holder.userId) {
      const verdict = authError(401, "UNRESOLVED_KEY", "the caller key cannot be resolved to a sub2api account");
      rememberVerdict(digest, { at: Date.now(), ok: false, verdict });
      return verdict;
    }
    const state = store.callerState(holder.userId);
    if (state?.suspended_reason) {
      return authError(402, "CALLER_SUSPENDED", `suspended: ${state.suspended_reason}`);
    }
    const verdict = { ok: true, caller: { userId: holder.userId, email: holder.email ?? "" } };
    rememberVerdict(digest, { at: Date.now(), ok: true, verdict });
    return verdict;
  }

  // Rolling per-caller RPM bound across agents (in-memory: anti-abuse
  // backstop; the financial hard cap lives on the key's sub2api windows).
  function checkRpm(userId) {
    const nowTs = Date.now();
    let b = rpmBuckets.get(userId);
    if (!b || nowTs - b.windowStart >= 60_000) {
      b = { windowStart: nowTs, count: 0 };
      rpmBuckets.set(userId, b);
    }
    b.count += 1;
    return b.count <= cfg.rpmMax;
  }

  // One in-flight turn per (caller, agent): the single-writer discipline at
  // the facade. A second concurrent request is refused with a retry hint,
  // never interleaved into the running turn.
  function acquireSlot(userId, slug) {
    const k = `${userId}|${slug}`;
    if (inflightSlots.has(k)) return false;
    inflightSlots.add(k);
    return true;
  }
  function releaseSlot(userId, slug) {
    inflightSlots.delete(`${userId}|${slug}`);
  }

  // Agent admission: visibility first (public = any solvent key), then the
  // private allowlist; paused answers its state explicitly, never a timeout.
  function admit(caller, agent) {
    if (!agent.exists) return authError(404, "AGENT_NOT_FOUND", "no such agent is deployed on this platform");
    if (agent.paused) return authError(423, "AGENT_PAUSED", "this agent is paused");
    // Disabled in the registry = not servable, the same rule 壹座 applies
    // (wanxing-fleet filters `is_enabled !== false`). Distinct from paused: a
    // pause is temporary and the deployer's, a disable is the registry's own
    // off-switch. Both refuse, with different codes so a caller can tell why.
    if (agent.disabled) return authError(423, "AGENT_DISABLED", "this agent is disabled in the registry");
    if (agent.visibility === "private" && !store.allowlistHas(agent.slug, caller.userId)) {
      return authError(403, "CALLER_NOT_AUTHORIZED", `caller ${caller.email || caller.userId} is not on this agent's allowlist`);
    }
    return { ok: true };
  }

  // Idempotency for message/send (unify-wanxing-a2a-face 2.1 — paas
  // fix-agent-serving-stability D1/D2 backport):
  //   - replay ONLY successful outcomes, and only when the request body's
  //     fingerprint matches the one recorded with the key — a recording with
  //     no fingerprint (predating fingerprinting) cannot match anything, so
  //     it re-executes once and the backfill binds it from then on;
  //   - a key reused with a different body is refused (IDEMPOTENCY_KEY_REUSE)
  //     — never a silent replay of the old answer (the reset-ticket trap);
  //   - a recorded error is NEVER replayed: the same key re-executes and the
  //     new outcome overwrites the row — retried failures are real retries.
  // Concurrent duplicates join the single in-process flight. The ledger row
  // is written before execution, so a crash mid-turn still leaves `running` —
  // treated as absent after the window, never replayed half-done.
  async function idempotentSend({ callerId, slug, idemKey, requestHash = null, taskId = null, contextId = null, exec }) {
    if (!idemKey) return { replayed: false, ...(await exec()) };
    const existing = store.requestGet(callerId, slug, idemKey);
    const inWindow = existing && Date.now() - existing.created_at < cfg.idemWindowMs;
    if (inWindow && existing.request_hash && requestHash && existing.request_hash !== requestHash) {
      throw Object.assign(
        new Error("this Idempotency-Key is bound to a different request body; mint a new key"),
        { code: "IDEMPOTENCY_KEY_REUSE", status: 409 },
      );
    }
    // Replay a recorded success — EXCEPT the heal case: a recording with no
    // fingerprint meeting a fingerprint-bearing retry cannot be trusted to
    // match (the reset-ticket hole); it re-executes and the backfill binds
    // it. Both-sides-fingerprintless callers keep plain replay semantics.
    if (inWindow && existing.state === "done" && !(existing.request_hash == null && requestHash != null)) {
      return { replayed: true, response: JSON.parse(existing.response) };
    }
    const flightKey = `${callerId}|${slug}|${idemKey}`;
    const running = flights.get(flightKey);
    if (running) {
      await running;
      const row = store.requestGet(callerId, slug, idemKey);
      return { replayed: true, response: row?.response ? JSON.parse(row.response) : null };
    }
    const claimed = store.requestStart(callerId, slug, idemKey, requestHash, taskId, contextId, cfg.idemWindowMs);
    if (!claimed) {
      // Lost the atomic claim: another process owns this key. Re-read the row
      // it committed — the pre-check above may have run before that commit.
      // Never execute a second time: a different body is a conflict, a
      // same-body duplicate joins the owner's outcome (poll the ledger).
      let row = store.requestGet(callerId, slug, idemKey);
      if (row && row.request_hash && requestHash && row.request_hash !== requestHash) {
        throw Object.assign(
          new Error("this Idempotency-Key is bound to a different request body; mint a new key"),
          { code: "IDEMPOTENCY_KEY_REUSE", status: 409 },
        );
      }
      const deadline = Date.now() + 60_000;
      while (row && row.state === "running" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        row = store.requestGet(callerId, slug, idemKey);
      }
      if (row && row.state !== "running" && row.response) {
        // Re-check AFTER the poll: the owner may have committed its row (and
        // its fingerprint) only after the first re-read. A recorded turn with
        // no fingerprint (a pre-fingerprinting owner) cannot match a
        // fingerprint-bearing retry either — replaying it would hand a
        // different body the winner's answer (the reset-ticket trap).
        if (requestHash != null && row.request_hash !== requestHash) {
          throw Object.assign(
            new Error("this Idempotency-Key's recorded turn cannot be matched to this request; mint a new key"),
            { code: "IDEMPOTENCY_KEY_REUSE", status: 409 },
          );
        }
        return { replayed: true, response: JSON.parse(row.response) };
      }
      throw Object.assign(
        new Error("a turn for this Idempotency-Key is already in flight; retry shortly"),
        { code: "TURN_IN_FLIGHT" },
      );
    }
    const flight = (async () => {
      try {
        const out = await exec();
        // The row records how the turn ENDED, and a caller-stopped turn is
        // `cancelled`, not `done`. Booking it as `done` split the two read
        // faces apart: the request row said done while the usage row (whose
        // outcome the send path already derived correctly) said cancelled with
        // 0 minutes — measured live 2026-11-21 through the public facade.
        const endedAs = out?.response?.result?.state === "cancelled" ? "cancelled" : "done";
        store.requestFinish(callerId, slug, idemKey, endedAs, JSON.stringify(out.response ?? out), requestHash);
        return { replayed: false, ...out };
      } catch (e) {
        store.requestFinish(callerId, slug, idemKey, "error", JSON.stringify({ error: { code: e.code ?? -32032, message: String(e?.message || e) } }), requestHash);
        throw e;
      } finally {
        flights.delete(flightKey);
      }
    })();
    flights.set(flightKey, flight);
    return flight;
  }

  // Admission triage for the protocol face: a finished request replays from
  // the ledger (no slot, no RPM — it is a read), a running flight is JOINED
  // (the turn is already admitted; spec: concurrent duplicates both receive
  // its outcome), and only a genuinely new turn goes through rate + slot.
  // An error row — or a done row with no recorded fingerprint (legacy, pre-
  // fingerprinting) — is `new`: its retry is a real turn and pays full
  // admission; the retry's backfill binds the key from then on.
  function idempotencyState({ callerId, slug, idemKey }) {
    if (!idemKey) return "new";
    if (flights.has(`${callerId}|${slug}|${idemKey}`)) return "running";
    const row = store.requestGet(callerId, slug, idemKey);
    if (row && Date.now() - row.created_at < cfg.idemWindowMs) {
      if (row.state === "running") return "running";
      return row.state === "done" && row.request_hash ? "done" : "new";
    }
    return "new";
  }

  // ── Boundary settlement (spec: platform-billing) ─────────────────────────
  // Minutes round UP — a 5-second turn bills one minute unit (the rate table
  // is per started minute). outcome=error rows are recorded but waived: the
  // caller is never charged for a turn that produced nothing.
  function recordUsage({ caller, slug, idemKey, startedAt, endedAt, outcome, channel = null, settler = null, visitorSub = null, visitorTier = null, missionId = null, clusterTurnId = null, contextId = null, usage = null }) {
    const durationMs = Math.max(0, endedAt - startedAt);
    const billable = outcome === "ok";
    const minutesBilled = billable ? Math.max(1, Math.ceil(durationMs / 60_000)) : 0;
    // Serving-plan election (add-serving-plans D2): an API-lane turn by a
    // caller with an active plan settles against the plan — stamped at record
    // time, the same discipline as the chat lane stamps its settler. Chat rows
    // arrive with their settler already resolved and are never re-elected.
    // Mission dispatch rows (add-mission-definitions D4) arrive settler-stamped
    // ('mission') for the same reason: they never elect the owner's plan.
    let planRef = null;
    if (!channel && !settler) {
      const plan = store.planGet(caller.userId);
      if (plan) {
        settler = "plan";
        planRef = plan.planRef;
      }
    }
    const row = {
      id: `wu_${randomBytes(12).toString("hex")}`,
      callerId: caller.userId,
      callerEmail: caller.email,
      agentSlug: slug,
      idemKey: idemKey || "",
      startedAt,
      endedAt,
      durationMs,
      outcome,
      minutesBilled,
      rateUsd: cfg.ratePerMin,
      // Frozen settlement inputs (see frozenRate): retries price from these.
      tokenRateUsd: cfg.tokenRateUsd,
      cpuRateUsd: cfg.cpuRateUsd,
      shareCommission: cfg.shareCommission,
      settlementStatus: billable ? "pending" : "waived",
      // Chat-lane dimensions (add-agent-chat-lane D3); api rows keep nulls.
      // visitor_tier (add-embed-copilot-lane D2): 'anon' for embed-lane
      // ephemeral visitors, 'tenant' for logged-in ones; null = tenant (the
      // store default covers API-era and tenant rows alike).
      ...(channel ? { channel } : {}),
      ...(settler ? { settler } : {}),
      ...(visitorSub ? { visitorSub } : {}),
      ...(visitorSub && visitorTier ? { visitorTier } : {}),
      planRef,
      // Per-turn resource facts (wanxing resource billing): recorded beside the
      // billed minutes so the turn's real cost is auditable. Only present when
      // the runner echoed a measurable usage — absent stays NULL, not 0.
      ...(usage && typeof usage === "object"
        ? {
            tokensIn: numOrNull(usage.input_tokens),
            tokensOut: numOrNull(usage.output_tokens),
            cacheReadTokens: numOrNull(usage.cache_read_tokens),
            cacheWriteTokens: numOrNull(usage.cache_write_tokens),
            cpuMs: numOrNull(usage.cpu_ms),
            memMbMs: numOrNull(usage.mem_mb_ms),
          }
        : {}),
      ...(missionId ? { missionId } : {}),
      // Cluster-turn linkage (add-cluster-service-unit D4): members of one
      // composite call share the id; the composite itself records no row.
      ...(clusterTurnId ? { clusterTurnId } : {}),
      // Turn-lineage key (reconcile-turn-economics): the context id this turn
      // ran under, so the ledger row joins its observer turn_ended exactly.
      ...(contextId ? { contextId } : {}),
      // observe-harness-dimension: the harness that actually drove this turn
      // (runner echoes it in the usage block). Absent → NULL (legacy rows).
      ...(usage?.harness ? { harness: String(usage.harness) } : {}),
    };
    store.usageInsert(row);
    return row;
  }

  // ── Deployer revenue share (add-deployer-revenue-share, ADR-0022) ─────────
  // Deployer resolution: slug → deployment snapshot's deployedBy email →
  // sub2api user id, with a TTL cache mirroring the subsidy-holder cache's
  // shape. Resolution failure is a pending-earnings condition (the account
  // may exist later), never an admission or settlement failure.
  let deployerCache = null; // Map<email, { at, userId } | { at, miss: true }>
  async function resolveDeployerUser(slug) {
    if (!resolveDeployment) return null;
    let dep;
    try {
      dep = await resolveDeployment(slug);
    } catch {
      return null;
    }
    const email = dep?.deployedBy;
    if (!email) return null;
    const hit = deployerCache?.get(email);
    if (hit && Date.now() - hit.at < 300_000) return hit.miss ? null : { userId: hit.userId, email };
    let out = null;
    try {
      const acct = sub2api && !sub2api.degraded() ? await sub2api.findUserByEmail(email) : null;
      if (acct?.userId != null) out = { userId: Number(acct.userId), email };
    } catch { /* cached as a miss for the window; the sweep retries */ }
    if (!deployerCache) deployerCache = new Map();
    deployerCache.set(email, out ? { at: Date.now(), userId: out.userId } : { at: Date.now(), miss: true });
    return out;
  }

  // Share eligibility (design D1): externally-settled real money only — the
  // API lane's key-balance deduction path (no channel dim, no settler), with
  // billable minutes, a resolvable deployer who is not the caller. Plan,
  // mission, subsidy, host, and own-key turns never share; waived/error rows
  // never share (negative protection's positive face).
  async function creditShare(rowIn) {
    try {
      // Both row shapes arrive here: the in-memory recordUsage row (camelCase,
      // no channel key) and DB-read rows (snake_case, channel='api' default).
      // Normalize once at the door — the API lane is "not chat", which is
      // what eligibility means, and the slug answers both spellings.
      const row = { ...rowIn, agentSlug: rowIn.agentSlug ?? rowIn.agent_slug };
      if (row.channel && row.channel !== "api") return false;
      if (row.settler) return false;
      if (!(row.minutesBilled > 0)) return false;
      const existing = store.earningsGet(row.id);
      if (existing?.status === "settled") return true; // already credited (race/retry)
      const deployer = await resolveDeployerUser(row.agentSlug);
      if (!deployer) return false;
      if (deployer.userId === Number(row.callerId)) return false; // self-call: no share
      const serviceRevenue = Number((row.minutesBilled * row.rateUsd).toFixed(4));
      const tokenRate = frozenRate(row, "tokenRateUsd", "token_rate_usd", cfg.tokenRateUsd);
      const cpuRate = frozenRate(row, "cpuRateUsd", "cpu_rate_usd", cfg.cpuRateUsd);
      const commission = frozenRate(row, "shareCommission", "share_commission", cfg.shareCommission);
      // Model pass-through goes back to the deployer in full (their key paid
      // the provider); the commission applies only to the service fee.
      const tokenCost = Number((tokenCountOf(row) * tokenRate).toFixed(10));
      const cpuCost = Number((cpuSecondsOf(row) * cpuRate).toFixed(10));
      const revenue = Number((serviceRevenue + tokenCost + cpuCost).toFixed(4));
      // Deployer gets the model pass-through back; compute (cpu) is platform
      // cost and stays with the platform. Commission applies to service only.
      const amount = Number((tokenCost + serviceRevenue * (1 - commission)).toFixed(8));
      if (!(amount > 0)) return false;
      store.earningsInsertOrIgnore({
        usageId: row.id, deployerUserId: deployer.userId, deployerEmail: deployer.email,
        agentSlug: row.agentSlug, revenueUsd: revenue, amountUsd: amount, commission,
        serviceRevenueUsd: serviceRevenue, tokenCostUsd: tokenCost,
      });
      // A fresh 200 landed now; a replayed 200 landed on the earlier attempt.
      // Any error (IN_PROGRESS/CONFLICT/…) is NOT landed — the outer catch
      // leaves the earnings row pending for the sweep.
      await sub2api.adjustBalance({
        userId: deployer.userId,
        amountUsd: amount,
        operation: "add",
        idempotencyKey: `share:${row.id}`,
      });
      store.earningsMarkSettled(row.id);
      return true;
    } catch (e) {
      // A share is a credit owed to the deployer, never a charge — failures
      // leave the row pending for the sweep and can never suspend anyone.
      console.warn(`[wanxing:share] credit failed for ${row.id}: ${e?.message || e}`);
      return false;
    }
  }

  // Reconciliation (design D3): the epoch is this code's first boot — rows
  // settled after it that meet eligibility but lack their share twin (the
  // crash window between usageMarkSettled and the earnings insert) are
  // backfilled here; history before the epoch is never touched.
  async function sweepEarnings() {
    const epoch = store.metaGet("share_epoch");
    if (epoch == null) return;
    for (const row of store.usageSettledSinceWithoutShare(Number(epoch))) {
      await creditShare({ ...row, callerId: row.caller_id, minutesBilled: row.minutes_billed, rateUsd: row.rate_usd });
    }
    for (const er of store.earningsPending()) {
      const row = store.usageGet(er.usageId);
      if (!row) continue;
      await creditShare({ ...row, callerId: row.caller_id, minutesBilled: row.minutes_billed, rateUsd: row.rate_usd });
    }
  }

  // Virtual usage mirror (add-serving-plans D6): a plan-settled turn is
  // invisible on the caller's own sub2api panel — nothing was charged there,
  // the drawdown happened against our plan ledger. Mirror it as a
  // display-only row so the customer can see what the plan consumed.
  //
  // Discipline (the contract's own words): fire-and-forget. The ledger of
  // record is wanxing_usage; a mirror failure must never fail, delay, or
  // retry the settlement — retrying would re-open the suspension ladder for
  // a cosmetic write. external_id is our wu_ row id, so a sweep that
  // re-marks an old row cannot double-count: the sub2api side is unique on it.
  function mirrorPlanUsage(row) {
    if (!sub2api || typeof sub2api.mirrorUsage !== "function") return; // no mirror capability
    if (typeof sub2api.degraded === "function" && sub2api.degraded()) return; // no admin credential
    // minutes 必须是整数：sub2api 侧该字段是 Go 的 `int`，收到 2.4 会在
    // ShouldBindJSON 上失败回 400，而镜像失败只打一行 warn —— 那形态（端点写了、
    // 每轮都 400、日志里只有一行）看不出是 bug。今天上游 minutesBilled 出自
    // Math.ceil 恒为整数，这里取整只是把「将来有人把它改成小数」的后果从
    // 「静默不落」变成「按分钟四舍五入」。
    const minutes = Math.round(Number(row.minutesBilled ?? row.minutes_billed ?? 0) || 0);
    if (!(minutes > 0)) return; // waived / zero-duration rows have nothing to mirror
    const planRef = row.planRef ?? row.plan_ref ?? "(unknown)";
    const agent = row.agentSlug ?? row.agent_slug ?? "-";
    // status 必须进日志：客户端把 HTTP 码挂在 error 上（sub2api-admin 的 call()），
    // 而只打 message 时 404（端点没上产）、400（载荷/校验）、401（凭据）、502/无
    // status（传输）在日志里完全同形 —— 上产后排障只能靠猜。
    const warn = (e) =>
      console.warn(
        `[wanxing:mirror] usage mirror failed for ${row.id} (status ${e?.status ?? "n/a"}): ${e?.message || e}`,
      );
    try {
      // Promise.resolve wraps both shapes: a client that rejects and one that
      // throws synchronously (older stub / broken build) must both end here.
      Promise.resolve(
        sub2api.mirrorUsage({
          externalId: row.id,
          userId: row.callerId ?? row.caller_id,
          minutes,
          note: `wanxing plan ${planRef} (agent ${agent})`,
          recordedAt: row.endedAt ?? row.ended_at ?? Date.now(),
        }),
      ).catch(warn);
    } catch (e) {
      warn(e);
    }
  }

  async function trySettle(row) {
    // A waived row has nothing to move. `recordUsage` bills only `outcome ===
    // "ok"`, so an error/cancelled row carries minutes_billed 0 — and asking
    // the billing plane to subtract 0 is an upstream refusal, not a settle.
    // Those refusals walked the failure ladder to the suspension threshold:
    // measured live 2026-11-21, a run of cancelled turns suspended the test
    // caller (`CALLER_SUSPENDED: settlement failed 9× (internal error)`) for
    // turns that were never going to be charged. The mark IS the settlement,
    // exactly as it already is for plan and mission rows.
    if (row.settlementStatus === "waived" || Number(row.minutesBilled) === 0) {
      store.usageMarkSettled(row.id);
      store.clearCaller(row.callerId);
      await creditShare(row);
      return true;
    }
    // Plan-backed rows settle locally (add-serving-plans D2): the drawdown IS
    // the ledger row — remaining minutes derive from it, so settlement is just
    // the mark. No external call and no failure ladder; a repeated mark (inline
    // settle + sweep racing) is a no-op UPDATE.
    if (row.settler === "plan") {
      store.usageMarkSettled(row.id);
      // add-serving-plans D6: make the drawdown visible on the caller's own
      // panel. Not awaited on purpose — see mirrorPlanUsage.
      mirrorPlanUsage(row);
      return true;
    }
    // Mission dispatch rows (add-mission-definitions D4) settle locally for
    // the same reason one step removed: the planner deployment's own billing
    // key already paid the model call upstream (the runner's lane), so the
    // facade-side row exists for cap accounting and audit only — the mark IS
    // the settlement, and the cap is a dispatch gate, never a money mover.
    if (row.settler === "mission") {
      store.usageMarkSettled(row.id);
      return true;
    }
    const serviceUsd = Number((row.minutesBilled * row.rateUsd).toFixed(4));
    // Resource pass-through (wanxing resource billing): the caller pays for the
    // model tokens the turn consumed at the configured per-token rate. The
    // deployer's key already paid the provider, so creditShare hands this
    // component straight back — the platform earns on minutes, not tokens.
    // 0 rate = the pre-resource-billing amount, unchanged.
    const tokenRate = frozenRate(row, "tokenRateUsd", "token_rate_usd", cfg.tokenRateUsd);
    const cpuRate = frozenRate(row, "cpuRateUsd", "cpu_rate_usd", cfg.cpuRateUsd);
    const tokenUsd = Number((tokenCountOf(row) * tokenRate).toFixed(10));
    // Actual compute (cloud-style): CPU-seconds the turn ran, at the core-second
    // rate. Waiting on the model is not charged — this is the fairness fix.
    const cpuUsd = Number((cpuSecondsOf(row) * cpuRate).toFixed(10));
    const amount = Number((serviceUsd + tokenUsd + cpuUsd).toFixed(8));
    // Zero-amount resource billing: with no minute fee, a turn whose usage was
    // never reported (no tokens, no CPU) computes to $0. Asking the billing
    // plane to subtract 0 is an upstream refusal and used to walk the failure
    // ladder into a caller suspension. Nothing to move = the mark IS the
    // settlement (the same rule waived rows already follow).
    if (!(amount > 0)) {
      store.usageMarkSettled(row.id);
      store.clearCaller(row.callerId);
      await creditShare(row);
      return true;
    }
    try {
      await sub2api.adjustBalance({
        userId: row.callerId,
        amountUsd: amount,
        operation: "subtract",
        idempotencyKey: row.id,
      });
      store.usageMarkSettled(row.id);
      store.usageSetCharged(row.id, amount); // actual deduction (incl. resources)
      store.clearCaller(row.callerId);
      await creditShare(row); // ADR-0022: same-turn deployer share, best-effort
      return true;
    } catch (e) {
      // A replay is never an error: sub2api answers a replay with 200 +
      // X-Idempotency-Replayed. IN_PROGRESS / RETRY_BACKOFF / KEY_CONFLICT /
      // KEY_INVALID / any other error means the deduction did NOT land —
      // settle and share NOTHING; leave the row pending.
      const code = e?.code ?? null;
      if (TRANSIENT_SETTLE_CODES.has(code)) {
        console.warn(`[wanxing:settle] ${code} for ${row.id}; still pending, will retry`);
        return false;
      }
      console.warn(`[wanxing:settle] deduction failed for ${row.id} (status ${e?.status ?? "n/a"}, code ${code ?? "n/a"}): ${e?.message || e}`);
      const failures = store.recordSettlementFailure(row.callerId, e?.message || "settlement failed");
      if (failures >= cfg.suspendAfterFailures) {
        store.suspendCaller(row.callerId, `settlement failed ${failures}× (${e?.message || e})`);
      }
      return false;
    }
  }

  // Boot/timer sweep: retry everything still pending. The row id's
  // Idempotency-Key makes retries safe — a deduction that already landed
  // replays as 200 + X-Idempotency-Replayed (a normal success, not an error);
  // an error reply means it did not land and the row stays pending. Chat-lane pending
  // rows (channel=chat) settle against their settler, not the caller's key:
  // onChatRow owns them (add-agent-chat-lane 3.2); without the hook they
  // stay pending for a later sweep that has one.
  async function settlePending(onChatRow = null) {
    // First boot of the share code stamps the epoch (ADR-0022 D3): rows
    // settled after it are reconciled against the earnings ledger each sweep;
    // rows before it are history and are never backfilled.
    if (store.metaGet("share_epoch") == null) store.metaPut("share_epoch", String(Date.now()));
    for (const raw of store.usagePending()) {
      const row = { ...raw, callerId: raw.caller_id, minutesBilled: raw.minutes_billed, rateUsd: raw.rate_usd };
      try {
        if (row.channel === "chat" && onChatRow) {
          await onChatRow(row);
        } else if (row.channel !== "chat") {
          await trySettle(row);
        }
      } catch { /* logged by the failure counter / chat settle hook */ }
    }
    await sweepEarnings();
  }

  // ── Serving-plan admission + state (add-serving-plans D3) ────────────────
  // Remaining minutes derive from the ledger (cap − plan-settled minutes for
  // the caller) — no counter, so a cap adjustment is effective on the very
  // next admission and there is nothing to unsuspend.
  function planStateFor(callerId) {
    const plan = store.planGet(callerId);
    if (!plan) return null;
    const used = store.planUsed(callerId);
    return { plan, used, remaining: Math.max(0, plan.limitMinutes - used) };
  }

  function checkPlan(caller) {
    const st = planStateFor(caller.userId);
    if (!st) return { ok: true };
    if (st.remaining <= 0) {
      return authError(402, "PLAN_EXHAUSTED", "the caller's serving plan has no minutes left — ask the operator to adjust the plan");
    }
    return { ok: true, plan: { planRef: st.plan.planRef, remainingMinutes: st.remaining } };
  }

  // ── Task handle (harden-agent-runtime-spine, a2a-task-handle) ────────────
  //
  // The caller-facing address of one logical call. It is a thin layer over the
  // idempotency ledger on purpose — a second table would let the two disagree
  // about whether a task is still running.

  /**
   * Bind a minted id to an EXISTING ledger row (write-once; a replay keeps the
   * first). The fresh path passes the id straight to `requestStart` instead —
   * a bind before the row exists updates zero rows.
   */
  function taskBind({ callerId, slug, idemKey, taskId }) {
    return store.taskBind(callerId, slug, idemKey, taskId);
  }

  /**
   * Register an address that did NOT go through the idempotency ledger (the
   * `message/stream` lane never replays). `ledgerKey` is a synthetic,
   * per-call key so the row is addressable by task id but never collides with
   * a caller Idempotency-Key.
   */
  function taskStart({ callerId, slug, ledgerKey, taskId, contextId = null }) {
    return store.requestStart(callerId, slug, ledgerKey, null, taskId, contextId);
  }

  /** Close a stream-registered row with the turn's true terminal state. */
  function taskFinish({ callerId, slug, ledgerKey, state, response = null }) {
    return store.requestFinish(callerId, slug, ledgerKey, state, response == null ? null : JSON.stringify(response));
  }

  /** Scope check happens HERE: a caller may only address their own tasks. */
  function taskLookup({ callerId, slug, taskId }) {
    const row = store.requestByTask(taskId);
    if (!row) return null;
    if (Number(row.caller_id) !== Number(callerId) || row.agent_slug !== slug) return null;
    return { ...row, task_id: row.task_id };
  }

  /**
   * The seat mailbox row for a task id, if any. Callers MUST gate this behind
   * taskLookup (the ledger row proves ownership); a mailbox row alone is not
   * caller-scoped.
   */
  function taskSeat({ taskId }) {
    return store.mailboxGet(taskId);
  }

  /**
   * Ask the executing runner to stop, then settle the ledger — but ONLY when
   * the runner confirms a stop. Reporting `cancelled` after a failed relay is
   * how a caller ends up believing a turn stopped while it kept burning tokens.
   *
   * The relay is passed IN (the protocol face owns the forward transport and
   * its credentials); core only owns the ledger rule.
   */
  async function taskCancel({ taskId, row, relay }) {
    let stopped = "unknown";
    try {
      stopped = await relay({ taskId, row });
    } catch (e) {
      console.warn(`[wanxing:cancel] relay failed for ${taskId}: ${e?.message || e}`);
      stopped = "error";
    }
    if (stopped === "unsupported") return { stopped: "unsupported", row };
    // ONLY a confirmed stop lands `cancelled`. `not-running` means the runner
    // no longer has the turn — it may have FINISHED, not stopped; writing
    // `cancelled` there rewrote a completed row and then blocked the flight's
    // own terminal write (fix-a2a-task-address-lifecycle 3.1). Leave it to the
    // flight to record what actually happened.
    if (stopped !== "cancelled") {
      return { stopped: stopped === "error" ? "error" : stopped === "not-running" ? "not-running" : "unknown", row: store.requestByTask(taskId) };
    }
    store.taskCancel(taskId);
    return { stopped, row: store.requestByTask(taskId) };
  }

  return {
    config: cfg,
    authenticate,
    checkRpm,
    acquireSlot,
    releaseSlot,
    admit,
    idempotentSend,
    idempotencyState,
    taskBind,
    taskStart,
    taskFinish,
    taskLookup,
    taskSeat,
    taskCancel,
    recordUsage,
    trySettle,
    settlePending,
    creditShare,
    planStateFor,
    checkPlan,
  };
}
