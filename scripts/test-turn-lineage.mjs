import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const { createWanxingStore } = await import("../services/wanxing-facade/store.js");
const tmp = tmpdir();
const fresh = () => createWanxingStore({ file: path.join(mkdtempSync(path.join(tmp, "lineage-")), "wanxing.db") });

const baseRow = (over = {}) => ({
  id: "wu_x", callerId: 7, callerEmail: "a@b", agentSlug: "ag", idemKey: "probe-1",
  startedAt: 1000, endedAt: 2000, durationMs: 1000, outcome: "ok", minutesBilled: 1,
  rateUsd: 0, settlementStatus: "pending", ...over,
});

test("turn lineage: context_id and token breakdown persist and read back", () => {
  const store = fresh();
  store.usageInsert(baseRow({ id: "wu_ctx", contextId: "wx:chat-deadbeefdeadbeef", tokensIn: 2470, tokensOut: 24 }));
  store.usageInsert(baseRow({ id: "wu_cache", idemKey: "probe-2", tokensIn: 10, tokensOut: 5, cacheReadTokens: 2, cacheWriteTokens: 3 }));
  const rows = store.usageRecentTurns({ since: 0, limit: 10 });
  const ctx = rows.find((r) => r.id === "wu_ctx");
  assert.equal(ctx.context_id, "wx:chat-deadbeefdeadbeef", "context_id persisted for chat-with-context join");
  assert.equal(ctx.tokens_in, 2470);
  assert.equal(ctx.tokens_out, 24);
  const cache = rows.find((r) => r.id === "wu_cache");
  assert.equal(cache.context_id, null, "rows without a context keep NULL (idem-hash fallback applies)");
  assert.equal(cache.cache_read_tokens, 2);
  assert.equal(cache.cache_write_tokens, 3);
});

test("turn lineage: window filter and limit apply; migration is idempotent on reopen", () => {
  const file = path.join(mkdtempSync(path.join(tmp, "lineage-w-")), "wanxing.db");
  const s1 = createWanxingStore({ file });
  s1.usageInsert(baseRow({ id: "old", startedAt: 1000, endedAt: 2000 }));
  s1.usageInsert(baseRow({ id: "new", idemKey: "p2", startedAt: 9000, endedAt: 10000 }));
  assert.deepEqual(s1.usageRecentTurns({ since: 5000 }).map((r) => r.id), ["new"]);
  assert.deepEqual(s1.usageRecentTurns({ since: 0, limit: 1 }).map((r) => r.id), ["new"], "newest first");
  // Reopening must not throw from a duplicate-column ALTER.
  const s2 = createWanxingStore({ file });
  assert.equal(s2.usageRecentTurns({ since: 0 }).length, 2);
});
