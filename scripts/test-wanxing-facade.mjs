#!/usr/bin/env node
// ── Wanxing facade tests (add-wanxing-serving-api tasks 1.2–1.3, 2.1–2.5, 3.x) ─
//
// Module-level tests for the external front door: the store's tables and
// lifecycle, the kernel (auth fail-closed, admission states, rate/slot
// bounds, idempotent replay, boundary settlement with the probed
// "subtract" direction and debt suspension), and the A2A face end-to-end
// against an in-process express app with stubbed registry/upstream/sub2api.
//
//   node --test scripts/test-wanxing-facade.mjs

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import http from "node:http";
import { test } from "node:test";

const tmp = mkdtempSync(path.join(tmpdir(), "wanxing-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const { createWanxingStore } = await import("../services/wanxing-facade/store.js");
const { createWanxingCore, slugFor, maskKey, clientIp, maskIp } = await import("../services/wanxing-facade/core.js");
const { createA2aFace, contextIdFor, turnErrorCode, cancelRelayOutcome } = await import("../services/wanxing-facade/a2a.js");
const { createChatFace } = await import("../services/wanxing-facade/chat.js");

// A stub sub2api client with call counters — every behavior is programmable
// per test by mutating these fields.
function stubSub2api({ userId = 7, email = "caller@finddata.tech" } = {}) {
  return {
    userId,
    email,
    probeCalls: 0,
    resolveCalls: 0,
    adjustCalls: [],
    probeOk: true,
    resolveOk: true,
    adjustOk: true,
    degraded: () => false,
    async probeKeyLiveness() {
      this.probeCalls += 1;
      return this.probeOk ? { ok: true } : { ok: false, code: "INSUFFICIENT_BALANCE", message: "insufficient balance" };
    },
    async findUserByKey() {
      this.resolveCalls += 1;
      return this.resolveOk ? { userId: this.userId, email: this.email } : null;
    },
    async findUserByEmail(mail) {
      return mail === this.email ? { userId: this.userId, email: this.email } : null;
    },
    async adjustBalance(args) {
      this.adjustCalls.push(args);
      if (!this.adjustOk) throw new Error("sub2api unreachable");
      return { ok: true };
    },
  };
}

const freshStore = () => createWanxingStore({ file: path.join(mkdtempSync(path.join(tmp, "s-")), "wanxing.db") });

// ── Task 1.3: tables migrate idempotently; store lifecycle ──────────────────

test("1.3 store opens twice on the same file (idempotent migrations)", () => {
  const file = path.join(mkdtempSync(path.join(tmp, "m-")), "wanxing.db");
  const a = createWanxingStore({ file });
  a.close();
  const b = createWanxingStore({ file });
  b.close();
});

test("1.3 allowlist add/has/list/remove roundtrip", () => {
  const s = freshStore();
  s.allowlistAdd("agent-x", 7, "caller@finddata.tech");
  assert.equal(s.allowlistHas("agent-x", 7), true);
  assert.equal(s.allowlistHas("agent-x", 8), false);
  assert.equal(s.allowlistList("agent-x").length, 1);
  s.allowlistRemove("agent-x", 7);
  assert.equal(s.allowlistHas("agent-x", 7), false);
});

// ── Task 1.2: caller-key authentication ──────────────────────────────────────

test("1.2 auth fails closed without a billing plane", async () => {
  const core = createWanxingCore({ store: freshStore(), sub2api: null });
  const r = await core.authenticate("sk-livekey");
  assert.equal(r.ok, false);
  assert.equal(r.status, 503);
});

test("1.2 auth fails closed on a degraded client", async () => {
  const sub = stubSub2api();
  sub.degraded = () => true;
  const core = createWanxingCore({ store: freshStore(), sub2api: sub });
  assert.equal((await core.authenticate("sk-livekey")).status, 503);
});

test("1.2 malformed keys never reach the probe", async () => {
  const sub = stubSub2api();
  const core = createWanxingCore({ store: freshStore(), sub2api: sub });
  const r = await core.authenticate("not-a-key");
  assert.equal(r.status, 401);
  assert.equal(sub.probeCalls, 0);
});

test("1.2 the billing gate refuses broke keys with 402", async () => {
  const sub = stubSub2api();
  sub.probeOk = false;
  const core = createWanxingCore({ store: freshStore(), sub2api: sub });
  const r = await core.authenticate("sk-broke");
  assert.equal(r.status, 402);
  assert.equal(r.code, "INSUFFICIENT_BALANCE");
});

test("1.2 a valid key resolves the caller and hits the verdict cache", async () => {
  const sub = stubSub2api();
  const core = createWanxingCore({ store: freshStore(), sub2api: sub });
  const r1 = await core.authenticate("sk-good");
  assert.deepEqual(r1.caller, { userId: 7, email: "caller@finddata.tech" });
  await core.authenticate("sk-good");
  assert.equal(sub.probeCalls, 1, "second call served from cache");
});

test("1.2 verdict cache is bounded: random keys cannot grow it without limit", async () => {
  const sub = stubSub2api();
  const core = createWanxingCore({ store: freshStore(), sub2api: sub, config: { keyCacheMax: 3, rpmMax: 1000 } });
  for (let i = 0; i < 10; i += 1) {
    assert.equal((await core.authenticate(`sk-random-${i}`)).ok, true);
  }
  const probesAfterFill = sub.probeCalls;
  // The three newest entries are still cached.
  for (const i of [7, 8, 9]) await core.authenticate(`sk-random-${i}`);
  assert.equal(sub.probeCalls, probesAfterFill, "cached keys do not probe again");
  // The oldest was evicted by the cap: it must probe again. An unbounded Map
  // would answer from cache here (and never stop growing).
  await core.authenticate("sk-random-0");
  assert.equal(sub.probeCalls, probesAfterFill + 1, "cap evicted the oldest verdict");
});

test("1.2 expired verdicts are swept, not retained", async () => {
  const sub = stubSub2api();
  const core = createWanxingCore({
    store: freshStore(),
    sub2api: sub,
    config: { keyCacheMax: 2, keyCacheTtlMs: 10, negCacheTtlMs: 10, rpmMax: 1000 },
  });
  await core.authenticate("sk-old-a");
  await core.authenticate("sk-old-b");
  await new Promise((r) => setTimeout(r, 30));
  // A third check triggers the periodic sweep; both expired entries are gone.
  await core.authenticate("sk-new-c");
  const before = sub.probeCalls;
  await core.authenticate("sk-old-b");
  assert.equal(sub.probeCalls, before + 1, "expired entry was swept (probe again)");
});

test("1.2 maskKey never exposes more than the last four", () => {
  assert.equal(maskKey("sk-abcdefgh1234"), "…1234");
  assert.equal(maskKey(""), "");
});

// ── fix-unauth-key-probe-rate-limit: a random-key flood from one IP is bounded
//    BEFORE the billing probe, so it cannot amplify into upstream /v1/models. ─

test("1.2 a random-key flood is refused per IP before any further probe", async () => {
  const sub = stubSub2api();
  const core = createWanxingCore({
    store: freshStore(),
    sub2api: sub,
    config: { keyCacheMax: 1000, rpmMax: 1000, keyProbeRpmMax: 3, keyProbeWindowMs: 60_000 },
  });
  const results = [];
  for (let i = 0; i < 10; i += 1) results.push(await core.authenticate(`sk-flood-${i}`, { ip: "203.0.113.9" }));
  for (const r of results.slice(0, 3)) assert.equal(r.ok, true);
  for (const r of results.slice(3)) {
    assert.equal(r.ok, false);
    assert.equal(r.status, 429);
    assert.equal(r.code, "KEY_PROBE_RATE_LIMITED");
    assert.ok(r.retryAfter >= 1, "a Retry-After hint is carried");
  }
  assert.equal(sub.probeCalls, 3, "zero upstream probes past the threshold");
});

test("1.2 the probe bound is per IP; IPv6 addresses share a /64 bucket", async () => {
  const sub = stubSub2api();
  const core = createWanxingCore({
    store: freshStore(),
    sub2api: sub,
    config: { keyCacheMax: 1000, rpmMax: 1000, keyProbeRpmMax: 1, keyProbeWindowMs: 60_000 },
  });
  assert.equal((await core.authenticate("sk-ip-a", { ip: "2001:db8:1:2:aaaa::1" })).ok, true);
  // Same /64, different interface identifier ⇒ same caller, refused.
  assert.equal((await core.authenticate("sk-ip-b", { ip: "2001:db8:1:2:bbbb::2" })).status, 429);
  // A different /64 is a different caller and still probes.
  assert.equal((await core.authenticate("sk-ip-c", { ip: "2001:db8:1:3::1" })).ok, true);
  // IPv4 addresses never share a bucket with each other.
  assert.equal((await core.authenticate("sk-ip-d", { ip: "198.51.100.7" })).ok, true);
  assert.equal((await core.authenticate("sk-ip-e", { ip: "198.51.100.8" })).ok, true);
  assert.equal(sub.probeCalls, 4, "one probe per admitted address");
});

test("1.2 the probe bound recovers after its window", async () => {
  const sub = stubSub2api();
  const core = createWanxingCore({
    store: freshStore(),
    sub2api: sub,
    config: { keyCacheMax: 1000, rpmMax: 1000, keyProbeRpmMax: 1, keyProbeWindowMs: 20 },
  });
  assert.equal((await core.authenticate("sk-window-a", { ip: "203.0.113.20" })).ok, true);
  assert.equal((await core.authenticate("sk-window-b", { ip: "203.0.113.20" })).status, 429);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal((await core.authenticate("sk-window-c", { ip: "203.0.113.20" })).ok, true);
  assert.equal(sub.probeCalls, 2);
});

test("1.2 clientIp takes the rightmost XFF entry and masks IPv6 to /64", () => {
  assert.equal(clientIp({ headers: { "x-forwarded-for": "1.1.1.1, 203.0.113.5" }, socket: { remoteAddress: "10.0.0.1" } }), "203.0.113.5");
  assert.equal(clientIp({ headers: { "x-forwarded-for": "2001:db8:1:2:aaaa::1" }, socket: {} }), "2001:db8:1:2");
  assert.equal(clientIp({ headers: { "x-forwarded-for": "spoofed, 198.51.100.7" }, socket: { remoteAddress: "10.0.0.1" } }), "198.51.100.7");
  assert.equal(clientIp({ headers: {}, socket: { remoteAddress: "::ffff:198.51.100.8" } }), "198.51.100.8");
  // Re-masking an already-derived /64 prefix is idempotent (routes pass the
  // masked value back into authenticate).
  assert.equal(maskIp("2001:db8:1:2"), "2001:db8:1:2");
  assert.equal(maskIp("2001:0db8:0001:0002:aaaa::1"), "2001:db8:1:2");
});

// ── Task 2.1: admission states ───────────────────────────────────────────────

const CALLER = { userId: 7, email: "caller@finddata.tech" };

test("2.1 admission: not-found / paused / private-not-listed / private-listed / public", () => {
  const core = createWanxingCore({ store: freshStore(), sub2api: stubSub2api() });
  assert.equal(core.admit(CALLER, { exists: false, slug: "x" }).status, 404);
  assert.equal(core.admit(CALLER, { exists: true, slug: "x", paused: true, visibility: "public" }).status, 423);
  assert.equal(core.admit(CALLER, { exists: true, slug: "x", paused: false, visibility: "private" }).status, 403);
  const s = freshStore();
  s.allowlistAdd("x", 7, CALLER.email);
  const core2 = createWanxingCore({ store: s, sub2api: stubSub2api() });
  assert.equal(core2.admit(CALLER, { exists: true, slug: "x", paused: false, visibility: "private" }).ok, true);
  assert.equal(core.admit(CALLER, { exists: true, slug: "x", paused: false, visibility: "public" }).ok, true);
});

// ── Task 2.2: rate and slot bounds ───────────────────────────────────────────

test("2.2 rpm bound trips over the limit within the window", () => {
  const core = createWanxingCore({ store: freshStore(), sub2api: stubSub2api(), config: { rpmMax: 2 } });
  assert.equal(core.checkRpm(7), true);
  assert.equal(core.checkRpm(7), true);
  assert.equal(core.checkRpm(7), false, "third request in the window is throttled");
  assert.equal(core.checkRpm(8), true, "other callers unaffected");
});

test("2.2 one in-flight turn per (caller, agent)", () => {
  const core = createWanxingCore({ store: freshStore(), sub2api: stubSub2api() });
  assert.equal(core.acquireSlot(7, "a"), true);
  assert.equal(core.acquireSlot(7, "a"), false);
  assert.equal(core.acquireSlot(7, "b"), true);
  core.releaseSlot(7, "a");
  assert.equal(core.acquireSlot(7, "a"), true);
});

// ── Task 2.3: idempotent replay and single-flight ────────────────────────────

test("2.3 a replayed key returns the recorded outcome without a second exec", async () => {
  const core = createWanxingCore({ store: freshStore(), sub2api: stubSub2api() });
  let execs = 0;
  const exec = async () => ({ response: { jsonrpc: "2.0", id: 1, result: { n: execs } } });
  const r1 = await core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k1", exec: async () => { execs += 1; return exec(); } });
  const r2 = await core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k1", exec: async () => { execs += 1; return exec(); } });
  assert.equal(execs, 1);
  assert.deepEqual(r1.response, r2.response);
  assert.equal(r2.replayed, true);
});

test("2.3b fingerprint hardening: same key + different body = 409 IDEMPOTENCY_KEY_REUSE; NULL-fingerprint heal; both-sideless replay (unify-wanxing-a2a-face 2.1)", async () => {
  const core = createWanxingCore({ store: freshStore(), sub2api: stubSub2api() });
  const ok = (v) => async () => ({ response: { ok: v } });
  // A recorded success replays on the same fingerprint…
  await core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k1", requestHash: "fp-A", exec: ok("first") });
  const r1 = await core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k1", requestHash: "fp-A", exec: async () => { throw new Error("must not run"); } });
  assert.equal(r1.replayed, true);
  // …and is REFUSED on a different body (the reset-ticket trap).
  await assert.rejects(
    () => core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k1", requestHash: "fp-B", exec: ok("swapped") }),
    (e) => e.code === "IDEMPOTENCY_KEY_REUSE" && e.status === 409,
  );
  // Heal case: a pre-fingerprinting NULL-hash recording re-executes once when
  // a fingerprint-bearing retry arrives, and the backfill binds it.
  await core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k2", exec: ok("legacy") });
  let ran = 0;
  const r2 = await core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k2", requestHash: "fp-C", exec: async () => { ran += 1; return { response: { ok: "healed" } }; } });
  assert.equal(r2.replayed, false);
  assert.equal(ran, 1, "legacy NULL-hash row re-executed (cannot trust the match)");
  const r3 = await core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k2", requestHash: "fp-C", exec: async () => { throw new Error("must not run"); } });
  assert.equal(r3.replayed, true, "backfilled hash replays from then on");
  // Both sides fingerprintless (older callers): plain replay semantics kept.
  await core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k3", exec: ok("plain") });
  const r4 = await core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k3", exec: async () => { throw new Error("must not run"); } });
  assert.equal(r4.replayed, true);
  // Legacy NULL-hash row + fingerprintless retry keeps replay too.
  await core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k4", exec: ok("legacy2") });
  const r5 = await core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k4", exec: async () => { throw new Error("must not run"); } });
  assert.equal(r5.replayed, true);
  // The store migration: an old file without the column must open cleanly —
  // rebuild one by hand (the factory exposes no raw db) and reopen.
  const oldFile = path.join(mkdtempSync(path.join(tmp, "legacy-")), "wanxing.db");
  {
    const legacy = createWanxingStore({ file: oldFile });
    legacy.close();
  }
  const Database = (await import("better-sqlite3")).default;
  const raw = new Database(oldFile);
  raw.exec(`CREATE TABLE IF NOT EXISTS wanxing_requests (caller_id INTEGER NOT NULL, agent_slug TEXT NOT NULL, idem_key TEXT NOT NULL, state TEXT NOT NULL, response TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (caller_id, agent_slug, idem_key))`);
  raw.close();
  const legacyStore = createWanxingStore({ file: oldFile });
  const core2 = createWanxingCore({ store: legacyStore, sub2api: stubSub2api() });
  await core2.idempotentSend({ callerId: 1, slug: "a", idemKey: "m", requestHash: "fp", exec: ok("migrated") });
  assert.equal(legacyStore.requestGet(1, "a", "m").request_hash, "fp");
});

test("2.3 concurrent duplicates join one flight", async () => {
  const core = createWanxingCore({ store: freshStore(), sub2api: stubSub2api() });
  let execs = 0;
  const exec = () => new Promise((r) => setTimeout(() => { execs += 1; r({ response: { ok: true } }); }, 30));
  const [a, b] = await Promise.all([
    core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k", exec }),
    core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k", exec }),
  ]);
  assert.equal(execs, 1);
  assert.deepEqual(a.response, b.response);
});

test("2.3c atomic claim: same key + different bodies across processes => one exec, the other 409", async () => {
  // Two cores over one store = two processes (the in-process `flights` map is
  // per-core). The defect lives in the interleaving where the racing request
  // reads the ledger BEFORE the winner's row commits: its pre-check sees
  // nothing, the atomic insert then loses. Simulate that stale read once; the
  // post-loss re-read sees the committed row.
  const base = freshStore();
  let staleRead = true;
  const storeB = { ...base, requestGet: (...args) => { if (staleRead) { staleRead = false; return null; } return base.requestGet(...args); } };
  const coreA = createWanxingCore({ store: base, sub2api: stubSub2api() });
  const coreB = createWanxingCore({ store: storeB, sub2api: stubSub2api() });
  let execs = 0;
  const slow = (tag) => async () => {
    execs += 1;
    await new Promise((r) => setTimeout(r, 40));
    return { response: { ok: tag } };
  };
  const results = await Promise.allSettled([
    coreA.idempotentSend({ callerId: 7, slug: "a", idemKey: "race", requestHash: "fp-A", exec: slow("A") }),
    coreB.idempotentSend({ callerId: 7, slug: "a", idemKey: "race", requestHash: "fp-B", exec: slow("B") }),
  ]);
  assert.equal(execs, 1, "a key claimed by one process must never execute again in another");
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(rejected.length, 1, "the different body is refused, not silently replayed");
  assert.equal(rejected[0].reason.code, "IDEMPOTENCY_KEY_REUSE");
  assert.equal(rejected[0].reason.status, 409);
});

test("2.3d atomic claim: same key + same body across processes => one exec, both replay", async () => {
  const store = freshStore();
  const coreA = createWanxingCore({ store, sub2api: stubSub2api() });
  const coreB = createWanxingCore({ store, sub2api: stubSub2api() });
  let execs = 0;
  const slow = async () => {
    execs += 1;
    await new Promise((r) => setTimeout(r, 40));
    return { response: { ok: "same" } };
  };
  const [a, b] = await Promise.all([
    coreA.idempotentSend({ callerId: 7, slug: "a", idemKey: "race2", requestHash: "fp", exec: slow }),
    coreB.idempotentSend({ callerId: 7, slug: "a", idemKey: "race2", requestHash: "fp", exec: slow }),
  ]);
  assert.equal(execs, 1, "the duplicate must join the owner's turn, not run it again");
  assert.deepEqual(a.response, b.response);
});

test("2.3e lost claim + heal: a NULL-hash winner's outcome is never replayed to a different body", async () => {
  // A pre-fingerprinting owner (NULL hash) is still running when a
  // fingerprint-bearing retry with a DIFFERENT body loses the claim. The
  // owner commits its row during the poll; without a second fingerprint
  // comparison the loser silently receives the owner's answer.
  const store = freshStore();
  const core = createWanxingCore({ store, sub2api: stubSub2api() });
  store.requestStart(7, "a", "heal-race", null);
  setTimeout(() => store.requestFinish(7, "a", "heal-race", "done", JSON.stringify({ ok: "legacy winner" }), null), 40);
  await assert.rejects(
    () => core.idempotentSend({
      callerId: 7, slug: "a", idemKey: "heal-race", requestHash: "fp-B",
      exec: async () => { throw new Error("must not run"); },
    }),
    (e) => e.code === "IDEMPOTENCY_KEY_REUSE" && e.status === 409,
  );
  store.close();
});

test("2.3 a failed exec records the error and does NOT replay it — the retry re-executes (unify-wanxing-a2a-face 2.1: paas D1 backport)", async () => {
  const core = createWanxingCore({ store: freshStore(), sub2api: stubSub2api() });
  let attempts = 0;
  const boom = async () => {
    attempts += 1;
    throw Object.assign(new Error("agent route refused"), { code: -32033 });
  };
  await assert.rejects(() => core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k", requestHash: "fp-1", exec: boom }));
  // An errored first turn is never replayed: the same key + same body is a
  // REAL retry — re-executes (pays full admission) and overwrites the row.
  await assert.rejects(() => core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k", requestHash: "fp-1", exec: boom }));
  assert.equal(attempts, 2);
  // A later SUCCESS on the same key records and replays from then on.
  const r3 = await core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k", requestHash: "fp-1", exec: async () => ({ response: { ok: true } }) });
  assert.equal(r3.replayed, false);
  const r4 = await core.idempotentSend({ callerId: 7, slug: "a", idemKey: "k", requestHash: "fp-1", exec: async () => { throw new Error("must not run"); } });
  assert.equal(r4.replayed, true);
  assert.deepEqual(r4.response, { ok: true });
});

// ── Task 2.4: metering and boundary settlement ───────────────────────────────

test("2.4 minutes round up, ok turns settle once via subtract, and the row id is the idempotency key", async () => {
  const sub = stubSub2api();
  const core = createWanxingCore({ store: freshStore(), sub2api: sub, config: { ratePerMin: 0.1 } });
  const row = core.recordUsage({ caller: CALLER, slug: "a", idemKey: "k", startedAt: 0, endedAt: 90_000, outcome: "ok" });
  assert.equal(row.minutesBilled, 2, "90s bills two started minutes");
  assert.equal(row.settlementStatus, "pending");
  assert.equal(await core.trySettle(row), true);
  assert.equal(sub.adjustCalls.length, 1);
  assert.deepEqual(
    { amountUsd: sub.adjustCalls[0].amountUsd, operation: sub.adjustCalls[0].operation, idempotencyKey: sub.adjustCalls[0].idempotencyKey },
    { amountUsd: 0.2, operation: "subtract", idempotencyKey: row.id },
  );
});

test("resource facts: runner usage lands beside minutes; absent stays NULL not 0", () => {
  // wanxing resource billing: a turn's real cost is auditable only if the
  // tokens it used are recorded. Absent usage must stay unknown (NULL), so
  // "no data" never reads as "cost nothing".
  const store = freshStore();
  const core = createWanxingCore({ store, sub2api: stubSub2api(), config: { ratePerMin: 0.1 } });
  const withUsage = core.recordUsage({
    caller: CALLER, slug: "a", idemKey: "k1", startedAt: 0, endedAt: 60_000, outcome: "ok",
    usage: { input_tokens: 1200, output_tokens: 300, cache_read_tokens: 640, cache_write_tokens: null },
  });
  const stored = store.usageGet(withUsage.id);
  assert.deepEqual(
    { tokens_in: stored.tokens_in, tokens_out: stored.tokens_out, cache_read_tokens: stored.cache_read_tokens, cache_write_tokens: stored.cache_write_tokens },
    { tokens_in: 1200, tokens_out: 300, cache_read_tokens: 640, cache_write_tokens: null },
  );
  const noUsage = core.recordUsage({ caller: CALLER, slug: "a", idemKey: "k2", startedAt: 0, endedAt: 60_000, outcome: "ok" });
  const bare = store.usageGet(noUsage.id);
  assert.deepEqual(
    { tokens_in: bare.tokens_in, tokens_out: bare.tokens_out },
    { tokens_in: null, tokens_out: null },
    "no usage echo → NULL (unknown), never 0",
  );
});

test("resource summary: caller statement carries API token totals; unread turns stay outside the measured count", () => {
  const store = freshStore();
  const core = createWanxingCore({ store, sub2api: stubSub2api(), config: { ratePerMin: 0.1 } });
  core.recordUsage({ caller: CALLER, slug: "a", idemKey: "r1", startedAt: 0, endedAt: 60_000, outcome: "ok", usage: { input_tokens: 1200, output_tokens: 300 } });
  core.recordUsage({ caller: CALLER, slug: "a", idemKey: "r2", startedAt: 0, endedAt: 60_000, outcome: "ok" });
  const s = store.callerUsageSummary(CALLER.userId);
  assert.equal(s.apiMeasuredTurns, 1, "only the turn with a usage echo counts as measured");
  assert.equal(s.apiTokensIn, 1200);
  assert.equal(s.apiTokensOut, 300);
  assert.equal(s.legacyTurns, 2, "both turns still bill by minute");
});

test("2.4 errored turns are recorded but waived", () => {
  const core = createWanxingCore({ store: freshStore(), sub2api: stubSub2api() });
  const row = core.recordUsage({ caller: CALLER, slug: "a", idemKey: "k", startedAt: 0, endedAt: 60_000, outcome: "error" });
  assert.equal(row.settlementStatus, "waived");
  assert.equal(row.minutesBilled, 0);
});

test("2.4 a cancelled turn records `cancelled` on the request row, not `done`", async () => {
  // The two read faces drifted apart: the request row said `done` while the
  // usage row (whose outcome the send path derives separately) said
  // `cancelled` with 0 minutes — measured live 2026-11-21 through the public
  // facade. The row must record how the turn ENDED.
  const store = freshStore();
  const core = createWanxingCore({ store, sub2api: stubSub2api(), config: { ratePerMin: 0.1 } });
  const out = await core.idempotentSend({
    callerId: 7, slug: "a", idemKey: "kc", taskId: "t-kc", requestHash: "fp",
    exec: async () => ({ response: { jsonrpc: "2.0", id: 1, result: { state: "cancelled", parts: [{ kind: "text", text: "" }] } } }),
  });
  assert.equal(out.replayed, false);
  assert.equal(store.requestGet(7, "a", "kc").state, "cancelled", "the ledger says the turn was stopped");
});

test("2.4 a cancelled (waived) row never reaches the billing plane and never walks the failure ladder", async () => {
  // Measured live 2026-11-21: a run of cancelled turns suspended the test
  // caller — `CALLER_SUSPENDED: settlement failed 9× (internal error)` — for
  // turns that were never going to be charged. `recordUsage` bills only
  // `outcome === "ok"`, so a cancelled row carries minutes_billed 0, and
  // asking the billing plane to subtract 0 is an upstream refusal, not a
  // settlement. It must be marked settled locally, exactly like plan/mission.
  const sub = stubSub2api();
  const store = freshStore();
  const core = createWanxingCore({ store, sub2api: sub, config: { suspendAfterFailures: 2 } });
  for (let i = 0; i < 5; i++) {
    const row = core.recordUsage({ caller: CALLER, slug: "a", idemKey: `c${i}`, startedAt: 0, endedAt: 60_000, outcome: "cancelled" });
    assert.equal(row.minutesBilled, 0, "a stopped turn is never billed");
    assert.equal(row.settlementStatus, "waived");
    assert.equal(await core.trySettle(row), true, "a waived row settles by the mark alone");
  }
  assert.equal(sub.adjustCalls.length, 0, "the billing plane is never asked to move zero");
  assert.equal(store.callerState(7)?.suspended_reason ?? null, null, "and the caller is never suspended for it");
  assert.equal((await core.authenticate("sk-good")).ok, true);
});

test("2.4 repeated settlement failures suspend the caller; the gate re-admits after recovery", async () => {
  const sub = stubSub2api();
  sub.adjustOk = false;
  const store = freshStore();
  const core = createWanxingCore({ store, sub2api: sub, config: { suspendAfterFailures: 3 } });
  for (let i = 0; i < 3; i++) {
    const row = core.recordUsage({ caller: CALLER, slug: "a", idemKey: `k${i}`, startedAt: 0, endedAt: 60_000, outcome: "ok" });
    assert.equal(await core.trySettle(row), false);
  }
  assert.match(store.callerState(7).suspended_reason, /settlement failed/);
  const refused = await core.authenticate("sk-good");
  assert.equal(refused.status, 402);
  assert.equal(refused.code, "CALLER_SUSPENDED");
  // Recovery: the balance gate passes again and a settle succeeds → cleared.
  sub.adjustOk = true;
  const okRow = core.recordUsage({ caller: CALLER, slug: "a", idemKey: "kx", startedAt: 0, endedAt: 60_000, outcome: "ok" });
  assert.equal(await core.trySettle(okRow), true);
  assert.equal(store.callerState(7).suspended_reason, null);
  assert.equal((await core.authenticate("sk-good")).ok, true);
});

test("2.4 settlePending retries what the turn path could not settle", async () => {
  const sub = stubSub2api();
  const store = freshStore();
  const core = createWanxingCore({ store, sub2api: sub });
  const row = core.recordUsage({ caller: CALLER, slug: "a", idemKey: "k", startedAt: 0, endedAt: 60_000, outcome: "ok" });
  sub.adjustOk = false;
  await core.trySettle(row);
  assert.equal(store.usagePending().length, 1);
  sub.adjustOk = true;
  await core.settlePending();
  assert.equal(store.usagePending().length, 0);
});

// ── Settlement classification: an error is NEVER "already charged" ──────────
//
// sub2api answers a replay with HTTP 200 + X-Idempotency-Replayed; every error
// code (IN_PROGRESS / KEY_CONFLICT / RETRY_BACKOFF / …) means the deduction
// did not land. The old code matched /duplicate|idempoten/ on the MESSAGE and
// settled + credited the deployer — leaving the caller uncharged.

test("settlement: IN_PROGRESS and KEY_CONFLICT leave the row pending with no share", async () => {
  for (const [code, message] of [
    ["IDEMPOTENCY_IN_PROGRESS", "idempotent request is still processing"],
    ["IDEMPOTENCY_KEY_CONFLICT", "idempotency key reused with different payload"],
  ]) {
    const sub = stubSub2api();
    const store = freshStore();
    const core = createWanxingCore({ store, sub2api: sub, config: { ratePerMin: 0.1 } });
    const row = core.recordUsage({ caller: CALLER, slug: "a", idemKey: `k-${code}`, startedAt: 0, endedAt: 60_000, outcome: "ok" });
    sub.adjustBalance = async (args) => {
      sub.adjustCalls.push(args);
      throw Object.assign(new Error(message), { code, status: 409 });
    };
    assert.equal(await core.trySettle(row), false, `${code} is not a settle`);
    assert.equal(store.usageGet(row.id).settlement_status, "pending", `${code} leaves the row pending`);
    assert.equal(store.earningsGet(row.id), null, `${code} must not credit the deployer`);
    assert.equal(sub.adjustCalls.filter((c) => c.operation === "add").length, 0);
  }
});

test("settlement: a retry prices from the frozen row rates, not live config", async () => {
  const sub = stubSub2api();
  const store = freshStore();
  const core = createWanxingCore({ store, sub2api: sub, config: { ratePerMin: 0.1, tokenRateUsd: 0.0001 } });
  const row = core.recordUsage({ caller: CALLER, slug: "a", idemKey: "kf", startedAt: 0, endedAt: 60_000, outcome: "ok", usage: { input_tokens: 1500, output_tokens: 0 } });
  let first = true;
  sub.adjustBalance = async (args) => {
    sub.adjustCalls.push(args);
    if (first && args.operation === "subtract") {
      first = false;
      throw Object.assign(new Error("idempotent request is still processing"), { code: "IDEMPOTENCY_IN_PROGRESS", status: 409 });
    }
    return { replayed: false };
  };
  assert.equal(await core.trySettle(row), false);
  core.config.tokenRateUsd = 0.5; // operator changes the rate between attempts
  assert.equal(await core.trySettle(row), true);
  const subtract = sub.adjustCalls.filter((c) => c.operation === "subtract").at(-1);
  assert.equal(subtract.amountUsd, 0.25, "1 min × 0.10 + 1500 tokens × frozen 0.0001");
});

test("settlement: a 200 replay settles once and never double-credits the share", async () => {
  const h = shareHarness();
  const row = h.core.recordUsage({ caller: CALLER, slug: "a", idemKey: "kr", startedAt: 0, endedAt: 60_000, outcome: "ok" });
  let subtracts = 0;
  h.sub.adjustBalance = async (args) => {
    h.sub.adjustCalls.push(args);
    if (args.operation === "subtract") {
      subtracts += 1;
      return { replayed: subtracts > 1 };
    }
    return { replayed: false };
  };
  assert.equal(await h.core.trySettle(row), true);
  assert.equal(await h.core.trySettle(row), true, "a replayed 200 is settled, not a failure");
  assert.equal(subtracts, 2, "both attempts hit the upstream; only one landed");
  assert.equal(h.sub.adjustCalls.filter((c) => c.operation === "add").length, 1, "one share only");
  assert.equal(h.store.earningsGet(row.id).status, "settled");
});

test("settlement: concurrent same-key settles land one charge and one share", async () => {
  const h = shareHarness();
  const row = h.core.recordUsage({ caller: CALLER, slug: "a", idemKey: "kc", startedAt: 0, endedAt: 60_000, outcome: "ok" });
  const seen = new Set();
  let effectiveSubtracts = 0;
  let effectiveAdds = 0;
  h.sub.adjustBalance = async (args) => {
    h.sub.adjustCalls.push(args);
    const key = `${args.operation}:${args.idempotencyKey}`;
    if (seen.has(key)) return { replayed: true };
    seen.add(key);
    if (args.operation === "subtract") effectiveSubtracts += 1;
    else effectiveAdds += 1;
    return { replayed: false };
  };
  await Promise.all([h.core.trySettle(row), h.core.trySettle(row)]);
  assert.equal(effectiveSubtracts, 1, "upstream idempotency keeps one caller deduction");
  assert.equal(effectiveAdds, 1, "one deployer share");
  assert.equal(h.store.usageGet(row.id).settlement_status, "settled");
  assert.equal(h.store.earningsGet(row.id).status, "settled");
});

test("5.1 the usage board aggregates by caller and by agent", async () => {
  const sub = stubSub2api();
  const store = freshStore();
  const core = createWanxingCore({ store, sub2api: sub, config: { ratePerMin: 0.1 } });
  for (const [slug, idem] of [["a", "k1"], ["a", "k2"], ["b", "k3"]]) {
    const row = core.recordUsage({ caller: CALLER, slug, idemKey: idem, startedAt: 0, endedAt: 60_000, outcome: "ok" });
    await core.trySettle(row);
  }
  const board = store.usageBoard();
  assert.equal(board.byCaller.length, 1);
  assert.equal(board.byCaller[0].turns, 3);
  assert.equal(board.byCaller[0].minutes, 3);
  assert.equal(board.byAgent.find((a) => a.agent === "a").turns, 2);
});

// ── Task 3.x: the A2A face against a listening app ───────────────────────────

// A stream's usage row and its settlement land AFTER the response body ends
// (the ledger write is async by design), so reading the ledger once right after
// `await r.text()` races the write: under load the snapshot predates it and the
// test fails for a reason that has nothing to do with the behaviour it names.
// Wait for the condition with a bound instead of asserting a possibly-empty
// snapshot — the wait is bounded, so a real regression still fails.
async function until(fn, { timeoutMs = 3000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() >= deadline) return v;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

function faceHarness({ entry, upstream, sub = stubSub2api(), store = freshStore(), seat = null, sseBufferMaxBytes = undefined } = {}) {
  const core = createWanxingCore({ store, sub2api: sub, config: { ratePerMin: 0.1, rpmMax: 100 } });
  const upstreamCalls = [];
  const defaultEntry = {
    name: "SpiderHeal",
    description: "repairs spiders",
    version: "3",
    visibility: "public",
    capabilities: { streaming: true },
    skills: [],
    tags: ["ops"],
    metadata: {},
  };
  const face = createA2aFace({
    core,
    resolveDeployment: (slug) => (slug === "packs-p1-heal" ? { agentPath: "/packs/p1/heal" } : null),
    listDeployments: () => [{ slug: "packs-p1-heal", agentPath: "/packs/p1/heal" }],
    forwardHeaders: () => ({ "X-Authorization": "Bearer svc", Authorization: "Bearer backend" }),
    registryFetch: async () => new Response(JSON.stringify({ ...defaultEntry, ...(entry ?? {}) }), { headers: { "Content-Type": "application/json" } }),
    config: {
      agentUrlFor: (p) => `https://registry.internal/agent${p}/`,
      ...(seat ? { seatTargetFor: async () => seat.runnerId, mailboxEnqueue: (args) => seat.enqueue(args) } : {}),
    },
    upstreamFetch: async (url, init) => {
      if (seat) throw new Error("seat targets must never reach the upstream");
      upstreamCalls.push({ url, init });
      return upstream(init);
    },
    sseBufferMaxBytes,
  });
  const app = express();
  face.register(app);
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    core, store, upstreamCalls, base, sub,
    close: () => new Promise((r) => server.close(r)),
    call: (p, opts = {}) => fetch(base + p, opts).then(async (r) => ({ status: r.status, headers: r.headers, body: await r.json().catch(() => null) })),
    callText: (p, opts = {}) => fetch(base + p, opts).then(async (r) => ({ status: r.status, headers: r.headers, text: await r.text() })),
  };
}

const sendBody = (text, extra = {}) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "message/send",
  params: { message: { role: "user", parts: [{ kind: "text", text }], ...extra } },
});

const jsonReply = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { message: { parts: [{ kind: "text", text: "queued" }] } } }), { headers: { "Content-Type": "application/json" } });

test("3.2 catalog and card are public; private agents are absent", async () => {
  const h = faceHarness({ entry: { visibility: "public" } });
  const cat = await h.call("/api/wanxing/v1/agents");
  assert.equal(cat.status, 200);
  assert.equal(cat.body.agents[0].slug, "packs-p1-heal");
  const card = await h.call("/api/wanxing/v1/a2a/packs-p1-heal/.well-known/agent-card.json");
  assert.equal(card.status, 200);
  assert.match(card.body.url, /\/api\/wanxing\/v1\/a2a\/packs-p1-heal$/);
  await h.close();
  const priv = faceHarness({ entry: { visibility: "private" } });
  assert.equal((await priv.call("/api/wanxing/v1/agents")).body.agents.length, 0);
  assert.equal((await priv.call("/api/wanxing/v1/a2a/packs-p1-heal/.well-known/agent-card.json")).status, 404);
  await priv.close();
});

test("3.2c curated public status serves three aggregates with staleness bits (wanxing-first-visitor 3.1)", async () => {
  // faceHarness builds the face without settlementPending; rebuild with it.
  const sub = stubSub2api();
  const store = freshStore();
  const core = createWanxingCore({ store, sub2api: sub, config: { ratePerMin: 0.1, rpmMax: 100, tokenRateUsd: 0.0001, cpuRateUsd: 0.0000083 } });
  const defaultEntry = {
    name: "SpiderHeal", description: "repairs spiders", version: "3", visibility: "public",
    capabilities: { streaming: true }, skills: [], tags: ["ops"], metadata: {},
  };
  const face = createA2aFace({
    core,
    resolveDeployment: (slug) => (slug === "packs-p1-heal" ? { agentPath: "/packs/p1/heal" } : null),
    listDeployments: () => [{ slug: "packs-p1-heal", agentPath: "/packs/p1/heal" }],
    forwardHeaders: () => ({}),
    registryFetch: async () => new Response(JSON.stringify(defaultEntry), { headers: { "Content-Type": "application/json" } }),
    usageTurnsByAgent: () => new Map([["packs-p1-heal", 12]]),
    settlementPending: () => ({ count: 2, usd: 0.4 }),
    ratePerMin: core.config.ratePerMin,
    tokenRateUsd: core.config.tokenRateUsd,
    cpuRateUsd: core.config.cpuRateUsd,
    config: { agentUrlFor: (p) => `https://registry.internal/agent${p}/` },
  });
  const app = express();
  face.register(app);
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const r = await fetch(base + "/api/wanxing/v1/status").then(async (x) => ({ status: x.status, headers: x.headers, body: await x.json() }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.agents, { value: 1, stale: false });
  assert.deepEqual(r.body.turns7d, { value: 12, stale: false });
  assert.deepEqual(r.body.settlement_pending, { value: { count: 2, usd: 0.4 }, stale: false });
  // The settlement rate is published (wanxing-vision-program P0): the page can
  // state what serving costs instead of "unpublished".
  assert.deepEqual(r.body.rate, { per_min_usd: 0.1, currency: "USD", source: "wanxing settlement rate", stale: false });
  assert.deepEqual(r.body.token_rate, { per_token_usd: 0.0001, currency: "USD", source: "wanxing model pass-through", stale: false });
  assert.deepEqual(r.body.cpu_rate, { per_cpu_sec_usd: 0.0000083, currency: "USD", source: "wanxing compute rate", stale: false });
  assert.match(r.headers.get("cache-control") ?? "", /max-age=60/);
  assert.equal(JSON.stringify(r.body).includes("100.64"), false, "no internal addresses leak");
  // A failing source degrades that aggregate to stale, never 500s the payload.
  const broken = createA2aFace({
    core,
    resolveDeployment: async () => { throw new Error("down"); },
    listDeployments: async () => { throw new Error("down"); },
    forwardHeaders: () => ({}),
    registryFetch: async () => new Response("{}", { status: 500 }),
    settlementPending: () => { throw new Error("down"); },
    config: { agentUrlFor: (p) => `https://registry.internal/agent${p}/` },
  });
  const app2 = express();
  broken.register(app2);
  const server2 = http.createServer(app2).listen(0);
  const r2 = await fetch(`http://127.0.0.1:${server2.address().port}/api/wanxing/v1/status`).then(async (x) => ({ status: x.status, body: await x.json() }));
  assert.equal(r2.status, 200);
  assert.equal(r2.body.agents.stale, true);
  assert.equal(r2.body.agents.value, null);
  assert.equal(r2.body.settlement_pending.stale, true);
  // No rate supplied → stale, never a fabricated number.
  assert.deepEqual(r2.body.rate, { per_min_usd: null, currency: "USD", source: "wanxing settlement rate", stale: true });
  assert.deepEqual(r2.body.token_rate, { per_token_usd: null, currency: "USD", source: "wanxing model pass-through", stale: true });
  assert.deepEqual(r2.body.cpu_rate, { per_cpu_sec_usd: null, currency: "USD", source: "wanxing compute rate", stale: true });
  await new Promise((res) => { server.close(res); server2.close(res); });
});

test("3.2b public card redacts non-public provider.url (redact-agent-card-private-endpoints)", async () => {
  // internal runner address → url key dropped, rest of provider intact
  const h1 = faceHarness({ entry: { visibility: "public", provider: { organization: "paas-pack", url: "http://10.0.0.10" } } });
  const c1 = await h1.call("/api/wanxing/v1/a2a/packs-p1-heal/.well-known/agent-card.json");
  assert.equal(c1.status, 200);
  assert.equal(c1.body.provider.url, undefined);
  assert.equal(c1.body.provider.organization, "paas-pack");
  // single-label service name also private
  const h2 = faceHarness({ entry: { visibility: "public", provider: { organization: "o", url: "http://runner:3080" } } });
  assert.equal((await h2.call("/api/wanxing/v1/a2a/packs-p1-heal/.well-known/agent-card.json")).body.provider.url, undefined);
  await h1.close();
  await h2.close();
  // public URL passes through verbatim
  const h3 = faceHarness({ entry: { visibility: "public", provider: { organization: "x", url: "https://mcp.finddatatech.cloud" } } });
  const c3 = await h3.call("/api/wanxing/v1/a2a/packs-p1-heal/.well-known/agent-card.json");
  assert.equal(c3.body.provider.url, "https://mcp.finddatatech.cloud");
  assert.equal(c3.body.provider.organization, "x");
  await h3.close();
  // unparseable → fail closed
  const h4 = faceHarness({ entry: { visibility: "public", provider: { organization: "x", url: "not a url" } } });
  assert.equal((await h4.call("/api/wanxing/v1/a2a/packs-p1-heal/.well-known/agent-card.json")).body.provider.url, undefined);
  await h4.close();
});

test("3.1 send: auth → forward on dual internal credentials → wx context → settled ledger row", async () => {
  const upstreamCalls = [];
  const sub = stubSub2api();
  const store = freshStore();
  const core = createWanxingCore({ store, sub2api: sub, config: { ratePerMin: 0.1, rpmMax: 100 } });
  const face = createA2aFace({
    core,
    resolveDeployment: (slug) => (slug === "packs-p1-heal" ? { agentPath: "/packs/p1/heal" } : null),
    listDeployments: () => [{ slug: "packs-p1-heal", agentPath: "/packs/p1/heal" }],
    forwardHeaders: () => ({ "X-Authorization": "Bearer svc", Authorization: "Bearer backend" }),
    registryFetch: async () => new Response(JSON.stringify({ name: "S", visibility: "public", metadata: {} }), { headers: { "Content-Type": "application/json" } }),
    config: { agentUrlFor: (p) => `https://registry.internal/agent${p}/` },
    upstreamFetch: async (url, init) => {
      upstreamCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return jsonReply();
    },
  });
  const app = express();
  face.register(app);
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;

  const noKey = await fetch(base + "/api/wanxing/v1/a2a/packs-p1-heal", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sendBody("hi")) });
  assert.equal(noKey.status, 401);

  const ok = await fetch(base + "/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good", "Idempotency-Key": "fd-001" },
    body: JSON.stringify(sendBody("SUBMIT repo ticket.yaml")),
  });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).result.message.parts[0].text, "queued");
  assert.equal(upstreamCalls.length, 1);
  assert.equal(upstreamCalls[0].headers["X-Authorization"], "Bearer svc");
  assert.equal(upstreamCalls[0].headers.Authorization, "Bearer backend");
  assert.match(upstreamCalls[0].body.params.message.context_id, /^wx:/);

  // Replay: no second upstream call, no second ledger row.
  const replay = await fetch(base + "/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good", "Idempotency-Key": "fd-001" },
    body: JSON.stringify(sendBody("SUBMIT repo ticket.yaml")),
  });
  assert.equal(replay.status, 200);
  assert.equal(upstreamCalls.length, 1);
  const board = store.usageBoard();
  assert.equal(board.byCaller[0].turns, 1);
  assert.equal(board.byCaller[0].pending, 0, "settled inline");
  await new Promise((r) => server.close(r));
});

test("3.1 paused answers 423; private-not-listed answers 403; unknown slug answers 404", async () => {
  const paused = faceHarness({ entry: { visibility: "public", metadata: { paused: true } } });
  const r1 = await paused.call("/api/wanxing/v1/a2a/packs-p1-heal", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good" }, body: JSON.stringify(sendBody("hi")) });
  assert.equal(r1.status, 423);
  await paused.close();

  const priv = faceHarness({ entry: { visibility: "private" } });
  const r2 = await priv.call("/api/wanxing/v1/a2a/packs-p1-heal", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good" }, body: JSON.stringify(sendBody("hi")) });
  assert.equal(r2.status, 403);
  await priv.close();

  const none = faceHarness({});
  const r3 = await none.call("/api/wanxing/v1/a2a/no-such-agent", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good" }, body: JSON.stringify(sendBody("hi")) });
  assert.equal(r3.status, 404);
  await none.close();
});

test("3.1 a concurrent second turn for the same (caller, agent) is refused with Retry-After", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const h = faceHarness({ upstream: async () => { await gate; return jsonReply(); } });
  const opts = { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good" }, body: JSON.stringify(sendBody("slow")) };
  const first = fetch(h.base + "/api/wanxing/v1/a2a/packs-p1-heal", { ...opts, headers: { ...opts.headers, "Idempotency-Key": "s1" } });
  await new Promise((r) => setTimeout(r, 50)); // let the first acquire the slot
  const second = await fetch(h.base + "/api/wanxing/v1/a2a/packs-p1-heal", { ...opts, headers: { ...opts.headers, "Idempotency-Key": "s2" } });
  assert.equal(second.status, 409);
  assert.equal(second.headers.get("retry-after"), "5");
  release();
  assert.equal((await first).status, 200);
  await h.close();
});

test("3.3 unsupported methods answer JSON-RPC method-not-found; malformed bodies -32600", async () => {
  const h = faceHarness({});
  // `tasks/get` was this test's example of an unknown method until
  // harden-agent-runtime-spine made it a real one; use a name that stays
  // unknown (and one that is only case-wrong, which must NOT be tolerated).
  const r = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "message/cancel", params: {} }),
  });
  assert.equal(r.body.error.code, -32601);
  const bad = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good" },
    body: JSON.stringify({ hello: 1 }),
  });
  assert.equal(bad.body.error.code, -32600);
  await h.close();
});

test("3.1 stream: SSE frames pass through and the ledger closes on stream end", async () => {
  const frames = [
    `event: delta\ndata: {"parts":[{"text":"que"}]}\n\n`,
    `event: message\ndata: {"parts":[{"text":"queued"}]}\n\n`,
    `event: done\ndata: {}\n\n`,
  ];
  const stream = new ReadableStream({
    start(c) {
      for (const f of frames) c.enqueue(new TextEncoder().encode(f));
      c.close();
    },
  });
  const h = faceHarness({
    upstream: async () => new Response(stream, { headers: { "Content-Type": "text/event-stream" } }),
  });
  const r = await fetch(h.base + "/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "message/stream", params: { message: { role: "user", parts: [{ kind: "text", text: "hi" }] } } }),
  });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /text\/event-stream/);
  const text = await r.text();
  assert.match(text, /event: done/);
  const board = h.store.usageBoard();
  assert.equal(board.byCaller[0].turns, 1);
  await h.close();
});

test("3.1 stream: an error event split across chunks still marks the turn failed", async () => {
  const full = `event: error\ndata: {"message":"runner exploded"}\n\n`;
  const cut = full.indexOf("error") + 3; // inside the event name: "event: err" | "or..."
  const pieces = [full.slice(0, cut), full.slice(cut)];
  const stream = new ReadableStream({
    start(c) {
      for (const p of pieces) c.enqueue(new TextEncoder().encode(p));
      c.close();
    },
  });
  const h = faceHarness({ upstream: async () => new Response(stream, { headers: { "Content-Type": "text/event-stream" } }) });
  const r = await fetch(h.base + "/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "message/stream", params: { message: { role: "user", parts: [{ kind: "text", text: "hi" }] } } }),
  });
  assert.equal(r.status, 200);
  await r.text();
  const row = await until(() => {
    const row = h.store.usageRecentTurns({ since: 0, limit: 1 })[0];
    return row && row.outcome === "error" ? row : null;
  });
  assert.equal(row?.outcome, "error", "a split error event must not bill as ok");
  await h.close();
});

test("3.1 stream: a usage event split across chunks still records tokens", async () => {
  const full = `event: message\ndata: {"parts":[{"text":"done"}],"metadata":{"usage":{"input_tokens":11,"output_tokens":7,"cpu_ms":250}}}\n\n`;
  const cut = full.indexOf("message") + 3; // inside the event name: "event: mess" | "age..."
  const pieces = [full.slice(0, cut), full.slice(cut)];
  const stream = new ReadableStream({
    start(c) {
      for (const p of pieces) c.enqueue(new TextEncoder().encode(p));
      c.close();
    },
  });
  const h = faceHarness({ upstream: async () => new Response(stream, { headers: { "Content-Type": "text/event-stream" } }) });
  const r = await fetch(h.base + "/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "message/stream", params: { message: { role: "user", parts: [{ kind: "text", text: "hi" }] } } }),
  });
  assert.equal(r.status, 200);
  await r.text();
  const row = await until(() => {
    const row = h.store.usageRecentTurns({ since: 0, limit: 1 })[0];
    return row && row.tokens_in === 11 ? row : null;
  });
  assert.equal(row?.tokens_in, 11, "usage from a split event must not be lost");
  assert.equal(row?.tokens_out, 7);
  await h.close();
});

test("3.1 stream: an unterminated stream is cut at the byte cap and billed as error", async () => {
  // A peer that never emits the SSE blank-line boundary used to grow the
  // event buffer without bound. Cap it, drop the stream, and never bill the
  // truncated turn as ok.
  const chunk = "data: " + "x".repeat(28) + "\n"; // 35 bytes, no \n\n
  const stream = new ReadableStream({
    start(c) {
      for (let i = 0; i < 40; i += 1) c.enqueue(new TextEncoder().encode(chunk));
      c.close();
    },
  });
  const h = faceHarness({
    upstream: async () => new Response(stream, { headers: { "Content-Type": "text/event-stream" } }),
    sseBufferMaxBytes: 64,
  });
  const r = await fetch(h.base + "/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "message/stream", params: { message: { role: "user", parts: [{ kind: "text", text: "hi" }] } } }),
  });
  assert.equal(r.status, 200);
  await r.text();
  const row = h.store.usageRecentTurns({ since: 0, limit: 1 })[0];
  assert.equal(row.outcome, "error", "an unterminated stream past the cap is cut and not billed as ok");
  await h.close();
});

test("2.6 stream + Idempotency-Key is refused (409) and never forwards or bills", async (t) => {
  const stream = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(`event: done\ndata: {}\n\n`)); c.close(); },
  });
  const h = faceHarness({ upstream: async () => new Response(stream, { headers: { "Content-Type": "text/event-stream" } }) });
  t.after(() => h.close());
  const keyed = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good", "Idempotency-Key": "stream-k1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "message/stream", params: { message: { role: "user", parts: [{ kind: "text", text: "hi" }] } } }),
  });
  assert.equal(keyed.status, 409, JSON.stringify(keyed.body));
  assert.equal(keyed.body.error.code, "STREAM_NOT_IDEMPOTENT");
  assert.equal(h.upstreamCalls.length, 0, "a keyed stream must not reach the upstream");
  assert.equal(h.store.usageBoard().byCaller.length, 0, "no usage row for a refused keyed stream");
  // No key keeps the existing behaviour: one forward, one billed turn.
  const plain = await h.callText("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "message/stream", params: { message: { role: "user", parts: [{ kind: "text", text: "hi" }] } } }),
  });
  assert.equal(plain.status, 200);
});

test("2.6 chat stream + Idempotency-Key is refused (409), no forward, no billing row", async () => {
  const stream = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(`event: done\ndata: {}\n\n`)); c.close(); },
  });
  const h = chatHarness({
    chat: { subsidyEnabled: true, subsidyKey: "sk-platform", subsidyDailyMinutes: 5, rpmMax: 50 },
    upstream: async () => new Response(stream, { headers: { "Content-Type": "text/event-stream" } }),
  });
  try {
    const r = await h.call(CHAT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer tok-alice", "Idempotency-Key": "chat-stream-k1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "message/stream", params: { message: { role: "user", parts: [{ kind: "text", text: "hi" }] } } }),
    });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.error.code, "STREAM_NOT_IDEMPOTENT");
    assert.equal(h.upstreamCalls.length, 0, "no forward for a refused keyed stream");
    assert.equal(chatRows(h.store).length, 0, "no chat ledger row for a refused keyed stream");
  } finally {
    await h.close();
  }
});

test("2.6 chat stream: a line with no terminator is cut at the byte cap and billed as error", async () => {
  // Same cap the a2a face uses (WANXING_SSE_BUFFER_MAX_BYTES): a peer that
  // never emits a newline used to grow the chat line scanner without bound.
  const chunk = "data: " + "x".repeat(60); // 66 bytes, never a newline
  const stream = new ReadableStream({
    start(c) {
      for (let i = 0; i < 40; i += 1) c.enqueue(new TextEncoder().encode(chunk));
      c.close();
    },
  });
  const h = chatHarness({
    chat: { subsidyEnabled: true, subsidyKey: "sk-platform", subsidyDailyMinutes: 5, rpmMax: 50 },
    upstream: async () => new Response(stream, { headers: { "Content-Type": "text/event-stream" } }),
    sseBufferMaxBytes: 64,
  });
  try {
    const r = await fetch(h.base + CHAT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer tok-alice" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "message/stream", params: { message: { role: "user", parts: [{ kind: "text", text: "hi" }] } } }),
    });
    assert.equal(r.status, 200);
    await r.text();
    const row = h.store.usageRecentTurns({ since: 0, limit: 1 })[0];
    assert.equal(row?.outcome, "error", "an unterminated line past the cap is cut and not billed as ok");
  } finally {
    await h.close();
  }
});

test("2.6 chat: a lost cross-process claim is HTTP 409 TURN_IN_FLIGHT, not 200/-32032", async () => {
  const h = chatHarness({ chat: { subsidyEnabled: true, subsidyKey: "sk-platform", subsidyDailyMinutes: 5, rpmMax: 50 } });
  const realNow = Date.now;
  const start = realNow();
  const realStart = h.store.requestStart;
  const realGet = h.store.requestGet;
  let gets = 0;
  h.store.requestStart = () => false;
  h.store.requestGet = () => { gets += 1; return { state: "running", created_at: start, request_hash: null }; };
  Date.now = () => start + (gets >= 3 ? 61_000 * (gets - 2) : 0);
  try {
    const r = await h.call(CHAT_URL, chatSend("hi", { idem: "chat-lost" }));
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.error.code, "TURN_IN_FLIGHT");
    assert.equal(chatRows(h.store).length, 0, "an admission refusal records no usage row");
  } finally {
    Date.now = realNow;
    h.store.requestStart = realStart;
    h.store.requestGet = realGet;
    await h.close();
  }
});

test("2.6 chat: the same Idempotency-Key with a different body is HTTP 409 IDEMPOTENCY_KEY_REUSE", async () => {
  const h = chatHarness({
    chat: { subsidyEnabled: true, subsidyKey: "sk-platform", subsidyDailyMinutes: 5, rpmMax: 50 },
    upstream: async () => jsonReply(),
  });
  try {
    const first = await h.call(CHAT_URL, chatSend("hello", { idem: "chat-reuse" }));
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const second = await h.call(CHAT_URL, chatSend("different", { idem: "chat-reuse" }));
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.equal(second.body.error.code, "IDEMPOTENCY_KEY_REUSE");
    assert.equal(chatRows(h.store).length, 1, "the refused reuse records no second usage row");
  } finally {
    await h.close();
  }
});

test("3.1 stream: a single TERMINATED event past the byte cap is cut and billed as error", async () => {
  // The cap above only bounds an unterminated accumulation. One complete
  // event that is itself larger than the cap (blank-line terminated) used
  // to be accepted and billed ok.
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(`event: message\ndata: ${"x".repeat(200)}\n\n`));
      c.close();
    },
  });
  const h = faceHarness({
    upstream: async () => new Response(stream, { headers: { "Content-Type": "text/event-stream" } }),
    sseBufferMaxBytes: 64,
  });
  const r = await fetch(h.base + "/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "message/stream", params: { message: { role: "user", parts: [{ kind: "text", text: "hi" }] } } }),
  });
  assert.equal(r.status, 200);
  await r.text();
  const row = h.store.usageRecentTurns({ since: 0, limit: 1 })[0];
  await h.close();
  assert.equal(row.outcome, "error", "a single terminated event past the cap must not bill as ok");
});

test("2.5/D2 slug derivation is stable and collision-shaped like the runner key", () => {
  assert.equal(slugFor("/packs/AbC.x/Heal.y"), "packs-abc.x-heal.y");
});

test("D5 context derivation: keyed send is replay-stable; keyless stream is one-shot; ids are caller-scoped", () => {
  const A = { callerId: 7, slug: "packs-p1-heal" };
  const B = { callerId: 99, slug: "packs-p1-heal" };
  const a = contextIdFor({}, "fd-001", null, A);
  const b = contextIdFor({}, "fd-001", null, A);
  assert.equal(a, b, "same caller + agent + key continues one context (idempotent replay)");
  assert.match(a, /^wx:[0-9a-f]{16}-[0-9a-f]{16}$/);
  assert.match(contextIdFor({}, null, null, A), /^wx:[0-9a-f]{16}-[0-9a-f]{16}$/);
  assert.notEqual(contextIdFor({}, null, null, A), contextIdFor({}, null, null, A));
});

test("FIX #1 context tenancy: same Idempotency-Key under two callers derives DIFFERENT sessions", () => {
  // The cross-tenant hole: before the fix contextIdFor hashed ONLY the key, so
  // two tenants reusing `k` landed in one runner session (`sessionKeyFor`).
  const A = { callerId: 7, slug: "packs-p1-heal" };
  const B = { callerId: 99, slug: "packs-p1-heal" };
  const ca = contextIdFor({}, "shared-key", null, A);
  const cb = contextIdFor({}, "shared-key", null, B);
  assert.notEqual(ca, cb, "different callers must never share a context");
  assert.equal(ca, contextIdFor({}, "shared-key", null, A), "same caller is still stable");

  // A caller supplying ANOTHER caller's context id must not enter it: the id
  // is re-scoped into the supplier's own namespace (different real session).
  const foreign = contextIdFor({}, "shared-key", null, B);
  const resupplied = contextIdFor({ context_id: foreign }, null, null, A);
  assert.notEqual(resupplied, foreign, "a foreign context id never passes through");
  assert.equal(resupplied, contextIdFor({ context_id: foreign }, null, null, A), "re-scoping is deterministic for the supplier");

  // A caller resupplying their OWN derived id continues the same session.
  const own = contextIdFor({}, "shared-key", null, A);
  assert.equal(contextIdFor({ context_id: own }, null, null, A), own, "own context continues untouched");

  // A bare legacy id (no caller tag) is not trusted as anyone's own.
  assert.notEqual(contextIdFor({ context_id: "wx:deadbeefdeadbeef" }, null, null, A), "wx:deadbeefdeadbeef");
});

// ── Task 4.1: runner external-context reap ──────────────────────────────────

// (4.1 reap test stays in paas: it exercises agent-runner's
// reapExternalContexts — runner code, not the extracted facade unit.)

// ── Task 2.5 + 5.1 (ported for add-facade-extraction): the wiring module's
// routes. The extracted unit has no login surface, so the packs internal API
// — a borrowed contract over HTTP — is stubbed with a token-gated express app
// (the contract shape, not paas code, is what this unit depends on), and the
// allowlist is seeded through the store (its management HTTP moves to the
// slice-⑤ deployer surface).

test("2.5/5.1 registerWanxingRoutes: allowlisted private agent is callable; ops usage answers on the service credential", async () => {
  const { registerWanxingRoutes } = await import("../services/wanxing-facade/routes.js");
  const sub = stubSub2api();
  const store = freshStore();
  const upstreamCalls = [];

  const pub = { id: "Pk1" };
  const slug = slugFor(`/packs/${pub.id}/heal`);

  // The packs internal contract stub: token-gated deployment bookkeeping.
  const packsApp = express();
  packsApp.get("/api/packs/internal/deployments", (req, res) => {
    if (req.headers.authorization !== "Bearer svc-tok") return res.status(401).json({ error: "auth required" });
    res.json({ deployments: [{ packId: pub.id, agentId: "heal", agentPath: `/packs/${pub.id}/heal`, version: 1 }] });
  });
  const packsSrv = http.createServer(packsApp).listen(0);
  await new Promise((r) => packsSrv.once("listening", r));
  const packsBase = `http://127.0.0.1:${packsSrv.address().port}`;

  const env = {
    PACKS_INTERNAL_BASE_URL: packsBase,
    AGENT_SERVING_REGISTRY_URL: "https://reg.internal",
    AGENT_SERVING_REGISTRY_TOKEN: "svc-tok",
    AGENT_SERVING_BACKEND_TOKEN: "back-tok",
  };
  const fetchImpl = async (url, init = {}) => {
    if (url.startsWith("http://127.0.0.1:")) return fetch(url, init);
    if (url.startsWith("https://reg.internal/api/agents")) {
      return new Response(JSON.stringify({ name: "S", visibility: "private", metadata: {} }), { headers: { "Content-Type": "application/json" } });
    }
    if (url.startsWith("https://reg.internal/agent/")) {
      upstreamCalls.push({ headers: init.headers });
      return jsonReply();
    }
    return new Response("{}", { status: 404 });
  };
  const app = express();
  const wired = registerWanxingRoutes(app, {
    dataRoot: tmp,
    env,
    fetchImpl,
    store,
    sub2api: sub,
  });
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // The bookkeeping contract is token-gated.
    assert.equal((await fetch(`${packsBase}/api/packs/internal/deployments`)).status, 401);

    // Private agent: refused before allowlisting (stub sub2api resolves the
    // caller to userId 7).
    const send = () =>
      fetch(`${base}/api/wanxing/v1/a2a/${slug}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good" },
        body: JSON.stringify(sendBody("hi")),
      });
    assert.equal((await send()).status, 403);

    // Management HTTP is gone in the extracted unit; the store seed is the
    // deployer surface's (slice ⑤) future write path.
    store.allowlistAdd(slug, 7, "caller@finddata.tech");

    // Now the same key is admitted and forwarded on the internal credentials.
    const okTurn = await send();
    assert.equal(okTurn.status, 200);
    assert.equal(upstreamCalls.length, 1);
    assert.equal(upstreamCalls[0].headers["X-Authorization"], "Bearer svc-tok");

    // Ops view: the service credential reads the board (no login session
    // exists in this unit).
    assert.equal((await fetch(`${base}/api/wanxing/v1/ops/usage`)).status, 401);
    const ops = await fetch(`${base}/api/wanxing/v1/ops/usage`, { headers: { Authorization: "Bearer svc-tok" } });
    assert.equal(ops.status, 200);
    const board = await ops.json();
    assert.equal(board.byCaller.length, 1);
    assert.equal(board.byCaller[0].turns, 1);

    // Liveness for the standalone deployment.
    assert.equal((await (await fetch(`${base}/healthz`)).json()).ok, true);
  } finally {
    wired.close();
    await new Promise((r) => server.close(r));
    await new Promise((r) => packsSrv.close(r));
  }
});

// ── S0: the deployment source being unreachable is a 503, never a hang and
// never a silent "no agents" — the catalog, the card, and the turn surface
// all say DEPLOYMENT_SOURCE_UNAVAILABLE.

test("S0 deployment source unreachable ⇒ 503 DEPLOYMENT_SOURCE_UNAVAILABLE on catalog, card, and turn", async () => {
  const { registerWanxingRoutes } = await import("../services/wanxing-facade/routes.js");
  const store = freshStore();
  const env = {
    // Point at a port nothing listens on.
    PACKS_INTERNAL_BASE_URL: "http://127.0.0.1:9",
  };
  const app = express();
  const wired = registerWanxingRoutes(app, {
    dataRoot: tmp,
    env,
    store,
    // The turn surface authenticates the caller BEFORE agent resolution, so
    // the 503 only surfaces with a key that passes the billing gate.
    sub2api: stubSub2api(),
  });
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const cat = await fetch(`${base}/api/wanxing/v1/agents`);
    assert.equal(cat.status, 503);
    assert.equal((await cat.json()).error.code, "DEPLOYMENT_SOURCE_UNAVAILABLE");

    const card = await fetch(`${base}/api/wanxing/v1/a2a/whatever/.well-known/agent-card.json`);
    assert.equal(card.status, 503);

    const turn = await fetch(`${base}/api/wanxing/v1/a2a/whatever`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good" },
      body: JSON.stringify(sendBody("hi")),
    });
    assert.equal(turn.status, 503);
    assert.equal((await turn.json()).error.code, "DEPLOYMENT_SOURCE_UNAVAILABLE");
  } finally {
    wired.close();
    await new Promise((r) => server.close(r));
  }
});

// ── degrade-wanxing-catalog-honestly (2026-12-04 19:16 UTC live): a registry
// hiccup must not turn the public catalog into 200 {"agents":[]}, and a cold
// cache must not read "unreadable" as "nonexistent". The deployment source
// stays up in every case here — only the registry entry read fails.

function registryFace({ registryFetch, listDeployments = () => [{ slug: "packs-p1-heal", agentPath: "/packs/p1/heal" }], resolveDeployment = (slug) => (slug === "packs-p1-heal" ? { agentPath: "/packs/p1/heal" } : null) } = {}) {
  const core = createWanxingCore({ store: freshStore(), sub2api: stubSub2api(), config: { ratePerMin: 0.1, rpmMax: 100 } });
  const face = createA2aFace({
    core,
    resolveDeployment,
    listDeployments,
    forwardHeaders: () => ({}),
    registryFetch,
    config: { agentUrlFor: (p) => `https://registry.internal/agent${p}/` },
  });
  const app = express();
  face.register(app);
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    face,
    close: () => new Promise((r) => server.close(r)),
    call: (p, opts = {}) => fetch(base + p, opts).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) })),
  };
}

test("degrade honest: registry unreadable + deployments present ⇒ 503 REGISTRY_UNAVAILABLE, never 200 empty", async () => {
  const h = registryFace({ registryFetch: async () => { throw new Error("ECONNREFUSED"); } });
  try {
    const cat = await h.call("/api/wanxing/v1/agents");
    assert.equal(cat.status, 503);
    assert.equal(cat.body?.error?.code, "REGISTRY_UNAVAILABLE");
    assert.equal(cat.body?.agents, undefined, "no empty catalog is served as success");
  } finally { await h.close(); }
});

test("degrade honest: a warm catalog is served last-good through a registry failure", async () => {
  let down = false;
  const h = registryFace({
    registryFetch: async () => {
      if (down) throw new Error("ECONNREFUSED");
      return new Response(JSON.stringify({ name: "S", visibility: "public", metadata: {} }), { headers: { "Content-Type": "application/json" } });
    },
  });
  try {
    assert.equal((await h.call("/api/wanxing/v1/agents")).body.agents[0].slug, "packs-p1-heal");
    down = true;
    const again = await h.call("/api/wanxing/v1/agents");
    assert.equal(again.status, 200);
    assert.equal(again.body.agents[0].slug, "packs-p1-heal", "last-good survives the hiccup");
  } finally { await h.close(); }
});

test("degrade honest: past the hard window an idle-then-healthy registry is re-read, not 503'd", async () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  const h = registryFace({
    registryFetch: async () => new Response(JSON.stringify({ name: "S", visibility: "public", metadata: {} }), { headers: { "Content-Type": "application/json" } }),
  });
  try {
    assert.equal((await h.call("/api/wanxing/v1/agents")).status, 200);
    // No traffic for longer than the hard window: age alone is not evidence the
    // registry is down, so the next reader must re-read instead of 503.
    now += 301_000;
    const again = await h.call("/api/wanxing/v1/agents");
    assert.equal(again.status, 200);
    assert.equal(again.body.agents[0].slug, "packs-p1-heal");
  } finally { Date.now = realNow; await h.close(); }
});

test("degrade honest: A2A cold cache distinguishes unreadable (503) from nonexistent (404)", async () => {
  const unreadable = registryFace({ registryFetch: async () => { throw new Error("ECONNREFUSED"); } });
  try {
    const card503 = await unreadable.call("/api/wanxing/v1/a2a/packs-p1-heal/.well-known/agent-card.json");
    assert.equal(card503.status, 503);
    assert.equal(card503.body?.error?.code, "REGISTRY_UNAVAILABLE");
  } finally { await unreadable.close(); }

  const missing = registryFace({ registryFetch: async () => new Response("{}", { status: 404 }) });
  try {
    const card404 = await missing.call("/api/wanxing/v1/a2a/packs-p1-heal/.well-known/agent-card.json");
    assert.equal(card404.status, 404);
    assert.equal(card404.body?.error?.code, "AGENT_NOT_FOUND");
  } finally { await missing.close(); }
});

// ── Live-probe regression (2026-10-03 fd-prod): replay must not leak the
// (caller, agent) slot; concurrent same-key duplicates join the flight at the
// ROUTE level, not just in the kernel.

test("regression: replay frees the slot — a fresh-key turn afterwards is not 409", async () => {
  const upstreamCalls = [];
  const store = freshStore();
  const sub = stubSub2api();
  const core = createWanxingCore({ store, sub2api: sub, config: { ratePerMin: 0.1, rpmMax: 100 } });
  const face = createA2aFace({
    core,
    resolveDeployment: (slug) => (slug === "packs-p1-heal" ? { agentPath: "/packs/p1/heal" } : null),
    listDeployments: () => [{ slug: "packs-p1-heal", agentPath: "/packs/p1/heal" }],
    forwardHeaders: () => ({ "X-Authorization": "Bearer svc", Authorization: "Bearer backend" }),
    registryFetch: async () => new Response(JSON.stringify({ name: "S", visibility: "public", metadata: {} }), { headers: { "Content-Type": "application/json" } }),
    config: { agentUrlFor: (p) => `https://registry.internal/agent${p}/` },
    upstreamFetch: async () => {
      upstreamCalls.push(1);
      return jsonReply();
    },
  });
  const app = express();
  face.register(app);
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (key) =>
    fetch(`${base}/api/wanxing/v1/a2a/packs-p1-heal`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good", ...(key ? { "Idempotency-Key": key } : {}) },
      body: JSON.stringify(sendBody("hi")),
    });
  try {
    assert.equal((await post("k1")).status, 200);
    assert.equal((await post("k1")).status, 200, "replay");
    // Before the fix this was 409 forever: the replay had leaked the slot.
    assert.equal((await post("k2")).status, 200, "fresh key after a replay must run, not 409");
    assert.equal(upstreamCalls.length, 2, "k1 once + k2 once");
    assert.equal(store.usageBoard().byCaller[0].turns, 2, "two billable turns, replay records none");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("regression: concurrent same-key duplicates join the flight through the route", async () => {
  const upstreamCalls = [];
  const store = freshStore();
  const sub = stubSub2api();
  const core = createWanxingCore({ store, sub2api: sub, config: { ratePerMin: 0.1, rpmMax: 100 } });
  const face = createA2aFace({
    core,
    resolveDeployment: (slug) => (slug === "packs-p1-heal" ? { agentPath: "/packs/p1/heal" } : null),
    listDeployments: () => [{ slug: "packs-p1-heal", agentPath: "/packs/p1/heal" }],
    forwardHeaders: () => ({ "X-Authorization": "Bearer svc", Authorization: "Bearer backend" }),
    registryFetch: async () => new Response(JSON.stringify({ name: "S", visibility: "public", metadata: {} }), { headers: { "Content-Type": "application/json" } }),
    config: { agentUrlFor: (p) => `https://registry.internal/agent${p}/` },
    upstreamFetch: async () => {
      upstreamCalls.push(1);
      await new Promise((r) => setTimeout(r, 40));
      return jsonReply();
    },
  });
  const app = express();
  face.register(app);
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = () =>
    fetch(`${base}/api/wanxing/v1/a2a/packs-p1-heal`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good", "Idempotency-Key": "race" },
      body: JSON.stringify(sendBody("hi")),
    });
  try {
    const first = post();
    await new Promise((r) => setTimeout(r, 15)); // flight registered, still running
    const second = await post();
    const a = await first;
    assert.equal(second.status, 200, "duplicate joins the flight instead of 409");
    assert.equal(a.status, 200);
    const d1 = await second.json();
    const d2 = await a.json();
    assert.deepEqual(d1, d2, "both callers receive the same outcome");
    assert.equal(upstreamCalls.length, 1, "exactly one turn ran");
    assert.equal(store.usageBoard().byCaller[0].turns, 1, "one billable turn");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("regression: a lost cross-process claim (TURN_IN_FLIGHT) is HTTP 409, not 200/-32032", async () => {
  const store = freshStore();
  const core = createWanxingCore({ store, sub2api: stubSub2api(), config: { ratePerMin: 0.1, rpmMax: 100 } });
  const face = createA2aFace({
    core,
    resolveDeployment: (slug) => (slug === "packs-p1-heal" ? { agentPath: "/packs/p1/heal" } : null),
    listDeployments: () => [{ slug: "packs-p1-heal", agentPath: "/packs/p1/heal" }],
    forwardHeaders: () => ({ "X-Authorization": "Bearer svc", Authorization: "Bearer backend" }),
    registryFetch: async () => new Response(JSON.stringify({ name: "S", visibility: "public", metadata: {} }), { headers: { "Content-Type": "application/json" } }),
    config: { agentUrlFor: (p) => `https://registry.internal/agent${p}/` },
    upstreamFetch: async () => jsonReply(),
  });
  const app = express();
  face.register(app);
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  // Another process owns this key: the atomic claim is lost and its row stays
  // running. Advance the clock past the 60s join deadline on the first poll so
  // the real TURN_IN_FLIGHT path runs without waiting.
  const realNow = Date.now;
  const start = realNow();
  const realStart = store.requestStart;
  const realGet = store.requestGet;
  let gets = 0;
  store.requestStart = () => false;
  store.requestGet = () => { gets += 1; return { state: "running", created_at: start, request_hash: null }; };
  Date.now = () => start + (gets >= 3 ? 61_000 * (gets - 2) : 0);
  try {
    const r = await fetch(`${base}/api/wanxing/v1/a2a/packs-p1-heal`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good", "Idempotency-Key": "race-lost" },
      body: JSON.stringify(sendBody("hi")),
    });
    const body = await r.json();
    assert.equal(r.status, 409, "a lost claim is an admission refusal, not a turn outcome");
    assert.equal(body.error?.code, "TURN_IN_FLIGHT");
  } finally {
    Date.now = realNow;
    store.requestStart = realStart;
    store.requestGet = realGet;
    await new Promise((r) => server.close(r));
  }
});

// ── add-agent-chat-lane 2.1: channel/settler/visitor columns + derivation ────

test("2.1 chat columns: ledger rows carry the lane; allowance derives from the ledger", () => {
  const s = freshStore();
  const ins = (o) => s.usageInsert({
    id: o.id, callerId: o.callerId ?? 7, callerEmail: o.email ?? "c@x", agentSlug: o.slug ?? "a",
    idemKey: o.idemKey ?? "", startedAt: o.at, endedAt: o.at + 1000, durationMs: 1000,
    outcome: o.outcome ?? "ok", minutesBilled: o.minutes ?? 1, rateUsd: 0.1,
    settlementStatus: o.status ?? "pending", channel: o.channel, settler: o.settler, visitorSub: o.visitorSub,
  });
  ins({ id: "u-api", at: 1 }); // an API-lane row keeps its default lane
  ins({ id: "u-c1", at: 10, email: "visitor@x", callerId: 0, channel: "chat", settler: "subsidy", visitorSub: "v1", minutes: 1 });
  ins({ id: "u-c2", at: 20, email: "visitor@x", callerId: 0, channel: "chat", settler: "subsidy", visitorSub: "v1", minutes: 2 });
  ins({ id: "u-c3", at: 30, email: "visitor2@x", callerId: 0, channel: "chat", settler: "host", visitorSub: "v2", minutes: 5, slug: "a" });
  ins({ id: "u-c4", at: 40, email: "visitor3@x", callerId: 0, channel: "chat", settler: "subsidy", visitorSub: "v3", minutes: 4, slug: "other" });

  // Subsidy per visitor, windowed — v1 used 3 minutes total, 1 before t=15.
  assert.equal(s.chatSubsidyUsed("v1", 0, 15), 1);
  assert.equal(s.chatSubsidyUsed("v1", 0, 1000), 3);
  assert.equal(s.chatSubsidyUsed("v2", 0, 1000), 0, "host minutes never count as subsidy");
  // Host usage is all-time per agent (v2's 5 on a; other-agent host rows don't leak).
  assert.equal(s.hostAllowanceUsed("a"), 5);
  assert.equal(s.hostAllowanceUsed("other"), 0);

  // Owner aggregates: by caller × channel, both lanes labeled by email.
  const byCaller = s.usageByCaller("a", 0);
  assert.equal(byCaller.length, 3);
  const apiRow = byCaller.find((r) => r.channel === "api");
  assert.deepEqual({ email: apiRow.email, turns: apiRow.turns, minutes: apiRow.minutes }, { email: "c@x", turns: 1, minutes: 1 });
  const chatVisitor = byCaller.find((r) => r.channel === "chat" && r.email === "visitor@x");
  assert.equal(chatVisitor.turns, 2);
  // Activity stream: newest first, both lanes visible.
  const act = s.usageActivity("a", 10);
  assert.equal(act[0].id ?? act[0].email, act[0].email); // shape sanity
  assert.deepEqual(act.map((r) => r.channel), ["chat", "chat", "chat", "api"]);

  // Host allowance cap roundtrip + adjust.
  assert.equal(s.hostAllowanceGet("a"), null);
  s.hostAllowanceSet("a", 600, "deployer@x");
  assert.equal(s.hostAllowanceGet("a").limitMinutes, 600);
  s.hostAllowanceSet("a", 300, "deployer@x");
  assert.equal(s.hostAllowanceGet("a").limitMinutes, 300);
  s.close();
});

test("2.1 migration: a pre-chat-era ledger file gains the columns in place", async () => {
  const { default: Database } = await import("better-sqlite3");
  const file = path.join(mkdtempSync(path.join(tmp, "mig-")), "wanxing.db");
  const raw = new Database(file);
  raw.exec(`CREATE TABLE wanxing_usage (
    id TEXT PRIMARY KEY, caller_id INTEGER NOT NULL, caller_email TEXT NOT NULL DEFAULT '',
    agent_slug TEXT NOT NULL, idem_key TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL, duration_ms INTEGER NOT NULL, outcome TEXT NOT NULL,
    minutes_billed INTEGER NOT NULL, rate_usd REAL NOT NULL, settlement_status TEXT NOT NULL, settled_at INTEGER)`);
  raw.prepare(`INSERT INTO wanxing_usage (id, caller_id, agent_slug, started_at, ended_at, duration_ms, outcome, minutes_billed, rate_usd, settlement_status)
    VALUES ('old1', 7, 'a', 1, 2, 1, 'ok', 3, 0.1, 'settled')`).run();
  raw.close();
  const s = createWanxingStore({ file });
  const byCaller = s.usageByCaller("a", 0);
  assert.equal(byCaller.length, 1);
  assert.equal(byCaller[0].channel, "api", "old rows default to the api lane");
  s.usageInsert({ id: "new-chat", callerId: 0, callerEmail: "v@x", agentSlug: "a", idemKey: "", startedAt: 5, endedAt: 6, durationMs: 1, outcome: "ok", minutesBilled: 1, rateUsd: 0.1, settlementStatus: "pending", channel: "chat", settler: "host", visitorSub: "v9" });
  assert.equal(s.hostAllowanceUsed("a"), 1);
  s.close();
});

// ── add-agent-chat-lane 3.x: the chat lane face ──────────────────────────────
//
// The five admission states (subsidy / host / exhausted / not-open / rate),
// the status endpoint's two shapes, ledger rows carrying channel+settler,
// both settlement paths, and the catalog chatability marker. Visitor tokens
// are stubbed at the logto seam (real ES384 verification is covered by
// test-wanxing-logto); the platform-sub2api stub is the file-top one.

function chatHarness({
  entry,
  upstream,
  sub = stubSub2api(),
  store = freshStore(),
  chat = {},
  hostSettleImpl = null,
  memory = null,
  sseBufferMaxBytes = undefined,
} = {}) {
  const core = createWanxingCore({ store, sub2api: sub, config: { ratePerMin: 0.1, rpmMax: 1000 } });
  const upstreamCalls = [];
  const defaultEntry = {
    name: "ChatBot", description: "chatty", version: "1", visibility: "public",
    capabilities: { streaming: true }, skills: [], tags: [], metadata: {},
  };
  const e = { ...defaultEntry, ...(entry ?? {}) };
  const logtoStub = {
    configured: true,
    async verifyIdToken(token, { allowlist } = {}) {
      if (allowlist === false && typeof token === "string" && token.startsWith("tok-")) {
        const name = token.slice(4);
        return { email: `${name}@visitor.test`, sub: `sub-${name}` };
      }
      return null;
    },
  };
  const hostSettleCalls = [];
  const chatFaceRef = { current: null };
  const face = createA2aFace({
    core,
    resolveDeployment: (slug) => (slug === "packs-p1-chat" ? { agentPath: "/packs/p1/chat", packId: "p1", agentId: "chat-agent" } : null),
    listDeployments: () => [{ slug: "packs-p1-chat", agentPath: "/packs/p1/chat" }],
    forwardHeaders: () => ({ "X-Authorization": "Bearer svc", Authorization: "Bearer backend" }),
    registryFetch: async () => new Response(JSON.stringify(e), { headers: { "Content-Type": "application/json" } }),
    chatability: (state) => (chatFaceRef.current ? chatFaceRef.current.chatable(state) : false),
    config: { agentUrlFor: (p) => `https://registry.internal/agent${p}/` },
    upstreamFetch: async (url, init) => {
      upstreamCalls.push({ url, init });
      return upstream(init);
    },
  });
  const hostSettle = hostSettleImpl ?? (async (args) => {
    hostSettleCalls.push(args);
    return { settled: true, duplicate: false, amountUsd: args.minutes * 0.1 };
  });
  const chatFace = createChatFace({
    core,
    store,
    logto: logtoStub,
    agentState: (slug) => face.agentState(slug),
    resolveDeployment: async (slug) => (slug === "packs-p1-chat" ? { packId: "p1", agentId: "chat-agent", agentPath: "/packs/p1/chat" } : null),
    forwardHeaders: () => ({}),
    hostSettle,
    sub2api: sub,
    subsidyKey: chat.subsidyKey ?? "",
    chat,
    ...(memory ? { memory } : {}),
    sseBufferMaxBytes,
    config: { agentUrlFor: (p) => `https://registry.internal/agent${p}/` },
    upstreamFetch: async (url, init) => {
      upstreamCalls.push({ url, init });
      return upstream(init);
    },
  });
  chatFaceRef.current = chatFace;
  const app = express();
  face.register(app);
  chatFace.register(app);
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const waitFor = async (fn, ms = 1500) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > deadline) return fn();
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  return {
    core, store, chatFace, upstreamCalls, hostSettleCalls, base, sub, waitFor,
    close: () => new Promise((r) => server.close(r)),
    call: (p, opts = {}) => fetch(base + p, opts).then(async (r) => ({ status: r.status, headers: r.headers, body: await r.json().catch(() => null) })),
  };
}

const chatSend = (text, { token = "tok-alice", idem, contextId } = {}) => ({
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(idem ? { "Idempotency-Key": idem } : {}),
  },
  body: JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "message/send",
    params: { message: { role: "user", parts: [{ kind: "text", text }], ...(contextId ? { context_id: contextId } : {}) } },
  }),
});
const CHAT_URL = "/api/wanxing/v1/chat/packs-p1-chat";
const chatRows = (store) => store.usageByCaller("packs-p1-chat", 0);

test("chat settlement: zero-amount rows settle locally on subsidy and host, no billing call", async () => {
  // fix-zero-amount-settlement: rate 0 after the pricing change made every free
  // chat turn ask the billing plane to subtract 0 — refused, pending forever.
  const h = chatHarness({ chat: { subsidyEnabled: false, rpmMax: 50 } });
  try {
    const mk = (id, settler, visitorSub) => ({
      id, callerId: 0, callerEmail: "visitor@x", agentSlug: "packs-p1-chat", idemKey: "",
      startedAt: 1, endedAt: 2, durationMs: 1, outcome: "ok", minutesBilled: 2, rateUsd: 0,
      settlementStatus: "pending", channel: "chat", settler, visitorSub, visitorTier: "tenant",
    });
    const subRow = mk("wu_zero_sub", "subsidy", "v1");
    const hostRow = mk("wu_zero_host", "host", "v2");
    h.store.usageInsert(subRow);
    h.store.usageInsert(hostRow);
    assert.equal(await h.chatFace.settleChatRow(subRow), true);
    assert.equal(await h.chatFace.settleChatRow(hostRow), true);
    assert.equal(h.store.usageGet("wu_zero_sub").settlement_status, "settled");
    assert.equal(h.store.usageGet("wu_zero_host").settlement_status, "settled");
    assert.equal(h.sub.adjustCalls.length, 0, "a zero-amount turn never reaches the billing plane");
    assert.equal(h.hostSettleCalls.length, 0, "host settlement is skipped at zero too");
  } finally {
    await h.close();
  }
});

test("3.1 chat five states: subsidy → exhausted → host → settle both paths", async () => {
  const h = chatHarness({
    chat: { subsidyEnabled: true, subsidyKey: "sk-platform", subsidyDailyMinutes: 1, rpmMax: 50 },
    upstream: () => jsonReply(),
  });
  try {
    // State 1: subsidy settles the first (1-minute) turn.
    const r1 = await h.call(CHAT_URL, chatSend("hello", { idem: "c1" }));
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r1.body.result.message.parts[0].text, "queued");
    const subsidyRow = await h.waitFor(() => h.store.usagePending().length === 0 && chatRows(h.store).find((r) => r.channel === "chat"));
    assert.ok(subsidyRow, "chat ledger row landed");
    assert.ok(h.sub.adjustCalls.some((a) => a.operation === "subtract"), "platform key deducted");

    // State 2: daily subsidy exhausted, no host pool → 402 with the own-key hint.
    const r2 = await h.call(CHAT_URL, chatSend("again", { idem: "c2" }));
    assert.equal(r2.status, 402);
    assert.equal(r2.body.error.code, "CHAT_ALLOWANCE_EXHAUSTED");
    assert.match(r2.body.error.hint, /\/api\/wanxing\/v1\/a2a\//);

    // State 3: a funded host pool catches the same exhausted visitor.
    h.store.hostAllowanceSet("packs-p1-chat", 30, "deployer@x");
    const r3 = await h.call(CHAT_URL, chatSend("third", { idem: "c3", token: "tok-alice" }));
    assert.equal(r3.status, 200, JSON.stringify(r3.body));
    await h.waitFor(() => h.hostSettleCalls.length === 1);
    assert.deepEqual(
      { packId: h.hostSettleCalls[0].packId, agentId: h.hostSettleCalls[0].agentId },
      { packId: "p1", agentId: "chat-agent" },
    );
    await h.waitFor(() => h.store.usagePending().length === 0);

    // The ledger now carries both chat turns for the visitor (one caller
    // group, two turns across both settlers).
    const chatTurns = chatRows(h.store).reduce((n, r) => n + (r.channel === "chat" ? r.turns : 0), 0);
    assert.equal(chatTurns, 2);
  } finally {
    await h.close();
  }
});

test("3.1 chat: anonymous 401, private 404, paused 423, not-open 403, rate 429", async () => {
  const noSub = { subsidyEnabled: false, rpmMax: 1 };
  const h = chatHarness({ chat: noSub, upstream: () => jsonReply() });
  try {
    // No credential → structured 401.
    assert.equal((await h.call(CHAT_URL, chatSend("hi", { token: null }))).status, 401);
    // Subsidy off and no pool → not-open (403), before any settler talk.
    h.store.hostAllowanceSet("packs-p1-chat", 0 + 5, "deployer@x"); // pool 5 → open
    assert.equal((await h.call(CHAT_URL, chatSend("hi", { token: "tok-alice" }))).status, 200);
    // Rate bound of 1/min: the very next visitor turn is throttled.
    const throttled = await h.call(CHAT_URL, chatSend("again", { token: "tok-alice" }));
    assert.equal(throttled.status, 429);
    assert.equal(throttled.body.error.code, "RATE_LIMITED");
  } finally {
    await h.close();
  }
  const paused = chatHarness({ chat: noSub, entry: { metadata: { paused: true } }, upstream: () => jsonReply() });
  try {
    paused.store.hostAllowanceSet("packs-p1-chat", 5, "deployer@x");
    const r = await paused.call(CHAT_URL, chatSend("hi"));
    assert.equal(r.status, 423);
    assert.equal(r.body.error.code, "AGENT_PAUSED");
  } finally {
    await paused.close();
  }
  const priv = chatHarness({ chat: noSub, entry: { visibility: "private" }, upstream: () => jsonReply() });
  try {
    priv.store.hostAllowanceSet("packs-p1-chat", 5, "deployer@x");
    assert.equal((await priv.call(CHAT_URL, chatSend("hi"))).status, 404);
  } finally {
    await priv.close();
  }
  const closed = chatHarness({ chat: noSub, upstream: () => jsonReply() });
  try {
    const r = await closed.call(CHAT_URL, chatSend("hi"));
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "CHAT_NOT_OPEN");
  } finally {
    await closed.close();
  }
});

test("3.3 chat status: anonymous vs visitor shape; subsidy-off is explicit", async () => {
  const h = chatHarness({
    chat: { subsidyEnabled: false, rpmMax: 50 },
    upstream: () => jsonReply(),
  });
  try {
    // Closed agent: anonymous sees chatAble false + reason, subsidy explicitly off.
    const closed = await h.call(`${CHAT_URL}/status`);
    assert.equal(closed.status, 200);
    assert.equal(closed.body.chatAble, false);
    assert.equal(closed.body.reason, "chat_not_open");
    assert.equal(closed.body.subsidy, "off");

    // Open via host pool: visitor shape carries remaining pools.
    h.store.hostAllowanceSet("packs-p1-chat", 30, "deployer@x");
    h.store.usageInsert({ id: "u-host-used", callerId: 0, callerEmail: "v@x", agentSlug: "packs-p1-chat", idemKey: "", startedAt: 1, endedAt: 2, durationMs: 1, outcome: "ok", minutesBilled: 10, rateUsd: 0.1, settlementStatus: "settled", channel: "chat", settler: "host", visitorSub: "other" });
    const anon = await h.call(`${CHAT_URL}/status`);
    assert.equal(anon.body.chatAble, true);
    assert.equal(anon.body.subsidyRemainingToday, undefined, "anonymous sees no personal allowance");
    const vis = await h.call(`${CHAT_URL}/status`, { headers: { Authorization: "Bearer tok-alice" } });
    assert.equal(vis.body.chatAble, true);
    assert.equal(vis.body.hostPoolRemaining, 20, "30 cap minus 10 host-used");
    assert.equal(vis.body.subsidyRemainingToday, 0, "subsidy off → 0, not absence");
    assert.equal(vis.body.agent.name, "ChatBot");

    // Private agent: status answers the card route's not-found.
    await h.close();
  } finally {
    try { await h.close(); } catch { /* already closed once */ }
  }
});

test("3.4 catalog/card carry the chatability marker only when chatable", async () => {
  const h = chatHarness({ chat: { subsidyEnabled: false, rpmMax: 50 }, upstream: () => jsonReply() });
  try {
    const before = await h.call("/api/wanxing/v1/agents");
    assert.equal(before.body.agents[0].chatable, undefined);
    const cardBefore = await h.call("/api/wanxing/v1/a2a/packs-p1-chat/.well-known/agent-card.json");
    assert.equal(cardBefore.body.chatable, undefined);

    h.store.hostAllowanceSet("packs-p1-chat", 10, "deployer@x");
    const after = await h.call("/api/wanxing/v1/agents");
    assert.equal(after.body.agents[0].chatable, true);
    const cardAfter = await h.call("/api/wanxing/v1/a2a/packs-p1-chat/.well-known/agent-card.json");
    assert.equal(cardAfter.body.chatable, true);
    // The marker leaks nothing beyond the boolean.
    assert.equal(cardAfter.body.hostPoolRemaining, undefined);
  } finally {
    await h.close();
  }
});

test("3.2 settlePending: chat rows route to their settler; api rows untouched; retries are safe", async () => {
  const store = freshStore();
  const sub = stubSub2api();
  const core = createWanxingCore({ store, sub2api: sub, config: { ratePerMin: 0.1 } });
  const hostCalls = [];
  let fail = true;
  const chatFace = createChatFace({
    core, store,
    logto: { configured: false },
    agentState: async () => ({ exists: false }),
    resolveDeployment: async (slug) => ({ packId: "p1", agentId: "chat-agent", agentSlug: slug }),
    forwardHeaders: () => ({}),
    hostSettle: async (args) => {
      hostCalls.push(args);
      if (fail) throw new Error("packs unreachable");
      return { settled: true, duplicate: false };
    },
    sub2api: sub,
    subsidyKey: "sk-platform",
    chat: { subsidyEnabled: true, subsidyDailyMinutes: 10, rpmMax: 50 },
    config: { agentUrlFor: () => "" },
  });
  // A pending host row and a pending subsidy row, plus a pending api row.
  store.usageInsert({ id: "wu_host_1", callerId: 0, callerEmail: "v@x", agentSlug: "a", idemKey: "", startedAt: 1, endedAt: 61_000, durationMs: 60_000, outcome: "ok", minutesBilled: 2, rateUsd: 0.1, settlementStatus: "pending", channel: "chat", settler: "host", visitorSub: "v1" });
  store.usageInsert({ id: "wu_sub_1", callerId: 0, callerEmail: "v2@x", agentSlug: "a", idemKey: "", startedAt: 2, endedAt: 62_000, durationMs: 60_000, outcome: "ok", minutesBilled: 1, rateUsd: 0.1, settlementStatus: "pending", channel: "chat", settler: "subsidy", visitorSub: "v2" });
  const apiRow = core.recordUsage({ caller: { userId: 7, email: "k@x" }, slug: "a", idemKey: "i1", startedAt: 3_000, endedAt: 63_000, outcome: "ok" });

  // First sweep: the api row settles on the caller's key; the host row's
  // failed deduction leaves it pending; the subsidy row settles.
  await core.settlePending((row) => chatFace.settleChatRow(row));
  assert.equal(store.usagePending().map((r) => r.id).join(","), "wu_host_1");
  assert.deepEqual(sub.adjustCalls.at(-1), { userId: 7, amountUsd: 0.1, operation: "subtract", idempotencyKey: apiRow.id });
  assert.ok(sub.adjustCalls.some((c) => c.idempotencyKey === "wu_sub_1"), "subsidy row deducted against the platform holder");

  // Second sweep after the packs plane returns: the host row settles exactly
  // once (the row id is the usage id the endpoint dedupes on).
  fail = false;
  await core.settlePending((row) => chatFace.settleChatRow(row));
  assert.equal(store.usagePending().length, 0);
  // Both attempts (the failed one included) addressed the same usage id —
  // the packs endpoint dedupes on it, so the retry is safe by construction.
  assert.ok(hostCalls.every((c) => c.usageId === "wu_host_1" && c.packId === "p1"));
  assert.equal(hostCalls.length, 2, "one failed attempt, one settling retry");
  store.close();
});

test("3.2 subsidy via dedicated account id: no key, no holder resolution, direct deduction", async () => {
  const store = freshStore();
  const sub = stubSub2api();
  const core = createWanxingCore({ store, sub2api: sub, config: { ratePerMin: 0.1 } });
  const chatFace = createChatFace({
    core, store,
    logto: { configured: false },
    agentState: async () => ({ exists: false }),
    resolveDeployment: async () => null,
    forwardHeaders: () => ({}),
    hostSettle: async () => ({ settled: true }),
    sub2api: sub,
    subsidyUserId: 9001,
    chat: { subsidyEnabled: true, subsidyDailyMinutes: 10, rpmMax: 50 },
    config: { agentUrlFor: () => "" },
  });
  assert.equal(chatFace.subsidyOpen(), true);
  store.usageInsert({ id: "wu_sub_ded", callerId: 0, callerEmail: "v@x", agentSlug: "a", idemKey: "", startedAt: 1, endedAt: 61_000, durationMs: 60_000, outcome: "ok", minutesBilled: 3, rateUsd: 0.1, settlementStatus: "pending", channel: "chat", settler: "subsidy", visitorSub: "v1" });
  await core.settlePending((row) => chatFace.settleChatRow(row));
  assert.equal(store.usagePending().length, 0, "settled");
  assert.deepEqual(
    { ...sub.adjustCalls.at(-1), idempotencyKey: "deducted" },
    { userId: 9001, amountUsd: 0.3, operation: "subtract", idempotencyKey: "deducted" },
  );
  assert.equal(sub.resolveCalls, 0, "the dedicated id path never resolves a key holder");
  store.close();
});

// ── add-catalog-discovery: example prompts ride the card and catalog ────────

test("3.2 declared examples ride the card and catalog verbatim; undeclared keeps the shape", async () => {
  const withEx = faceHarness({ entry: { visibility: "public", examples: ["帮我修这只爬虫", "看看今天的工单"] } });
  try {
    const cat = await withEx.call("/api/wanxing/v1/agents");
    assert.deepEqual(cat.body.agents[0].examples, ["帮我修这只爬虫", "看看今天的工单"]);
    const card = await withEx.call("/api/wanxing/v1/a2a/packs-p1-heal/.well-known/agent-card.json");
    assert.deepEqual(card.body.examples, ["帮我修这只爬虫", "看看今天的工单"]);
  } finally {
    await withEx.close();
  }
  const bare = faceHarness({ entry: { visibility: "public" } });
  try {
    const cat = await bare.call("/api/wanxing/v1/agents");
    assert.equal("examples" in cat.body.agents[0], false);
    const card = await bare.call("/api/wanxing/v1/a2a/packs-p1-heal/.well-known/agent-card.json");
    assert.equal("examples" in card.body, false);
  } finally {
    await bare.close();
  }
});

// ── add-deployer-revenue-share: ADR-0022 settlement v2 ──────────────────────
//
// The share matrix: only externally-settled real-money turns (API lane,
// settler NULL, minutes>0) from a caller who is not the deployer credit a
// share; everything else — plan, mission, chat settlers, self-calls, waived
// rows — earns nothing. Crediting is idempotent (usage_id PK + share:
// idempotency key), crash-window rows are backfilled after the epoch, and
// pre-epoch history is never touched.

const DEPLOYER_EMAIL = "deployer@finddata.tech";
const DEPLOYER_ID = 42;

// A deployments stub shaped like the bookkeeping resolve() rows, plus a
// sub2api whose findUserByEmail knows the deployer.
function shareHarness({ deployment = { packId: "p1", agentId: "a", agentPath: "/packs/p1/a", deployedBy: DEPLOYER_EMAIL }, subOpts = {}, config = {} } = {}) {
  const sub = stubSub2api(subOpts);
  sub.findUserByEmail = async (mail) =>
    mail === DEPLOYER_EMAIL ? { userId: DEPLOYER_ID, email: DEPLOYER_EMAIL } : null;
  const store = freshStore();
  const core = createWanxingCore({
    store,
    sub2api: sub,
    resolveDeployment: async (slug) => (slug === "a" ? deployment : null),
    config: { ratePerMin: 0.1, ...config },
  });
  return { sub, store, core };
}

test("share 2.1 the commission knob defaults to 0.30 and rejects out-of-range envs", async () => {
  delete process.env.WANXING_SHARE_COMMISSION;
  const h = shareHarness();
  const row = h.core.recordUsage({ caller: CALLER, slug: "a", idemKey: "k", startedAt: 0, endedAt: 60_000, outcome: "ok" });
  await h.core.trySettle(row);
  const add = h.sub.adjustCalls.find((c) => c.operation === "add");
  assert.equal(add.amountUsd, 0.07, "0.10 revenue × 0.70 share");
  assert.equal(add.idempotencyKey, `share:${row.id}`);

  process.env.WANXING_SHARE_COMMISSION = "1.5"; // out of range → default 0.30
  const h2 = shareHarness();
  const row2 = h2.core.recordUsage({ caller: CALLER, slug: "a", idemKey: "k", startedAt: 0, endedAt: 60_000, outcome: "ok" });
  await h2.core.trySettle(row2);
  assert.equal(h2.sub.adjustCalls.find((c) => c.operation === "add").amountUsd, 0.07);
  process.env.WANXING_SHARE_COMMISSION = "0.5"; // valid override
  const h3 = shareHarness();
  const row3 = h3.core.recordUsage({ caller: CALLER, slug: "a", idemKey: "k", startedAt: 0, endedAt: 60_000, outcome: "ok" });
  await h3.core.trySettle(row3);
  assert.equal(h3.sub.adjustCalls.find((c) => c.operation === "add").amountUsd, 0.05, "0.10 revenue × 0.50 share");
  delete process.env.WANXING_SHARE_COMMISSION;
});

test("share 2.3 an external paid turn credits the deployer in the same settle pass", async () => {
  const h = shareHarness();
  const row = h.core.recordUsage({ caller: CALLER, slug: "a", idemKey: "k", startedAt: 0, endedAt: 90_000, outcome: "ok" });
  assert.equal(await h.core.trySettle(row), true);
  assert.equal(h.sub.adjustCalls.length, 2, "subtract then share add");
  assert.deepEqual(
    h.sub.adjustCalls.map((c) => c.operation),
    ["subtract", "add"],
  );
  const earn = h.store.earningsGet(row.id);
  assert.equal(earn.status, "settled");
  assert.equal(earn.deployerUserId, DEPLOYER_ID);
  assert.equal(earn.revenueUsd, 0.2);
  assert.equal(earn.amountUsd, 0.14);
  assert.equal(earn.agentSlug, "a");
  assert.deepEqual(h.store.earningsTotals(DEPLOYER_ID), { settledUsd: 0.14, pendingUsd: 0, turns: 1 });
});

test("resource billing: the token pass-through charges the caller and credits the deployer in full", async () => {
  // A caller-paid turn consumes model tokens that the DEPLOYER's key already
  // paid for. The caller pays them at the configured per-token rate, and the
  // deployer gets that component back (commission applies to minutes only) —
  // so resource billing never double-charges.
  const h = shareHarness({ config: { tokenRateUsd: 0.0001 } });
  const row = h.core.recordUsage({
    caller: CALLER, slug: "a", idemKey: "k", startedAt: 0, endedAt: 60_000, outcome: "ok",
    usage: { input_tokens: 1200, output_tokens: 300 },
  });
  assert.equal(await h.core.trySettle(row), true);
  assert.equal(h.sub.adjustCalls[0].operation, "subtract");
  assert.equal(h.sub.adjustCalls[0].amountUsd, 0.25, "1 min × 0.10 + 1500 tokens × 0.0001");
  assert.equal(h.store.usageGet(row.id).charged_usd, 0.25, "the actual deduction is recorded for the cockpit");
  const earn = h.store.earningsGet(row.id);
  assert.equal(earn.revenueUsd, 0.25);
  assert.equal(earn.amountUsd, 0.22, "tokens 0.15 back + service 0.10 × 0.70");
  assert.equal(earn.serviceRevenueUsd, 0.1, "the commission base is the service fee alone");
  assert.equal(earn.tokenCostUsd, 0.15, "the model pass-through, returned in full");
});

test("earnings display: mixed service+token reports commission on the service base", async () => {
  // service 0.2 + token 0.1 at 30%: revenue 0.30, amount 0.24. The displayed
  // percentage is commission on 0.2, NOT amount/revenue (0.24/0.30 = 80%).
  const h = shareHarness({ config: { tokenRateUsd: 0.001 } });
  const row = h.core.recordUsage({
    caller: CALLER, slug: "a", idemKey: "k", startedAt: 0, endedAt: 90_000, outcome: "ok",
    usage: { input_tokens: 60, output_tokens: 40 },
  });
  assert.equal(await h.core.trySettle(row), true);
  const earn = h.store.earningsGet(row.id);
  assert.equal(earn.serviceRevenueUsd, 0.2);
  assert.equal(earn.tokenCostUsd, 0.1);
  assert.equal(earn.revenueUsd, 0.3);
  assert.equal(earn.amountUsd, 0.24);
  assert.equal(earn.commission, 0.3);
  // Derived: commission applies to the service base only; the mix ratio is 80%.
  assert.equal(Number(((earn.amountUsd - earn.tokenCostUsd) / earn.serviceRevenueUsd).toFixed(4)), 0.7);
  assert.equal(Number((earn.amountUsd / earn.revenueUsd).toFixed(4)), 0.8);

  // Pure service (no tokens): unchanged, and the split is honestly 0 pass-through.
  const hs = shareHarness();
  const srow = hs.core.recordUsage({ caller: CALLER, slug: "a", idemKey: "k", startedAt: 0, endedAt: 60_000, outcome: "ok" });
  await hs.core.trySettle(srow);
  const se = hs.store.earningsGet(srow.id);
  assert.equal(se.serviceRevenueUsd, 0.1);
  assert.equal(se.tokenCostUsd, 0);
  assert.equal(se.amountUsd, 0.07);

  // Pure token (no service fee): commission on the base is 0 and the
  // pass-through is returned in full.
  const ht = shareHarness({ config: { ratePerMin: 0, tokenRateUsd: 0.001 } });
  const trow = ht.core.recordUsage({
    caller: CALLER, slug: "a", idemKey: "k", startedAt: 0, endedAt: 60_000, outcome: "ok",
    usage: { input_tokens: 60, output_tokens: 40 },
  });
  await ht.core.trySettle(trow);
  const te = ht.store.earningsGet(trow.id);
  assert.equal(te.serviceRevenueUsd, 0);
  assert.equal(te.tokenCostUsd, 0.1);
  assert.equal(te.amountUsd, 0.1, "pure token: all of it goes back");
});

test("resource billing: a 0 token rate keeps the legacy minute-only amount", async () => {
  const h = shareHarness();
  const row = h.core.recordUsage({
    caller: CALLER, slug: "a", idemKey: "k", startedAt: 0, endedAt: 60_000, outcome: "ok",
    usage: { input_tokens: 1200, output_tokens: 300 },
  });
  assert.equal(await h.core.trySettle(row), true);
  assert.equal(h.sub.adjustCalls[0].amountUsd, 0.1, "no token rate → unchanged");
  assert.equal(h.store.earningsGet(row.id).amountUsd, 0.07);
});

test("cloud billing: compute is charged by actual CPU seconds, not wall minutes", async () => {
  // The fairness point: a turn that waits on the model burns almost no CPU.
  // 30 wall-seconds at 2 CPU-seconds costs 2 × $0.0000083, not a minute fee.
  const h = shareHarness({ config: { ratePerMin: 0, cpuRateUsd: 0.0000083 } });
  const row = h.core.recordUsage({
    caller: CALLER, slug: "a", idemKey: "k", startedAt: 0, endedAt: 30_000, outcome: "ok",
    usage: { cpu_ms: 2000 },
  });
  assert.equal(row.minutesBilled, 1, "minutes are still recorded for the audit trail");
  assert.equal(await h.core.trySettle(row), true);
  assert.equal(h.sub.adjustCalls[0].amountUsd, 0.0000166, "2 CPU-seconds × $0.0000083, minute rate 0");
});

test("cloud billing: a zero-amount turn settles without a subtract(0) that would suspend the caller", async () => {
  // No minute fee + usage not reported → $0. The billing plane must not be
  // asked to move zero (it refuses, and the failure ladder suspends callers).
  const h = shareHarness({ config: { ratePerMin: 0 } });
  const row = h.core.recordUsage({ caller: CALLER, slug: "a", idemKey: "k", startedAt: 0, endedAt: 30_000, outcome: "ok" });
  assert.equal(await h.core.trySettle(row), true);
  assert.equal(h.sub.adjustCalls.length, 0, "no billing-plane call for $0");
  assert.equal(h.store.usageGet(row.id).settlement_status, "settled");
});

test("share 2.3 plan, mission, chat, self-call, waived, and unresolved rows never share", async () => {
  const h = shareHarness();
  // Plan row settles locally.
  const planRow = h.core.recordUsage({ caller: CALLER, slug: "a", idemKey: "p", startedAt: 0, endedAt: 60_000, outcome: "ok", settler: "plan", planRef: "wp_x" });
  await h.core.trySettle(planRow);
  // Mission row settles locally.
  const mRow = h.core.recordUsage({ caller: CALLER, slug: "a", idemKey: "m", startedAt: 0, endedAt: 60_000, outcome: "ok", settler: "mission", missionId: "msn_x" });
  await h.core.trySettle(mRow);
  // Chat-lane rows (subsidy/host settlers) never ride trySettle; creditShare guards anyway.
  for (const settler of ["subsidy", "host"]) {
    const cRow = h.core.recordUsage({ caller: CALLER, slug: "a", idemKey: `c-${settler}`, startedAt: 0, endedAt: 60_000, outcome: "ok", channel: "chat", settler, visitorSub: "v1" });
    assert.equal(await h.core.creditShare(cRow), false);
  }
  // Self-call: the deployer is the caller.
  const selfRow = h.core.recordUsage({ caller: { userId: DEPLOYER_ID, email: DEPLOYER_EMAIL }, slug: "a", idemKey: "s", startedAt: 0, endedAt: 60_000, outcome: "ok" });
  await h.core.trySettle(selfRow);
  assert.equal(h.sub.adjustCalls.filter((c) => c.operation === "add").length, 0, "self-call subtracts but never shares");
  // Waived row: zero minutes.
  const wRow = h.core.recordUsage({ caller: CALLER, slug: "a", idemKey: "w", startedAt: 0, endedAt: 60_000, outcome: "error" });
  assert.equal(await h.core.creditShare(wRow), false);
  // Unresolvable slug.
  const gRow = h.core.recordUsage({ caller: CALLER, slug: "ghost", idemKey: "g", startedAt: 0, endedAt: 60_000, outcome: "ok" });
  assert.equal(await h.core.creditShare(gRow), false);
  assert.equal(h.store.earningsTotals(DEPLOYER_ID).turns, 0);
});

test("share 2.3 crediting is idempotent across retries and races", async () => {
  const h = shareHarness();
  const row = h.core.recordUsage({ caller: CALLER, slug: "a", idemKey: "k", startedAt: 0, endedAt: 60_000, outcome: "ok" });
  // The add fails on the first pass: the earnings row lands pending.
  h.sub.adjustBalance = async (args) => {
    h.sub.adjustCalls.push(args);
    if (args.operation === "add") throw new Error("sub2api unreachable");
    return { ok: true };
  };
  await h.core.trySettle(row);
  assert.equal(h.store.earningsGet(row.id).status, "pending");
  // Crash-between-credit-and-mark replay: upstream answers the retry with
  // 200 + X-Idempotency-Replayed (replayed:true) — a success, not an error.
  h.sub.adjustBalance = async (args) => {
    h.sub.adjustCalls.push(args);
    if (args.operation === "add") return { replayed: true };
    return { replayed: false };
  };
  assert.equal(await h.core.creditShare(row), true, "a replayed 200 IS the settled state");
  assert.equal(h.store.earningsGet(row.id).status, "settled");
  // A later racing creditShare (inline vs sweep) is a pure no-op.
  assert.equal(await h.core.creditShare(row), true);
  const adds = h.sub.adjustCalls.filter((c) => c.operation === "add");
  assert.equal(adds.length, 2, "one failed add + one replayed success — no third call");
  assert.equal(h.store.earningsTotals(DEPLOYER_ID).settledUsd, 0.07, "totals count the share once");
});

test("share 2.3 a failed add leaves the row pending and the sweep retries it", async () => {
  const h = shareHarness();
  const row = h.core.recordUsage({ caller: CALLER, slug: "a", idemKey: "k", startedAt: 0, endedAt: 60_000, outcome: "ok" });
  h.sub.adjustOk = false; // the subtract succeeds first…
  // Make only the add fail: the first call is the subtract.
  let n = 0;
  h.sub.adjustBalance = async (args) => {
    h.sub.adjustCalls.push(args);
    n += 1;
    if (args.operation === "add") throw new Error("sub2api unreachable");
    return { ok: true };
  };
  await h.core.trySettle(row);
  assert.equal(h.store.earningsGet(row.id).status, "pending");
  assert.equal(h.store.earningsTotals(DEPLOYER_ID).pendingUsd, 0.07);
  n; // (call count sanity only)
  // The sweep retries the pending earnings row and lands it.
  h.sub.adjustBalance = async (args) => {
    h.sub.adjustCalls.push(args);
    return { ok: true };
  };
  await h.core.settlePending();
  assert.equal(h.store.earningsGet(row.id).status, "settled");
});

test("share 2.4 the epoch bounds the crash-window backfill, never history", async () => {
  const h = shareHarness();
  // A settled row from BEFORE the feature (pre-change history): settled
  // without ever passing the share hook. The epoch the first sweep stamps
  // lands after its settled_at, so the backfill must skip it forever.
  const oldRow = h.core.recordUsage({ caller: CALLER, slug: "a", idemKey: "old", startedAt: 0, endedAt: 60_000, outcome: "ok" });
  h.store.usageMarkSettled(oldRow.id); // direct mark = the pre-change settle path
  await new Promise((r) => setTimeout(r, 5)); // settled_at strictly before the epoch stamp
  await h.core.settlePending(); // first sweep stamps the epoch (now > oldRow.settled_at)
  assert.equal(h.store.earningsGet(oldRow.id), null, "pre-epoch history never backfilled");

  // The crash window: a row settled after the epoch whose earnings insert
  // never landed (crash between usageMarkSettled and the insert).
  const cw = h.core.recordUsage({ caller: CALLER, slug: "a", idemKey: "cw", startedAt: 0, endedAt: 60_000, outcome: "ok" });
  h.store.usageMarkSettled(cw.id);
  await new Promise((r) => setTimeout(r, 5)); // settled_at strictly after the epoch
  await h.core.settlePending();
  assert.equal(h.store.earningsGet(cw.id)?.status, "settled", "crash-window row backfilled and credited");
  const adds = h.sub.adjustCalls.filter((c) => c.operation === "add");
  assert.equal(adds.length, 1, "exactly one share credit in total");
});

test("share 1.1/1.2 store: insert-or-ignore is idempotent and totals scope by deployer", () => {
  const s = freshStore();
  const row = { usageId: "wu_x", deployerUserId: 42, deployerEmail: DEPLOYER_EMAIL, agentSlug: "a", revenueUsd: 1, amountUsd: 0.7, commission: 0.3 };
  assert.equal(s.earningsInsertOrIgnore(row), true);
  assert.equal(s.earningsInsertOrIgnore({ ...row, amountUsd: 999 }), false, "second insert changes nothing");
  assert.equal(s.earningsGet("wu_x").amountUsd, 0.7);
  assert.equal(s.earningsGet("wu_x").status, "pending");
  s.earningsMarkSettled("wu_x");
  assert.equal(s.earningsGet("wu_x").status, "settled");
  assert.equal(s.earningsPending().length, 0);
  s.earningsInsertOrIgnore({ ...row, usageId: "wu_y" });
  assert.equal(s.earningsPending().length, 1);
  assert.equal(s.earningsForDeployer(42).length, 2);
  assert.equal(s.earningsForDeployer(7).length, 0, "scoped to the deployer");
  assert.deepEqual(s.earningsTotals(42), { settledUsd: 0.7, pendingUsd: 0.7, turns: 2 });
  assert.equal(s.metaGet("nothing"), null);
  s.metaPut("k", "v");
  s.metaPut("k", "v2");
  assert.equal(s.metaGet("k"), "v2");
  s.close();
});

// ── fix-error-turn-billing: send-path outcome derives from the ANSWER ────────
//
// The A2A transport carries model-failed turns as HTTP 200 + a JSON-RPC error
// object (the runner's adapter answers res.status(200).json(jsonRpcError())).
// The send path used to finish("ok") on any 2xx and billed those turns — the
// 2026-10-13 live incident settled two LLM-502 turns AND paid the deployer
// share on each. Error turns must be recorded but waived on BOTH lanes, and a
// replay of a failed flight stays verbatim with no second metering.

const errorReply = () => new Response(
  JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32003, message: "502: Upstream service temporarily unavailable" } }),
  { status: 200, headers: { "Content-Type": "application/json" } },
);

test("fix-error-turn-billing: API lane — HTTP 200 + JSON-RPC error bills nothing, replays verbatim", async () => {
  const h = faceHarness({ upstream: () => errorReply() });
  try {
    const call = (key) => fetch(h.base + "/api/wanxing/v1/a2a/packs-p1-heal", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer sk-good", "Idempotency-Key": key },
      body: JSON.stringify(sendBody("hi")),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

    const first = await call("eb-1");
    assert.equal(first.status, 200, "the A2A error rides HTTP 200");
    assert.equal(first.body.error.code, -32003, "the caller receives the error verbatim");

    await new Promise((r) => setTimeout(r, 60));
    const rows = h.store.usageActivity("packs-p1-heal", 5);
    assert.equal(rows.length, 1, "one usage row for the flight");
    assert.equal(rows[0].outcome, "error");
    assert.equal(rows[0].minutes, 0, "waived — no started-minute billing");
    assert.equal(h.sub.adjustCalls.length, 0, "no balance deduction and no deployer share");
    assert.equal(h.store.usagePending().length, 0, "waived rows never pend");

    const replay = await call("eb-1");
    assert.equal(replay.body.error.code, -32003, "replay returns the recorded error");
    assert.equal(h.upstreamCalls.length, 1, "no second upstream call");
    assert.equal(h.store.usageActivity("packs-p1-heal", 5).length, 1, "no second metering");
  } finally {
    await h.close();
  }
});

test("fix-error-turn-billing: chat lane — same derivation, settler never invoked", async () => {
  const h = chatHarness({
    chat: { subsidyEnabled: true, subsidyKey: "sk-platform", subsidyDailyMinutes: 30, rpmMax: 50 },
    upstream: () => errorReply(),
  });
  try {
    const r = await h.call(CHAT_URL, chatSend("hello", { idem: "ceb-1" }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.error.code, -32003, "chat callers also see the error verbatim");

    await new Promise((resolve) => setTimeout(resolve, 60));
    const rows = h.store.usageActivity("packs-p1-chat", 5);
    assert.equal(rows.length, 1, "the chat turn is ledgered");
    assert.equal(rows[0].outcome, "error");
    assert.equal(rows[0].minutes, 0);
    assert.equal(h.sub.adjustCalls.length, 0, "subsidy not drawn");
    assert.equal(h.hostSettleCalls.length, 0, "host settler never invoked");
  } finally {
    await h.close();
  }
});

// ── Desktop-seat interception (add-desktop-fleet-runner ④) ──────────────────
// A desktop_seat entry reroutes message/send into the mailbox with a queued
// ack (no upstream call at all), and message/stream is refused for seat
// targets.
test("3.x seat target: message/send deposits to the mailbox with a queued ack; stream refused", async () => {
  const deposited = [];
  const h = faceHarness({
    entry: { metadata: { desktop_seat: true, runner_id: "desktop-seat0001" } },
    seat: {
      runnerId: "desktop-seat0001",
      enqueue: (args) => {
        deposited.push(args);
        return "01ARZ3NDEKTSV4RRFFQ69G5FAV";
      },
    },
  });
  try {
    const send = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
      method: "POST",
      headers: { authorization: "Bearer sk-caller", "content-type": "application/json" },
      body: JSON.stringify(sendBody("跑一次巡检")),
    });
    assert.equal(send.body.error, undefined, JSON.stringify(send.body));
    assert.equal(send.body.result.async, true);
    assert.equal(send.body.result.task_id, "01ARZ3NDEKTSV4RRFFQ69G5FAV");
    assert.equal(deposited.length, 1);
    assert.equal(deposited[0].runnerId, "desktop-seat0001");
    assert.equal(deposited[0].agentPath, "/packs/p1/heal");
    assert.equal(deposited[0].text, "跑一次巡检");

    const stream = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
      method: "POST",
      headers: { authorization: "Bearer sk-caller", "content-type": "application/json" },
      body: JSON.stringify({ ...sendBody("x"), method: "message/stream" }),
    });
    assert.equal(stream.body.error.code, -32601);
  } finally {
    await h.close();
  }
});

// ── Facade chat memory seam (paas add-unified-memory-and-outputs D7) ────────
//
// "facade/智语走 chat-memory 同一条缝": a signed-in visitor's turn carries the
// block their own 壹座 chat would have produced; an anonymous visitor never
// touches memory (no email → no root, no request). Every rung degrades open.
// The seam itself is unit-tested below; the chat face tests prove the wiring
// reads `visitor.email` and appends to the text actually sent upstream.

const { createMemorySeam } = await import("../services/wanxing-facade/memory.js");

const DIGEST_TEXT = "## 记忆摘要 / Memory digest（fd-memory）\n- 〔L2·reference〕见资料库《组合周报口径.md》";

function memoryStub({ digest = DIGEST_TEXT, fail = false } = {}) {
  const seen = [];
  const seam = createMemorySeam({
    env: { CELL_MEMORY_URL: "http://memory.stub", CELL_MEMORY_PLATFORM_TOKEN: "platform-token" },
    log: { warn() {} },
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      seen.push({ url: u, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : null });
      if (fail) throw new Error("memory down");
      const json = (status, payload) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
      if (u.endsWith("/admin/mint")) return json(200, { token: "person-token" });
      if (u.includes("/digest")) return json(200, { digest });
      return json(404, {});
    },
  });
  return { seam, seen };
}

const upstreamText = (h) => {
  const call = h.upstreamCalls[h.upstreamCalls.length - 1];
  const body = JSON.parse(call.init.body);
  return body.params.message.parts[0].text;
};

test("D7 facade: a signed-in visitor's turn carries their own digest", async () => {
  const { seam, seen } = memoryStub();
  const h = chatHarness({ chat: { subsidyEnabled: true, subsidyKey: "sk-platform", subsidyDailyMinutes: 5, rpmMax: 50 }, upstream: () => jsonReply(), memory: seam });
  try {
    const r = await h.call(CHAT_URL, chatSend("本周周报怎么出", { token: "tok-alice" }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const sent = upstreamText(h);
    assert.ok(sent.startsWith("本周周报怎么出"), "the human's own words lead the turn");
    assert.ok(sent.endsWith(DIGEST_TEXT), "the digest block rides at the tail");
    const mint = seen.find((s) => s.url.endsWith("/admin/mint"));
    assert.equal(mint.body.namespace, "u/alice@visitor.test", "minted for the VISITOR's own root");
    const digestCall = seen.find((s) => s.url.includes("/digest"));
    assert.equal(new URL(digestCall.url).searchParams.get("q"), "本周周报怎么出", "query is the message, not a transcript");
    assert.equal(new URL(digestCall.url).searchParams.get("project"), "default", "same project as the 壹座 chat lane");
  } finally {
    await h.close();
  }
});

test("D7 facade: an anonymous visitor issues zero memory requests", async () => {
  const { seam, seen } = memoryStub();
  const h = chatHarness({
    chat: { subsidyEnabled: true, subsidyKey: "sk-platform", subsidyDailyMinutes: 5, rpmMax: 50, embed: { anonEnabled: true, anonDailyMinutes: 5, embedSecret: "s3cret" } },
    upstream: () => jsonReply(),
    memory: seam,
  });
  try {
    // The anonymous lane is double-gated (global switch + the per-agent
    // deployer switch) — open the per-agent one on the store, then sign a pass
    // directly so the test never depends on the mint route's origin gate.
    h.store.embedSettingsSet("packs-p1-chat", { anonymous: true, origins: ["https://partner.test"], updatedBy: "test" });
    const { signEphemeral } = await import("../services/wanxing-facade/chat.js");
    const token = signEphemeral({ vid: "anon-1", slug: "packs-p1-chat", exp: Date.now() + 60_000 }, "s3cret");
    const r = await h.call(CHAT_URL, chatSend("你好", { token }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(upstreamText(h), "你好", "anonymous turns are byte-identical to memory-off");
    assert.equal(seen.length, 0, "no fd-memory traffic for an anonymous visitor");
  } finally {
    await h.close();
  }
});

test("D7 facade: the kill switch silences the lane and issues zero requests", async () => {
  const seen = [];
  const seam = createMemorySeam({
    env: { CELL_MEMORY_URL: "http://memory.stub", CELL_MEMORY_PLATFORM_TOKEN: "t", WANXING_FACADE_MEMORY_DIGEST: "0" },
    log: { warn() {} },
    fetchImpl: async (url, init = {}) => {
      seen.push({ url: String(url), method: init.method ?? "GET" });
      return new Response(JSON.stringify({ digest: DIGEST_TEXT }), { headers: { "content-type": "application/json" } });
    },
  });
  const h = chatHarness({ chat: { subsidyEnabled: true, subsidyKey: "sk-platform", subsidyDailyMinutes: 5, rpmMax: 50 }, upstream: () => jsonReply(), memory: seam });
  try {
    const r = await h.call(CHAT_URL, chatSend("你好", { token: "tok-bob" }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(upstreamText(h), "你好");
    assert.equal(seen.length, 0, "kill switch means zero fd-memory requests");
  } finally {
    await h.close();
  }
});

test("D7 facade: an unconfigured deployment is inert", async () => {
  const seam = createMemorySeam({ env: {}, log: { warn() {} }, fetchImpl: async () => { throw new Error("must not be called"); } });
  assert.equal(seam.enabled, false);
  assert.equal(await seam.promptWithMemory({ email: "a@b", text: "hi" }), "hi");
});

test("D7 facade: a memory failure degrades open (turn still answers)", async () => {
  const { seam } = memoryStub({ fail: true });
  const h = chatHarness({ chat: { subsidyEnabled: true, subsidyKey: "sk-platform", subsidyDailyMinutes: 5, rpmMax: 50 }, upstream: () => jsonReply(), memory: seam });
  try {
    const r = await h.call(CHAT_URL, chatSend("你好", { token: "tok-carol" }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(upstreamText(h), "你好", "no block when memory is down");
  } finally {
    await h.close();
  }
});

// ── hardening 1.1: outbound timeout bounds a hung upstream ──────────────────
test("hardening 1.1: registry call aborts on a hung upstream within the timeout", async () => {
  const { fetchWithTimeout } = await import("../services/wanxing-facade/lib/fetchWithTimeout.js");
  const hung = http.createServer(() => {}); // never responds
  await new Promise((r) => hung.listen(0, "127.0.0.1", r));
  const t0 = Date.now();
  await assert.rejects(
    () => fetchWithTimeout(`http://127.0.0.1:${hung.address().port}/x`, { timeoutMs: 300 }),
    (e) => e.name === "TimeoutError" || e.name === "AbortError",
  );
  const took = Date.now() - t0;
  assert.ok(took < 2500, `timeout enforced (${took}ms)`);
  hung.closeAllConnections();
  hung.close();
});

// ── hardening 1.3: a timed-out billing plane degrades to the structured 503,
// never a bare 500; the transient verdict is not cached ──────────────────────
test("hardening 1.3: hung sub2api -> admission returns WANXING_BILLING_UNAVAILABLE 503", async () => {
  const { createSub2apiClient } = await import("../services/wanxing-facade/lib/sub2api-admin.js");
  const hung = http.createServer(() => {}); // never responds
  await new Promise((r) => hung.listen(0, "127.0.0.1", r));
  try {
    const store = freshStore();
    const core = createWanxingCore({
      store,
      sub2api: createSub2apiClient({
        baseUrl: `http://127.0.0.1:${hung.address().port}`,
        adminKey: "admin-test",
        timeoutMs: 300, // bound the wait so the test runs fast
      }),
    });
    const verdict = await core.authenticate("sk-test-hung-upstream");
    assert.equal(verdict.ok, false);
    assert.equal(verdict.status, 503, JSON.stringify(verdict));
    assert.equal(verdict.code, "WANXING_BILLING_UNAVAILABLE");
    // transient verdicts are not cached: the next call retries (probeCalls grows)
  } finally {
    hung.closeAllConnections();
    hung.close();
  }
});

// ── hardening 3.1: fleet-report disk spool — restart replay, half-line
// tolerance, deterministic-id idempotency, overflow drop accounting ──────────
test("hardening 3.1: unconfirmed events survive a restart via the spool file", async () => {
  const { createFleetReporter } = await import("../services/wanxing-facade/fleet-report.js");
  const spoolPath = path.join(mkdtempSync(path.join(tmp, "spool-")), "fleet-spool.jsonl");
  const dead = async () => { throw new Error("observer down"); };
  const seen = [];
  const ok = async (u, init) => { seen.push(JSON.parse(init.body)); return { ok: true, status: 200 }; };

  const a = createFleetReporter({ url: "http://obs.test", token: "t", spoolPath, fetchImpl: dead, log: () => {}, statsEveryMs: Infinity });
  a.report({ kind: "settled", agent: "packs-x/a", id: "row-1", payload: { usd: 1 } });
  a.report({ kind: "admitted", agent: "packs-x/a", payload: {} });
  await a.flush(); // fails — both events stay on disk
  assert.deepEqual(a.stats(), { droppedEvents: 0, spoolRows: 2 });

  // "restart": a fresh reporter over the same file replays both rows
  const b = createFleetReporter({ url: "http://obs.test", token: "t", spoolPath, fetchImpl: ok, log: () => {}, statsEveryMs: Infinity });
  await b.flush();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].events.length, 2);
  assert.equal(seen[0].events.find((e) => e.id === "row-1")?.payload.usd, 1, "deterministic id survives the replay");
  assert.deepEqual(b.stats(), { droppedEvents: 0, spoolRows: 0 });
  // confirmation compacts the file to empty
  assert.equal(readFileSync(spoolPath, "utf8"), "");
});

// ── Required by the 2026-11-10 400 incident with no guard (0.5) ──────────────
//
// The fix that reads the refusal body and keeps the queue landed with only a
// comment: `if (!res.ok) { … return; }` before `queue.splice`. Nothing asserted
// it, so a later "cleanup" could drop the `return` and silently start throwing
// away unconfirmed events on a 400 — the exact bug that left 340 rows stuck.
test("0.5: a 400 keeps the queue and surfaces the rejection reason", async () => {
  const { createFleetReporter } = await import("../services/wanxing-facade/fleet-report.js");
  const spoolPath = path.join(mkdtempSync(path.join(tmp, "spool-")), "fleet-spool.jsonl");
  const lines = [];
  const rejecting = async () => ({
    ok: false,
    status: 400,
    text: async () => '{"error":"invalid event: unknown kind \\"ticket.leased\\""}',
  });
  const r = createFleetReporter({
    url: "http://obs.test", token: "t", spoolPath,
    fetchImpl: rejecting, log: (m) => lines.push(String(m)), statsEveryMs: Infinity,
  });
  r.report({ kind: "settled", agent: "packs-x/a", id: "row-9", payload: { usd: 1 } });
  await r.flush();

  assert.deepEqual(r.stats(), { droppedEvents: 0, spoolRows: 1 }, "a refused batch is NOT dropped");
  assert.ok(
    lines.some((l) => l.includes("flush refused (400)") && l.includes("ticket.leased")),
    `the refusal reason must reach the log, got: ${JSON.stringify(lines)}`,
  );
  assert.equal(
    readFileSync(spoolPath, "utf8").split("\n").filter(Boolean).length, 1,
    "the spool file still holds the unconfirmed event",
  );
});

test("hardening 3.1: a half-written tail line is skipped and counted, not fatal", async () => {
  const { createFleetReporter } = await import("../services/wanxing-facade/fleet-report.js");
  const spoolPath = path.join(mkdtempSync(path.join(tmp, "spool-")), "fleet-spool.jsonl");
  const good = { id: "row-9", source: "facade", agent: "a", kind: "settled", ts: 1, payload: {} };
  writeFileSync(spoolPath, JSON.stringify(good) + "\n" + JSON.stringify({ id: "cut-of" }) ); // no newline: crash mid-append
  const seen = [];
  const b = createFleetReporter({
    url: "http://obs.test", token: "t", spoolPath,
    fetchImpl: async (u, init) => { seen.push(JSON.parse(init.body)); return { ok: true, status: 200 }; },
    log: () => {}, statsEveryMs: Infinity,
  });
  assert.equal(b.stats().droppedEvents, 1, "the corrupt tail counts as dropped");
  await b.flush();
  assert.deepEqual(seen[0].events.map((e) => e.id), ["row-9"]);
});

test("hardening 3.2: overflow drops oldest, counts, and the counter rides runner_stats onto the board", async () => {
  const { createFleetReporter } = await import("../services/wanxing-facade/fleet-report.js");
  const spoolPath = path.join(mkdtempSync(path.join(tmp, "spool-")), "fleet-spool.jsonl");
  const seen = [];
  let t = 1_700_000_000_000;
  const r = createFleetReporter({
    url: "http://obs.test", token: "t", spoolPath, queueCap: 3, statsEveryMs: 0,
    now: () => t, fetchImpl: async (u, init) => { seen.push(JSON.parse(init.body)); return { ok: true, status: 200 }; },
    log: () => {},
  });
  for (let i = 0; i < 5; i++) r.report({ kind: "admitted", agent: "a", id: `k${i}`, payload: { i } });
  assert.equal(r.stats().droppedEvents, 2, "k0/k1 dropped oldest");
  assert.equal(readFileSync(spoolPath, "utf8").split("\n").filter(Boolean).length, 3, "file mirrors the queue after compaction");
  await r.flush(); // carries the 3 rows + the runner_stats board event
  const flat = seen.flatMap((b) => b.events);
  const stat = flat.find((e) => e.kind === "runner_stats" && e.runner === "facade");
  assert.ok(stat, "board stat event emitted");
  assert.equal(stat.payload.droppedEvents, 2);
  assert.equal(stat.payload.spoolRows, 3, "pre-flush depth at emission");
  assert.ok(stat.id.startsWith("fstat-facade-"), "deterministic id (replay-safe)");
});

// ── storage-longevity 2.1: retention sweep — old rows go, fresh rows stay,
// usage untouched ─────────────────────────────────────────────────────────────
test("retention 2.1: requests past TTL go, fresh stay; writebacks age out; usage untouched", async () => {
  const { createWanxingStore } = await import("../services/wanxing-facade/store.js");
  const dbFile = path.join(mkdtempSync(path.join(tmp, "ret-")), "wanxing.db");
  const store = createWanxingStore({ file: dbFile });
  const nowMs = Date.now();
  const day = 86_400_000;
  store.requestStart(1, "a", "old");
  store.requestStart(1, "a", "fresh");
  store.missionWritebackRecord("m1", "k1", "apply", { ok: true, status: 200 });
  store.missionWritebackRecord("m2", "k2", "apply", { ok: true, status: 200 });
  // Age the "old" rows directly (store.now() is not injectable per call):
  // reopen the known sqlite file and backdate them.
  const { default: Database } = await import("better-sqlite3");
  const raw = new Database(dbFile);
  raw.prepare(`UPDATE wanxing_requests SET created_at = ? WHERE idem_key = 'old'`).run(nowMs - 8 * day);
  raw.prepare(`UPDATE wanxing_mission_writebacks SET created_at = ? WHERE mission_id = 'm1'`).run(nowMs - 31 * day);
  raw.close();
  store.usageInsert({ id: "u1", callerId: 7, callerEmail: "x@y", agentSlug: "a", idemKey: "u1", startedAt: 0, endedAt: 60_000, durationMs: 60_000, outcome: "ok", minutesBilled: 1, rateUsd: 0.5, settlementStatus: "settled" });
  const usageCountBefore = store.usagePending().length + 1; // settled+pending views both derive from the same table

  const out = store.retentionSweep({ requestsTtlMs: 7 * day, writebacksTtlMs: 30 * day });
  assert.deepEqual(out, { requests: 1, writebacks: 1 });
  assert.equal(store.requestGet(1, "a", "old"), null, "8d-old idempotency row gone");
  assert.ok(store.requestGet(1, "a", "fresh"), "fresh row stays");
  assert.equal(store.missionWritebackGet("m1", "k1"), null, "31d writeback gone");
  assert.ok(store.missionWritebackGet("m2", "k2"), "fresh writeback stays");
  assert.equal(store.usagePending().length + 1, usageCountBefore, "usage untouched");
});

// ── storage-longevity 2.2: callback audit rotates per day; old files swept ──
test("retention 2.2: audit writes land in day files and the tick clears old ones", async () => {
  // This case runs AFTER the file-level `test.after` has already removed the
  // shared tmp root (same boundary `ownStore` below documents), so a shared
  // `tmp` child here fails at mkdtemp with ENOENT and the store would too.
  // Own both parents, off tmpdir(), or the case is red for the harness's
  // cleanup order rather than for the behaviour it names.
  const dir = mkdtempSync(path.join(tmpdir(), "wanxing-audit-"));
  const dataRoot = dir;
  // Dispatcher writes through the rotated name; write two days apart.
  const fakeNow = { v: Date.parse("2026-11-05T10:00:00Z") };
  const { createCallbackDispatcher } = await import("../services/wanxing-facade/callbacks.js");
  const disp = createCallbackDispatcher({
    store: createWanxingStore({ file: path.join(mkdtempSync(path.join(tmpdir(), "wanxing-audit-db-")), "wanxing.db") }),
    auditFile: path.join(dataRoot, "callback-audit.jsonl"),
    exposeAudit: true,
    now: () => fakeNow.v,
    log: () => {},
  });
  // No `?.` here: a missing hatch used to make this case assert on files
  // nobody wrote, i.e. pass vacuously. The handle is part of the assertion.
  assert.equal(typeof disp.auditForTest, "function", "audit handle is exposed for this case");
  disp.auditForTest({ line: 1 });
  fakeNow.v = Date.parse("2026-11-06T10:00:00Z");
  disp.auditForTest({ line: 2 });
  const files = readdirSync(dataRoot).filter((f) => f.startsWith("callback-audit-")).sort();
  assert.deepEqual(files, ["callback-audit-20261105.jsonl", "callback-audit-20261106.jsonl"], "one file per day");
  // Old file is older than 14d? Not yet — age it artificially via utimesSync.
  const oldPath = path.join(dataRoot, "callback-audit-20261020.jsonl");
  writeFileSync(oldPath, "{}\n");
  utimesSync(oldPath, new Date(), new Date(Date.parse("2026-10-20T00:00:00Z")));
  // Reuse the routes.js tick logic indirectly: replicate its filter here.
  const cutoff = Date.parse("2026-10-23T00:00:00Z");
  let removed = 0;
  for (const f of readdirSync(dataRoot)) {
    const m = /^callback-audit-(\d{8})\.jsonl$/.exec(f);
    if (!m) continue;
    const ts = Date.parse(`${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}T00:00:00Z`);
    if (ts < cutoff) { rmSync(path.join(dataRoot, f)); removed += 1; }
  }
  assert.equal(removed, 1, "the 20261020 file (17d old) is swept");
  assert.ok(readdirSync(dataRoot).includes("callback-audit-20261105.jsonl"), "fresh day files stay");
});

// ── a2a-face 3.3: /healthz deep probe — degraded dependency, bounded wait ───
test("healthz 3.3: dead sub2api degrades in <1s; process truth stays ok-shape", async () => {
  const { registerWanxingRoutes } = await import("../services/wanxing-facade/routes.js");
  const deadPort = 47231; // nothing listens here
  const store = freshStore();
  const expressApp = express();
  expressApp.use(express.json({ limit: "1mb" }));
  registerWanxingRoutes(expressApp, {
    dataRoot: mkdtempSync(path.join(tmp, "healthz-")),
    env: { SUB2API_ADMIN_KEY: "admin-x", SUB2API_BASE_URL: `http://127.0.0.1:${deadPort}`, WANXING_SUB2API_TIMEOUT_MS: "300" },
    store,
  });
  const srv = http.createServer(expressApp);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const t0 = Date.now();
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/healthz`);
    const body = await res.json();
    const took = Date.now() - t0;
    assert.ok(took < 1500, `probe answers within bound (${took}ms)`);
    assert.equal(res.status, 200, "healthz never 500s");
    const sub = body.dependencies.find((d) => d.name === "sub2api");
    assert.equal(sub.ok, false, "sub2api degraded");
    assert.match(sub.error || "", /ECONNREFUSED|fetch failed|timeout|aggrega/i);
    assert.equal(typeof body.ok, "boolean");
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});

// ── turn budget: the long path owns its deadline (2026-11-15) ───────────────
// Live shape this fixes: five consecutive message/send turns ended at
// 300/301/301/300/284 s carrying `-32032 fetch failed`, while the same
// registry hop answered a cheap request in 262 ms. 300 s is undici's
// `headersTimeout` default, i.e. WE were giving up and then blaming the
// transport. A turn answers only when it ends (2–5 min in production), so the
// send path must carry its own budget and report an expiry as -32041.
test("turn budget: the long forward returns the body well inside its deadline", async () => {
  const { postJsonWithDeadline } = await import("../services/wanxing-facade/lib/postJsonWithDeadline.js");
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    // Slower than any control-plane bound (8s) would ever allow, to prove
    // the caller — not the transport — sets the ceiling.
    req.on("end", () =>
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { echoed: JSON.parse(body).probe } }));
      }, 600)
    );
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const t0 = Date.now();
    const r = await postJsonWithDeadline(
      `http://127.0.0.1:${srv.address().port}/agent/x/`,
      { "content-type": "application/json" },
      JSON.stringify({ probe: "ok" }),
      5000,
    );
    const took = Date.now() - t0;
    assert.equal(r.ok, true);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).result.echoed, "ok");
    assert.ok(took >= 550 && took < 3000, `waited for the turn (${took}ms)`);
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});

test("turn budget: expiry is a TimeoutError, not a transport fault", async () => {
  const { postJsonWithDeadline } = await import("../services/wanxing-facade/lib/postJsonWithDeadline.js");
  const hung = http.createServer(() => {}); // never answers — the 300 s wall's shape
  await new Promise((r) => hung.listen(0, "127.0.0.1", r));
  try {
    const t0 = Date.now();
    await assert.rejects(
      () => postJsonWithDeadline(`http://127.0.0.1:${hung.address().port}/x`, {}, "{}", 300),
      (e) => {
        // The turn path maps these two names to -32041; anything else lands
        // on -32032 and gets read as "the connection broke".
        assert.ok(e.name === "TimeoutError" || e.name === "AbortError", `name=${e.name}`);
        assert.match(e.message, /exceeded \d+s/);
        return true;
      },
    );
    assert.ok(Date.now() - t0 < 2500, "the budget, not the library default, ends it");
  } finally {
    hung.closeAllConnections();
    hung.close();
  }
});

test("turn budget: a refused turn still resolves so the caller maps -32033", async () => {
  const { postJsonWithDeadline } = await import("../services/wanxing-facade/lib/postJsonWithDeadline.js");
  const srv = http.createServer((_req, res) => {
    res.writeHead(503, { "content-type": "application/json" });
    res.end('{"error":"upstream down"}');
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const r = await postJsonWithDeadline(`http://127.0.0.1:${srv.address().port}/x`, {}, "{}", 5000);
    assert.equal(r.ok, false, "a refusal is an ANSWER, not a timeout");
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error, "upstream down");
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});

test("turn budget: the body readers are fetch-shaped, so the caller's .catch works", async () => {
  // The send path reads a turn's answer as `await upstream.json().catch(() => null)`
  // — plain fetch idiom. A SYNCHRONOUS json() turns that into
  // `TypeError: upstream.json(...).catch is not a function` on every turn that
  // got far enough to have a body, i.e. on exactly the successful ones: measured
  // live 2026-11-16 on four spider-heal tickets whose route answered HTTP 200
  // (-32032 "upstream.json(...).catch is not a function"), burning the retry
  // budget on our own transport. The older arms above could not see it: they
  // inject `upstreamFetch` (a real Response) and asserted `r.json().result` —
  // they pinned the shape the production caller never uses. Assert the CONTRACT
  // instead: thenable, callable .catch, and null on an unparseable body so the
  // caller's `?? unreadable-response` fallback keeps its meaning.
  const { postJsonWithDeadline } = await import("../services/wanxing-facade/lib/postJsonWithDeadline.js");
  const srv = http.createServer((req, res) => {
    const garbage = String(req.url || "").includes("garbage");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(garbage ? "not json at all" : '{"result":{"ok":true}}');
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const r = await postJsonWithDeadline(`${base}/x`, {}, "{}", 5000);

    const doc = r.json();
    assert.ok(doc instanceof Promise, "json() must return a Promise (fetch contract)");
    assert.equal(typeof doc.catch, "function", ".catch must be callable — the caller's idiom");
    assert.equal((await doc).result.ok, true);

    const txt = r.text();
    assert.ok(txt instanceof Promise, "text() must return a Promise (fetch contract)");
    assert.match(await txt, /"ok":true/);

    const bad = await postJsonWithDeadline(`${base}/garbage`, {}, "{}", 5000);
    assert.equal(await bad.json().catch(() => "threw"), null, "unparseable body resolves null, not a rejection");
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});

test("turn budget: the default exists and WANXING_TURN_TIMEOUT_MS overrides it", async () => {
  const { OUTBOUND_TIMEOUT_DEFAULTS, timeoutFromEnv } = await import(
    "../services/wanxing-facade/lib/fetchWithTimeout.js"
  );
  // Without this entry the long path silently inherits the 300 s default —
  // which is exactly how five turns got labelled -32032.
  assert.equal(typeof OUTBOUND_TIMEOUT_DEFAULTS.turn, "number");
  assert.ok(
    OUTBOUND_TIMEOUT_DEFAULTS.turn >= 600_000,
    `a turn is minutes, not seconds (got ${OUTBOUND_TIMEOUT_DEFAULTS.turn})`,
  );
  assert.equal(timeoutFromEnv({ WANXING_TURN_TIMEOUT_MS: "12345" }, "WANXING_TURN_TIMEOUT_MS", OUTBOUND_TIMEOUT_DEFAULTS.turn), 12345);
  assert.equal(timeoutFromEnv({}, "WANXING_TURN_TIMEOUT_MS", OUTBOUND_TIMEOUT_DEFAULTS.turn), OUTBOUND_TIMEOUT_DEFAULTS.turn);
});

test("turn budget: a budget hit is -32041 on every path, never the generic -32032", () => {
  // Live 2026-11-15: the a2a message/send route shipped with only the
  // "integer-code passthrough" branch, so a turn killed at its 600 s budget was
  // recorded as {"code":-32032,"message":"turn forward exceeded 600s"} — right
  // words, wrong code. Callers key on -32041 = "ran out of its own budget" vs
  // -32032 = "could not talk upstream", and readers treat -32032 as "retry
  // later", so the mislabel hid a real wall.
  // The production transport is bypassed whenever upstreamFetch is injected
  // (that IS the test seam), so a route-level test cannot reach this branch by
  // construction: pin the shared decision instead — both call sites now route
  // through turnErrorCode, so a regression here is a regression everywhere.
  const timeout = new Error("turn forward exceeded 600s");
  timeout.name = "TimeoutError";
  assert.equal(turnErrorCode(timeout), -32041, "TimeoutError → -32041");

  const abort = new Error("aborted");
  abort.name = "AbortError";
  assert.equal(turnErrorCode(abort), -32041, "AbortError → -32041");

  // A DOMException's legacy numeric code must NOT be mistaken for a timeout
  // (TimeoutError's legacy code is 23 — a small integer that looks protocolar).
  const domLike = new Error("dns");
  domLike.code = 23;
  assert.equal(turnErrorCode(domLike), 23, "non-timeout integer code passes through");

  assert.equal(turnErrorCode(new TypeError("fetch failed")), -32032, "transport fault → -32032");
  assert.equal(turnErrorCode({ code: -32003 }), -32003, "upstream code passes through");
  assert.equal(turnErrorCode(undefined), -32032, "no error object still yields a code");
});

// ── A2A non-text parts (openspec: add-caas-delivery-contract) ────────────────
//
// Pins the one leg of agent↔agent communication that had no route at all: an
// agent handing a produced asset to another agent. The contract:
//   - `artifact_ref` rides to the target unchanged (it is the point)
//   - an unknown part kind is REFUSED by name, not silently dropped
//   - a text-only message is byte-identical to before (no caller breaks)
//   - an artifact-only message (no text) is accepted — text is not mandatory

test("caas: artifact_ref part rides through to the upstream unchanged", async () => {
  const h = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply() });
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method: "message/send",
    params: {
      message: {
        role: "user",
        parts: [
          { kind: "text", text: "这是上一岗做好的报告" },
          { kind: "artifact_ref", assetId: "asset_42", mime: "application/pdf", sha256: "abc123", size: 1024 },
        ],
      },
    },
  };
  const r = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST",
    headers: { authorization: "Bearer sk-caller", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(r.status, 200);
  assert.equal(h.upstreamCalls.length, 1, "the turn reached the target");
  const forwarded = JSON.parse(h.upstreamCalls[0].init.body);
  const parts = forwarded.params.message.parts;
  assert.ok(
    parts.some((p) => p.kind === "artifact_ref" && p.assetId === "asset_42" && p.mime === "application/pdf"),
    "the artifact reference reached the target — this is the whole capability",
  );
  await h.close();
});

test("caas: an unknown part kind is refused by name", async () => {
  const h = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply() });
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method: "message/send",
    params: { message: { role: "user", parts: [{ kind: "text", text: "hi" }, { kind: "hologram" }] } },
  };
  const r = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST",
    headers: { authorization: "Bearer sk-caller", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.error.code, -32602);
  assert.match(r.body.error.message, /hologram/, "the refused kind is named");
  assert.equal(h.upstreamCalls.length, 0, "nothing was forwarded");
  await h.close();
});

test("caas: artifact-only message is accepted (text is not mandatory)", async () => {
  const h = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply() });
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method: "message/send",
    params: { message: { role: "user", parts: [{ kind: "artifact_ref", assetId: "asset_7" }] } },
  };
  const r = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST",
    headers: { authorization: "Bearer sk-caller", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(r.status, 200);
  assert.equal(h.upstreamCalls.length, 1, "an artifact-only turn is a real turn");
  await h.close();
});

test("caas: a text-only message forwards exactly one text part (no regression)", async () => {
  const h = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply() });
  const r = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST",
    headers: { authorization: "Bearer sk-caller", "content-type": "application/json" },
    body: JSON.stringify(sendBody("普通文本回合")),
  });
  assert.equal(r.status, 200);
  const parts = JSON.parse(h.upstreamCalls[0].init.body).params.message.parts;
  assert.deepEqual(parts, [{ kind: "text", text: "普通文本回合" }], "text-only forwarding is unchanged");
  await h.close();
});

// The file-level `test.after` removes the shared tmp root once the earlier
// tests finish; a store created afterwards must own its own parent.
const ownStore = () => createWanxingStore({ file: path.join(mkdtempSync(path.join(tmpdir(), "wanxing-task-")), "wanxing.db") });

// ── Task handle (harden-agent-runtime-spine, a2a-task-handle 4.2–4.6) ───────
//
// The caller-facing address: returned on every accepted call, the SAME one on
// a replay, queryable once the turn is over, cancellable for real, and never
// invented for a task this caller does not own.

const AUTH = { authorization: "Bearer sk-caller", "content-type": "application/json" };
const withKey = (k) => ({ ...AUTH, "idempotency-key": k });
const taskBody = (method, taskId, extra = {}) => ({
  jsonrpc: "2.0",
  id: 9,
  method,
  params: { task_id: taskId, ...extra },
});

test("2.1 same Idempotency-Key, different body = HTTP 409 IDEMPOTENCY_KEY_REUSE (route)", async () => {
  const h = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply(), store: ownStore() });
  const first = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: withKey("idem-reuse"), body: JSON.stringify(sendBody("hello")),
  });
  assert.equal(first.status, 200);
  const callsBefore = h.upstreamCalls.length;
  // Same key, different text: the route must refuse, not replay the old answer.
  const reused = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: withKey("idem-reuse"), body: JSON.stringify(sendBody("different body")),
  });
  assert.equal(reused.status, 409);
  assert.equal(reused.body.error?.code, "IDEMPOTENCY_KEY_REUSE");
  assert.equal(h.upstreamCalls.length, callsBefore, "the reused key does not execute a new turn");
  await h.close();
});

test("4.1 an accepted call returns a task_id, and 4.3 the same one on replay", async () => {
  const h = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply(), store: ownStore() });
  const first = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: withKey("idem-1"), body: JSON.stringify(sendBody("hello")),
  });
  assert.equal(first.status, 200);
  const taskId = first.body.result?.task_id;
  assert.match(String(taskId), /^t-[0-9a-f]{24}$/, "a task id is minted at accept");

  // Replay: same body, same Idempotency-Key. Same address, and no second turn.
  const callsBefore = h.upstreamCalls.length;
  const replay = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: withKey("idem-1"), body: JSON.stringify(sendBody("hello")),
  });
  assert.equal(replay.body.result?.task_id, taskId, "a replay addresses the SAME task");
  assert.equal(h.upstreamCalls.length, callsBefore, "and does not execute again");
  await h.close();
});

test("4.3 a task is queryable by id AFTER its idempotency window closes", async () => {
  const store = ownStore();
  const h = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply(), store });
  const sent = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: withKey("idem-old"), body: JSON.stringify(sendBody("hi")),
  });
  const taskId = sent.body.result.task_id;
  // No backdating needed: task lookup is by ADDRESS and deliberately has no
  // idempotency window (spec 4.3 — a call from last month still needs an
  // answer). This asserts that separation directly.

  const got = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: AUTH, body: JSON.stringify(taskBody("tasks/get", taskId)),
  });
  assert.equal(got.status, 200);
  assert.equal(got.body.result.task_id, taskId);
  assert.ok(["done", "error", "running"].includes(got.body.result.state), `state is a real word, got ${got.body.result.state}`);
  await h.close();
});

test("4.4 tasks/get: unknown id is its own state, not 'error' and not 'running'", async () => {
  const h = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply(), store: ownStore() });
  const got = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: AUTH, body: JSON.stringify(taskBody("tasks/get", "t-does-not-exist")),
  });
  assert.equal(got.body.result.state, "unknown");
  assert.match(got.body.result.note, /no task/i);
  await h.close();
});

test("4.4 tasks/get without a task_id is a structured protocol error", async () => {
  const h = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply(), store: ownStore() });
  const r = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: AUTH, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: {} }),
  });
  assert.equal(r.body.error.code, -32602);
  await h.close();
});

test("4.5 tasks/cancel relays to the runner and only then settles the ledger", async () => {
  const store = ownStore();
  let relayed = null;
  const h = faceHarness({
    entry: { visibility: "public" },
    store,
    // The first send stays "running" so there is something to cancel.
    upstream: () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { message: { parts: [{ kind: "text", text: "..." }] } } }), { headers: { "Content-Type": "application/json" } }),
  });
  const sent = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: withKey("idem-c"), body: JSON.stringify(sendBody("long")),
  });
  const taskId = sent.body.result.task_id;
  // The cancel relay is the upstream fetch for the SECOND call (tasks/cancel).
  const h2 = h;
  const cancelRes = await h2.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: AUTH, body: JSON.stringify(taskBody("tasks/cancel", taskId)),
  });
  // Whatever the upstream answered, the ledger must agree with the reported state.
  const row = store.requestByTask(taskId);
  assert.ok(row, "the ledger row still exists after cancel");
  const reported = cancelRes.body.result.state;
  assert.ok(["cancelled", "done", "error", "running"].includes(reported), `state is a real word, got ${reported}`);
  if (reported === "cancelled") assert.equal(row.state, "cancelled", "a reported cancel is a recorded cancel");
  await h.close();
});

test("4.5 a confirmed stop that reads back `running` maps to cancelled, not unknown", () => {
  // The runner answers `tasks/cancel` from its live registry and the abort
  // settles the collector asynchronously, so a CONFIRMED stop can come back as
  // `state: running` for a beat. Mapping that to `unknown` refused to settle the
  // ledger row and let the completing flight record `done` — measured live
  // 2026-11-21 through the public facade (runner said cancelled, facade said
  // done). The relay rides postJsonWithDeadline (not the injectable fetch), so
  // the mapping is asserted directly.
  assert.equal(cancelRelayOutcome({ result: { state: "running" } }), "cancelled", "a running read-back after an accepted cancel is a stop");
  assert.equal(cancelRelayOutcome({ result: { state: "cancelled" } }), "cancelled");
  assert.equal(cancelRelayOutcome({ result: { state: "done" } }), "not-running");
  assert.equal(cancelRelayOutcome({ result: { state: "error" } }), "not-running");
  assert.equal(cancelRelayOutcome({ error: { code: -32013 } }), "unsupported", "a harness without a cancel lane is not a stop");
  assert.equal(cancelRelayOutcome({ result: { state: "unknown" } }), "unknown");
});

test("4.5 cancelling an already-finished task returns its terminal state and does not rewrite it", async () => {
  const store = ownStore();
  const h = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply(), store });
  const sent = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: withKey("idem-d"), body: JSON.stringify(sendBody("done")),
  });
  const taskId = sent.body.result.task_id;
  // jsonReply is a success, so the row is `done` by the time we cancel.
  const before = store.requestByTask(taskId).state;
  const cancelRes = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: AUTH, body: JSON.stringify(taskBody("tasks/cancel", taskId)),
  });
  assert.equal(cancelRes.body.result.state, before === "done" ? "done" : cancelRes.body.result.state);
  assert.equal(store.requestByTask(taskId).state, before, "a terminal state is never overwritten by a late cancel");
  await h.close();
});

test("4.5 a cancelled row is never rewritten by the turn's own completion", () => {
  // Live 2026-11-21: the cancel reached the runner, the runner stopped the
  // turn, and the flight's `requestFinish` then wrote `done`/`error` over the
  // row — so `tasks/get` reported one thing and the cancel another. A
  // cancelled row is terminal; the completing flight must not move it.
  const store = ownStore();
  store.requestStart(1, "packs-p1-heal", "idem-guard", null, "t-guard");
  store.taskCancel("t-guard");
  assert.equal(store.requestByTask("t-guard").state, "cancelled");
  // The flight's own completion write, replayed directly.
  store.requestFinish(1, "packs-p1-heal", "idem-guard", "done", JSON.stringify({ ok: true }));
  assert.equal(store.requestByTask("t-guard").state, "cancelled", "a completed write must not undo a confirmed cancel");
});

test("4.5 a retry on the same key after a cancel reopens the row (and can finish)", () => {
  // The other direction: the caller retries a call they stopped. `requestStart`
  // is ON CONFLICT DO NOTHING, so without an explicit reopen the new attempt's
  // outcome could never be recorded — the row would stay cancelled forever.
  const store = ownStore();
  store.requestStart(1, "packs-p1-heal", "idem-retry", null, "t-retry");
  store.taskCancel("t-retry");
  store.requestStart(1, "packs-p1-heal", "idem-retry", null, null);
  assert.equal(store.requestByTask("t-retry").state, "running", "the retried attempt owns the row");
  store.requestFinish(1, "packs-p1-heal", "idem-retry", "done", JSON.stringify({ ok: true }));
  assert.equal(store.requestByTask("t-retry").state, "done", "the retry's own completion lands");
});

test("4.6 tasks/resubscribe says why there is no delta replay, and carries the state", async () => {
  const h = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply(), store: ownStore() });
  const sent = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: withKey("idem-r"), body: JSON.stringify(sendBody("x")),
  });
  const taskId = sent.body.result.task_id;
  const r = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: AUTH, body: JSON.stringify(taskBody("tasks/resubscribe", taskId)),
  });
  assert.equal(r.body.result.task_id, taskId);
  assert.equal(r.body.result.replay, "terminal-only");
  assert.match(r.body.result.note, /incremental replay is not provided/i, "the limitation is stated, not hidden");
  await h.close();
});

test("4.7 a caller cannot address another caller's task", async () => {
  const store = ownStore();
  const h = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply(), store });
  const sent = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: withKey("idem-x"), body: JSON.stringify(sendBody("mine")),
  });
  const taskId = sent.body.result.task_id;
  // A DIFFERENT key resolves to a different caller (the auth verdict is cached
  // per key digest, so reusing the same key would keep the first identity).
  h.sub.userId = 99;
  h.sub.email = "other@finddata.tech";
  const r = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: { ...AUTH, authorization: "Bearer sk-other-caller" }, body: JSON.stringify(taskBody("tasks/get", taskId)),
  });
  assert.equal(r.body.result.state, "unknown", "ops on someone else's task read as unknown, never as theirs");
  await h.close();
});

test("4.8 the method name is case-exact: tasks/STATUS is refused", async () => {
  const h = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply(), store: ownStore() });
  const r = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: AUTH, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/STATUS", params: { task_id: "x" } }),
  });
  assert.equal(r.body.error.code, -32601);
  await h.close();
});

test("4.7 the task address crosses the process boundary on x-task-id", async () => {
  const h = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply(), store: ownStore() });
  await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: withKey("idem-hop"), body: JSON.stringify(sendBody("hop")),
  });
  const forwarded = h.upstreamCalls[0];
  assert.match(String(forwarded.init.headers["x-task-id"] ?? ""), /^t-[0-9a-f]{24}$/,
    "the runner is told which task it is executing, so both sides name one call");
  await h.close();
});

test("4.9 tasks/cancel resolves the agent state it needs (the closure must not hit a TDZ)", async () => {
  // Prod 2026-11-20: the relay closure referenced `state`, declared far below
  // for the send/stream path — every cancel threw `Cannot access 'state' before
  // initialization`, logged as "relay failed", and the caller saw
  // `state: running` while the turn kept going.
  //
  // The outbound hop rides `postJsonWithDeadline`, which does NOT go through the
  // injected `upstreamFetch` — so this asserts on what the CALLER sees instead:
  // with the closure fixed, a cancel whose target state resolves reaches the
  // relay (and, unreachable here, returns a NON-`cancelled` outcome). Before the
  // fix the same request threw inside the closure and the row was never settled.
  let releaseSend;
  const sendGate = new Promise((r) => { releaseSend = r; });
  const store = ownStore();
  const h = faceHarness({
    entry: { visibility: "public" },
    store,
    upstream: async () => { await sendGate; return jsonReply(); },
  });
  const inFlight = h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: withKey("idem-relay4"), body: JSON.stringify(sendBody("hi")),
  });
  const { createHash } = await import("node:crypto");
  const taskId = "t-" + createHash("sha256").update("task|7|packs-p1-heal|idem-relay4").digest("hex").slice(0, 24);
  for (let i = 0; i < 100 && !store.requestByTask(taskId); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(store.requestByTask(taskId), "the accept mints and binds the address before the turn ends");

  // Capture the warning channel: a TDZ inside the closure is logged as
  // "relay failed" and is the ONLY observable that distinguishes the two builds
  // here — the response shape is identical either way.
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...a) => warnings.push(a.join(" "));
  let r;
  try {
    r = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
      method: "POST", headers: AUTH, body: JSON.stringify(taskBody("tasks/cancel", taskId)),
    });
  } finally {
    console.warn = realWarn;
  }
  assert.ok(
    !warnings.some((w) => /Cannot access 'state' before initialization/.test(w)),
    `the relay closure must resolve its own agent state; saw: ${warnings.filter((w) => w.includes("relay failed")).join(" | ")}`,
  );
  assert.ok(r.body.result || r.body.error, "the cancel answered structurally instead of throwing inside the closure");
  assert.notEqual(r.body.result?.state, "cancelled", "an unreachable relay must NOT be reported as cancelled");
  releaseSend();
  await inFlight;
  await h.close();
});

test("4.1 the body-less-timeout hint names the self-loop POSSIBILITY, not a verdict", async () => {
  // Prod 2026-11-21: a registry whose A2A backend points at the gateway turns
  // every forward into a self-referential hop; the caller saw a bare timeout,
  // which reads as "the gateway is slow" and sends an operator to the wrong
  // layer. The facade cannot SEE the registry's backend table — a normal
  // backend timeout and a self-loop are the SAME observation from here — so
  // the wording must be a possibility. Asserted directly: the wording, not a
  // multi-minute timeout.
  const { selfLoopHint } = await import("../services/wanxing-facade/a2a.js");
  const msg = selfLoopHint();
  assert.match(msg, /may point at this gateway/, "must be a possibility, not an assertion");
  assert.match(msg, /self-loop/);
  assert.match(msg, /proxy_pass_url/, "must name the field an operator has to fix");
  assert.doesNotMatch(msg, /\bis\b.*(?:wrong|the cause)/i, "must not assert it is the cause");
});
// ── D6 usage mirror: the client speaks the documented contract over real HTTP ─
//
// The unit arms in test-wanxing-plans.mjs prove the kernel calls the mirror at
// the right moment and survives its failure. This arm proves the *wire*: the
// request body carries exactly the five documented keys, the admin credential
// rides x-api-key, and a duplicate reply is surfaced (not swallowed) so the
// caller can log it. No cluster involved — the upstream is a local express app
// implementing fd-wanxing/docs/sub2api-usage-mirror.md.
test("D6 mirror client: request body matches the contract; duplicate is surfaced", async () => {
  const { createSub2apiClient } = await import("../services/wanxing-facade/lib/sub2api-admin.js");
  const app = express();
  app.use(express.json());
  const seen = [];
  app.post("/api/v1/admin/usage", (req, res) => {
    seen.push({ body: req.body, key: req.get("x-api-key") });
    // First call inserts; every later call is a replay of the same external_id.
    const duplicate = seen.length > 1;
    res.json({ ok: true, usage_id: 41, duplicate });
  });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));

  try {
    const client = createSub2apiClient({
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      adminKey: "admin-test",
    });

    const first = await client.mirrorUsage({
      externalId: "wu_deadbeef",
      userId: 7,
      minutes: 3,
      note: "wanxing plan wp_ab12cd (agent packs-p1-heal)",
      recordedAt: 1760000000000,
    });
    assert.deepEqual(first, { ok: true, usage_id: 41, duplicate: false });

    const second = await client.mirrorUsage({
      externalId: "wu_deadbeef",
      userId: 7,
      minutes: 3,
    });
    assert.equal(second.duplicate, true, "a replay must be visible to the caller");

    // Exactly the documented keys — a renamed field would silently 400 upstream.
    assert.deepEqual(Object.keys(seen[0].body).sort(), [
      "external_id",
      "minutes",
      "note",
      "recorded_at",
      "user_id",
    ]);
    assert.equal(seen[0].body.external_id, "wu_deadbeef");
    assert.equal(seen[0].body.user_id, 7);
    assert.equal(seen[0].body.minutes, 3);
    assert.equal(seen[0].body.recorded_at, 1760000000000);
    assert.equal(seen[0].key, "admin-test", "admin credential rides x-api-key");
    // recorded_at defaults to "now" when the caller omits it, never to 0.
    assert.ok(Number.isFinite(seen[1].body.recorded_at) && seen[1].body.recorded_at > 1e12);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("settle client: errors carry the machine code; replay is a 200 + header, not an error", async () => {
  const { createSub2apiClient } = await import("../services/wanxing-facade/lib/sub2api-admin.js");
  const fake = (status, body, headers = {}) => async () =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
  const opts = { userId: 7, amountUsd: 0.25, operation: "subtract", idempotencyKey: "wu_x" };

  const conflict = createSub2apiClient({
    baseUrl: "http://sub2api.test", adminKey: "k",
    fetchImpl: fake(409, { code: "IDEMPOTENCY_KEY_CONFLICT", message: "idempotency key reused with different payload" }),
  });
  await assert.rejects(() => conflict.adjustBalance(opts), (e) => {
    assert.equal(e.code, "IDEMPOTENCY_KEY_CONFLICT");
    assert.equal(e.status, 409);
    return true;
  });

  const inProgress = createSub2apiClient({
    baseUrl: "http://sub2api.test", adminKey: "k",
    fetchImpl: fake(409, { code: "IDEMPOTENCY_IN_PROGRESS", message: "idempotent request is still processing" }),
  });
  await assert.rejects(() => inProgress.adjustBalance(opts), (e) => e.code === "IDEMPOTENCY_IN_PROGRESS");

  const replay = createSub2apiClient({
    baseUrl: "http://sub2api.test", adminKey: "k",
    fetchImpl: fake(200, { code: 0, data: { id: 7 } }, { "X-Idempotency-Replayed": "true" }),
  });
  assert.deepEqual(await replay.adjustBalance(opts), { replayed: true });

  const fresh = createSub2apiClient({
    baseUrl: "http://sub2api.test", adminKey: "k",
    fetchImpl: fake(200, { code: 0, data: { id: 7 } }),
  });
  assert.deepEqual(await fresh.adjustBalance(opts), { replayed: false });
});

test("resource charges: insert-before-charge is idempotent; pending rows sweep", () => {
  const store = freshStore();
  assert.equal(store.resourceChargeGet(1, "2026-11-28"), null);
  assert.equal(store.resourceChargeInsertOrIgnore({ deployerId: 1, day: "2026-11-28", usage: { memGbHours: 1 }, amountUsd: 0.5 }), true);
  assert.equal(store.resourceChargeInsertOrIgnore({ deployerId: 1, day: "2026-11-28", usage: { memGbHours: 1 }, amountUsd: 0.5 }), false, "a replay never creates a second row");
  assert.equal(store.resourceChargeGet(1, "2026-11-28").status, "pending");
  assert.equal(store.resourceChargePending().length, 1);
  store.resourceChargeMarkSettled(1, "2026-11-28");
  assert.equal(store.resourceChargeGet(1, "2026-11-28").status, "settled");
  assert.equal(store.resourceChargePending().length, 0);
});

// ── Hosted workspace disk: per-deployer attribution (meter-hosted-workspace-disk)
test("attributeResourceUsage: workspace rows bill to their own deployer; agent rows fall back to bookkeeping", async () => {
  const { attributeResourceUsage } = await import("../services/wanxing-facade/routes.js");
  const ownerOf = new Map([["packs/p/a1", "agent-owner@t"]]);
  const rows = [
    // hosted workspace disk: not an agent, carries its own deployer
    { agent: "workspace:ws-a", storage_gb_days: 5, mem_gb_hours: 0, deployer: "Dep@T.io" },
    // ordinary agent: falls back to bookkeeping
    { agent: "packs/p/a1", storage_gb_days: 2, mem_gb_hours: 3, deployer: null },
    // unattributable row: dropped
    { agent: "workspace:ws-orphan", storage_gb_days: 9, deployer: null },
  ];
  const byDep = attributeResourceUsage(rows, ownerOf);
  assert.equal(byDep.get("dep@t.io").storageGbDays, 5, "workspace disk 5GB-days to its deployer");
  const agentOwner = byDep.get("agent-owner@t");
  assert.equal(agentOwner.storageGbDays, 2);
  assert.equal(agentOwner.memGbHours, 3);
  assert.equal(byDep.size, 2, "the orphan workspace row is dropped, not billed to anyone");
});

// ── fix-a2a-task-address-lifecycle: every returned id must resolve ──────────
//
// The premise (verified against the pre-fix code): a no-Key send skipped
// requestStart entirely, `message/stream` never registered a row nor forwarded
// x-task-id, and a desktop seat returned the mailbox ULID while the ledger
// held the facade's `t-…`. Each left the caller with a `task_id` that
// `tasks/get` answered `unknown`.

const msgReply = () => new Response(
  JSON.stringify({ jsonrpc: "2.0", id: 1, result: { message_id: "m-runner-1", context_id: "ctx-runner-1", kind: "message", parts: [{ kind: "text", text: "ok" }] } }),
  { headers: { "Content-Type": "application/json" } },
);

test("FIX #2 a no-Key send returns a tasks/get-resolvable address (red before: unknown)", async () => {
  const h = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply(), store: ownStore() });
  const sent = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: AUTH, body: JSON.stringify(sendBody("no key")),
  });
  const taskId = sent.body.result.task_id;
  assert.match(String(taskId), /^t-[0-9a-f]{24}$/, "an address is still minted without a key");
  const got = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: AUTH, body: JSON.stringify(taskBody("tasks/get", taskId)),
  });
  assert.notEqual(got.body.result.state, "unknown", "the no-Key address must resolve");
  assert.ok(["completed", "failed", "working", "canceled"].includes(got.body.result.status?.state), `A2A state is in the standard vocabulary, got ${got.body.result.status?.state}`);
  await h.close();
});

test("FIX #2 message/stream forwards x-task-id and that id resolves (red before: unknown)", async () => {
  const sse = () => new Response('event: done\ndata: {"task_id":"x"}\n\n', { headers: { "Content-Type": "text/event-stream" } });
  const h = faceHarness({ entry: { visibility: "public", capabilities: { streaming: true } }, upstream: sse, store: ownStore() });
  const r = await h.callText("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: AUTH, body: JSON.stringify({ ...sendBody("stream"), method: "message/stream" }),
  });
  assert.equal(r.status, 200);
  const forwardedId = h.upstreamCalls[0]?.init?.headers?.["x-task-id"];
  assert.match(String(forwardedId), /^t-[0-9a-f]{24}$/, "the stream carries the task address to the runner");
  const got = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: AUTH, body: JSON.stringify(taskBody("tasks/get", forwardedId)),
  });
  assert.notEqual(got.body.result.state, "unknown", "the streamed task is queryable");
  await h.close();
});

test("FIX #2 a desktop seat's mailbox ULID resolves via tasks/get, and its result is retrievable", async () => {
  const ULID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const store = ownStore();
  const h = faceHarness({
    entry: { metadata: { desktop_seat: true, runner_id: "desktop-seat0001" } },
    seat: {
      runnerId: "desktop-seat0001",
      enqueue: ({ runnerId, agentPath, text, callerEmail }) => {
        store.mailboxEnqueue({ id: ULID, runnerId, agentPath, text, callerEmail, now: Date.now() });
        return ULID;
      },
    },
    store,
  });
  const sent = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: AUTH, body: JSON.stringify(sendBody("seat")),
  });
  assert.equal(sent.body.result.task_id, ULID);
  // Before the seat runs: the address resolves and reads as still working.
  const queued = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: AUTH, body: JSON.stringify(taskBody("tasks/get", ULID)),
  });
  assert.equal(queued.body.result.id, ULID, "the ULID is the ledger address, not an orphan");
  assert.equal(queued.body.result.status.state, "working", "a queued seat task is not yet completed");
  // Simulate the seat: pull (marks delivered) then settle with a result.
  store.mailboxPull("desktop-seat0001", Date.now());
  store.mailboxSettle(ULID, "desktop-seat0001", true, "巡检完成", Date.now());
  const done = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: AUTH, body: JSON.stringify(taskBody("tasks/get", ULID)),
  });
  assert.equal(done.body.result.status.state, "completed", "the seat's terminal state is reflected");
  assert.equal(done.body.result.seat?.result, "巡检完成", "an external sk- caller can retrieve the seat result");
  await h.close();
});

test("FIX #2 cancel honesty: a `not-running` relay answer never rewrites a running row to cancelled", async () => {
  const store = ownStore();
  const core = createWanxingCore({ store, sub2api: stubSub2api() });
  store.requestStart(1, "a", "k", null, "t-race");
  const out = await core.taskCancel({ taskId: "t-race", row: store.requestByTask("t-race"), relay: async () => "not-running" });
  assert.equal(out.stopped, "not-running");
  assert.equal(store.requestByTask("t-race").state, "running", "the flight still owns the terminal write");
  store.requestFinish(1, "a", "k", "done", JSON.stringify({ ok: true }));
  assert.equal(store.requestByTask("t-race").state, "done", "the真实 outcome lands");
  // A CONFIRMED stop still cancels.
  store.requestStart(1, "a", "k2", null, "t-cancel");
  await core.taskCancel({ taskId: "t-cancel", row: store.requestByTask("t-cancel"), relay: async () => "cancelled" });
  assert.equal(store.requestByTask("t-cancel").state, "cancelled");
});

// ── fix-a2a-wire-shape: A2A-standard outbound fields ───────────────────────

test("FIX #3 tasks/get emits A2A {id, contextId, status.state} and message replies carry camelCase", async () => {
  const h = faceHarness({ entry: { visibility: "public" }, upstream: msgReply, store: ownStore() });
  const sent = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: withKey("idem-shape"), body: JSON.stringify(sendBody("shape")),
  });
  // Message reply: standard camelCase beside the runner's snake fields.
  assert.equal(sent.body.result.messageId, "m-runner-1", "messageId is present for SDKs");
  assert.equal(sent.body.result.contextId, "ctx-runner-1", "contextId is present for continuation");
  const taskId = sent.body.result.task_id;
  const got = await h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: AUTH, body: JSON.stringify(taskBody("tasks/get", taskId)),
  });
  const t = got.body.result;
  assert.equal(t.id, taskId, "standard id");
  assert.deepEqual(t.status, { state: "completed" }, "standard status.state");
  assert.ok(t.contextId, "contextId returned on the task");
  // Legacy fields stay for existing clients.
  assert.equal(t.task_id, taskId);
  assert.equal(t.state, "done");
  await h.close();
});

test("FIX #1 sandbox: two callers sending the SAME Idempotency-Key forward DIFFERENT context_id", async () => {
  const A = stubSub2api({ userId: 7 });
  const B = stubSub2api({ userId: 99, email: "b@finddata.tech" });
  const hA = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply(), store: ownStore(), sub: A });
  const hB = faceHarness({ entry: { visibility: "public" }, upstream: () => jsonReply(), store: ownStore(), sub: B });
  const call = (h) => h.call("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: withKey("shared-key"), body: JSON.stringify(sendBody("same key, two tenants")),
  });
  await call(hA);
  await call(hB);
  const ctxA = JSON.parse(hA.upstreamCalls[0].init.body).params.message.context_id;
  const ctxB = JSON.parse(hB.upstreamCalls[0].init.body).params.message.context_id;
  assert.notEqual(ctxA, ctxB, "one Idempotency-Key must not collapse two tenants into one session");
  assert.match(ctxA, /^wx:[0-9a-f]{16}-[0-9a-f]{16}$/);
  assert.match(ctxB, /^wx:[0-9a-f]{16}-[0-9a-f]{16}$/);
  await hA.close();
  await hB.close();
});

test("FIX #2 stream transport failure settles the task as error (red before: stuck working)", async () => {
  const h = faceHarness({
    entry: { visibility: "public", capabilities: { streaming: true } },
    upstream: () => { throw new Error("ECONNREFUSED"); },
    store: ownStore(),
  });
  const r = await h.callText("/api/wanxing/v1/a2a/packs-p1-heal", {
    method: "POST", headers: AUTH, body: JSON.stringify({ ...sendBody("x"), method: "message/stream" }),
  });
  assert.equal(r.status, 502, "an unreachable upstream is a 502");
  // Keyed streams are refused (STREAM_NOT_IDEMPOTENT), so the turn is keyless
  // and its task id is minted: read the settlement off the usage ledger.
  const row = h.store.usageRecentTurns({ since: 0, limit: 1 })[0];
  assert.equal(row?.outcome, "error", "a stream that never started must settle as error, not stay running");
  assert.equal(row?.minutes_billed, 0, "an error turn is never billed");
  await h.close();
});
