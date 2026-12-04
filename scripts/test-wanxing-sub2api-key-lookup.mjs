#!/usr/bin/env node
// fix-sub2api-key-in-url: the caller key never travels in a URL/query string.
// Ownership is looked up by the key's sha256 in a request header; the raw key
// stays on the facade's side of the hop.
// fix-ops-key-autominted-and-single-user-attr: the user list's filter is only
// a CLAIM — the owner's own key list must hash to the request digest.
//
//   node --test scripts/test-wanxing-sub2api-key-lookup.mjs

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

const { createSub2apiClient } = await import("../services/wanxing-facade/lib/sub2api-admin.js");

const sha256 = (v) => createHash("sha256").update(String(v)).digest("hex");

// `items` answers the user search; `ownerKeys` answers that user's key list
// (plaintext key values, as the admin endpoint returns them).
function clientWith(items, ownerKeys = []) {
  const seen = [];
  const client = createSub2apiClient({
    baseUrl: "http://sub2api.test",
    adminKey: "admin-secret",
    fetchImpl: async (path, init = {}) => {
      seen.push({ path, headers: init.headers ?? {} });
      const data = /\/api-keys(\?|$)/.test(path) ? { items: ownerKeys } : { items };
      return new Response(JSON.stringify({ code: 0, data }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, seen };
}

test("sub2api key lookup: the caller key never appears in the URL", async () => {
  const key = "sk-live-SECRET-123";
  const { client, seen } = clientWith([{ id: 7, email: "caller@finddata.tech" }], [{ id: 31, key }]);
  const hit = await client.findUserByKey(key);
  assert.deepEqual(hit, { userId: 7, email: "caller@finddata.tech" });
  assert.ok(!seen.some((s) => s.path.includes(key)), "no call may put the raw key in the URL");
  // Only the digest may ride the query (mixed-rollout fail-closed guard).
  const params = new URL(seen[0].path, "http://sub2api.test").searchParams;
  assert.equal(params.get("search"), sha256(key));
  assert.equal(seen[0].headers["X-Api-Key-Hash"], sha256(key));
});

test("sub2api key lookup: zero and multiple hits still mean 'not provable'", async () => {
  for (const items of [[], [{ id: 1, email: "a" }, { id: 2, email: "b" }]]) {
    const { client } = clientWith(items);
    assert.equal(await client.findUserByKey("sk-live-x"), null);
  }
});

test("sub2api key lookup: a single-user upstream that ignores the filter is refused", async () => {
  // The search returns the deployment's only user for ANY key — the failure
  // mode this guard exists for. The owner's keys do not hash to the request
  // digest, so ownership is not provable.
  const { client } = clientWith([{ id: 9, email: "only@finddata.tech" }], [{ id: 40, key: "sk-some-other-key" }]);
  assert.equal(await client.findUserByKey("sk-live-ATTACKER"), null);
});

test("sub2api key lookup: an account with >100 keys is listed across pages", async () => {
  // sub2api clamps page_size to 1000 and answers {items,total,page,pages}; the
  // client must walk the pages, or a key past the first page cannot be found
  // (or attributed) at all.
  const keys = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, key: `sk-${i + 1}` }));
  const target = keys[149]; // second page at the default size
  const pages = [];
  const client = createSub2apiClient({
    baseUrl: "http://sub2api.test",
    adminKey: "admin-secret",
    fetchImpl: async (path) => {
      if (!/\/api-keys(\?|$)/.test(path)) {
        return new Response(JSON.stringify({ code: 0, data: { items: [{ id: 7, email: "big@finddata.tech" }] } }), { status: 200 });
      }
      const params = new URL(path, "http://sub2api.test").searchParams;
      const page = Number(params.get("page"));
      const size = Number(params.get("page_size"));
      pages.push(page);
      return new Response(JSON.stringify({
        code: 0,
        data: { items: keys.slice((page - 1) * size, page * size), total: keys.length, page, page_size: size, pages: Math.ceil(keys.length / size) },
      }), { status: 200 });
    },
  });
  const listed = await client.listUserApiKeys(7);
  assert.equal(listed.length, 150);
  assert.deepEqual(pages, [1, 2]);
  assert.deepEqual(await client.findUserByKey(target.key), { userId: 7, email: "big@finddata.tech" }, "an owner key on page 2 is provable");
});

test("sub2api key lookup: a later page failing fails the lookup closed", async () => {
  // A partial list cannot prove absence; the read must throw (caller nulls).
  const client = createSub2apiClient({
    baseUrl: "http://sub2api.test",
    adminKey: "admin-secret",
    fetchImpl: async (path) => {
      if (!/\/api-keys(\?|$)/.test(path)) {
        return new Response(JSON.stringify({ code: 0, data: { items: [{ id: 7, email: "big@finddata.tech" }] } }), { status: 200 });
      }
      const page = Number(new URL(path, "http://sub2api.test").searchParams.get("page"));
      if (page > 1) return new Response("{}", { status: 500 });
      return new Response(JSON.stringify({
        code: 0,
        data: { items: [{ id: 1, key: "sk-first" }], total: 150, page: 1, page_size: 100, pages: 2 },
      }), { status: 200 });
    },
  });
  assert.equal(await client.findUserByKey("sk-first"), null);
});

test("sub2api key lookup: an unreadable key list fails closed", async () => {
  const client = createSub2apiClient({
    baseUrl: "http://sub2api.test",
    adminKey: "admin-secret",
    fetchImpl: async (path) => {
      if (/\/api-keys(\?|$)/.test(path)) return new Response("{}", { status: 500 });
      return new Response(JSON.stringify({ code: 0, data: { items: [{ id: 9, email: "only@finddata.tech" }] } }), { status: 200 });
    },
  });
  assert.equal(await client.findUserByKey("sk-live-x"), null);
});
