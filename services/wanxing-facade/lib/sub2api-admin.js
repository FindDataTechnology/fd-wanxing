// ── sub2api admin/billing client (add-agent-platform-ops D1; revised by
// revise-billing-key-acquisition) ────────────────────────────────────────────
//
// The platform's single door into the sub2api billing plane (ADR-0011). Live
// facts baked into the shapes (probed 2026-10-02/03 against the production
// fork; upstream Wei-Shaw/sub2api v0.2.x):
//   • envelope {code:0, message, data} — nonzero code is a failure;
//   • x-api-key: admin-… authenticates /api/v1/admin/*;
//   • NO admin-side key creation exists (whole v0.2.x) — keys are minted by
//     the deployer in their own panel session (Logto SSO) and pasted into the
//     deploy request; the platform holds no sub2api passwords;
//   • GET /api/v1/admin/users?search=X matches email/username/notes AND the
//     user's API key VALUES (substring) — one endpoint serves both the
//     by-email account resolution and the pasted-key ownership check;
//   • GET /v1/models with the pasted key is auth-only-ish: model list is
//     built locally, but the full billing gate (balance/group/quota) runs —
//     zero-cost liveness probe;
//   • manual recharge = POST /api/v1/admin/users/:id/balance with an
//     Idempotency-Key header (no redeem-code endpoint).
// Every call takes an injectable fetchImpl; without SUB2API_ADMIN_KEY the
// client reports degraded() and callers fall back to the pre-③ behavior.

import { createHash } from "node:crypto";
import { fetchWithTimeout, timeoutFromEnv, OUTBOUND_TIMEOUT_DEFAULTS } from "./fetchWithTimeout.js";
import { resolve, resolveBase } from "../env.js";

const sha256 = (v) => createHash("sha256").update(String(v)).digest("hex");

// Resolved per call, not at module load: a module-level snapshot is how an
// env fix "doesn't take" (the value was copied before the fix landed).
const LOOPBACK_BASE = "http://127.0.0.1:32080";

export function createSub2apiClient({ baseUrl = null, adminKey = null, mintKey = null, fetchImpl = null, timeoutMs = null } = {}) {
  const resolved = resolve("facade", "sub2api", process.env);
  const base = String(baseUrl ?? resolved.value ?? LOOPBACK_BASE).replace(/\/+$/, "");
  // Admin calls are admission-path synchronous (findUserByKey) — a hung
  // sub2api used to stall every admission (wanxing-contract-hardening 1.2).
  // The 402/4xx mapping below already surfaces failures structurally; the
  // timeout only bounds the wait.
  const effectiveTimeout = timeoutMs ?? timeoutFromEnv(process.env, "WANXING_SUB2API_TIMEOUT_MS", OUTBOUND_TIMEOUT_DEFAULTS.sub2api);
  const key = adminKey ?? resolved.token ?? "";
  // Scoped mint credential (users.api_keys). Falls back to the full admin key.
  const mintKeyValue = String(mintKey ?? process.env.SUB2API_MINT_KEY ?? "");
  const doFetch = fetchImpl ?? ((path, init = {}) => fetchWithTimeout(base + path, { ...init, timeoutMs: effectiveTimeout }));
  const degraded = () => !key;

  // Structured result for callers that must classify idempotency outcomes.
  // `replayed` is upstream's ONLY "already landed" signal: sub2api returns
  // HTTP 200 + X-Idempotency-Replayed on a replay; every error code
  // (IDEMPOTENCY_IN_PROGRESS / _KEY_CONFLICT / _RETRY_BACKOFF / …) means the
  // request did NOT land. Error objects carry the machine code too, so no
  // caller has to match agent-facing message text.
  async function callRaw(path, { method = "GET", body, headers = {} } = {}) {
    const res = await doFetch(path, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(key ? { "x-api-key": key } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let doc = null;
    try {
      doc = await res.json();
    } catch { /* non-JSON error body */ }
    if (!res.ok || (doc && typeof doc.code === "number" && doc.code !== 0)) {
      const message = doc?.message || `sub2api ${method} ${path} failed (${res.status})`;
      throw Object.assign(new Error(message), {
        status: res.ok ? 502 : res.status,
        code: doc?.code ?? null,
        body: doc,
      });
    }
    return {
      data: doc?.data ?? doc,
      replayed: res.headers?.get?.("x-idempotency-replayed") === "true",
    };
  }

  async function call(path, opts) {
    return (await callRaw(path, opts)).data;
  }

  // Key lifecycle (auto-billing-key 5.1b): list a user's keys and delete one.
  // Uses the scoped mint credential when the deployment provides one
  // (SUB2API_MINT_KEY); the admin key otherwise. The admin list resolves the
  // plaintext key value (used only for the ownership hash below, never
  // stored). Walks every page: sub2api clamps page_size to 1000 and answers
  // {items,total,page,pages}; a key past the first page must still be found
  // (and attributed). A mid-walk failure throws — a partial list cannot prove
  // absence, so callers fail closed.
  const listUserApiKeys = async (userId, { pageSize = 100 } = {}) => {
    const size = Math.max(1, Math.min(Number(pageSize) || 100, 1000));
    const headers = mintKeyValue ? { "x-api-key": mintKeyValue } : {};
    const items = [];
    for (let page = 1; ; page += 1) {
      const out = await call(`/api/v1/admin/users/${Number(userId)}/api-keys?page=${page}&page_size=${size}`, { headers });
      const batch = Array.isArray(out?.items) ? out.items : [];
      items.push(...batch);
      const pages = Number(out?.pages);
      const total = Number(out?.total);
      const more = Number.isFinite(pages) ? page < pages
        : Number.isFinite(total) ? items.length < total
        : batch.length === size; // no counter: a short page is the last
      if (!more) break;
    }
    return items;
  };

  // ── Billing group metadata (deploy-credential-preflight) ──────────────────
  // The group is the credential lane: `allow_messages_dispatch` is the one
  // boolean that decides whether POST /v1/messages can ever succeed there.
  // Read-only admin reads; no key material is returned or logged.
  const listGroups = async ({ pageSize = 100 } = {}) => {
    const size = Math.max(1, Math.min(Number(pageSize) || 100, 1000));
    const items = [];
    for (let page = 1; ; page += 1) {
      const out = await call(`/api/v1/admin/groups?page=${page}&page_size=${size}`);
      const batch = Array.isArray(out?.items) ? out.items : [];
      items.push(...batch);
      const pages = Number(out?.pages);
      const total = Number(out?.total);
      const more = Number.isFinite(pages) ? page < pages
        : Number.isFinite(total) ? items.length < total
        : batch.length === size;
      if (!more) break;
    }
    return items;
  };

  const getGroup = async (groupId) => {
    const id = Number(groupId);
    if (!Number.isInteger(id) || id <= 0) return null;
    const rows = await listGroups({ pageSize: 1000 });
    return rows.find((g) => Number(g?.id) === id) ?? null;
  };

  // Resolve a pasted key to its GROUP without trusting the key value in logs.
  // Same two-step proof as findUserByKey: hash match + the user's own key list.
  //
  // Fast path: the admin users list used to accept the hash as `search` with an
  // X-Api-Key-Hash header. The deployed gateway ignores that filter today and
  // returns an empty page for any hash (live 2026-12-08), so the hash proves
  // nothing on its own. Fallback: page the user list and check each user's own
  // key list (bounded, concurrent, early exit). Results are cached per hash —
  // positive 10 min, negative 60 s — so a deploy's lane read is paid once.
  const keyGroupCache = new Map();
  const KEY_CACHE_TTL_MS = 10 * 60 * 1000;
  const KEY_CACHE_MISS_MS = 60 * 1000;
  const resolveKeyGroup = async (plainKey) => {
    const digest = sha256(plainKey);
    const cached = keyGroupCache.get(digest);
    if (cached && cached.expires > Date.now()) return cached.value;

    const remember = (value, ttl) => {
      keyGroupCache.set(digest, { value, expires: Date.now() + ttl });
      if (keyGroupCache.size > 500) keyGroupCache.delete(keyGroupCache.keys().next().value);
      return value;
    };
    const matchIn = async (userId) => {
      const keys = await listUserApiKeys(userId);
      const hit = keys.find((k) => typeof k.key === "string" && sha256(k.key) === digest);
      if (!hit) return null;
      const groupId = Number(hit.group_id ?? hit.groupId);
      return {
        userId: Number(userId),
        groupId: Number.isInteger(groupId) && groupId > 0 ? groupId : null,
        keyId: Number(hit.id) || null,
        keyName: hit.name ?? null,
      };
    };

    try {
      const listed = await call(`/api/v1/admin/users?search=${digest}&page=1&page_size=50`, {
        headers: { "X-Api-Key-Hash": digest },
      });
      const items = listed?.items ?? [];
      if (items.length === 1) {
        const hit = await matchIn(items[0].id);
        if (hit) return remember(hit, KEY_CACHE_TTL_MS);
      }

      // Fallback scan: bounded pages, small concurrency, first hit wins.
      const SCAN_LIMIT = 600;
      const CONCURRENCY = 8;
      const users = [];
      for (let page = 1; users.length < SCAN_LIMIT; page += 1) {
        const out = await call(`/api/v1/admin/users?page=${page}&page_size=100`);
        const batch = Array.isArray(out?.items) ? out.items : [];
        users.push(...batch);
        const pages = Number(out?.pages);
        if (!batch.length || (Number.isFinite(pages) ? page >= pages : batch.length < 100)) break;
      }
      const queue = users.slice(0, SCAN_LIMIT);
      let found = null;
      const worker = async () => {
        while (queue.length && !found) {
          const user = queue.shift();
          try {
            const hit = await matchIn(user.id);
            if (hit) { found = hit; return; }
          } catch { /* one user's key list failing must not abort the scan */ }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
      return found ? remember(found, KEY_CACHE_TTL_MS) : remember(null, KEY_CACHE_MISS_MS);
    } catch {
      return null;
    }
  };

  // Model catalog for a lane: GET /v1/models is a zero-cost, auth+billing
  // gated read that the preflight may use with its dedicated service key.
  const listModelsForKey = async (plainKey) => {
    const res = await doFetch("/v1/models", { headers: { Authorization: `Bearer ${plainKey}` } });
    const doc = await res.json().catch(() => null);
    if (!res.ok) {
      throw Object.assign(new Error(`model catalog ${res.status}`), { status: res.status, code: doc?.code ?? null });
    }
    const rows = Array.isArray(doc) ? doc
      : Array.isArray(doc?.data) ? doc.data
      : Array.isArray(doc?.models) ? doc.models
      : Array.isArray(doc?.data?.models) ? doc.data.models
      : [];
    return rows.map((m) => (typeof m === "string" ? m : String(m?.id ?? ""))).filter(Boolean);
  };

  return {
    degraded,
    listUserApiKeys,
    listGroups,
    getGroup,
    resolveKeyGroup,
    listModelsForKey,
    baseUrl: () => base,

    // Startup/ops self-check: the admin key must list users.
    async selfCheck() {
      if (degraded()) return { ok: false, reason: "SUB2API_ADMIN_KEY not configured" };
      try {
        await call("/api/v1/admin/users?page=1&page_size=1");
        return { ok: true };
      } catch (e) {
        return { ok: false, reason: e.message };
      }
    },

    // The deployer's REAL sub2api account, resolved by email via the admin
    // API (their panel/OIDC login auto-provisions on first sign-in). The
    // platform never creates accounts and never holds a sub2api password —
    // keys arrive from the deploy flow (pasted, minted under the user's own
    // panel session; upstream admin-side minting is a future proposal).
    async findUserByEmail(email) {
      const listed = await call(`/api/v1/admin/users?search=${encodeURIComponent(email)}&page=1&page_size=50`);
      const hit = (listed?.items ?? []).find((u) => u.email === email);
      return hit ? { userId: hit.id, email: hit.email } : null;
    },

    // Ownership check for a pasted key. The raw key MUST NOT ride the URL
    // (upstream/proxy access logs would record a usable credential): send its
    // sha256 in a header instead. sub2api matches the header against
    // api_keys.key_hash (the same digest it stores), so ownership is exact.
    // Exactly one hit = resolvable; zero (stale/foreign gateway) or several
    // (ambiguous) = not provable.
    async findUserByKey(key) {
      const digest = sha256(key);
      // The digest also rides `search`: if this facade reaches an older
      // sub2api that ignores the header, that side re-hashes the digest and
      // matches nobody (fail closed) instead of returning an unfiltered list.
      const listed = await call(`/api/v1/admin/users?search=${digest}&page=1&page_size=50`, {
        headers: { "X-Api-Key-Hash": digest },
      });
      const items = listed?.items ?? [];
      if (items.length !== 1) return null;
      // The filter above is the upstream's CLAIM. A single-user deployment
      // that ignores both header and search would return its only user for
      // any key, so require the claim to hold locally: one of that user's
      // keys must hash to the request digest. No match (or an unreadable
      // list) = not provable. listUserApiKeys walks every page.
      let keys;
      try { keys = await listUserApiKeys(items[0].id); } catch { return null; }
      if (!keys.some((k) => typeof k.key === "string" && sha256(k.key) === digest)) return null;
      return { userId: items[0].id, email: items[0].email ?? null };
    },

    // Liveness probe for a pasted key: GET /v1/models builds its list
    // locally (no upstream spend) but runs the full billing gate, so a 2xx
    // proves the key exists, is active, and its account/group are usable.
    // Non-2xx returns the gateway's own code/message (INSUFFICIENT_BALANCE,
    // INVALID_KEY, …) — no key material ever comes back. The wait rides the
    // client-wide bound (doFetch → fetchWithTimeout); a hung plane surfaces
    // as status 0, which core.authenticate classifies as unreachable, not
    // as a key refusal (wanxing-contract-hardening 1.3).
    async probeKeyLiveness(key) {
      let res;
      try {
        res = await doFetch("/v1/models", {
          headers: { Authorization: `Bearer ${key}` },
        });
      } catch (e) {
        return { ok: false, status: 0, code: null, message: `probe unreachable: ${e.message}` };
      }
      const doc = await res.json().catch(() => null);
      if (res.ok) return { ok: true, status: res.status, code: null, message: null };
      return {
        ok: false,
        status: res.status,
        code: doc?.code ?? null,
        message: doc?.message || `liveness probe failed (${res.status})`,
      };
    },

    async readUser(userId) {
      const u = await call(`/api/v1/admin/users/${userId}`);
      return { balance: Number(u?.balance ?? 0), status: u?.status ?? null, email: u?.email ?? null };
    },

    // Day-one recharge (operator manual): Idempotency-Key guarded. The live
    // body is UpdateBalanceRequest {balance, operation} (probed 2026-10-02:
    // both fields required; operation "add" credits the amount).
    async adjustBalance({ userId, amountUsd, operation = "add", idempotencyKey }) {
      const { replayed } = await callRaw(`/api/v1/admin/users/${userId}/balance`, {
        method: "POST",
        headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {},
        body: { balance: Number(amountUsd), operation },
      });
      // A fresh 200 means this call moved the money; a replayed 200 means the
      // earlier attempt did. Both are landed — errors (thrown above) are not.
      return { replayed };
    },

    // Virtual usage mirror (add-serving-plans D6): makes a plan-settled turn
    // visible on the caller's own sub2api panel. Display-only — the ledger of
    // record stays here (wanxing_usage), no balance moves, no quota window
    // opens. Idempotent by external_id (our wu_ row id), so a sweep that
    // re-settles an old row cannot double-count.
    //
    // Response shape is deliberately NOT the {code,message,data} envelope:
    // the endpoint answers {ok, usage_id, duplicate} at the top level (see
    // fd-wanxing/docs/sub2api-usage-mirror.md). call() returns doc.data ?? doc,
    // so both shapes land here as the same object.
    // Key lifecycle (auto-billing-key 5.1b): list a user's keys and delete one.

    async deleteUserApiKey(id) {
      return call(`/api/v1/admin/api-keys/${Number(id)}`, {
        method: "DELETE",
        headers: mintKeyValue ? { "x-api-key": mintKeyValue } : {},
      });
    },

    async mirrorUsage({ externalId, userId, minutes, note, recordedAt }) {
      return call("/api/v1/admin/usage", {
        method: "POST",
        body: {
          external_id: String(externalId),
          user_id: Number(userId),
          minutes: Number(minutes),
          note: note === undefined || note === null ? "" : String(note),
          recorded_at: Number(recordedAt ?? Date.now()),
        },
      });
    },
  };
}
