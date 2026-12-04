#!/usr/bin/env node
// fix-sub2api-key-in-url: the caller key never travels in a URL/query string.
// Ownership is looked up by the key's sha256 in a request header; the raw key
// stays on the facade's side of the hop.
//
//   node --test scripts/test-wanxing-sub2api-key-lookup.mjs

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

const { createSub2apiClient } = await import("../services/wanxing-facade/lib/sub2api-admin.js");

const sha256 = (v) => createHash("sha256").update(String(v)).digest("hex");

function clientWith(items) {
  const seen = [];
  const client = createSub2apiClient({
    baseUrl: "http://sub2api.test",
    adminKey: "admin-secret",
    fetchImpl: async (path, init = {}) => {
      seen.push({ path, headers: init.headers ?? {} });
      return new Response(JSON.stringify({ code: 0, data: { items } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, seen };
}

test("sub2api key lookup: the caller key never appears in the URL", async () => {
  const { client, seen } = clientWith([{ id: 7, email: "caller@finddata.tech" }]);
  const hit = await client.findUserByKey("sk-live-SECRET-123");
  assert.deepEqual(hit, { userId: 7, email: "caller@finddata.tech" });
  assert.equal(seen.length, 1);
  assert.ok(!seen[0].path.includes("sk-live-SECRET-123"), `URL leaked the key: ${seen[0].path}`);
  // Only the digest may ride the query (mixed-rollout fail-closed guard).
  const params = new URL(seen[0].path, "http://sub2api.test").searchParams;
  assert.equal(params.get("search"), sha256("sk-live-SECRET-123"));
  assert.equal(seen[0].headers["X-Api-Key-Hash"], sha256("sk-live-SECRET-123"));
});

test("sub2api key lookup: zero and multiple hits still mean 'not provable'", async () => {
  for (const items of [[], [{ id: 1, email: "a" }, { id: 2, email: "b" }]]) {
    const { client } = clientWith(items);
    assert.equal(await client.findUserByKey("sk-live-x"), null);
  }
});
