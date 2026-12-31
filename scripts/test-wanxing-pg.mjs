// PG 后端读写 smoke（共享 PG：role=wanxing，schema facade/observer/stats）。
//
// 跑法（需要显式 PG env；测试上下文默认不触 PG）：
//   set -a; source ~/.config/fd-shared-pg/roles.env; set +a
//   WANXING_ALLOW_PG_IN_TESTS=1 node --test scripts/test-wanxing-pg.mjs
// （不要手动 export NODE_TEST_CONTEXT：node --test 自动设置，重复设置会触发
//  run() 递归守卫并跳过全部文件。）
//
// 没有 WANXING_PG_URI / 离散 PG env 时整组 skip——不写生产库。
// 所有写入都带 smoke- 前缀，finally 里清理。
import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createWanxingStore } from "../services/wanxing-facade/store.js";
import { createEventStore } from "../services/fleet-observer/store.js";
import { createStatsStore } from "../services/fleet-observer/stats-store.js";

const pgUri = process.env.WANXING_PG_URI || (() => {
  const host = process.env.WANXING_PG_HOST || process.env.PG_HOST;
  const database = process.env.WANXING_PG_DATABASE || process.env.PG_DATABASE;
  if (!host || !database) return null;
  const port = process.env.WANXING_PG_PORT || process.env.PG_PORT || "5432";
  const user = process.env.WANXING_PG_USER || process.env.PG_USER || "";
  const pass = process.env.WANXING_PG_PASSWORD || process.env.PG_PASSWORD || "";
  const auth = user ? `${encodeURIComponent(user)}${pass ? `:${encodeURIComponent(pass)}` : ""}@` : "";
  return `postgresql://${auth}${host}:${port}/${database}`;
})();

const SMOKE_EMAIL = "smoke-pg@x.com";
const SMOKE_AGENT = "packs-smoke-pg-agent";
const NOW = Date.now();

// 全量清理 smoke 行（store 没有暴露删除接口；直接走 PG 客户端，test.after 兜底）。
const SMOKE_DELETES = [
  { sql: "DELETE FROM facade.wanxing_mailbox WHERE runner_id LIKE 'smoke%'" },
  { sql: "DELETE FROM facade.wanxing_devices WHERE runner_id LIKE 'smoke%' OR owner_email = $1", params: [SMOKE_EMAIL] },
  { sql: "DELETE FROM facade.wanxing_agent_callers WHERE sub2api_user_id = 4242" },
  { sql: "DELETE FROM facade.wanxing_requests WHERE caller_id = 4242" },
  { sql: "DELETE FROM facade.wanxing_usage WHERE caller_id = 4242" },
  { sql: "DELETE FROM facade.wanxing_resource_charges WHERE deployer_id = 4242" },
  { sql: "DELETE FROM facade.wanxing_host_allowance WHERE agent_slug LIKE 'packs-smoke%'" },
  { sql: "DELETE FROM facade.wanxing_embed_settings WHERE agent_slug LIKE 'packs-smoke%'" },
  { sql: "DELETE FROM facade.wanxing_plans WHERE user_id = 4242" },
  // 写回行按「归属 smoke 账号的 mission」删，不按 msn_% 全表扫：mission id 都是
  // msn_ 开头，全表删会顺手清掉真实 mission 的写回幂等记录。先删子表再删 mission。
  { sql: "DELETE FROM facade.wanxing_mission_writebacks w WHERE EXISTS (SELECT 1 FROM facade.wanxing_missions m WHERE m.id = w.mission_id AND m.owner_email = $1)", params: [SMOKE_EMAIL] },
  { sql: "DELETE FROM facade.wanxing_missions WHERE owner_email = $1", params: [SMOKE_EMAIL] },
  { sql: "DELETE FROM facade.wanxing_deployer_earnings WHERE usage_id LIKE 'smoke%'" },
  { sql: "DELETE FROM facade.wanxing_collections WHERE owner_email = $1", params: [SMOKE_EMAIL] },
  { sql: "DELETE FROM facade.wanxing_meta WHERE key LIKE 'smoke%'" },
  { sql: "DELETE FROM facade.wanxing_minted_keys WHERE user_id = 4242" },
  { sql: "DELETE FROM facade.wanxing_deploy_attempts WHERE email = $1", params: [SMOKE_EMAIL] },
  { sql: "DELETE FROM observer.events WHERE id LIKE 'smoke%'" },
  { sql: "DELETE FROM observer.residency_hourly WHERE agent LIKE 'packs-smoke%'" },
  { sql: "DELETE FROM observer.storage_daily WHERE agent LIKE 'packs-smoke%'" },
  { sql: "DELETE FROM observer.rollup_agent_hour WHERE agent LIKE 'packs-smoke%'" },
  { sql: "DELETE FROM stats.usage_rows WHERE id LIKE 'smoke%'" },
  { sql: "DELETE FROM stats.rollup_day WHERE agent LIKE 'packs-smoke%'" },
  { sql: "DELETE FROM stats.sub2api_day WHERE bucket = 'smoke-bucket'" },
  { sql: "DELETE FROM stats.collector_tokens WHERE label = 'smoke-pg'" },
  { sql: "DELETE FROM stats.collector_seen WHERE fingerprint = 'smoke-fp-pg'" },
];

test.after(async () => {
  if (!pgUri) return;
  const c = new pg.Client({ connectionString: pgUri });
  await c.connect();
  try {
    for (const d of SMOKE_DELETES) await c.query(d.sql, d.params ?? []);
  } finally {
    await c.end();
  }
});

test("facade store: device / mailbox / allowlist / request / usage / plan / mission / earnings / collections / meta / minted / deploy attempt round-trip over PG", { skip: !pgUri }, () => {
  const store = createWanxingStore({ pgUri });
  try {
    // device upsert + read-back
    store.deviceUpsert({ runnerId: "smoke-runner-pg", ownerEmail: SMOKE_EMAIL, name: "Smoke", tokenHash: "hash-pg", now: NOW });
    const dev = store.deviceByTokenHash("hash-pg");
    assert.equal(dev.owner_email, SMOKE_EMAIL);

    // mailbox enqueue + pull
    store.mailboxEnqueue({ id: "smoke-mail-pg", runnerId: "smoke-runner-pg", agentPath: "a/b", text: "hi", callerEmail: SMOKE_EMAIL, now: NOW });
    const pulled = store.mailboxPull("smoke-runner-pg", NOW);
    assert.equal(pulled[0].taskId, "smoke-mail-pg");

    // allowlist
    store.allowlistAdd(SMOKE_AGENT, 4242, SMOKE_EMAIL);
    assert.equal(store.allowlistHas(SMOKE_AGENT, 4242), true);
    const al = store.allowlistList(SMOKE_AGENT);
    assert.equal(al[0].userId, 4242);
    assert.ok(typeof al[0].addedAt === "number");

    // request lifecycle
    assert.equal(store.requestStart(4242, SMOKE_AGENT, "smoke-req-pg", "rh", "task-pg", "ctx-pg", 0), true);
    const req = store.requestGet(4242, SMOKE_AGENT, "smoke-req-pg");
    assert.equal(req.state, "running");

    // usage insert + get
    store.usageInsert({ id: "smoke-usage-pg", callerId: 4242, callerEmail: SMOKE_EMAIL, agentSlug: SMOKE_AGENT, idemKey: "smoke-req-pg", startedAt: NOW, endedAt: NOW, durationMs: 1000, outcome: "ok", minutesBilled: 1, rateUsd: 0.01, settlementStatus: "pending", channel: "api" });
    const u = store.usageGet("smoke-usage-pg");
    assert.equal(u.id, "smoke-usage-pg");

    // host allowance + embed settings
    store.hostAllowanceSet(SMOKE_AGENT, 60, "ops");
    assert.equal(store.hostAllowanceGet(SMOKE_AGENT).limitMinutes, 60);
    store.embedSettingsSet(SMOKE_AGENT, { anonymous: true, origins: ["https://a.example"], updatedBy: "ops" });
    const emb = store.embedSettingsGet(SMOKE_AGENT);
    assert.equal(emb.anonymous, true);
    assert.deepEqual(emb.origins, ["https://a.example"]);

    // plan
    store.planSet(4242, 30, "ops", "note", SMOKE_EMAIL);
    const plan = store.planGet(4242);
    assert.equal(plan.limitMinutes, 30);
    const plist = store.planList();
    assert.ok(plist.some((p) => p.userId === 4242 && typeof p.usedMinutes === "number"));

    // mission
    const m = store.missionCreate({ ownerId: 4242, ownerEmail: SMOKE_EMAIL, goal: "smoke goal", model: "m", windowStart: NOW - 1000, windowEnd: NOW + 1000, costCapMinutes: 5, approval: "human" });
    assert.ok(m.id.startsWith("msn_"));
    assert.equal(store.missionGet(m.id).goal, "smoke goal");

    // resource charge + earnings
    store.resourceChargeInsertOrIgnore({ deployerId: 4242, day: "2026-12-22", usage: { mem: 1 }, amountUsd: 0.02, createdAt: NOW });
    assert.equal(store.resourceChargeGet(4242, "2026-12-22").deployerId, 4242);
    store.earningsInsertOrIgnore({ usageId: "smoke-usage-pg", deployerUserId: 4242, deployerEmail: SMOKE_EMAIL, agentSlug: SMOKE_AGENT, revenueUsd: 0.01, amountUsd: 0.006, commission: 0.4 });
    assert.equal(store.earningsGet("smoke-usage-pg").usageId, "smoke-usage-pg");

    // collection + meta + minted key + deploy attempt
    const col = store.collectionInsert({ ownerEmail: SMOKE_EMAIL, name: "Smoke Col", description: "d" });
    assert.ok(col.id.startsWith("col_"));
    store.metaPut("smoke-key-pg", "smoke-value-pg");
    assert.equal(store.metaGet("smoke-key-pg"), "smoke-value-pg");
    store.mintedKeyRecord({ keyId: 9001, userId: 4242 });
    assert.deepEqual(store.mintedKeyIds(4242), [9001]);
    store.recordDeployAttempt(SMOKE_EMAIL, SMOKE_AGENT, "v1", "success");
    const attempts = store.deployAttemptsSince(SMOKE_EMAIL);
    assert.equal(attempts[0].status, "success");
  } finally {
    store.close();
  }
});

// M3 1.1 four-tuple-immutable（PG 真库）：非法输入不落行；进入 planning 后没有
// 第二条写路径能改写 goal/model/window/costCapMinutes/approval，只有 abort 出得去。
test("mission four-tuple over PG (four-tuple-immutable): invalid never lands a row; transitions/artifacts never rewrite it; only abort exits planning", { skip: !pgUri }, async () => {
  const store = createWanxingStore({ pgUri });
  const raw = new pg.Client({ connectionString: pgUri });
  try {
    await raw.connect();
    const countSmoke = async () =>
      (await raw.query("SELECT count(*)::int AS n FROM facade.wanxing_missions WHERE owner_email = $1", [SMOKE_EMAIL])).rows[0].n;
    const rowsBefore = await countSmoke();

    const good = {
      ownerId: 4242, ownerEmail: SMOKE_EMAIL, goal: "smoke pg four-tuple", model: "smoke-model-pg",
      windowStart: NOW - 1_000, windowEnd: NOW + 3_600_000, costCapMinutes: 5, approval: "human",
    };
    for (const bad of [
      { ...good, goal: "   " },
      { ...good, costCapMinutes: 0 },
      { ...good, costCapMinutes: 1.5 },
      { ...good, windowEnd: good.windowStart },
      { ...good, windowStart: "not-a-number" },
      { ...good, approval: "maybe" },
    ]) {
      assert.throws(() => store.missionCreate(bad), /goal|costCapMinutes|window|approval/);
    }
    assert.equal(await countSmoke(), rowsBefore, "invalid four-tuples must not land a row on PG");

    const m = store.missionCreate(good);
    assert.ok(m.id.startsWith("msn_"));
    assert.equal(m.status, "draft");
    const tuple = (x) => ({
      goal: x.goal, model: x.model, windowStart: x.windowStart, windowEnd: x.windowEnd,
      costCapMinutes: x.costCapMinutes, approval: x.approval,
    });
    const original = tuple(m);
    assert.deepEqual(original, {
      goal: "smoke pg four-tuple", model: "smoke-model-pg", windowStart: good.windowStart,
      windowEnd: good.windowEnd, costCapMinutes: 5, approval: "human",
    });

    // draft → submitted → planning：唯一的状态写点是 missionTransition（乐观并发）
    assert.equal(store.missionTransition(m.id, "draft", "submitted", "owner").status, "submitted");
    const planning = store.missionTransition(m.id, "submitted", "planning", "system", "smoke dispatch", {
      dispatchToken: "mt_smoke_pg", dispatchTokenAt: NOW,
    });
    assert.equal(planning.status, "planning");
    assert.equal(planning.dispatchToken, "mt_smoke_pg");
    assert.deepEqual(tuple(planning), original, "draft→planning must not touch the four-tuple");
    // 从错的 from 再写必落空（没有第二条能改状态/字段的写路径）
    assert.equal(store.missionTransition(m.id, "draft", "aborted", "owner"), null);
    // 产物补丁（plan/report）只动产物列
    const patched = store.missionPatchArtifacts(m.id, { plan: { steps: ["smoke"] }, report: { text: "smoke" } });
    assert.deepEqual(patched.plan, { steps: ["smoke"] });
    assert.deepEqual(tuple(patched), original, "missionPatchArtifacts must not touch the four-tuple");
    // 就算在 options 包里塞四元组字段（goal/fourTuple...）也只认产物列：JS 解构不透传未知键
    const sneaky = store.missionTransition(m.id, "planning", "awaiting_approval", "system", "", {
      goal: "rewritten by transition", model: "other", costCapMinutes: 999, approval: "auto", fourTuple: good,
    });
    assert.equal(sneaky.status, "awaiting_approval");
    assert.deepEqual(tuple(store.missionGet(m.id)), original, "stray option keys must not rewrite the four-tuple");

    // 直接读 PG 行（不走 store 投影）：六列仍是创建时的值
    const row = (await raw.query(
      "SELECT goal, model, window_start, window_end, cost_cap_minutes, approval FROM facade.wanxing_missions WHERE id = $1",
      [m.id],
    )).rows[0];
    assert.deepEqual(
      { goal: row.goal, model: row.model, windowStart: Number(row.window_start), windowEnd: Number(row.window_end), costCapMinutes: Number(row.cost_cap_minutes), approval: row.approval },
      original,
      "PG row's four-tuple columns must still equal the creation values",
    );

    // 唯一出口是 abort（四元组原样保留）。注意：store.missionTransition 是纯乐观并发
    // 写入点、本身不认状态机——「终止态拒绝后续迁移」由 missions.js 的 RULES 在面层
    // 把关（test-wanxing-missions.mjs「terminal states refuse every further transition」）。
    const aborted = store.missionTransition(m.id, "awaiting_approval", "aborted", "owner", "smoke abort");
    assert.equal(aborted.status, "aborted");
    assert.deepEqual(tuple(aborted), original);

    // 没有「更新 mission」的 store 面：能写 wanxing_missions 的只有 create/transition/patchArtifacts
    for (const k of ["missionUpdate", "missionEdit", "missionRewrite", "missionPut", "missionSet"]) {
      assert.equal(typeof store[k], "undefined", `store.${k} must not exist (the four-tuple has no update surface)`);
    }
  } finally {
    await raw.end().catch(() => {});
    store.close();
  }
});

// M3 2.1 cost-gate-at-dispatch + 3.1 settlement-reconcilable（PG 真库）：mission 的
// 花费只从 ledger 推导（同一 idem_key 只算最大那笔、无 key 各算一笔），别的 mission /
// 无 mission 的行不算；行本身可回溯到 mission_id + settler + settlement_status。
test("mission ledger accounting over PG (cost-gate-at-dispatch / settlement-reconcilable): spend = deduped ledger rows of THIS mission only; rows traceable", { skip: !pgUri }, () => {
  const store = createWanxingStore({ pgUri });
  try {
    const mk = (goal) => store.missionCreate({
      ownerId: 4242, ownerEmail: SMOKE_EMAIL, goal, model: "smoke-model-pg",
      windowStart: NOW - 1_000, windowEnd: NOW + 3_600_000, costCapMinutes: 5, approval: "human",
    });
    const m = mk("smoke pg ledger mission");
    const other = mk("smoke pg ledger other");
    const row = (over) => ({
      callerId: 4242, callerEmail: SMOKE_EMAIL, agentSlug: SMOKE_AGENT, startedAt: NOW, endedAt: NOW, durationMs: 1000,
      outcome: "ok", rateUsd: 0.01, settlementStatus: "pending", channel: "api", settler: "mission", ...over,
    });
    // 同一 idem_key 的两次尝试（重试）只算 MAX：max(2,3)=3；无 key 的那笔自成一行 (1)
    store.usageInsert(row({ id: "smoke-mu-pg-1", idemKey: "smoke-mk-pg-1", missionId: m.id, minutesBilled: 2 }));
    store.usageInsert(row({ id: "smoke-mu-pg-2", idemKey: "smoke-mk-pg-1", missionId: m.id, minutesBilled: 3 }));
    store.usageInsert(row({ id: "smoke-mu-pg-3", idemKey: "", missionId: m.id, minutesBilled: 1 }));
    // 别的 mission 的行、完全没有 mission 的行都不算进 m
    store.usageInsert(row({ id: "smoke-mu-pg-4", idemKey: "smoke-mk-pg-1", missionId: other.id, minutesBilled: 4 }));
    store.usageInsert(row({ id: "smoke-mu-pg-5", idemKey: "smoke-mk-pg-2", minutesBilled: 10 }));

    assert.equal(store.missionSpent(m.id), 4, "3 (deduped key) + 1 (keyless) — other missions and mission-less rows excluded");
    assert.equal(store.missionSpent(m.id) >= m.costCapMinutes, false, "below cap ⇒ dispatch gate would pass");
    assert.equal(store.missionSpent(other.id), 4);

    // 再落一笔把 m 顶到 cap 正好 5：派发边界判据 spent >= costCapMinutes 成立
    store.usageInsert(row({ id: "smoke-mu-pg-6", idemKey: "smoke-mk-pg-3", missionId: m.id, minutesBilled: 1, settlementStatus: "settled" }));
    assert.equal(store.missionSpent(m.id), 5);
    assert.equal(store.missionSpent(m.id) >= m.costCapMinutes, true, "at cap ⇒ the dispatch boundary refuses with a named error");

    // 费用可回溯：按 mission 能取到全部 ledger 行（4 行；重试行也在，dedupe 只发生在读数上）
    const ids = store.usageRowsForMission(m.id).map((r) => r.id).sort();
    assert.deepEqual(ids, ["smoke-mu-pg-1", "smoke-mu-pg-2", "smoke-mu-pg-3", "smoke-mu-pg-6"]);
    const r1 = store.usageGet("smoke-mu-pg-1");
    assert.equal(r1.mission_id, m.id);
    assert.equal(r1.settler, "mission");
    assert.equal(r1.settlement_status, "pending");
    assert.equal(store.usageGet("smoke-mu-pg-6").settlement_status, "settled");

    // 一次读全部 mission 的 spent（看板列）：m=5、other=4，且与逐条 missionSpent 一致
    const all = store.missionSpentByMission();
    assert.equal(all[m.id], 5);
    assert.equal(all[other.id], 4);
  } finally {
    store.close();
  }
});

test("observer event store: insertMany / rawSince / rollup / residency / storage over PG", { skip: !pgUri }, () => {
  const store = createEventStore({ pgUri });
  try {
    const evts = [
      { id: "smoke-ev-pg-1", source: "smoke", agent: SMOKE_AGENT, runner: "smoke-runner-pg", kind: "turn_ended", ts: NOW, ingested_at: NOW, payload: { outcome: "ok", duration_ms: 120 } },
      { id: "smoke-ev-pg-2", source: "smoke", agent: SMOKE_AGENT, runner: "smoke-runner-pg", kind: "resident_sample", ts: NOW, ingested_at: NOW, payload: { mem_mb_ms: 1000, cpu_ms: 20, shared: 1 } },
      { id: "smoke-ev-pg-3", source: "smoke", agent: SMOKE_AGENT, runner: "smoke-runner-pg", kind: "storage_sample", ts: NOW, ingested_at: NOW, payload: { bytes: 4096, deployer: SMOKE_EMAIL } },
    ];
    assert.equal(store.insertMany(evts, NOW), 3);
    // PG 桥是一次性 SAB 回传（64MB/方向），rawSince 全历史扫只在全新库上合法；
    // 生产 board 读有界窗口（kindSince/runnerLastSeen）。smoke 行 ts=NOW，取最近
    // 一分钟窗口即可，避免把整库 events 经桥回传。
    const rows = store.rawSince(NOW - 60_000).filter((r) => r.id.startsWith("smoke-ev-pg"));
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[0].payload, { outcome: "ok", duration_ms: 120 });

    const res = store.resourcesBetween(0, NOW + 1000).find((r) => r.agent === SMOKE_AGENT);
    assert.ok(res, "resident/storage aggregate row present");
    assert.equal(res.memMbMs, 1000);
    assert.equal(res.storageBytes, 4096);
  } finally {
    store.close();
  }
});

test("stats store: recordUsage / rollupDay / grouped / daily / byHarness / sub2api / tokens / seen over PG", { skip: !pgUri }, async () => {
  const store = createStatsStore({ pgUri });
  // recordSub2apiDay 会把生产游标 meta.sub2api_last_success 改写为 fetchedAt；
  // 这行不是 smoke 行，test.after 的 DELETE 不能动它，先存原值、finally 还原。
  const metaClient = new pg.Client({ connectionString: pgUri });
  await metaClient.connect();
  const metaBefore = (await metaClient.query("SELECT value FROM stats.meta WHERE key='sub2api_last_success'")).rows[0]?.value ?? null;
  try {
    store.recordUsage([
      { id: "smoke-stat-pg-1", ts: NOW, agent: SMOKE_AGENT, pack: "packs-smoke", model: "m1", source: "api", basis: "turn", outcome: "ok", tokens_in: 100, tokens_out: 200, cache_read: 10, cache_write: 5, harness: "h1" },
      { id: "smoke-stat-pg-2", ts: NOW, agent: SMOKE_AGENT, pack: "packs-smoke", model: "m1", source: "api", basis: "turn", outcome: "error", tokens_in: 50, tokens_out: 60, cache_read: 0, cache_write: 0, harness: "h1", error_kind: "timeout" },
    ]);
    const g = store.grouped(0, "agent").filter((r) => r.agent === SMOKE_AGENT);
    assert.equal(g[0].turns, 2);
    assert.equal(g[0].tokens_in, 150);

    const day = new Date(NOW).toISOString().slice(0, 10);
    const rolled = store.rollupDay(day);
    assert.ok(rolled >= 1);
    const d = store.daily(0).filter((r) => r.day === day);
    assert.ok(d[0].turns >= 2);

    const h = store.byHarness(0).filter((r) => r.harness === "h1");
    assert.equal(h[0].turns, 2);

    store.recordSub2apiDay([{ day: day, bucket: "smoke-bucket", tokens_in: 300, tokens_out: 400, requests: 3, cost: "1.20", currency: "USD" }], NOW);
    const s2 = store.sub2apiDaily(0).filter((r) => r.bucket === "smoke-bucket");
    assert.equal(s2[0].requests, 3);

    const token = store.mintCollectorToken("smoke-pg");
    assert.equal(store.verifyCollectorToken(token), true);
    store.recordCollectorSeen("smoke-fp-pg", NOW);
    const seen = store.collectorLastSeen({ sinceMs: 0 }).filter((r) => r.fingerprint === "smoke-fp-pg");
    assert.equal(seen[0].fingerprint, "smoke-fp-pg");
  } finally {
    if (metaBefore == null) {
      await metaClient.query("DELETE FROM stats.meta WHERE key='sub2api_last_success'");
    } else {
      await metaClient.query(
        "INSERT INTO stats.meta (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        ["sub2api_last_success", metaBefore],
      );
    }
    await metaClient.end();
    store.close();
  }
});
