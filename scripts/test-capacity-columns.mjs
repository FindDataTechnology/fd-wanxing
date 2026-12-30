#!/usr/bin/env node
// ── wanxing-capacity-columns tests ──────────────────────────────────────────
//
//   node --test scripts/test-capacity-columns.mjs
//
// A1 给定一批带延迟分段的回合事件 → 容量读面给出 queue_depth、cold_wake_ratio
//    与各延迟分段的值；未上报的段为 null 并在 unknowns 点名。
// A2 给定固定样本回放 → 容量报告：估算进程数与实测并发偏差 ≤ 20%，并输出可复核
//    的 unknowns 清单（样本里 settle_ms 未上报 → null + named；越界 → exit 1）。

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const ROOT = new URL("..", import.meta.url).pathname;
const { createObserver } = await import("../services/fleet-observer/observer.js");
const { ulid } = await import("../services/fleet-observer/ulid.js");

const TOKEN = "capacity-columns-token";
const tmp = mkdtempSync(path.join(tmpdir(), "fleet-capacity-columns-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

async function withObserver(fn) {
  let clock = 1_800_001_234_567;
  const now = () => clock;
  const obs = createObserver({ dataRoot: path.join(tmp, `obs-${Math.random()}`), ingestToken: TOKEN, now });
  const srv = http.createServer(obs.app);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (events) => fetch(`${base}/ingest`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ events }),
  });
  try {
    return await fn({ obs, base, post, now });
  } finally {
    obs.close();
    await new Promise((r) => srv.close(r));
  }
}

const turn = (ts, { session, duration_ms, latency, lease } = {}) => ({
  id: ulid(ts),
  source: "runner:cheap1",
  agent: "packs-p1-a1",
  runner: "cheap1",
  ts,
  kind: "turn_ended",
  payload: {
    session: session ?? `s-${ts}`,
    harness: "dsh",
    model: "m",
    tokens: 1,
    outcome: "ok",
    duration_ms,
    ...(lease ? { lease_id: lease } : {}),
    ...(latency ? { latency } : {}),
  },
});

test("A1: capacity read face gives queue_depth, cold_wake_ratio and all five latency segments", async () => {
  await withObserver(async ({ obs, base, post, now }) => {
    const t = now();
    // Queue waits (rebuilt from ts-duration-queue .. ts-duration):
    //   #1 [t-8000, t-6000) and #2 [t-7500, t-6000) overlap → peak queue depth 2.
    //   #4 waits [t-2100, t-1300) alone → still peak 2. #3 queue_ms=0 (measured).
    // #5 reports no latency at all → excluded from every average.
    const res = await post([
      turn(t - 1000, { session: "s1", duration_ms: 5000, lease: "lease-1", latency: { queue_ms: 2000, spawn_ms: 0, first_token_ms: 100, tools_ms: 10, settle_ms: 5 } }),
      turn(t - 2000, { session: "s2", duration_ms: 4000, lease: "lease-2", latency: { queue_ms: 1500, spawn_ms: 1200, first_token_ms: 200, tools_ms: 20, settle_ms: 15 } }),
      turn(t - 500, { session: "s3", duration_ms: 1000, lease: "lease-3", latency: { queue_ms: 0, spawn_ms: 30, first_token_ms: 50, tools_ms: 5, settle_ms: 0 } }),
      turn(t - 300, { session: "s4", duration_ms: 1000, lease: "lease-4", latency: { queue_ms: 800, spawn_ms: 0, first_token_ms: 10, tools_ms: 2, settle_ms: 1 } }),
      turn(t - 200, { session: "s5", duration_ms: 1000, lease: "lease-5" }),
    ]);
    assert.equal(res.status, 200);
    await obs.rollupPass(8);

    const cap = obs.capacitySnapshot(now(), 2 * 3600_000);
    // queue depth: real value rebuilt from queue_ms (not null, not 0)
    assert.equal(cap.queue_depth, 2, "peak overlapping queue waits from the turn batch");
    // cold-wake ratio: spawn_ms>0 (cold: #2,#3) vs spawn_ms=0 (warm: #1,#4)
    assert.equal(cap.cold_wakes, 2);
    assert.equal(cap.warm_wakes, 2);
    assert.equal(cap.cold_wake_ratio, 0.5);
    // latency segments: averages over reported values only
    assert.deepEqual(cap.latency_ms, {
      queue_ms: 1075, // (2000+1500+0+800)/4 — explicit 0 is a measurement
      spawn_ms: 308, // round((0+1200+30+0)/4)
      first_token_ms: 90,
      tools_ms: 9, // round(37/4)
      settle_ms: 5, // round(21/4)
    });
    // everything reported → no latency/queue unknown left
    assert.equal(cap.unknowns.includes("queue_depth"), false);
    assert.deepEqual(cap.unknowns.filter((u) => u.startsWith("latency.")), []);
    // the same values surface on the HTTP read face
    const route = await (await fetch(`${base}/api/fleet/v1/capacity`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(route.latency_ms.queue_ms, 1075);
    assert.equal(route.queue_depth, 2);
  });
});

test("A1: unreported segments are null and named in unknowns (never 0)", async () => {
  await withObserver(async ({ obs, post, now }) => {
    const t = now();
    await post([
      turn(t - 1000, { session: "s1", duration_ms: 2000, lease: "lease-1", latency: { queue_ms: 500, spawn_ms: 0 } }),
      turn(t - 2000, { session: "s2", duration_ms: 2000, lease: "lease-2", latency: { queue_ms: 0, spawn_ms: 100 } }),
    ]);
    await obs.rollupPass(8);
    const cap = obs.capacitySnapshot(now(), 2 * 3600_000);
    assert.equal(cap.latency_ms.queue_ms, 250);
    assert.equal(cap.latency_ms.spawn_ms, 50);
    for (const k of ["first_token_ms", "tools_ms", "settle_ms"]) {
      assert.equal(cap.latency_ms[k], null, `${k} unreported stays null`);
      assert.ok(cap.unknowns.includes(`latency.${k}`), `unknowns names latency.${k}`);
    }
    assert.equal(cap.unknowns.includes("latency.queue_ms"), false);
    assert.equal(cap.unknowns.includes("latency.spawn_ms"), false);
    // #1 queued 500ms alone → measured peak queue depth 1; nobody said queue_depth is unknown
    assert.equal(cap.queue_depth, 1);
    assert.equal(cap.unknowns.includes("queue_depth"), false);
    assert.equal(cap.cold_wake_ratio, 0.5);
  });
});

test("A1: no queue/latency data at all → nulls named in unknowns, no zero fill", async () => {
  await withObserver(async ({ obs, now }) => {
    const cap = obs.capacitySnapshot(now(), 2 * 3600_000);
    for (const k of ["queue_ms", "spawn_ms", "first_token_ms", "tools_ms", "settle_ms"]) {
      assert.equal(cap.latency_ms[k], null);
      assert.ok(cap.unknowns.includes(`latency.${k}`));
    }
    assert.equal(cap.queue_depth, null);
    assert.ok(cap.unknowns.includes("queue_depth"));
  });
});

// ── A2: fixed-sample replay calibration ─────────────────────────────────────
const SAMPLE = path.join(ROOT, "scripts", "fixtures", "capacity-replay-sample.json");
const replay = (file, extra = []) => spawnSync(process.execPath, [
  path.join(ROOT, "scripts", "capacity-report.mjs"),
  "--replay", file,
  "--window", "30m",
  "--out-dir", path.join(tmp, `out-${Math.random()}`),
  "--json-only",
  ...extra,
], { encoding: "utf8" });

test("A2: fixed sample replay — estimated processes within 20% of measured concurrency, unknowns reviewable", () => {
  const r = replay(SAMPLE);
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.source, "replay");
  assert.equal(doc.turns, 119);
  assert.ok(doc.calibration && typeof doc.calibration === "object", "calibration block present");
  assert.equal(doc.calibration.measured_concurrency, 7, "peak overlapping in-flight turns in the sample");
  assert.equal(doc.calibration.measured_processes, 2);
  assert.equal(doc.calibration.estimated_processes, doc.processes_needed);
  assert.equal(doc.processes_needed, 2);
  assert.ok(doc.calibration.deviation <= 0.2, `deviation ${doc.calibration.deviation} must be <= 0.2`);
  assert.equal(doc.calibration.deviation, 0);
  assert.equal(doc.calibration.within_tolerance, true);
  assert.equal(doc.warnings.calibration_out_of_tolerance, false);
  // reviewable unknowns: the sample never reports settle_ms → null + named
  assert.equal(doc.latency_ms.settle_ms, null);
  assert.deepEqual(doc.unknowns, ["latency.settle_ms"]);
  // the other segments and queue depth have real readings
  for (const k of ["queue_ms", "spawn_ms", "first_token_ms", "tools_ms"]) {
    assert.equal(typeof doc.latency_ms[k], "number", `latency_ms.${k} has a value`);
    assert.ok(doc.latency_ms[k] > 0);
  }
  assert.equal(doc.queue_depth, 2);
  assert.ok(doc.cold_wake_ratio > 0 && doc.cold_wake_ratio < 0.1, "cold-wake ratio from spawn_ms");
  assert.ok(doc.outputs.json && doc.outputs.markdown, "JSON + Markdown report written");
  // deterministic: same sample → same numbers
  const again = JSON.parse(replay(SAMPLE).stdout);
  assert.deepEqual(again.calibration, doc.calibration);
  assert.deepEqual(again.unknowns, doc.unknowns);
});

test("A2: replay whose estimate drifts >20% from measured concurrency exits 1 and says so", () => {
  const anchor = 1_800_000_000_000;
  const turns = Array.from({ length: 12 }, (_, i) => ({
    ts: anchor, duration_ms: 100_000, harness: "dsh", outcome: "ok", lease_id: `lease-${i}`,
    latency: { queue_ms: 0, spawn_ms: 0, first_token_ms: 10, tools_ms: 10 },
  }));
  const file = path.join(tmp, "drift-sample.json");
  writeFileSync(file, JSON.stringify({ schema: "capacity-replay-sample/1", anchor_ts: anchor, turns }));
  const r = replay(file, ["--sessions-per-process", "4"]);
  assert.equal(r.status, 1, r.stderr);
  const doc = JSON.parse(r.stdout);
  // 12 turns all in flight together → measured concurrency 12 → 3 processes;
  // the window-average formula only needs 1 → deviation 2/3 > 0.2.
  assert.equal(doc.calibration.measured_concurrency, 12);
  assert.equal(doc.calibration.measured_processes, 3);
  assert.equal(doc.calibration.estimated_processes, 1);
  assert.ok(doc.calibration.deviation > 0.2);
  assert.equal(doc.calibration.within_tolerance, false);
  assert.equal(doc.warnings.calibration_out_of_tolerance, true);
  assert.ok(doc.unknowns.includes("latency.settle_ms"));
});
