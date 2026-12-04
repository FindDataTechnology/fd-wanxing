// ── Wanxing facade, A2A protocol face (add-wanxing-serving-api design D2/D5) ─
//
// The v1 wire protocol of the external front door: native A2A JSON-RPC at
// per-agent routes, the public catalog and cards, forwarded to the agent's
// runtime route through the registry proxy on the platform's internal dual
// credentials (X-Authorization service credential + Authorization backend
// token — both platform-held; the caller's sub2api key never travels past
// this module). Everything auth/limit/idempotency/settlement-shaped is
// delegated to the protocol-agnostic core.

import express from "express";
import { createHash, randomBytes } from "node:crypto";
import { statusFor, clientIp } from "./core.js";
import { createSnapshotCache } from "./snapshot-cache.js";
import { postJsonWithDeadline } from "./lib/postJsonWithDeadline.js";

const sha256 = (v) => createHash("sha256").update(String(v)).digest("hex");

/**
 * Attach `task_id` to a JSON-RPC answer WITHOUT rewriting the answer's shape.
 * A result may be a Message object directly (the runner's send shape) or an
 * object carrying `message`; both tolerate an extra top-level key, and an
 * error answer gets it too (a caller whose call failed still needs the id to
 * ask what happened). Anything that is not an object passes through untouched.
 */
function withTaskId(response, taskId) {
  if (!response || typeof response !== "object") return response;
  const r = response.result;
  if (r && typeof r === "object" && !Array.isArray(r)) {
    // An answer that ALREADY carries a task id keeps it: the mailbox branch
    // mints the id the result will actually be filed under, and overwriting it
    // with ours would leave the caller holding an address nothing answers to.
    if (r.task_id) return response;
    return taskId ? { ...response, result: { ...r, task_id: taskId } } : response;
  }
  // No result (an error answer): put the id beside the error so the caller can
  // still address the attempt that failed.
  return taskId ? { ...response, task_id: taskId } : response;
}

function safeParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

// ── A2A standard outbound shape (fix-a2a-wire-shape) ────────────────────────
//
// Internally a task state is done/error/cancelled/running; the A2A wire
// vocabulary is completed/failed/canceled/working (plus unknown). Map at the
// EDGE only — storage keeps its own words. Legacy snake fields are retained
// beside the standard ones so existing clients do not regress.
const A2A_STATE = { done: "completed", error: "failed", cancelled: "canceled", running: "working", unknown: "unknown" };

export function a2aTaskState(state) {
  return A2A_STATE[state] ?? "unknown";
}

/**
 * Add camelCase `messageId`/`contextId` beside the runner's snake fields.
 * Covers BOTH reply shapes: the direct message (`result.message_id`) and the
 * nested `result.message.message_id` the cluster face emits. Idempotent — an
 * already-camelCase field wins. Exported so every A2A exit (a2a + cluster)
 * maps in one place (fix-a2a-wire-shape 1.3).
 */
export function withA2aMessageFields(response) {
  const r = response?.result;
  if (!r || typeof r !== "object" || Array.isArray(r)) return response;
  const fill = (obj) => {
    if (!obj || typeof obj !== "object") return obj;
    const add = {};
    if (obj.messageId == null && obj.message_id) add.messageId = obj.message_id;
    if (obj.contextId == null && obj.context_id) add.contextId = obj.context_id;
    return Object.keys(add).length ? { ...obj, ...add } : obj;
  };
  const top = fill(r);
  const hasNested = r.message && typeof r.message === "object";
  const nested = hasNested ? fill(r.message) : r.message;
  if (top === r && nested === r.message) return response;
  return { ...response, result: hasNested ? { ...top, message: nested } : top };
}

const EXTERNAL_CONTEXT_PREFIX = "wx:"; // the runner's reap pass keys on this (design D10)

const textOf = (message) => {
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  const text = parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join("").trim();
  return text || null;
};

// ── Non-text parts (openspec: add-caas-delivery-contract) ───────────────────
//
// A2A used to flatten `parts` to text and drop everything else, so an agent
// could not hand a file, a chart or an asset reference to another agent — the
// one leg of agent↔agent communication with no route at all.
//
// `artifact_ref` is the form that carries an ASSET LEDGER reference (never
// inline bytes; caas-forms.json: asset.inline_bytes === false):
//
//   { kind: "artifact_ref", assetId, mime, downloadUrl?, sha256?, size? }
//
// Unknown kinds are REFUSED with their names, not silently dropped — a message
// that arrives missing the one thing it was sent to deliver is worse than an
// error. Text parts keep flowing exactly as before (byte-identical for callers
// that only send text).
const ARTIFACT_PART = "artifact_ref";
const KNOWN_TEXT_KINDS = new Set(["text"]);

export function artifactPartsOf(message) {
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  return parts.filter((p) => p && p.kind === ARTIFACT_PART);
}

/** Validate + normalise incoming parts. Returns {text, artifacts, unknown}. */
export function readParts(message) {
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  const artifacts = [];
  const unknown = [];
  for (const p of parts) {
    if (!p || typeof p !== "object") continue;
    const kind = p.kind ?? (typeof p.text === "string" ? "text" : "");
    if (KNOWN_TEXT_KINDS.has(kind) || p.type === "text") continue;
    if (kind === ARTIFACT_PART) {
      const assetId = String(p.assetId ?? p.asset_id ?? "").trim();
      if (!assetId) {
        unknown.push({ kind, reason: "artifact_ref requires assetId" });
        continue;
      }
      artifacts.push({
        kind: ARTIFACT_PART,
        assetId,
        mime: String(p.mime ?? "").trim() || "application/octet-stream",
        ...(p.downloadUrl ? { downloadUrl: String(p.downloadUrl) } : {}),
        ...(p.sha256 ? { sha256: String(p.sha256) } : {}),
        ...(Number.isFinite(p.size) ? { size: Number(p.size) } : {}),
      });
      continue;
    }
    unknown.push({ kind: String(kind || "<none>") });
  }
  return { text: textOf(message), artifacts, unknown };
}

/** Compose an A2A result message carrying text plus any artifact refs. */
export function composeParts({ text, artifacts = [] }) {
  const parts = [];
  if (text) parts.push({ kind: "text", text });
  for (const a of artifacts) parts.push({ kind: ARTIFACT_PART, ...a });
  return { role: "agent", parts };
}

const jsonRpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

// A turn that exhausted ITS OWN budget is -32041 ("timed out"), never the generic
// -32032 ("could not talk to the upstream"): callers key on that difference, and
// the nightly inspection lane reads -32032 as "transport fault, retry later".
// TWO paths can see a timeout — runMemberTurn's AbortSignal (member lane) and the
// a2a message/send forward, which runs postJsonWithDeadline's own timer — so the
// decision lives here once instead of being re-derived (and re-forgotten) per
// catch block. 2026-11-15 live: the send route shipped with only the
// "integer-code passthrough" branch, so a turn killed at its 600 s budget was
// recorded as -32032 with an accurate message — right words, wrong code.
// A DOMException's legacy `code` is a small integer (TimeoutError is 23), so the
// name check must win over the passthrough.
/**
 * The wording for "a forward that produced no response body".
 *
 * It names the self-loop possibility because that is the failure this wording
 * exists for (2026-11-21: a registry whose A2A backend points at the gateway
 * turns every forward into a self-referential hop). It says *may*, not *is*:
 * the facade cannot see the registry's backend table, so from here a normal
 * backend timeout and a self-loop are the SAME observation. Claiming otherwise
 * would hand an operator an unproven verdict to act on.
 *
 * Pure and exported so the wording is asserted directly, not through a
 * multi-minute timeout.
 */
export function selfLoopHint() {
  return "backend may point at this gateway (self-loop) — check the agent's proxy_pass_url in the registry";
}

export function turnErrorCode(err) {
  const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
  return timedOut ? -32041 : Number.isInteger(err?.code) ? err.code : -32032;
}

// What a runner's answer to `tasks/cancel` means for THIS facade's ledger.
// Pure so the rule is testable without a transport (the relay rides
// postJsonWithDeadline, which does not go through the injectable fetch).
//
// `running` is NOT "unknown": the runner answers from its live registry and the
// abort settles the collector asynchronously, so a CONFIRMED stop can still
// read back as `running` for a beat. Mapping that to `unknown` refused to
// settle the ledger row, and the completing flight then recorded `done` —
// measured live 2026-11-21 through the public facade (runner said cancelled,
// facade said done). A `running` answer to a cancel this facade just issued is
// a stop.
export function cancelRelayOutcome(doc) {
  if (doc?.error?.code === -32013) return "unsupported";
  const st = doc?.result?.state ?? null;
  if (st === "cancelled" || st === "running") return "cancelled";
  if (st === "done" || st === "error") return "not-running";
  return "unknown";
}

// Mission attribution (fix-mission-cost-cap): the dispatcher tags the planner
// turn `context_id=mission:<id>` (runner session `srv-mission-<id>`), so an
// owner's turn carrying either belongs to that mission's ledger. Execution
// turns run upstream of the facade, so `missionSpent` in practice only sees
// the dispatch row — see the change's task 1.1 correction.
export function missionIdFromContext(message) {
  const raw = message?.context_id ?? message?.contextId ?? null;
  const m = String(raw ?? "").match(/^(?:mission:|srv-mission-)(msn_[A-Za-z0-9]+)$/);
  return m ? m[1] : null;
}

// Owner binding (fix-mission-cost-cap review): a caller-supplied context id is
// not proof of attribution — anyone could tag a turn `mission:<someone-else>`
// and inflate that mission's spent (or trip its cap). The authenticated caller
// decides: only the mission owner's own turn is attributed. No validator =
// no attribution (never trust-by-default).
export function attributedMissionId(message, caller, isOwner = null) {
  const id = missionIdFromContext(message);
  if (!id || !isOwner) return null;
  try {
    return isOwner(id, caller) ? id : null;
  } catch {
    return null;
  }
}

// Context derivation (see contextIdFor below for the caller-scoping rule). All
// external ids carry the `wx:` prefix so the runner reaps them. A caller's
// reap-window preference (add-caller-preferences) rides IN the derived id as
// `<minutes>x-` — the runner's reap pass resolves the per-session TTL from
// the identifier itself (encodeReapWindow/parseReapWindow below, mirrored
// runner-side; `x` cannot occur in the hex digest, so the segment is
// unambiguous). No preference → no segment → the runner's platform default.
export function encodeReapWindow(minutes) {
  return Number.isInteger(minutes) && minutes > 0 && minutes <= 9_999_999 ? `${minutes}x` : null;
}

// Accepts a context id ("wx:…") or a runner session name ("srv-wx-…").
// Returns minutes or null (null = the platform default).
export function parseReapWindow(value) {
  const body = String(value ?? "").replace(/^wx:/, "").replace(/^srv-wx-/, "");
  const m = body.match(/^(\d{1,6})x(?:-|$)/);
  return m ? Number(m[1]) : null;
}

// A caller's opaque namespace tag for context ids. Hex so it can never be
// mistaken for the `<minutes>x` reap-window segment (which is digits + `x`).
export function callerContextTag(callerId) {
  return sha256(`caller|${callerId}`).slice(0, 16);
}

// Is `contextId` already scoped to `tag`? Strip the external prefix and an
// optional reap-window segment, then require the caller tag as the next part.
function isOwnScoped(contextId, tag) {
  const body = String(contextId).replace(/^wx:/, "").replace(/^\d{1,6}x-/, "");
  return body.startsWith(`${tag}-`);
}

// Context derivation — SCOPED BY CALLER (fix-a2a-context-caller-scoping).
//
// The context id becomes the runner's real session name (`sessionKeyFor`), so
// it is a tenancy boundary: two callers must never land in one session. Both
// the derived ids and any caller-supplied `context_id` carry `wx:<tag>-…`
// where `tag` is derived from the authenticated caller. A supplied id that is
// not already in THIS caller's namespace is re-scoped into it — an id handed
// over by another tenant therefore opens a fresh, empty session rather than
// theirs. Same caller + agent + key still derives the SAME id, so replay
// continuity holds (task 3.1 negative case).
//
// A caller's reap-window preference still rides as `<minutes>x-` right after
// `wx:`; the runner's mirrored parser and reap pass are unchanged.
export function contextIdFor(message, idemKey, reapMinutes, { callerId, slug } = {}) {
  if (callerId == null) throw new Error("contextIdFor requires a caller scope");
  const tag = callerContextTag(callerId);
  const supplied = message?.context_id ?? message?.contextId ?? null;
  const seg = encodeReapWindow(reapMinutes);
  const prefix = `${EXTERNAL_CONTEXT_PREFIX}${seg ? `${seg}-` : ""}`;
  if (supplied) {
    const s = String(supplied);
    if (isOwnScoped(s, tag)) return s;
    // Foreign (or legacy bare) id: re-scope under this caller, keeping any
    // reap window it carried. Never pass a foreign session name through.
    const sSeg = encodeReapWindow(parseReapWindow(s));
    const sPrefix = `${EXTERNAL_CONTEXT_PREFIX}${sSeg ? `${sSeg}-` : ""}`;
    return `${sPrefix}${tag}-${sha256(`${slug ?? ""}|${s}`).slice(0, 16)}`;
  }
  if (idemKey) return `${prefix}${tag}-${sha256(`${slug ?? ""}|${idemKey}`).slice(0, 16)}`;
  return `${prefix}${tag}-${randomBytes(8).toString("hex")}`;
}

// The cluster index entry of one pack (add-cluster-catalog-grouping): null
// unless the manifest declares `cluster`. The team is the declaration —
// defaultAgents ∪ optionalAgents — not the pack's agent list; names come
// from the agent list for presentation. Pure: the cluster unit (sibling
// change add-cluster-service-unit) resolves against the same entry shape.
export function clusterEntryOf(pack, detail) {
  const manifest = detail?.manifest;
  const c = manifest?.cluster;
  if (!c || typeof c !== "object") return null;
  const ids = (list) => (Array.isArray(list) ? list.map((v) => String(v)) : []);
  const defaultAgents = ids(c.defaultAgents);
  if (defaultAgents.length === 0) return null;
  const optionalAgents = ids(c.optionalAgents).filter((id) => !defaultAgents.includes(id));
  const names = new Map((Array.isArray(manifest.agents) ? manifest.agents : []).map((a) => [String(a?.id), a?.name ?? String(a?.id)]));
  const policy = c.schedulingPolicy && typeof c.schedulingPolicy === "object" ? c.schedulingPolicy : {};
  return {
    id: String(pack.id),
    version: pack.version,
    name: String(c.name || pack.name || pack.id),
    description: String(c.description ?? ""),
    defaultAgents,
    optionalAgents,
    agentNames: Object.fromEntries([...defaultAgents, ...optionalAgents].map((id) => [id, names.get(id) ?? id])),
    policy: Number.isInteger(policy.maxConcurrentRuns) && policy.maxConcurrentRuns > 0 ? { maxConcurrentRuns: policy.maxConcurrentRuns } : {},
  };
}

// ── Activity ordering (sharpen-wanxing-first-impression) ────────────────────
//
// The catalog has always been served in registry order, so a landing that
// shows six cards shows whatever deployed first — today 20 of 27 public
// agents have zero turns, so the first screen is mostly blank cards. Status
// facts answer "what state is it in"; nothing answered "which one first".
//
// This is a PURE reorder: featured, then by instance status, then turns, then
// name. It never filters, never adds or drops a field, and never touches the
// facets counts — those stay over the unfiltered list. Only a caller asking
// for `sort=activity` sees it; the default path is byte-identical to before.
// `name` is the tie-breaker so the order is decisive: without it, equal-group
// equal-turn rows would inherit the deployment snapshot's order, which can
// change between refreshes.
const ACTIVITY_RANK = { serving: 0, idle: 1, unknown: 2, paused: 3 };

/**
 * Collect every browse page (polish-wanxing-first-visit 4.0). The packs API
 * caps pageSize at 100 regardless of the requested size, so a single read
 * silently dropped every pack past the first page — including deployed packs
 * whose category was set. Stop on a short page or once `total` is reached.
 */
export async function collectPackPages(fetchPage, { maxPages = 20 } = {}) {
  const rows = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const doc = (await fetchPage(page)) ?? {};
    const got = Array.isArray(doc.packs) ? doc.packs : [];
    rows.push(...got);
    const total = Number(doc.total);
    if (got.length === 0 || (Number.isFinite(total) && rows.length >= total)) break;
    // No total to stop on: the API caps a page at 100, so a short page is the
    // last one (without this a total-less surface re-read forever).
    if (!Number.isFinite(total) && got.length < 100) break;
  }
  return rows;
}

/** Merge registry curation with the 萬星-side fallback (agent > pack > registry). */
export function mergeCuration(registry, packOverride, agentOverride) {
  const category = agentOverride?.category ?? packOverride?.category ?? registry?.category;
  const featured = agentOverride?.featured ?? packOverride?.featured ?? registry?.featured;
  return {
    ...(category ? { category: String(category) } : {}),
    ...(featured === true ? { featured: true } : {}),
  };
}

export function orderByActivity(entries) {
  return entries.slice().sort((a, b) => {
    const fa = a.featured === true ? 0 : 1;
    const fb = b.featured === true ? 0 : 1;
    if (fa !== fb) return fa - fb;
    const ra = ACTIVITY_RANK[a.status] ?? ACTIVITY_RANK.unknown;
    const rb = ACTIVITY_RANK[b.status] ?? ACTIVITY_RANK.unknown;
    if (ra !== rb) return ra - rb;
    const ta = Number(a.turns7d) || 0;
    const tb = Number(b.turns7d) || 0;
    if (ta !== tb) return tb - ta;
    return String(a.name ?? a.slug ?? "").localeCompare(String(b.name ?? b.slug ?? ""));
  });
}

export function createA2aFace({
  core,
  resolveDeployment, // async (slug) → { agentPath } | null
  listDeployments,   // async () → [{ slug, agentPath }]
  hardStale = () => false, // enumeration faces 503 when the bookkeeping snapshot is past its hard window
  ensureFresh = async () => {}, // awaited before that guard: a blocking best-effort refresh (fd-prod finding #2 — an idle facade past the hard window must still be able to refresh through the enumeration path)
  snapshotAt = null,  // () → epoch ms of the deployment snapshot, or null (close-wanxing-domain-linkage D2: status_as_of)
  report = null,     // optional ({kind, agent, payload, id?}) → fleet-observer (add-fleet-event-backbone 6.3)
  forwardHeaders,    // () → the platform's internal dual-credential headers
  registryFetch,     // (path, init?) → fetch Response against the registry
  config,            // { agentUrlFor(agentPath) }
  getReapWindow = null, // (caller, slug) → minutes | null (add-caller-preferences)
  missionOwnedBy = null, // (missionId, caller) → boolean; gates mission attribution
  onTurnComplete = null, // ({caller, slug, idemKey, outcome, startedAt, endedAt, minutesBilled, traceId}) → void
  chatability = null, // (state) → boolean (add-agent-chat-lane 3.4): catalog and card summaries carry the marker when true; null = never
  settlementPending = null, // () → { count, usd } | null (wanxing-first-visitor 3.1): usage-ledger pending settlements, for the curated public status aggregate only
  ratePerMin = null, // number | null: the effective API-lane settlement rate (USD/min), surfaced publicly so cost is verifiable (wanxing-vision-program P0)
  tokenRateUsd = null, // number | null: the model pass-through rate (USD/token); 0 = included in the minute price (wanxing resource billing)
  cpuRateUsd = null, // number | null: compute pass-through rate (USD/CPU-second) (cloud-style billing)
  upstreamFetch = fetch, // injection seam for tests
  // A peer that never terminates an SSE event would grow the parse buffer
  // without bound (OOM). Cap it; on overflow drop the stream and bill error.
  sseBufferMaxBytes = Number(process.env.WANXING_SSE_BUFFER_MAX_BYTES) || 4 * 1024 * 1024,
  // Curation + activity signals for the catalog (add-catalog-facets):
  // packsBrowseFetch returns the facet packs browse rows ({id, category,
  // featured} among others); usageTurnsByAgent(sinceMs) returns a Map
  // slug → external turns. Both optional — absent or failing degrades to
  // no signal, never blocks the catalog.
  packsBrowseFetch = null,
  // 萬星侧策展兜底（polish-wanxing-first-visit 4.1）：私有/未列出的 pack 对
  // 服务凭据不可见，browse 里没有它们的 category/featured。这份覆盖按
  // packId 与 slug 补显示信号，registry 值优先于它不会出现的场合才用它。
  curationOverrides = null,
  // Cluster index (add-cluster-catalog-grouping): packsDetailFetch(id)
  // returns the facet pack detail ({manifest: {cluster?, agents}}); fetched
  // only for browse rows with agentCount > 1. Optional — absent means no
  // grouping, never a failure.
  packsDetailFetch = null,
  usageTurnsByAgent = null,
  // Listed cluster units (add-cluster-service-unit): async () → [{ id, slug,
  // … }] — the marker gains the unit's slug and url when its cluster is a
  // listed unit. Optional; absent markers carry no endpoint.
  clusterUnits = null,
}) {
  const note = (kind, agent, payload = {}, id = null) => {
    try {
      report?.({ kind, agent, payload, id });
    } catch { /* observability never breaks a turn */ }
  };
  // Registry-entry cache: catalog/visibility on a 60s TTL; the paused flag
  // re-reads when older than 15s so an operator's pause reflects promptly
  // (the runner itself lags up to its poll interval anyway).
  const entryTtlMs = 60_000;
  // Last-good has a floor. Serving a stale-but-readable catalog through a
  // hiccup is honest; serving one indefinitely is not. Past the hard window the
  // entry snapshot is treated as unavailable, same 300s as the bookkeeping
  // snapshot (bookkeeping.js hardStaleMs).
  const entryHardTtlMs = 300_000;
  const pausedTtlMs = 15_000;
  const entryCache = new Map(); // slug → { at, entry }

  // Registry unreadable is NOT "no such agent": it is a retryable source
  // failure the routes translate to 503 REGISTRY_UNAVAILABLE, so a cold cache
  // during a registry hiccup never reads as AGENT_NOT_FOUND (2026-12-04).
  const registryUnavailable = () => {
    const e = new Error("registry unreadable");
    e.code = "REGISTRY_UNAVAILABLE";
    return e;
  };

  // ── Registry entry snapshot (root-cause-catalog-fanout) ───────────────────
  //
  // Enumeration faces (catalog, /status, console deployments) used to read the
  // registry ONE AGENT AT A TIME: 27 sequential single reads measured 3485ms
  // in the fd-prod pod, while the registry's list face answers the same 45
  // entries (complete metadata, byte-equal to the single read) in 198ms. Worse,
  // the per-slug cache had no single-flight, so every visitor arriving after
  // the 60s TTL re-paid that 27-read cost — 20 concurrent catalog requests
  // measured 49.9s wall time.
  //
  // So enumeration reads ONE paginated list instead. Facts verified against
  // live fd-1.4.0 (2026-11-23) drive the four synthesized fields below:
  //   · metadata is byte-identical in both faces (45/45) → paused,
  //     packVersion, connector_bindings, mcpTools all keep their source;
  //   · the list lacks version / capabilities / examples and flattens provider.
  // The card face still reads the entry ONE at a time (agentState) because it
  // must publish skills WITH descriptions, which the list reduces to names.
  const registryPagesMax = 100;
  const entrySnapshot = { at: 0, byPath: new Map(), ready: false };
  let entryInflight = null;
  let warnedFallback = false;

  const listPathOf = (p) => (typeof p === "string" ? p : p?.path);

  // Follow has_next to exhaustion. A registry that ignores `offset` and
  // replays a page must not spin forever; reaching the page cap with has_next
  // still true is reported loudly rather than served as a complete set.
  const fetchRegistryEntries = async () => {
    const all = [];
    let offset = 0;
    let reportedTotal = null;
    const seen = new Set();
    for (let page = 0; page < registryPagesMax; page += 1) {
      const r = await registryFetch(`/api/agents?limit=500&offset=${offset}`);
      if (!r.ok) throw new Error(`registry list failed (${r.status})`);
      const doc = await r.json();
      const rows = Array.isArray(doc) ? doc : (doc?.agents ?? doc?.items ?? []);
      const fresh = rows.filter((row) => {
        const p = listPathOf(row);
        if (!p || seen.has(p)) return false;
        seen.add(p);
        return true;
      });
      if (fresh.length === 0) {
        if (rows.length > 0) console.warn(`[wanxing:catalog] registry replayed page at offset ${offset} — stopping`);
        break;
      }
      all.push(...fresh);
      if (Number.isFinite(Number(doc?.total_count))) reportedTotal = Number(doc.total_count);
      const hasNext =
        typeof doc?.has_next === "boolean"
          ? doc.has_next
          : reportedTotal !== null
            ? all.length < reportedTotal
            : rows.length >= 500;
      if (!hasNext) break;
      offset += rows.length;
      if (page === registryPagesMax - 1) {
        console.warn(`[wanxing:catalog] registry list truncated — read ${all.length} of ${reportedTotal ?? "?"}`);
      }
    }
    return all;
  };

  // TTL + single-flight, stale-on-hiccup: the same contract the deployment
  // bookkeeping snapshot has, because both feed the same enumeration faces.
  //
  // Degrade-to-per-agent: a registry without the list face (or a test harness
  // that only stubs the single read) must not blank the catalog. When the list
  // read reports no usable rows, fall back to the deployment list + one read per
  // agent — the pre-change behaviour — and say so once, so the slow path is
  // never silently indistinguishable from the fast one.
  const fetchViaPerAgentReads = async () => {
    const deps = await listDeployments();
    const rows = await Promise.all(
      deps.map(async (d) => {
        try {
          const r = await registryFetch(`/api/agents${d.agentPath}`);
          if (!r.ok) return null;
          const entry = await r.json();
          return entry ? { ...entry, path: d.agentPath } : null;
        } catch { return null; }
      }),
    );
    const live = rows.filter(Boolean);
    // Deployments non-empty but not a single entry readable = the source is
    // unreachable, not that the catalog is empty. Writing [] as ready here is
    // what turned a registry hiccup into a 200 {"agents":[]} (2026-12-04
    // 19:16 UTC). Throw so the caller degrades honestly instead.
    if (deps.length > 0 && live.length === 0) throw registryUnavailable();
    return live;
  };

  const refreshEntrySnapshot = () => {
    if (!entryInflight) {
      entryInflight = fetchRegistryEntries()
        .then((rows) => ({ rows, viaList: true }))
        .catch(() => ({ rows: null, viaList: false }))
        .then(async ({ rows, viaList }) => {
          let finalRows = rows;
          if (!viaList || finalRows.length === 0) {
            if (!warnedFallback) {
              warnedFallback = true;
              console.warn("[wanxing:catalog] registry list face unavailable — falling back to per-agent reads");
            }
            finalRows = await fetchViaPerAgentReads();
          }
          const byPath = new Map(finalRows.map((row) => [listPathOf(row), row]));
          entrySnapshot.byPath = byPath;
          entrySnapshot.at = Date.now();
          entrySnapshot.ready = true;
          entryInflight = null;
          return byPath;
        })
        .catch((e) => {
          // Cold start only: an already-serving snapshot is never cleared here.
          entryInflight = null;
          throw e;
        });
    }
    return entryInflight;
  };

  // The synthesized view of one list row, in the shape the single read would
  // have given an enumeration consumer. `dep` supplies the published pack
  // version (the registry's own `version` field is stale for 24 of 45 entries
  // while the deployment row matches metadata.packVersion 34/34).
  function enumerationEntry(row, dep = null) {
    if (!row) return null;
    // Precedence: the deployment row (published version) → the entry's own
    // packVersion → the full entry's `version` (the fallback path's only
    // source). Emitted as `null` rather than omitting the key: the catalog
    // contract has always carried `version`, and a vanished key reads as a
    // contract regression.
    const packVersion = dep?.version ?? row.metadata?.packVersion ?? row.version;
    return {
      ...row,
      version: packVersion != null ? String(packVersion) : null,
      capabilities: row.capabilities ?? (row.streaming ? { streaming: true } : {}),
      provider:
        row.provider ??
        (row.provider_organization || row.provider_url
          ? { organization: row.provider_organization ?? undefined, url: row.provider_url ?? undefined }
          : undefined),
    };
  }

  // Entries for an enumeration face, keyed by agentPath. Never throws on a
  // stale-but-usable snapshot; a cold cache whose first load fails propagates
  // to the caller (which translates it to the explicit unavailable error).
  async function snapshotEntries() {
    if (!entrySnapshot.ready) return refreshEntrySnapshot();
    const age = Date.now() - entrySnapshot.at;
    // Past the hard window the last-good snapshot is no longer honest, so a
    // successful re-read — not the clock alone — decides: blocking (and
    // single-flight) means a healthy registry after an idle gap serves fresh
    // instead of 503-ing the first visitor, while a registry still unreadable
    // throws source-unavailable. Within the window the stale map is served
    // while the background refresh runs.
    if (age >= entryHardTtlMs) return refreshEntrySnapshot();
    if (age >= entryTtlMs) void refreshEntrySnapshot().catch(() => {});
    return entrySnapshot.byPath;
  }

  // A write through THIS process must be visible on the very next read — the
  // console's pause/resume already promises that, and a 60s snapshot would
  // otherwise show its own write as not having happened. Clearing `ready`
  // (not just the timestamp) makes the next read BLOCK on a refresh; merely
  // backdating would serve the stale map while refreshing in the background.
  // Writes from the other door (壹座) keep the TTL, which is the documented lag.
  //
  // BOTH caches are cleared: the enumeration snapshot (catalog / /status /
  // console deployments) AND the per-slug entry cache that agentState feeds
  // the card, chat status and the share card — otherwise the share card keeps
  // advertising its own just-paused deployment as chatable until its 15s
  // paused re-read.
  function invalidateEntrySnapshot() {
    entrySnapshot.ready = false;
    entrySnapshot.at = 0;
    entryCache.clear();
  }

  // The listed cluster units, on the same TTL as everything else that feeds
  // the catalog: units() derives them from the cluster index AND the
  // deployment list on every call, which the catalog used to pay per request.
  // SWR like the other four joins — it sits in the same Promise.all, so a
  // blocking reader here would re-introduce the wait they just removed.
  const unitsCache = createSnapshotCache({
    ttlMs: entryTtlMs,
    fallback: [],
    load: async () => (clusterUnits ? (await clusterUnits()) ?? [] : []),
  });
  const snapshotClusterUnits = () => unitsCache.get();

  // One browse fetch feeds both the curation join and the cluster index on
  // the entry cache's cadence; a failure throws to the caller, which keeps
  // its own last-known map.
  //
  // SINGLE-FLIGHT is load-bearing here, not a nicety: packs browse measured
  // 541ms against the live surface, so after the TTL expires every concurrent
  // catalog request that starts its own fetch re-pays it. Measured in the
  // fd-prod pod 2026-11-24: 16 concurrent catalog reads right after expiry
  // took 6406ms, versus 79ms for /status (which had already refreshed the
  // shared snapshot). One in-flight browse, shared by every waiter.
  const browseCache = { at: 0, rows: null };
  let browseInflight = null;
  const browseRows = async () => {
    if (!packsBrowseFetch) return [];
    if (browseCache.rows && Date.now() - browseCache.at < entryTtlMs) return browseCache.rows;
    if (!browseInflight) {
      browseInflight = (async () => {
        try {
          const rows = (await packsBrowseFetch()) ?? [];
          browseCache.rows = rows;
          browseCache.at = Date.now();
          return rows;
        } finally { browseInflight = null; }
      })();
    }
    return browseInflight;
  };

  // Curation join (add-catalog-facets): the facet packs browse mapped
  // pack-id → {category, featured}, cached on the entry cache's cadence. A
  // browse that fails or omits a pack leaves that entry signal-less (it
  // renders ungrouped) — the catalog never blocks on the curation join.
  const curationCache = createSnapshotCache({
    ttlMs: entryTtlMs,
    fallback: new Map(),
    load: async () => {
      if (!packsBrowseFetch) return new Map();
      const packs = await browseRows();
      const map = new Map();
      for (const p of packs) map.set(p.id, { category: String(p.category ?? ""), featured: p.featured === true });
      return map;
    },
  });
  const curationMap = () => curationCache.get();

  // Cluster index (add-cluster-catalog-grouping D1/D2): a pack groups only
  // when its manifest DECLARES `cluster` — the author's declaration is the
  // team signal (a multi-agent pack without one is a bag of roles), the same
  // rule the Yizuo catalog applies. The declaration lives in the detail, so
  // multi-agent browse rows are detailed once per (pack, version); a
  // republish changes the key and re-reads. A failed detail keeps whatever
  // the previous index knew about that pack; a failed browse keeps the whole
  // previous index — the catalog never blocks on this join.
  // ── External-system declarations (surface-connector-requirements-in-wanxing) ─
  //
  // The declaration half of the requirement projection, cached per packId on
  // the entry cache's cadence.
  //
  // ONLY packs the BROWSE row says declare bindings get detailed. Two reasons,
  // both load-bearing: one detail read per deployment would turn the catalog
  // into N packs reads (the cluster index already refuses that for
  // single-agent packs), and the gate must come from the BROWSE face rather
  // than from the deployed wiring — a pack that declares bindings but minted
  // none is exactly the case this projection exists to show, and its registry
  // entry has no connector trace at all.
  // SWR like the other joins: a refresh no longer holds the catalog hostage.
  // The load always returns the merged map (carrying the previous one), so a
  // round that read nothing new just re-stamps the snapshot; a pack whose
  // detail read failed is retried on the next TTL rather than on every
  // request — the same stale-on-hiccup cadence as its siblings.
  // Union, not last-writer-wins: declarationFor([one]) is also a caller, and a
  // single-dep refresh must not shrink the next round's coverage.
  let declarationDeps = new Map(); // packId → dep
  const declarationCache = createSnapshotCache({
    ttlMs: entryTtlMs,
    fallback: new Map(),
    load: (prev) => refreshDeclarations([...declarationDeps.values()], prev ?? new Map()),
  });
  const connectorDeclarations = async (deps) => {
    if (!packsDetailFetch || !packsBrowseFetch) return declarationCache.peek() ?? new Map();
    for (const d of deps) if (d?.packId != null) declarationDeps.set(d.packId, d);
    return declarationCache.get();
  };

  const refreshDeclarations = async (deps, prev) => {
    let browse;
    try {
      browse = await browseRows();
    } catch {
      return prev;
    }
    // A pack the listing does NOT mention is NOT "declares nothing": it can be
    // private, or past the listing's page cap (measured 2026-11-20 on prod — 156
    // packs on the shelf, 100 on page 1, and a probe pack on page 2 was silently
    // reported as undeclared). So an absent row falls through to the detail read;
    // only a row that IS listed with a zero count is a positive "declares none".
    const listed = new Map(
      (Array.isArray(browse) ? browse : []).map((row) => [row?.id, Number(row?.connectorBindingCount) > 0]),
    );
    const next = new Map(prev);
    for (const dep of deps) {
      if (dep.packId == null || next.has(dep.packId)) continue;
      if (listed.get(dep.packId) === false) {
        next.set(dep.packId, null);
        continue;
      }
      try {
        const detail = await packsDetailFetch(dep.packId);
        const declared = detail?.manifest?.connector_bindings ?? detail?.connector_bindings;
        next.set(dep.packId, Array.isArray(declared) ? declared : null);
      } catch {
        // Unreachable packs surface: leave the key absent for this round and
        // retry next round rather than caching a false "nothing declared".
        continue;
      }
    }
    return next;
  };
  const declarationFor = async (dep) =>
    dep?.packId == null ? null : ((await connectorDeclarations([dep])).get(dep.packId) ?? null);

  // Detail entries are memoized by `${id}@${version}` across refreshes; that
  // memo is local to the loader (the SWR cache only holds the resulting map).
  let clusterDetails = new Map();
  const clusterCache = createSnapshotCache({
    ttlMs: entryTtlMs,
    fallback: new Map(),
    load: async (prevMap) => {
      if (!packsBrowseFetch || !packsDetailFetch) return new Map();
      const packs = await browseRows();
      const next = new Map();
      const details = new Map();
      for (const p of packs) {
        if (!(Number(p.agentCount) > 1)) continue;
        const key = `${p.id}@${p.version}`;
        let entry = clusterDetails.get(key);
        if (entry === undefined) {
          try {
            entry = clusterEntryOf(p, await packsDetailFetch(p.id));
          } catch {
            const prev = prevMap?.get(p.id);
            if (prev) {
              next.set(p.id, prev);
              details.set(`${prev.id}@${prev.version}`, prev);
            }
            continue;
          }
        }
        details.set(key, entry);
        if (entry) next.set(p.id, entry);
      }
      clusterDetails = details;
      return next;
    },
  });
  const clusterMap = () => clusterCache.get();
  // The marker a deployment carries when it is a declared member of an
  // indexed pack: role from the declaration, `members` the declared team
  // size. An agent the declaration does not name is not a member — it
  // carries nothing, so `x / N` on the page stays honest.
  const clusterMarkerFor = (dep, clusters) => {
    const c = dep?.packId != null ? clusters.get(dep.packId) : null;
    if (!c || !dep.agentId) return null;
    const id = String(dep.agentId);
    const role = c.defaultAgents.includes(id) ? "default" : c.optionalAgents.includes(id) ? "optional" : null;
    if (!role) return null;
    return { id: c.id, name: c.name, role, members: c.defaultAgents.length + c.optionalAgents.length };
  };
  // Activity signal: per-slug external turns over the trailing 7 days, both
  // lanes — the facade's own usage ledger read back (M4② 热度口径: featured
  // 策展优先档 + turns7d 真实外部使用；安装数无回流不采用).
  const turnsCache = createSnapshotCache({
    ttlMs: entryTtlMs,
    // No fallback: a failed FIRST load must surface as unknown, not as an
    // empty map that reads as "zero turns" on every entry.
    load: async () => {
      if (!usageTurnsByAgent) return new Map();
      const map = await usageTurnsByAgent(Date.now() - 7 * 24 * 3600_000);
      return map instanceof Map ? map : new Map(Object.entries(map ?? {}));
    },
  });
  const turns7dMap = () => turnsCache.get();

  // The deployment source (packs internal API, add-facet-platform S0) being
  // unreachable is a 503, never a hang and never a silent "no agents": the
  // resolvers throw and the routes translate.
  const sourceUnavailable = (res, note, code = "DEPLOYMENT_SOURCE_UNAVAILABLE") =>
    res.status(503).json({ error: { code, message: `source unavailable (${note})` } });
  // A registry failure carries its own code so callers can tell it from the
  // deployment source; everything else stays DEPLOYMENT_SOURCE_UNAVAILABLE.
  const unavailableCode = (e) => (e?.code === "REGISTRY_UNAVAILABLE" ? "REGISTRY_UNAVAILABLE" : "DEPLOYMENT_SOURCE_UNAVAILABLE");

  async function entryFor(slug, dep = null) {
    const cached = entryCache.get(slug);
    if (cached && Date.now() - cached.at < entryTtlMs) return cached.entry;
    const d = dep ?? (await resolveDeployment(slug));
    if (!d) return null;
    let entry = null;
    let readFailed = false;
    try {
      const r = await registryFetch(`/api/agents${d.agentPath}`);
      if (r.ok) entry = await r.json();
      // A 404 means the registry is reachable and says "no such entry" — that
      // is genuinely nonexistent. Any other non-ok status (5xx, 429, auth) or a
      // network throw is unreadable, which is retryable, not absent.
      else if (r.status !== 404) readFailed = true;
    } catch { readFailed = true; }
    if (!entry) {
      if (cached?.entry) return cached.entry; // last-good within the TTL window
      if (readFailed) throw registryUnavailable();
      return null;
    }
    entryCache.set(slug, { at: Date.now(), entry });
    return entry;
  }

  async function agentState(slug) {
    const dep = await resolveDeployment(slug);
    if (!dep) return { exists: false, slug };
    let entry = await entryFor(slug, dep);
    const cached = entryCache.get(slug);
    if (entry && (!cached || Date.now() - cached.at >= pausedTtlMs)) {
      // A stale-enough view re-reads once so the paused flag is current; on
      // a registry hiccup the cached verdict stands.
      try {
        const r = await registryFetch(`/api/agents${dep.agentPath}`);
        if (r.ok) {
          entry = await r.json();
          entryCache.set(slug, { at: Date.now(), entry });
        }
      } catch { /* keep the cached view */ }
    }
    if (!entry) return { exists: false, slug };
    return {
      exists: true,
      slug,
      visibility: entry?.visibility === "private" ? "private" : "public",
      paused: entry?.metadata?.paused === true,
      // A DISABLED registry entry is not servable — the same rule 壹座 applies
      // (`wanxing-fleet.js` filters `is_enabled !== false`). The facade used to
      // ignore this field entirely, so an operator disabling an agent in the
      // registry left it listed, chatable and card-readable here (2026-11-24:
      // the probe agent stayed chatable:true after being disabled). `disabling`
      // is distinct from `paused` on purpose: they are two different operator
      // actions and the visitor-facing sentence differs.
      disabled: entry?.is_enabled === false,
      entry,
      agentPath: dep.agentPath,
      packId: dep.packId ?? null,
      agentId: dep.agentId ?? null,
      version: dep.version ?? null,
    };
  }

  // ── Provider redaction (redact-agent-card-private-endpoints) ─────────────
  // provider.url rides the registry entry's runtime address, which in
  // production is a tailnet runner URL. The card is a public discovery face:
  // fail closed and drop the url key when the host is not publicly routable
  // (RFC1918 / CGNAT 100.64/10 / loopback / link-local / single-label service
  // names / cluster suffixes) or unparseable. Everything else — organization
  // and the rest, public URLs — passes through verbatim.
  const PRIVATE_HOST_IP =
    /^(?:10\.|127\.|169\.254\.|0\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
  function isPrivateProviderUrl(u) {
    let host;
    try {
      host = new URL(u).hostname.toLowerCase();
    } catch {
      return true;
    }
    if (!host || host === "::1" || host === "[::1]" || host === "0.0.0.0") return true;
    if (PRIVATE_HOST_IP.test(host)) return true;
    if (!host.includes(".")) return true;
    return /\.(?:svc|local|internal)$|\.cluster\.local$/.test(host);
  }
  function publicProvider(p) {
    if (p == null) return { organization: "paas-pack" };
    if (typeof p !== "object" || p.url == null) return p;
    if (!isPrivateProviderUrl(String(p.url))) return p;
    const { url: _redacted, ...rest } = p;
    return rest;
  }

  // Pillar facts on the public catalog (openspec unify-pillar-surfaces 3.2).
  // Contract-level only: the declared memory axes and the narrowed tool names.
  // Prose never rides here — `memory.guidance` (the charter text), persona,
  // skill and guide bodies stay on the faces that ask for identity. Absent
  // metadata => absent keys: this face must never invent a default
  // ("unknown != zero", the same rule the derivation itself is held to).
  function publicPillarFacts(entry) {
    const md = entry?.metadata;
    if (!md || typeof md !== "object") return {};
    const facts = {};
    if (md.mcpTools && typeof md.mcpTools === "object") facts.toolFace = md.mcpTools;
    if (md.memory && typeof md.memory === "object") {
      const { guidance: _prose, ...axes } = md.memory;
      if (Object.keys(axes).length > 0) facts.memory = axes;
    }
    // Dashboard (design D8): a single-agent face may not fake a console, it may
    // only say whether the PACK declares a team one. Contract level = headline
    // + block ids; `params` / `surfaces` are author choices, not facts a
    // machine face needs (and they are the part most likely to leak intent).
    if (md.console && typeof md.console === "object") {
      const blocks = Array.isArray(md.console.blocks)
        ? md.console.blocks
            .map((b) => (b && typeof b === "object" ? b.block : b))
            .filter((x) => typeof x === "string" && x.length > 0)
        : [];
      const headline = typeof md.console.headline === "string" ? md.console.headline : null;
      if (blocks.length > 0 || headline) {
        facts.console = { ...(headline ? { headline } : {}), blocks };
      }
    }
    // Fleet formation flag (pillar-surfaces D8): a boolean, never the roster.
    // The D8 copy reads three ways — declared console / team-capable pack with
    // no console / pack that is one agent and nothing else — and the third can
    // only be said if the face knows the pack carries no formation.
    if (md.fleet === true) facts.fleet = true;
    return facts;
  }

  // External-system requirements: two different facts from two different places,
  // and they must not be confused.
  //   the DECLARATION is the pack version's `connector_bindings` (what the pack
  //     asks for), read through the packs detail surface;
  //   the WIRING is `entry.metadata.connector_bindings` — paas composes the
  //     registry entry's metadata FROM THE DESCRIPTOR, and the descriptor only
  //     carries bindings the deploy actually minted.
  // So "missing" = declared keys the deployment never minted. Nothing here needs
  // a new paas field, and `optional` must ride along: paas's mintableBindings()
  // filters `!row.optional`, so an optional binding is NEVER minted by design —
  // reporting it as a gap without saying so sends someone to fix something that
  // cannot change.
  function publicConnectorFacts(entry, declaration) {
    const declared = Array.isArray(declaration) ? declaration : null;
    if (!declared || declared.length === 0) return {};
    const declaredKeys = declared
      .map((row) => (row && typeof row === "object" && typeof row.key === "string" ? row.key : ""))
      .filter(Boolean);
    const wired = new Set(
      (Array.isArray(entry?.metadata?.connector_bindings) ? entry.metadata.connector_bindings : [])
        .map((row) => (row && typeof row.key === "string" ? row.key : ""))
        .filter(Boolean),
    );
    const missing = declared
      .map((row) => (row && typeof row === "object" ? row : {}))
      .filter((row) => typeof row.key === "string" && row.key && !wired.has(row.key))
      .map((row) => ({ key: row.key, optional: row.optional === true }));
    return {
      external_systems: {
        declared: declared.length,
        required: declared.filter((row) => !(row && row.optional === true)).length,
        // Counted against the DECLARATION, not the raw minted set: a deployment
        // can carry a binding this version no longer declares, and letting that
        // push `wired` above `declared` makes the two numbers disagree on screen.
        wired: declaredKeys.filter((key) => wired.has(key)).length,
        missing,
      },
    };
  }

  function publicCard(slug, entry, req, declaration = null, publishedVersion = null) {
    return {
      name: entry.name,
      description: entry.description,
      // The PUBLISHED pack version, so the card and the catalog cannot
      // disagree (root-cause-catalog-fanout): the registry entry's own
      // `version` is stale for 24 of 45 entries, while the deployment row
      // matches metadata.packVersion 34/34. Absent a deployment row the
      // entry's value is the only thing left. Stringified like the catalog's,
      // so one agent never reads as `9` on one face and `"9"` on the other.
      version: publishedVersion != null ? String(publishedVersion) : entry.version,
      provider: publicProvider(entry.provider),
      capabilities: entry.capabilities ?? { streaming: true },
      skills: entry.skills ?? [],
      tags: entry.tags ?? [],
      // Sample prompts (add-catalog-discovery): ride verbatim when the
      // composed registry card declares them; absent keeps the shape.
      ...(Array.isArray(entry.examples) && entry.examples.length > 0 ? { examples: entry.examples } : {}),
      default_input_modes: entry.default_input_modes ?? ["text"],
      default_output_modes: entry.default_output_modes ?? ["text"],
      preferred_transport: entry.preferred_transport ?? "jsonrpc",
      // Facade identification (paas add-principal-facade): the descriptor's
      // facade block rides the registry entry's metadata — discovery faces
      // present the conversational front door and its billing stance.
      ...(entry?.metadata?.facade ? { facade: true, facade_stance: entry.metadata.facade.stance ?? "hosted" } : {}),
      // External-system requirements: the pack's declaration joined against what
      // this deployment actually minted. Absent when the pack declares nothing —
      // an undeclared pack must not read as "needs zero systems".
      ...publicConnectorFacts(entry, declaration),
      // The card points callers at the facade, never at the internal runtime.
      url: `${req.protocol}://${req.get("host")}/api/wanxing/v1/a2a/${slug}`,
    };
  }

  // ── The send-transport turn core (add-cluster-service-unit 1.3) ────────────
  // finishTurn is the per-request finish the route has always run, lifted to
  // parameters so a cluster member turn (cluster.js) books through the exact
  // same path: slot release, usage row (with the optional composite linkage),
  // the caller's completion callback, settlement and the fleet event.
  const finishTurn = ({ caller, slug, idemKey, startedAt, outcome, clusterTurnId = null, contextId = null, missionId = null, usage = null }) => {
    core.releaseSlot(caller.userId, slug);
    const row = core.recordUsage({
      caller, slug, idemKey, startedAt, endedAt: Date.now(), outcome,
      ...(clusterTurnId ? { clusterTurnId } : {}),
      ...(contextId ? { contextId } : {}),
      ...(missionId ? { missionId } : {}),
      ...(usage ? { usage } : {}),
    });
    // The caller's turn-completion callback (add-caller-preferences):
    // fire-and-forget BESIDE settlement — notification only, settlement
    // untouched. Traced by the usage-row id (the receiver deduplicates on it).
    if (onTurnComplete) {
      void onTurnComplete({
        caller, slug, idemKey, outcome,
        startedAt, endedAt: row.endedAt, minutesBilled: row.minutesBilled, traceId: row.id,
      });
    }
    // Deterministic event id (the usage row id): inline settle and the
    // pending sweep can both report this row — exactly once on the observer.
    if (row.settlementStatus === "waived") {
      note("settled", slug, { minutes_billed: 0, usd: 0, settlement_status: "waived", outcome, ...(row.missionId ? { mission_id: row.missionId } : {}) }, `facade-${row.id}`);
    } else {
      void core.trySettle(row)
        .then((ok) => note("settled", slug, {
          minutes_billed: row.minutesBilled,
          usd: Number((row.minutesBilled * row.rateUsd).toFixed(4)),
          settlement_status: ok ? "settled" : "pending",
          outcome,
          ...(row.missionId ? { mission_id: row.missionId } : {}),
        }, `facade-${row.id}`))
        .catch(() => note("settled", slug, { minutes_billed: row.minutesBilled, usd: Number((row.minutesBilled * row.rateUsd).toFixed(4)), settlement_status: "pending", outcome, ...(row.missionId ? { mission_id: row.missionId } : {}) }, `facade-${row.id}`));
    }
    return row;
  };

  // One message/send flight over the idempotency ledger: the forward (or the
  // caller-supplied exec — the route's mailbox branch), the answer-derived
  // outcome, and the finish/exit semantics by slot ownership. A flight error
  // is RETURNED as the JSON-RPC error response, never thrown — the route and
  // the cluster face render it identically either way.
  const runSendFlight = async ({ caller, slug, state, text, contextId, idemKey, ledgerKey = idemKey, requestHash = null, taskId = null, startedAt, rpcId = null, holdsSlot, clusterTurnId = null, missionId = null, exec = null, timeoutMs = null, artifacts = [] }) => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: rpcId,
      method: "message/send",
      params: {
        message: {
          role: "user",
          parts: [{ kind: "text", text }, ...artifacts].filter((p) => p.kind !== "text" || p.text),
          context_id: contextId,
        },
      },
    });
    const forward = async () => {
      const url = config.agentUrlFor(state.agentPath);
      // Carry the task address across the process boundary (a2a-task-handle
      // 4.7): the runner adopts this id instead of minting its own, so one
      // call has ONE address on both sides of the hop.
      const headers = { ...forwardHeaders(), "Content-Type": "application/json", ...(taskId ? { "x-task-id": taskId } : {}) };
      // A turn's answer lands only when the turn ENDS, so this call is
      // minutes long. `fetch` cannot express that: undici's `headersTimeout`
      // default (300 s) fires first and surfaces as a bare
      // `TypeError: fetch failed`, which the catch below can only label
      // -32032 (generic) — measured live 2026-11-14 as five consecutive
      // 300–301 s turns while the same hop answered a cheap probe in 262 ms.
      // So the long path owns its deadline: our own timer, our own budget,
      // and an expiry that reaches the catch as a TimeoutError → -32041.
      // Tests keep injecting `upstreamFetch`, which must stay untouched.
      const injected = upstreamFetch !== fetch;
      const upstream =
        !injected && Number.isFinite(config.turnTimeoutMs) && config.turnTimeoutMs > 0
          ? await postJsonWithDeadline(url, headers, body, config.turnTimeoutMs)
          : await upstreamFetch(url, {
              method: "POST",
              headers,
              body,
              ...(timeoutMs != null ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
            });
      const doc = await upstream.json().catch(() => null);
      if (!upstream.ok) {
        throw Object.assign(new Error(`agent route refused the turn (${upstream.status})`), { code: -32033 });
      }
      return { response: doc ?? { jsonrpc: "2.0", id: rpcId ?? null, error: { code: -32001, message: "agent route returned an unreadable response" } } };
    };
    try {
      const out = await core.idempotentSend({
        callerId: caller.userId,
        slug,
        idemKey: ledgerKey,
        requestHash,
        taskId,
        contextId,
        exec: exec ?? forward,
      });
      // message/send: replay/join land here without a slot of their own —
      // no usage row, no settle; the flight's owner did (or will) record.
      // The outcome is derived from the ANSWER, not the HTTP status: the
      // A2A transport carries a model-failed turn as HTTP 200 + a JSON-RPC
      // error object, so "upstream.ok" says nothing about the turn —
      // billing those as "ok" charged callers for turns that returned
      // nothing (live incident 2026-10-13, fix-error-turn-billing).
      //
      // A caller-stopped turn is its own outcome, not "ok": the runner answers
      // a cancelled turn with `result.state === "cancelled"`, and booking that
      // as "ok" would bill the caller for a turn they stopped (recordUsage
      // waives everything but "ok").
      const answer = out.response?.result;
      const outcome = out.response?.error ? "error" : answer?.state === "cancelled" ? "cancelled" : "ok";
      const usage = answer?.metadata?.usage ?? null;
      const row = out.replayed ? null : finishTurn({ caller, slug, idemKey, startedAt, outcome, clusterTurnId, contextId, missionId, usage });
      return { replayed: Boolean(out.replayed), response: out.response, error: out.response?.error?.message ?? null, row };
    } catch (e) {
      // Admission refusals are not turn outcomes: the route renders them as
      // HTTP 409 (fix-agent-serving-stability D2), and a lost cross-process
      // claim (TURN_IN_FLIGHT) is the same refusal as key reuse.
      if (e?.code === "IDEMPOTENCY_KEY_REUSE" || e?.code === "TURN_IN_FLIGHT") throw e;
      const row = holdsSlot ? finishTurn({ caller, slug, idemKey, startedAt, outcome: "error", clusterTurnId, contextId, missionId }) : null;
      // A DOMException's legacy `code` is a small integer (TimeoutError is
      // 23) — the timeout check must win over the "integer code passthrough"
      // branch or a timeout masquerades as a protocol error.
      const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
      // Name the likely cause when a timeout carries NO response body at all.
      //
      // A registry whose A2A agent backend points at the gateway itself turns
      // every forward into a self-referential hop: the request re-enters the
      // gateway, never reaches the executor, and the caller sees only a bare
      // timeout — which reads as "the gateway is slow" and sends an operator to
      // the wrong layer. Measured 2026-11-21: `tasks/cancel` returned 200 with
      // `state: running` while the runner logged the method ZERO times.
      //
      // This is diagnosis only: the code stays a timeout (we cannot see the
      // registry's backend table from here), but the message says what to check.
      const SELF_LOOP_HINT = selfLoopHint();
      return {
        replayed: false,
        response: {
          jsonrpc: "2.0",
          id: rpcId ?? null,
          error: {
            code: turnErrorCode(e),
            message: timedOut
              ? `turn exceeded ${Math.round(timeoutMs / 1000)}s; ${SELF_LOOP_HINT}`
              : String(e?.message || e),
          },
        },
        error: String(e?.message || e),
        timedOut,
        row,
      };
    }
  };

  // One member turn of a cluster composite (add-cluster-service-unit):
  // selection and admission are the cluster face's job; this runs the flight
  // — the member's (caller, member) slot, the derived-key idempotency
  // (`<key>--<agentId>`), the forward under the member timeout, and the same
  // finishTurn a direct turn books. Skips surface as {status:"skipped"}.
  const runMemberTurn = async ({ caller, slug, state, text, contextId, idemKey = null, taskId = null, clusterTurnId, timeoutMs = 300_000, rpcId = null }) => {
    if (!core.acquireSlot(caller.userId, slug)) {
      return { status: "skipped", reason: "TURN_IN_FLIGHT" };
    }
    const startedAt = Date.now();
    const out = await runSendFlight({ caller, slug, state, text, contextId, idemKey, taskId, startedAt, rpcId, holdsSlot: true, clusterTurnId, timeoutMs });
    const err = out.response?.error;
    // The runner answers message/send with the Message AS the result
    // ({result:{role,parts,…}}); the A2A spec also allows {result:{message:…}}
    // — read both, the same tolerance the chat lane applies.
    const replyText = err ? null : textOf(out.response?.result?.message ?? out.response?.result);
    return {
      status: err ? "error" : "ok",
      ...(out.timedOut ? { reason: "TIMEOUT" } : err ? { reason: String(err.code ?? "ERROR") } : {}),
      text: replyText,
      error: out.error,
      replayed: out.replayed,
      ...(out.row ? { durationMs: out.row.durationMs, minutesBilled: out.row.minutesBilled } : {}),
    };
  };

  function register(app) {
    // ── Public discovery: no credential by design (spec: card and catalog
    // are public). Private agents are simply absent from both. Both faces
    // hard-degrade on a hard-stale snapshot (design D2.1); the A2A turn
    // path never does.
    // ── Curated public status (wanxing-first-visitor 3.1): three aggregates
    // for the site footer's live strip — catalog size, 7-day external turns,
    // pending settlements. Each aggregate carries a staleness bit and
    // degrades independently (one source down never 500s the payload);
    // the body is curated on purpose — no internals, no per-caller data,
    // no deep-health report (that stays on the cluster-internal /healthz).
    app.get("/api/wanxing/v1/status", async (_req, res) => {
      const agg = (value) => ({ value: value ?? null, stale: value == null });
      let catalog = null;
      let turns7d = null;
      try {
        await ensureFresh().catch(() => {});
        if (hardStale()) throw new Error("snapshot hard-stale");
        const deps = await listDeployments();
        const turns = await turns7dMap().catch(() => null);
        const byPath = await snapshotEntries().catch(() => new Map());
        if (Array.isArray(deps)) {
          catalog = 0;
          // An unreadable ledger stays null (stale), never a false zero.
          turns7d = turns == null ? null : 0;
          for (const dep of deps) {
            const entry = byPath.get(dep.agentPath);
            // Disabled entries are not servable, so they are not catalog size
            // either (same rule as the catalog loop below).
            if (!entry || entry.visibility === "private" || entry.is_enabled === false) continue;
            catalog += 1;
            if (turns7d != null) turns7d += turns?.get(dep.slug) ?? 0;
          }
        }
      } catch { /* both aggregates fall through stale */ }
      let pending = null;
      try { pending = settlementPending?.() ?? null; } catch { /* degrade independently */ }
      res.set("Cache-Control", "public, max-age=60");
      res.json({
        agents: agg(catalog),
        turns7d: agg(turns7d),
        settlement_pending: agg(pending ? { count: pending.count, usd: pending.usd } : null),
        // The actual settlement rate is a public, checkable fact (wanxing-vision-program P0):
        // a visitor must be able to see what serving costs without asking operations.
        // Absent rate degrades to stale rather than inventing a number.
        rate: Number.isFinite(ratePerMin)
          ? { per_min_usd: ratePerMin, currency: "USD", source: "wanxing settlement rate", stale: false }
          : { per_min_usd: null, currency: "USD", source: "wanxing settlement rate", stale: true },
        // The model pass-through component of the same bill (wanxing resource
        // billing). 0 means model cost is included in the minute price.
        token_rate: Number.isFinite(tokenRateUsd)
          ? { per_token_usd: tokenRateUsd, currency: "USD", source: "wanxing model pass-through", stale: false }
          : { per_token_usd: null, currency: "USD", source: "wanxing model pass-through", stale: true },
        // Compute pass-through (cloud-style): the turn's actual CPU seconds.
        cpu_rate: Number.isFinite(cpuRateUsd)
          ? { per_cpu_sec_usd: cpuRateUsd, currency: "USD", source: "wanxing compute rate", stale: false }
          : { per_cpu_sec_usd: null, currency: "USD", source: "wanxing compute rate", stale: true },
      });
    });

    app.get("/api/wanxing/v1/agents", async (req, res) => {
      await ensureFresh().catch(() => {});
      if (hardStale()) return sourceUnavailable(res, "snapshot hard-stale");
      const out = [];
      let deps;
      try {
        deps = await listDeployments();
      } catch (e) {
        return sourceUnavailable(res, String(e?.message || e));
      }
      // Signals (add-catalog-facets): curation by pack id, activity by slug —
      // both cached 60s, both degrading honestly. The cluster index rides the
      // same cadence (add-cluster-catalog-grouping); the unit endpoint names
      // the marker when the cluster is a listed unit (add-cluster-service-unit).
      const [curation, turns, clusters, listed] = await Promise.all([
        curationMap(),
        // An unreadable ledger degrades to `null` (unknown per entry), never to
        // an empty map that would publish zero turns for every agent.
        turns7dMap().catch(() => null),
        clusterMap(),
        snapshotClusterUnits(),
      ]);
      const listedUnits = new Map((listed ?? []).map((u) => [u.id, u]));
      // One declaration read per distinct pack, hoisted out of the loop.
      const declarations = await connectorDeclarations(deps).catch(() => declarationCache.peek() ?? new Map());
      // One derivation of the snapshot instant for the whole response, and one
      // read of the hard-stale flag (close-wanxing-domain-linkage D2). Both are
      // per-response facts, not per-entry ones.
      const staleNow = hardStale();
      const snapAt = snapshotAt ? snapshotAt() : null;
      const statusAsOf = Number.isFinite(snapAt) ? new Date(snapAt).toISOString() : null;
      // One list read for the whole response (see the snapshot note above).
      let entries;
      try {
        entries = await snapshotEntries();
      } catch (e) {
        return sourceUnavailable(res, String(e?.message || e), unavailableCode(e));
      }
      for (const dep of deps) {
        const entry = enumerationEntry(entries.get(dep.agentPath), dep);
        if (!entry || entry.visibility === "private" || entry.is_enabled === false) continue;
        const cur = mergeCuration(
          dep.packId != null ? curation.get(dep.packId) : null,
          dep.packId != null ? curationOverrides?.packs?.[dep.packId] : null,
          curationOverrides?.agents?.[dep.slug],
        );
        // The entry's REAL pause state. This used to be passed as a literal
        // `paused: false` into the chatability gate, so a paused agent was
        // advertised as chatable while /chat/:slug/status (which reads the
        // same flag through agentState) answered "agent_paused" — one fact,
        // two faces, opposite answers.
        const paused = entry?.metadata?.paused === true;
        const turns7dUnavailable = turns == null;
        const turns7d = turns7dUnavailable ? null : (turns.get(dep.slug) ?? 0);
        const marker = clusterMarkerFor(dep, clusters);
        const unit = marker ? listedUnits.get(marker.id) ?? null : null;
        const cluster = marker
          ? unit
            ? { ...marker, slug: unit.slug, url: `${req.protocol}://${req.get("host")}/api/wanxing/v1/a2a/cluster/${unit.slug}` }
            : marker
          : null;
        out.push({
          slug: dep.slug,
          name: entry.name,
          description: entry.description,
          version: entry.version,
          tags: entry.tags ?? [],
          capabilities: entry.capabilities ?? { streaming: true },
          skills: entry.skills ?? [],
          ...(Array.isArray(entry.examples) && entry.examples.length > 0 ? { examples: entry.examples } : {}),
          // Three pillars (openspec unify-pillar-surfaces 3.2): the catalog is
          // a machine face, so it carries the declaration's contract facts and
          // none of its prose. Only the /agents entry — the per-agent A2A card
          // is a different face and is left to its own task.
          ...publicPillarFacts(entry),
          ...publicConnectorFacts(entry, dep.packId != null ? declarations.get(dep.packId) ?? null : null),
          // Facade identification (paas add-principal-facade), same rule as
          // the card: ride the registry metadata, absent = ordinary agent.
          ...(entry?.metadata?.facade ? { facade: true, facade_stance: entry.metadata.facade.stance ?? "hosted" } : {}),
          ...(chatability?.({ exists: true, slug: dep.slug, visibility: "public", paused, entry })
            ? { chatable: true }
            : {}),
          // Curation + activity (additive fields; unknown keys are ignored
          // by existing JSON consumers). No category = renders ungrouped.
          // Curation here is a LABEL, never an admission rule: an operator
          // whitelist or a curated-only gate on the marketplace faces must not
          // hide a deployed public agent from this catalog.
          ...(cur?.category ? { category: cur.category } : {}),
          ...(cur?.featured ? { featured: true } : {}),
          turns7d,
          // Live instance status (close-wanxing-domain-linkage 2.2): derived
          // only from facts this process already holds. status_as_of names the
          // snapshot the derivation used, so a consumer can distinguish a fresh
          // "idle" from a frozen "unknown".
          status: statusFor({ paused, turns7d, hardStale: staleNow, turns7dUnavailable }),
          ...(statusAsOf ? { status_as_of: statusAsOf } : {}),
          // Cluster marker (additive): only declared members of a
          // cluster-declaring pack carry it.
          ...(cluster ? { cluster } : {}),
        });
      }
      // Server-side facets (add-catalog-facets): filtering happens BEFORE
      // pagination; the facets summary counts the UNFILTERED list so chip
      // rows render whole. A bare request (no filter, no facets, no paging)
      // keeps the legacy full-list shape — only the additive entry fields
      // above differ, which JSON consumers ignore.
      const q = req.query ?? {};
      const hasFilter = q.q !== undefined || q.category !== undefined || q.featured !== undefined || q.cluster !== undefined || q.slug !== undefined;
      const wantsFacets = q.facets === "1" || q.facets === "true";
      // `sort` is a presentation modifier, not a filter: only the documented
      // value takes effect, anything else (including absent) keeps the
      // registry order untouched.
      const sortActivity = String(q.sort ?? "") === "activity";
      if (q.page === undefined && q.page_size === undefined && !hasFilter && !wantsFacets && !sortActivity) {
        return res.json({ agents: out });
      }
      const needle = String(q.q ?? "").trim().toLowerCase();
      let list = out;
      if (q.category !== undefined) list = list.filter((a) => (a.category ?? "") === String(q.category));
      if (q.featured !== undefined && !["", "0", "false"].includes(String(q.featured))) list = list.filter((a) => a.featured === true);
      if (q.cluster !== undefined) list = list.filter((a) => a.cluster?.id === String(q.cluster));
      // Exact-slug lookup (root-cause-catalog-fanout): the detail view needs ONE
      // catalog row, and used to page_size=200 the whole catalog to find it.
      if (q.slug !== undefined) list = list.filter((a) => a.slug === String(q.slug));
      if (needle) {
        list = list.filter((a) =>
          [a.name, a.description, a.slug, ...(a.tags ?? [])].join(" ").toLowerCase().includes(needle),
        );
      }
      // Order BEFORE paging: the whole point is which entries land on page 1.
      if (sortActivity) list = orderByActivity(list);
      const clamp = (v, def) => {
        const n = Number.parseInt(String(v), 10);
        return Number.isFinite(n) && n > 0 ? n : def;
      };
      const pageSize = Math.min(clamp(q.page_size, 50), 200);
      const page = clamp(q.page, 1);
      res.json({
        agents: list.slice((page - 1) * pageSize, page * pageSize),
        page,
        page_size: pageSize,
        total: list.length,
        ...(wantsFacets
          ? {
              facets: {
                total: out.length,
                featured: out.filter((a) => a.featured === true).length,
                categories: Object.entries(
                  out.reduce((acc, a) => {
                    const c = a.category ?? "";
                    if (c) acc[c] = (acc[c] ?? 0) + 1;
                    return acc;
                  }, {}),
                )
                  .map(([name, count]) => ({ name, count }))
                  .sort((x, y) => y.count - x.count || x.name.localeCompare(y.name)),
                // Distinct clusters over the unfiltered public list.
                clusters: new Set(out.filter((a) => a.cluster).map((a) => a.cluster.id)).size,
              },
            }
          : {}),
      });
    });

    app.get("/api/wanxing/v1/a2a/:agentSlug/.well-known/agent-card.json", async (req, res) => {
      await ensureFresh().catch(() => {});
      if (hardStale()) return sourceUnavailable(res, "snapshot hard-stale");
      let state;
      try {
        state = await agentState(req.params.agentSlug);
      } catch (e) {
        return sourceUnavailable(res, String(e?.message || e), unavailableCode(e));
      }
      // A disabled entry has no public card, the same as a private one: the
      // card face is a discovery face, and advertising an agent the registry
      // has switched off would send a caller into a guaranteed refusal.
      if (!state.exists || state.visibility === "private" || state.disabled) {
        return res.status(404).json({ error: { code: "AGENT_NOT_FOUND", message: "no public agent at this route" } });
      }
      const marker = clusterMarkerFor(state, await clusterMap());
      const unit = marker && clusterUnits ? (await snapshotClusterUnits()).find((u) => u.id === marker.id) ?? null : null;
      res.json({
        ...publicCard(req.params.agentSlug, state.entry, req, await declarationFor(state), state.version),
        ...(chatability?.(state) ? { chatable: true } : {}),
        ...(marker
          ? {
              cluster: unit
                ? { ...marker, slug: unit.slug, url: `${req.protocol}://${req.get("host")}/api/wanxing/v1/a2a/cluster/${unit.slug}` }
                : marker,
            }
          : {}),
      });
    });

    // ── The A2A turn surface. Order is the kernel's admission pipeline:
    // key gate → protocol shape → agent admission → plan → rate → slot.
    app.post("/api/wanxing/v1/a2a/:agentSlug", express.json({ limit: "1mb" }), async (req, res) => {
      const bearer = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const auth = await core.authenticate(bearer, { ip: clientIp(req) });
      if (!auth.ok) {
        if (auth.retryAfter) res.set("Retry-After", String(auth.retryAfter));
        note("refused", req.params.agentSlug, { stage: "key", code: auth.code });
        return res.status(auth.status).json({ error: { code: auth.code, message: auth.message } });
      }
      const caller = auth.caller;
      // Hoisted above the method dispatch: the tasks/* verbs need the agent
      // slug before the message-shape parsing that the send/stream branch does.
      const slug = req.params.agentSlug;

      const { id, method, params } = req.body ?? {};
      if (req.body?.jsonrpc !== "2.0" || typeof method !== "string") {
        return res.status(200).json(jsonRpcError(id, -32600, "Invalid Request"));
      }
      if (method !== "message/send" && method !== "message/stream" && method !== "tasks/get" && method !== "tasks/cancel" && method !== "tasks/resubscribe") {
        return res.status(200).json(jsonRpcError(id, -32601, `Method not found: ${method}`));
      }
      // ── tasks/* (a2a-task-handle): the three verbs on a task address ─────
      //
      // The ledger row IS the address: bound write-once at accept, kept after
      // the idempotency window closes (a call from last month still needs an
      // answer). `unknown` is its own state — a task id this facade never
      // issued is not "failed" and not "yours but gone".
      if (method === "tasks/get" || method === "tasks/cancel" || method === "tasks/resubscribe") {
      // The tasks verbs run BEFORE the message-shape parsing, so `state` (declared
      // further down for the send/stream path) is still in its temporal dead zone
      // here. Resolving it locally is the fix: a closure that captured the outer
      // binding threw `Cannot access 'state' before initialization` on EVERY
      // cancel — measured live 2026-11-20 (`[wanxing:cancel] relay failed …`),
      // which the caller saw as a cancel that returned `running` and did nothing.
      let taskState;
      try {
        taskState = await agentState(slug);
      } catch (e) {
        note("refused", slug, { stage: "source", code: unavailableCode(e) });
        return sourceUnavailable(res, String(e?.message || e), unavailableCode(e));
      }
        const taskId = params?.task_id ?? params?.taskId ?? params?.id ?? null;
        if (!taskId) return res.status(200).json(jsonRpcError(id, -32602, "task_id required"));
        const row = core.taskLookup({ callerId: caller.userId, slug, taskId });
        if (!row) {
          return res.status(200).json({
            jsonrpc: "2.0",
            id: id ?? null,
            // A2A-standard shape (tasks/get expects {id, status:{state}}) with
            // the legacy flat fields kept as extensions.
            result: { kind: "task", id: taskId, status: { state: "unknown" }, task_id: taskId, state: "unknown", note: "this caller has no task with that id for this agent" },
          });
        }
        const describe = (r) => {
          const legacyState = r.state === "done" ? "done" : r.state === "error" ? "error" : r.state === "cancelled" ? "cancelled" : "running";
          return {
            // A2A-standard task shape.
            kind: "task",
            id: r.task_id,
            ...(r.context_id ? { contextId: r.context_id } : {}),
            status: { state: a2aTaskState(legacyState) },
            // Extensions (internal vocabulary retained for existing clients).
            task_id: r.task_id,
            state: legacyState,
            opened_at: r.created_at,
            closed_at: r.closed_at ?? null,
            ...(r.state === "done" && r.response ? { result: safeParse(r.response) } : {}),
          };
        };
        if (method === "tasks/get") {
          const described = describe(row);
          // Desktop seat: the ledger row proves ownership; join its mailbox row
          // so an external sk- caller can actually retrieve the seat's result
          // (fix-a2a-task-address-lifecycle 2.2). The mailbox truth supersedes
          // the queued-ack the send returned.
          const seat = core.taskSeat({ taskId });
          if (seat) {
            const done = seat.status === "done";
            described.seat = {
              status: seat.status,
              result: seat.ok === 1 ? seat.result_text : null,
              error: seat.ok === 0 ? seat.result_text : null,
            };
            const seatState = !done ? "working" : seat.ok === 1 ? "completed" : "failed";
            described.status = { state: seatState };
            described.state = !done ? "running" : seat.ok === 1 ? "done" : "error";
          }
          return res.status(200).json({ jsonrpc: "2.0", id: id ?? null, result: described });
        }
        if (method === "tasks/cancel") {
          if (row.state !== "running") {
            // Already over: return WHAT it is. Overwriting a terminal state
            // would erase why it ended.
            return res.status(200).json({ jsonrpc: "2.0", id: id ?? null, result: describe(row) });
          }
          // Relay the cancel to the runner that is executing it, then settle
          // the ledger. A relay failure is NOT reported as "cancelled" — the
          // caller is told the cancel did not reach execution.
          const out = await core.taskCancel({
            taskId,
            row,
            relay: async ({ taskId: tid }) => {
              // The forward transport and credentials live on this face; the
              // ledger rule lives in core. A refusal (no cancel lane) comes
              // back as `unsupported` and is NOT reported as cancelled.
              const url = config.agentUrlFor(taskState.agentPath);
              // Carry the address header too, same as the send path: a runner
              // that keys its cancel by `x-task-id` finds the record even when
              // the JSON body is all it looks at today.
              const body = JSON.stringify({ jsonrpc: "2.0", id: null, method: "tasks/cancel", params: { task_id: tid } });
              const res = await postJsonWithDeadline(url, { ...forwardHeaders(), "Content-Type": "application/json", "x-task-id": tid }, body, 15_000);
              const doc = await res.json().catch(() => null);
              return cancelRelayOutcome(doc);
            },
          });
          if (out?.stopped === "unsupported") {
            note("refused", slug, { stage: "cancel", code: "CANCEL_UNSUPPORTED", caller: caller.email || caller.userId, task_id: taskId });
            return res.status(200).json(jsonRpcError(id, -32013, "the executing agent reports no cancel lane; the turn was not stopped"));
          }
          note("cancel", slug, { task_id: taskId, stopped: out?.stopped ?? null, caller: caller.email || caller.userId });
          return res.status(200).json({ jsonrpc: "2.0", id: id ?? null, result: describe(core.taskLookup({ callerId: caller.userId, slug, taskId }) ?? row) });
        }
        // tasks/resubscribe: no per-task delta buffer is kept on this face (the
        // runner's buffer is bounded and dies with it — see agent-runner/
        // tasks.js). The honest answer is the terminal/current state plus a
        // note on why there is no delta replay. For a disclosure-gated lane
        // this is not a limitation but a rule: a partial verdict cannot be
        // released, so only the whole message ever leaves.
        const described = describe(row);
        return res.status(200).json({
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            ...described,
            replay: "terminal-only",
            note: "incremental replay is not provided; the settled result is delivered in full",
          },
        });
      }
      const message = params?.message ?? params;
      const { text, artifacts, unknown } = readParts(message);
      // Unknown part kinds are REFUSED by name: a message that arrives missing
      // the thing it was sent to deliver is worse than an error (caas-delivery).
      if (unknown.length) {
        return res.status(200).json(
          jsonRpcError(id, -32602, `unsupported part kind(s): ${unknown.map((u) => u.kind).join(", ")}`),
        );
      }
      // A message may carry ONLY artifacts — text is no longer mandatory.
      if (!text && artifacts.length === 0) {
        return res.status(200).json(jsonRpcError(id, -32604, "empty message"));
      }

      let state;
      try {
        state = await agentState(slug);
      } catch (e) {
        note("refused", slug, { stage: "source", code: unavailableCode(e) });
        return sourceUnavailable(res, String(e?.message || e), unavailableCode(e));
      }
      const admitted = core.admit(caller, state);
      if (!admitted.ok) {
        note("refused", slug, { stage: "admission", code: admitted.code, caller: caller.email || caller.userId });
        return res.status(admitted.status).json({ error: { code: admitted.code, message: admitted.message } });
      }

      // Serving-plan solvency (add-serving-plans D3): only callers WITH an
      // active plan are bounded by it; a planless caller passes untouched.
      const planGate = core.checkPlan(caller);
      if (!planGate.ok) {
        note("refused", slug, { stage: "plan", code: planGate.code, caller: caller.email || caller.userId });
        return res.status(planGate.status).json({ error: { code: planGate.code, message: planGate.message } });
      }

      if (!core.checkRpm(caller.userId)) {
        note("refused", slug, { stage: "rate", code: "RATE_LIMITED", caller: caller.email || caller.userId });
        return res.status(429).json({ error: { code: "RATE_LIMITED", message: "caller rate limit exceeded" } });
      }

      const idemKey = (() => {
        const h = req.headers["idempotency-key"];
        return typeof h === "string" && h.trim() ? h.trim().slice(0, 200) : null;
      })();
      // Streams are NOT replayed through the idempotency ledger (SSE cannot be
      // replayed; the turn bills on completion). A keyed stream was silently
      // treated as `new`, so a retry re-forwarded and double-charged. Refuse
      // explicitly instead of pretending it is safe.
      if (method === "message/stream" && idemKey) {
        note("refused", slug, { stage: "idempotency", code: "STREAM_NOT_IDEMPOTENT", caller: caller.email || caller.userId });
        return res.status(409).json({
          error: {
            code: "STREAM_NOT_IDEMPOTENT",
            message: "message/stream does not support idempotent replay; resend without an Idempotency-Key, or use message/send to retry safely",
          },
        });
      }
      // The fingerprint binds the key to its request body (unify-wanxing-a2a-
      // face 2.1 — paas fix-agent-serving-stability D2): method + params only
      // — the JSON-RPC `id` is transport (a network retry regenerates it) and
      // carries no request identity. contextId is derived below from the same
      // inputs, so the fingerprint and the flight body can never disagree.
      const contextId = contextIdFor(message, idemKey, getReapWindow ? getReapWindow(caller, slug) : null, { callerId: caller.userId, slug });
      // Mission attribution reads the caller's ORIGINAL context (before
      // caller-scoping rewrites it): `mission:<id>` / `srv-mission-<id>`.
      // Owner-gated: another caller's tag is ignored, not trusted.
      const missionId = attributedMissionId(message, caller, missionOwnedBy);
      // Task handle (a2a-task-handle 4.2/4.3): the address exists at ACCEPT.
      // Derived from the idempotency key when there is one (so a replay keeps
      // it) and minted otherwise. Bound write-once to the ledger row BEFORE the
      // flight so a `tasks/get` arriving mid-turn finds a real address.
      const taskId = idemKey ? `t-${sha256(`task|${caller.userId}|${slug}|${idemKey}`).slice(0, 24)}` : `t-${sha256(`anon|${caller.userId}|${slug}|${Date.now()}|${Math.random()}`).slice(0, 24)}`;
      // The ledger key for a NO-Key send: a per-call synthetic key so the row
      // is still created (and addressable by task id) without pretending the
      // turn is idempotent — `idempotencyState` only treats real keys as
      // replayable (fix-a2a-task-address-lifecycle 1.1).
      const ledgerKey = idemKey ?? (taskId ? `#task:${taskId}` : null);
      // The id is bound by the flight's own `requestStart` (row creation).
      // Binding before that updates zero rows — a silent drop that made a
      // cancel look up a task nobody had recorded.
      const requestHash = idemKey
        ? sha256(JSON.stringify({ method, params: { message: { role: "user", parts: [{ kind: "text", text }, ...artifacts].filter((p) => p.kind !== "text" || p.text) }, context_id: contextId } }))
        : null;
      // Idempotency triage BEFORE the slot (send only — streams never replay):
      // a finished request replays from the ledger (a read), a running flight
      // is JOINED (the turn is already admitted; concurrent duplicates both
      // receive its outcome), and only a genuinely new turn takes the
      // (caller, agent) concurrency slot. Replays and joins never hold the
      // slot, so they cannot leak it, and they record no usage of their own.
      const prior = method === "message/send" ? core.idempotencyState({ callerId: caller.userId, slug, idemKey }) : "new";
      let holdsSlot = false;
      if (prior === "new") {
        if (!core.acquireSlot(caller.userId, slug)) {
          note("refused", slug, { stage: "slot", code: "TURN_IN_FLIGHT", caller: caller.email || caller.userId });
          res.set("Retry-After", "5");
          return res.status(409).json({ error: { code: "TURN_IN_FLIGHT", message: "a turn for this caller and agent is already running; retry after the hint" } });
        }
        holdsSlot = true;
      }

      const startedAt = Date.now();
      if (prior !== "done") note("admitted", slug, { caller: caller.email || caller.userId, idem_key: idemKey || "", transport: method });

      // finish = THIS request's turn ended (slot-holder only): ledger row +
      // fire-and-forget settlement (the pending sweep retries, idempotently).
      // exitReadonly = a replay/join leaves without recording anything.
      // A request that never took the slot must NOT release it — finishTurn
      // releases unconditionally, so guard here (a stream/join releasing a slot
      // it does not own would let a second turn run concurrently).
      const finish = (outcome, usage = null) => {
        if (!holdsSlot) return exitReadonly();
        return finishTurn({ caller, slug, idemKey, startedAt, outcome, ...(missionId ? { missionId } : {}), ...(usage ? { usage } : {}) });
      };
      const exitReadonly = () => {
        if (holdsSlot) core.releaseSlot(caller.userId, slug);
      };

      const rpcBody = (m) => JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: m,
        // Artifact refs ride through to the target unchanged — that is the
        // whole point (add-caas-delivery-contract): an agent-to-agent message
        // can now deliver a produced asset, not just prose about it.
        params: {
          message: {
            role: "user",
            parts: [{ kind: "text", text }, ...artifacts].filter((p) => p.kind !== "text" || p.text),
            context_id: contextId,
          },
        },
      });

      // Desktop-seat targets (add-desktop-fleet-runner ④): the turn is
      // deposited in the seat's mailbox and answered with a queued-ack —
      // the seat polls, runs, and settles the task asynchronously. Streaming
      // is refused for seat targets: the seat is behind NAT and possibly
      // cold-resident; a live SSE pipe is not a thing there.
      const seatRunnerId = config.seatTargetFor ? await config.seatTargetFor(state.agentPath) : null;
      if (seatRunnerId && method === "message/stream") {
        finish("error");
        return res.status(200).json(jsonRpcError(id, -32601, "desktop seat targets accept message/send only (async mailbox)"));
      }

      try {
        if (method === "message/stream") {
          // Streams never replay, but the task address must still resolve: a
          // synthetic per-call ledger key registers a running row, the id is
          // forwarded so BOTH sides name the same task, and the row closes
          // with the stream's true outcome (fix-a2a-task-address-lifecycle 1.2).
          const streamKey = `#stream:${taskId}`;
          core.taskStart({ callerId: caller.userId, slug, ledgerKey: streamKey, taskId, contextId });
          const settleStream = (outcome) => core.taskFinish({
            callerId: caller.userId, slug, ledgerKey: streamKey,
            state: outcome === "error" ? "error" : "done",
            response: { jsonrpc: "2.0", id, result: { task_id: taskId, state: outcome === "error" ? "error" : "done" } },
          });
          // Raw SSE passthrough: frames flow unmodified; the ledger closes
          // when the upstream stream ends (done or error).
          //
          // The forward itself is INSIDE a guard: a transport failure here
          // (refused connection, timeout before headers) throws, and without
          // this the row taskStart just created would stay `running` forever —
          // `tasks/get` would read `working` and `tasks/cancel` `not-running`
          // for a turn that never reached the runner (fix-a2a-task-address-
          // lifecycle). Settle the row as error before answering 502.
          let upstream;
          try {
            upstream = await upstreamFetch(config.agentUrlFor(state.agentPath), {
              method: "POST",
              headers: { ...forwardHeaders(), "Content-Type": "application/json", ...(taskId ? { "x-task-id": taskId } : {}) },
              body: rpcBody("message/stream"),
            });
          } catch (e) {
            settleStream("error");
            finish("error");
            return res.status(502).json({ error: { code: "UPSTREAM_FAILED", message: `agent route unreachable: ${String(e?.message || e).slice(0, 200)}` } });
          }
          const ctype = upstream.headers.get("content-type") || "";
          if (!upstream.ok || !ctype.includes("text/event-stream")) {
            const body = await upstream.text().catch(() => "");
            settleStream("error");
            finish("error");
            return res.status(502).json({ error: { code: "UPSTREAM_FAILED", message: `agent route refused the turn: ${body.slice(0, 200) || upstream.status}` } });
          }
          res.status(200).set("Content-Type", "text/event-stream").set("Cache-Control", "no-cache");
          let outcome = "ok";
          let streamUsage = null;
          // Parse COMPLETE SSE events, not chunks: TCP may split an event
          // anywhere, and a frame judged half-seen loses the error flag (a
          // failed turn billed as ok) or the usage echo (tokens NULL).
          let eventBuffer = "";
          let eventBytes = 0;
          let overflowed = false;
          const handleEvent = (event) => {
            if (/^event:\s*error\s*$/m.test(event)) outcome = "error";
            if (/^event:\s*message\s*$/m.test(event)) {
              const data = event.split(/\r?\n/)
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).replace(/^ /, ""))
                .join("\n");
              if (data) {
                try { streamUsage = JSON.parse(data)?.metadata?.usage ?? streamUsage; } catch { /* keep last good */ }
              }
            }
          };
          try {
            const reader = upstream.body.getReader();
            const decoder = new TextDecoder();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              // Decode ONCE — the decoder is stateful across chunks; frames
              // are forwarded immediately, parsing waits for a full event.
              const frame = decoder.decode(value, { stream: true });
              res.write(frame);
              eventBuffer += frame;
              eventBytes += Buffer.byteLength(frame);
              let boundary;
              while ((boundary = eventBuffer.match(/\r?\n\r?\n/))) {
                const event = eventBuffer.slice(0, boundary.index);
                eventBuffer = eventBuffer.slice(boundary.index + boundary[0].length);
                eventBytes -= Buffer.byteLength(event) + Buffer.byteLength(boundary[0]);
                if (Buffer.byteLength(event) > sseBufferMaxBytes) {
                  // A single TERMINATED event past the cap: the accumulation
                  // check below never sees it (its bytes were just subtracted).
                  // Same terminal treatment: stop, drop, bill error.
                  overflowed = true;
                  outcome = "error";
                  eventBuffer = "";
                  try { await reader.cancel(); } catch { /* upstream already gone */ }
                  break;
                }
                if (event.trim()) handleEvent(event);
              }
              if (overflowed) break;
              if (eventBytes > sseBufferMaxBytes) {
                // Unterminated event past the cap: stop reading, drop the
                // partial frame, and record an error turn (never billed ok).
                overflowed = true;
                outcome = "error";
                eventBuffer = "";
                try { await reader.cancel(); } catch { /* upstream already gone */ }
                break;
              }
            }
            eventBuffer += decoder.decode();
            // A final event without the spec's blank-line terminator still
            // carries the runner's last word — do not drop it. An overflowed
            // buffer is already discarded, so nothing is parsed from it.
            if (!overflowed && eventBuffer.trim()) handleEvent(eventBuffer);
          } catch {
            outcome = "error";
          } finally {
            res.end();
            settleStream(outcome);
            finish(outcome, streamUsage);
          }
          return;
        }

        // message/send, with replay semantics on the idempotency key — the
        // shared send-transport flight (also what a cluster member turn
        // rides). The route's only custom exec is the mailbox branch; the
        // normal forward is the flight's own.
        const mailboxExec = seatRunnerId && config.mailboxEnqueue
          ? async () => {
              const taskId = config.mailboxEnqueue({ runnerId: seatRunnerId, agentPath: state.agentPath, text, callerEmail: caller.email ?? "" });
              return {
                response: {
                  jsonrpc: "2.0",
                  id: id ?? null,
                  result: {
                    message_id: `m-${taskId}`,
                    context_id: contextId,
                    kind: "message",
                    parts: [{ kind: "text", text: `任务已入桌面机位队列（taskId ${taskId}）——机位轮询执行，结果经任务查询端点取回` }],
                    task_id: taskId,
                    async: true,
                  },
                },
              };
            }
          : null;
        const out = await runSendFlight({
          caller, slug, state, text, contextId, idemKey, ledgerKey, requestHash, startedAt, rpcId: id, holdsSlot, exec: mailboxExec, artifacts,
          ...(missionId ? { missionId } : {}),
          // A seat mints its own (mailbox ULID) address inside exec, so the
          // ledger row must NOT pre-bind the facade's `t-…`; bind the ULID
          // after the deposit instead.
          taskId: seatRunnerId ? null : taskId,
          // The public/pack send path used to pass NO budget at all, so the
          // turn died on undici's 300 s default and was reported as -32032.
          // The budget is the turn's own (WANXING_TURN_TIMEOUT_MS).
          timeoutMs: config.turnTimeoutMs ?? null,
        });
        // A replay/join leaves without recording anything of its own.
        if (out.replayed) exitReadonly();
        // Seat: the address the caller and the mailbox hold is the ULID. Bind
        // it to the ledger row so `tasks/get` resolves it (fix-a2a-task-
        // address-lifecycle 2.1).
        if (seatRunnerId) {
          const ulid = out.response?.result?.task_id;
          if (ulid) core.taskBind({ callerId: caller.userId, slug, idemKey: ledgerKey, taskId: ulid });
        }
        // The address rides the answer on BOTH the fresh and the replayed
        // paths — a caller must never have to guess the id of the call they
        // just made, and a replay must address the SAME task (spec 4.3).
        // Standard camelCase message fields ride alongside the legacy snake
        // ones (fix-a2a-wire-shape 1.2).
        res.status(200).json(withA2aMessageFields(withTaskId(out.response, seatRunnerId ? null : taskId)));
      } catch (e) {
        // Key reuse and a lost cross-process claim (TURN_IN_FLIGHT) are
        // admission refusals, not turn outcomes (paas fix-agent-serving-
        // stability D2): HTTP 409, no usage row, slot simply released.
        if (e?.code === "IDEMPOTENCY_KEY_REUSE" || e?.code === "TURN_IN_FLIGHT") {
          if (holdsSlot) core.releaseSlot(caller.userId, slug);
          else exitReadonly();
          note("refused", slug, { stage: "idempotency", code: e.code, caller: caller.email || caller.userId, idem_key: idemKey || "" });
          if (e.code === "TURN_IN_FLIGHT") res.set("Retry-After", "5");
          return res.status(409).json({ error: { code: e.code, message: String(e?.message || e) } });
        }
        if (holdsSlot) finish("error");
        else exitReadonly();
        res.status(200).json(jsonRpcError(id, turnErrorCode(e), String(e?.message || e)));
      }
    });
  }

  // `invalidateEntries` is kept as an alias for callers pinned to the old name
  // (root-cause-catalog-fanout); the console's hook is `invalidateEntrySnapshot`.
  return { register, entryFor, agentState, clusterMap, clusterMarkerFor, runMemberTurn, snapshotEntries, enumerationEntry, invalidateEntrySnapshot, invalidateEntries: invalidateEntrySnapshot };
}
