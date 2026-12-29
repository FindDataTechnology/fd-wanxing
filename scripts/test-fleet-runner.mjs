#!/usr/bin/env node
// ── Wanxing fleet runner tests ───────────────────────────────────────────────
//
// Covers the supervising wrapper (no FACET import: a fake `facet.js` child is
// exec'd exactly as the real CLI would be), doctor fail-fast, role launch argv,
// stdout tick capture, status HTTP auth/health, restart backoff, graceful stop,
// and the facade read face (profile parsing + live status probing without
// leaking tokens).
//
//   node --test scripts/test-fleet-runner.mjs

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import express from "express";
import { test } from "node:test";

const {
  readFleetConfigInfo,
  selectRoles,
  resolveFacetInvocation,
  roleArgs,
  doctorArgs,
  fleetStatusArgs,
  summarizeFleetStatus,
  restartDelay,
  checkFleetConfig,
  createFleetRunner,
} = await import("../services/fleet-runner/runner.js");
const { parseFleetRunnerProfiles, createFleetRunnersFace } = await import("../services/wanxing-facade/fleet-runners.js");
const { isMainModule } = await import("../services/fleet-runner/index.mjs");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER_ENTRY = path.resolve(HERE, "..", "services", "fleet-runner", "index.mjs");
const tmp = mkdtempSync(path.join(tmpdir(), "wx-fleet-runner-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const FAKE_CLI = path.join(tmp, "fake-facet.mjs");
writeFileSync(FAKE_CLI, `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const env = process.env;
const role = args.includes("doctor")
  ? args[args.indexOf("--role") + 1]
  : (args[1] === "node" ? "node" : "controller");
const record = (entry) => {
  if (env.FAKE_FACET_RECORD) fs.appendFileSync(env.FAKE_FACET_RECORD, JSON.stringify(entry) + "\\n");
};
if (args[0] === "fleet" && args[1] === "status") {
  record({ kind: "status", args });
  if (env.FAKE_STATUS_FAIL === "1") {
    console.error("fake fleet status failure");
    process.exit(1);
  }
  console.log(JSON.stringify({
    ok: true,
    schema: "fleet-status/1",
    action: "fleet_status",
    space: "tide",
    goals: [
      { goalId: "goal-active", status: "active" },
      { goalId: "goal-done", status: "completed" },
      { goalId: "goal-paused", status: "paused" },
    ],
    work: { count: 9, states: { pending: 4, committed: 3, predicate_failed: 2 }, tasks: [] },
    nodes: [
      { nodeId: "win-xinru2", status: "online", capabilities: ["windows"], projects: ["facet"], harness: "doubao-cdp", lastSeenAgoMs: 1200 },
      { nodeId: "mac-boss", status: "online", capabilities: ["steward-duty"], projects: ["facet"], harness: "doubao-acp", lastSeenAgoMs: 300 },
      { nodeId: "old-node", status: "stale", capabilities: [], projects: [], harness: null, lastSeenAgoMs: 999999 },
    ],
  }));
  process.exit(0);
}
if (args[0] === "fleet" && args[1] === "doctor") {
  record({ kind: "doctor", role, args, store: env.FACET_WORK_STORE_URL ?? null });
  if (env.FAKE_DOCTOR_FAIL === role || env.FAKE_DOCTOR_FAIL === "all") {
    console.log(JSON.stringify({ schema: "fleet-doctor/1", healthy: false, checks: [{ id: "fake.check", ok: false, severity: "error", message: "bad config" }] }));
    process.exit(1);
  }
  console.log(JSON.stringify({ schema: "fleet-doctor/1", healthy: true, checks: [] }));
  process.exit(0);
}
if (args[0] === "fleet" && (args[1] === "up" || args[1] === "node")) {
  const kind = args[1] === "node" ? "node" : "controller";
  record({ kind, args, store: env.FACET_WORK_STORE_URL ?? null });
  if (env.FAKE_CRASH_FIRST === kind) {
    const counter = env.FAKE_CRASH_FIRST_FILE;
    let n = 0;
    try { n = Number(fs.readFileSync(counter, "utf8")) || 0; } catch {}
    if (n < 1) {
      fs.writeFileSync(counter, String(n + 1));
      setTimeout(() => process.exit(7), 20);
    }
  }
  let cycle = 0;
  const tick = () => {
    cycle += 1;
    console.log(JSON.stringify(kind === "controller"
      ? { event: "fleet_controller_tick", cycle, activeGoals: 1, driven: 1, errors: 0, at: new Date().toISOString() }
      : { event: "tick", node: "fake-node", ok: true, trigger: "interval", at: new Date().toISOString() }));
  };
  tick();
  const timer = setInterval(tick, 40);
  const bye = () => { clearInterval(timer); process.exit(0); };
  process.on("SIGTERM", bye);
  process.on("SIGINT", bye);
  await new Promise(() => {});
}
process.exit(2);
`, "utf8");

function makeConfig(name, { controller = true, node = true, nodeId = "fake-node", space = "tide" } = {}) {
  const file = path.join(tmp, `${name}.json`);
  const raw = { schema: "facet-fleet/1" };
  if (controller) raw.controller = { repo: path.join(tmp, "repo"), space, pollMs: 1000, maxSteps: 1 };
  if (node) raw.node = { node: nodeId, space, capabilities: ["linux"], projects: { facet: path.join(tmp, "ws") } };
  writeFileSync(file, JSON.stringify(raw, null, 2));
  return file;
}

function readRecords(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function waitFor(fn, { timeoutMs = 5000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

test("config launch-plan reader, role selection, facet invocation and backoff", () => {
  const file = makeConfig("info", { nodeId: "n1", space: "demo" });
  const info = readFleetConfigInfo(file);
  assert.equal(info.hasController, true);
  assert.equal(info.hasNode, true);
  assert.equal(info.node, "n1");
  assert.equal(info.space, "demo");
  assert.deepEqual(selectRoles(info, "all"), ["controller", "node"]);
  assert.deepEqual(selectRoles(info, "node"), ["node"]);

  const nodeOnly = makeConfig("node-only", { controller: false, node: true });
  assert.throws(() => selectRoles(readFleetConfigInfo(nodeOnly), "controller"), (err) => err.code === "FLEET_RUNNER_NO_ROLE");
  assert.throws(() => readFleetConfigInfo(path.join(tmp, "missing.json")), (err) => err.code === "FLEET_RUNNER_CONFIG_NOT_FOUND");
  const bad = path.join(tmp, "bad.json");
  writeFileSync(bad, JSON.stringify({ schema: "nope", controller: {} }));
  assert.throws(() => readFleetConfigInfo(bad), (err) => err.code === "FLEET_RUNNER_CONFIG_INVALID");

  assert.deepEqual(roleArgs("controller", "/x/fleet.json"), ["fleet", "up", "--config", "/x/fleet.json"]);
  assert.deepEqual(roleArgs("node", "/x/fleet.json"), ["fleet", "node", "up", "--config", "/x/fleet.json"]);
  assert.deepEqual(doctorArgs("node", "/x/fleet.json"), ["fleet", "doctor", "--config", "/x/fleet.json", "--role", "node"]);

  const cliInv = resolveFacetInvocation({ env: { WANXING_FACET_CLI: "/opt/facet.js" }, nodePath: "/usr/bin/node" });
  assert.equal(cliInv.command, "/usr/bin/node");
  assert.deepEqual(cliInv.baseArgs, ["/opt/facet.js"]);
  const binInv = resolveFacetInvocation({ env: { WANXING_FACET_BIN: "/usr/local/bin/facet" }, nodePath: "/usr/bin/node" });
  assert.equal(binInv.command, "/usr/local/bin/facet");
  const defaultInv = resolveFacetInvocation({ env: {}, nodePath: "/usr/bin/node" });
  assert.equal(defaultInv.command, "facet");

  assert.equal(restartDelay(1, { baseMs: 1000, maxMs: 30_000 }), 1000);
  assert.equal(restartDelay(2, { baseMs: 1000, maxMs: 30_000 }), 2000);
  assert.equal(restartDelay(9, { baseMs: 1000, maxMs: 30_000 }), 30_000);
});

test("doctor failure fails fast and never launches roles", async () => {
  const file = makeConfig("doctor-fail");
  const env = { ...process.env, WANXING_FACET_CLI: FAKE_CLI, FAKE_FACET_RECORD: path.join(tmp, "doctor-fail.log"), FAKE_DOCTOR_FAIL: "node" };
  const logs = [];
  const runner = createFleetRunner({
    configFile: file,
    env,
    doctorTimeoutMs: 3000,
    log: (line) => logs.push(line),
    errLog: () => {},
  });
  await assert.rejects(runner.start(), (err) => {
    assert.equal(err.code, "FLEET_RUNNER_DOCTOR_FAILED");
    assert.equal(err.details.role, "node");
    assert.equal(err.details.healthy, false);
    return true;
  });
  const snap = runner.snapshot();
  assert.equal(snap.state, "failed");
  assert.equal(snap.roles.controller.state, "pending");
  assert.equal(snap.roles.node.state, "failed");
  const records = readRecords(env.FAKE_FACET_RECORD);
  assert.deepEqual(records.map((r) => r.role), ["controller", "node"]);
  assert.equal(records.some((r) => r.kind === "controller" || r.kind === "node"), false);
  assert.ok(logs.some((line) => line.includes('"event":"runner_failed"')));
  await runner.stop();
});

test("controller + node run under one supervisor; status server auth/health; graceful stop", async () => {
  const file = makeConfig("both", { nodeId: "n-both", space: "both-space" });
  const recordFile = path.join(tmp, "both.log");
  const env = {
    ...process.env,
    WANXING_FACET_CLI: FAKE_CLI,
    FAKE_FACET_RECORD: recordFile,
    FACET_WORK_STORE_URL: "postgres://user:super-secret@127.0.0.1:5432/facet_work",
  };
  const logs = [];
  const errLogs = [];
  const runner = createFleetRunner({
    configFile: file,
    env,
    baseBackoffMs: 40,
    maxBackoffMs: 80,
    stopGraceMs: 1000,
    log: (line) => logs.push(line),
    errLog: (line) => errLogs.push(line),
  });
  await runner.start();
  await waitFor(() => {
    const snap = runner.snapshot();
    return snap.state === "running"
      && snap.roles.controller.state === "running"
      && snap.roles.node.state === "running"
      && snap.roles.controller.lastTickAt
      && snap.roles.node.lastTickAt;
  });

  const records = readRecords(recordFile);
  assert.deepEqual(records.filter((r) => r.kind === "doctor").map((r) => r.role), ["controller", "node"]);
  assert.deepEqual(records.find((r) => r.kind === "controller").args, ["fleet", "up", "--config", file]);
  assert.deepEqual(records.find((r) => r.kind === "node").args, ["fleet", "node", "up", "--config", file]);
  assert.equal(records.find((r) => r.kind === "controller").store, env.FACET_WORK_STORE_URL);
  assert.equal(records.find((r) => r.kind === "node").store, env.FACET_WORK_STORE_URL);

  const snap = runner.snapshot();
  assert.equal(snap.node, "n-both");
  assert.equal(snap.space, "both-space");
  assert.equal(snap.roles.controller.lastTick.kind, "controller");
  assert.equal(snap.roles.node.lastTick.kind, "node");
  assert.equal(JSON.stringify(snap).includes("super-secret"), false, "status snapshot must never leak env secrets");
  assert.ok(logs.some((line) => line.includes('"event":"fleet_controller_tick"')), "child stdout lines are forwarded");
  assert.ok(logs.some((line) => line.includes('"event":"role_started"')));

  const address = await runner.startStatusServer({ port: 0, host: "127.0.0.1", token: "status-tok" });
  const base = `http://127.0.0.1:${address.port}`;
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  assert.deepEqual(healthBody.roles, { controller: "running", node: "running" });

  assert.equal((await fetch(`${base}/status`)).status, 401);
  const statusRes = await fetch(`${base}/status`, { headers: { Authorization: "Bearer status-tok" } });
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json();
  assert.equal(statusBody.service, "wanxing-fleet-runner");
  assert.equal(statusBody.state, "running");
  assert.equal(statusBody.roles.node.pid > 0, true);
  assert.equal(JSON.stringify(statusBody).includes("status-tok"), false);
  assert.equal((await fetch(`${base}/other`)).status, 404);

  const stopped = await runner.stop();
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.roles.controller.state, "stopped");
  assert.equal(stopped.roles.node.state, "stopped");
  const before = readRecords(recordFile).length;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(readRecords(recordFile).length, before, "no restarts after an explicit stop");
  await assert.rejects(fetch(`${base}/status`));
  assert.ok(logs.some((line) => line.includes('"event":"runner_stopped"')));
});

test("unexpected child exit restarts with backoff and surfaces lastExit", async () => {
  const file = makeConfig("restart", { controller: false, node: true });
  const recordFile = path.join(tmp, "restart.log");
  const crashCounter = path.join(tmp, "restart.count");
  const env = {
    ...process.env,
    WANXING_FACET_CLI: FAKE_CLI,
    FAKE_FACET_RECORD: recordFile,
    FAKE_CRASH_FIRST: "node",
    FAKE_CRASH_FIRST_FILE: crashCounter,
  };
  const logs = [];
  const runner = createFleetRunner({
    configFile: file,
    roles: "node",
    env,
    baseBackoffMs: 60,
    maxBackoffMs: 120,
    log: (line) => logs.push(line),
    errLog: () => {},
  });
  await runner.start();
  await waitFor(() => {
    const snap = runner.snapshot();
    const node = snap.roles.node;
    return node.restarts >= 1 && node.state === "running" && readRecords(recordFile).filter((r) => r.kind === "node").length >= 2;
  });
  const snap = runner.snapshot();
  assert.equal(snap.roles.node.restarts, 1);
  assert.equal(snap.roles.node.lastExit.code, 7);
  assert.equal(snap.state, "running");
  assert.ok(logs.some((line) => line.includes('"event":"role_exited"') && line.includes('"role":"node"')));
  await runner.stop();
});

test("fleet status summary projection is bounded and keeps ledger counters", () => {
  assert.deepEqual(fleetStatusArgs("/x/fleet.json"), ["fleet", "status", "--config", "/x/fleet.json", "--json"]);
  const summary = summarizeFleetStatus({
    ok: true,
    schema: "fleet-status/1",
    space: "tide",
    goals: [{ status: "active" }, { status: "active" }, { status: "completed" }],
    work: { count: 12, states: { pending: 7, committed: 4, predicate_failed: 1 } },
    nodes: [
      { nodeId: "win-b", status: "online", harness: "doubao-cdp", projects: ["facet"], capabilities: ["windows"], lastSeenAgoMs: 20 },
      { nodeId: "win-a", status: "online", harness: "marvis-cdp", projects: ["fd-wire"], capabilities: ["windows"], lastSeenAgoMs: 10 },
      { nodeId: "stale-1", status: "stale" },
    ],
  }, { at: 1700000000000 });
  assert.equal(summary.schema, "wanxing-fleet-status-summary/1");
  assert.equal(summary.ok, true);
  assert.equal(summary.fetchedAt, 1700000000000);
  assert.deepEqual(summary.goals, { total: 3, byStatus: { active: 2, completed: 1 } });
  assert.deepEqual(summary.work, { count: 12, states: { pending: 7, committed: 4, predicate_failed: 1 } });
  assert.equal(summary.nodes.total, 3);
  assert.equal(summary.nodes.online, 2);
  assert.equal(summary.nodes.stale, 1);
  assert.deepEqual(summary.nodes.onlineNodes.map((n) => n.nodeId), ["win-a", "win-b"]);
  assert.equal(JSON.stringify(summary).includes("tasks"), false);

  const bad = summarizeFleetStatus({ schema: "nope" }, { at: 5 });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, "FLEET_STATUS_INVALID");
  assert.equal(bad.fetchedAt, 5);
});

test("controller runner polls facet fleet status into /status without touching the scheduler", async () => {
  const file = makeConfig("status", { controller: true, node: false });
  const recordFile = path.join(tmp, "status.log");
  const env = {
    ...process.env,
    WANXING_FACET_CLI: FAKE_CLI,
    FAKE_FACET_RECORD: recordFile,
  };
  const logs = [];
  const runner = createFleetRunner({
    configFile: file,
    env,
    fleetStatusIntervalMs: 60,
    fleetStatusInitialDelayMs: 10,
    fleetStatusTimeoutMs: 2000,
    log: (line) => logs.push(line),
    errLog: () => {},
  });
  await runner.start();
  await waitFor(() => {
    const snap = runner.snapshot();
    return snap.fleetStatus?.ok === true && snap.fleetStatus.fetchedAt > 0;
  });
  const status = runner.snapshot().fleetStatus;
  assert.equal(status.schema, "wanxing-fleet-status-summary/1");
  assert.equal(status.space, "tide");
  assert.equal(status.goals.total, 3);
  assert.equal(status.goals.byStatus.active, 1);
  assert.equal(status.work.count, 9);
  assert.equal(status.work.states.pending, 4);
  assert.equal(status.nodes.online, 2);
  assert.equal(status.nodes.stale, 1);
  assert.equal(status.nodes.onlineNodes[0].nodeId, "mac-boss");
  assert.ok(logs.some((line) => line.includes('"event":"fleet_status_refreshed"')));
  const records = readRecords(recordFile);
  const statusRecord = records.find((r) => r.kind === "status");
  assert.deepEqual(statusRecord.args, ["fleet", "status", "--config", file, "--json"]);
  await runner.stop();
  const countAfterStop = readRecords(recordFile).filter((r) => r.kind === "status").length;
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(readRecords(recordFile).filter((r) => r.kind === "status").length, countAfterStop, "status polling stops with the runner");
});

test("node-only runner never polls fleet status", async () => {
  const file = makeConfig("status-node-only", { controller: false, node: true });
  const recordFile = path.join(tmp, "status-node-only.log");
  const runner = createFleetRunner({
    configFile: file,
    env: { ...process.env, WANXING_FACET_CLI: FAKE_CLI, FAKE_FACET_RECORD: recordFile },
    fleetStatusIntervalMs: 30,
    fleetStatusInitialDelayMs: 5,
    log: () => {},
    errLog: () => {},
  });
  await runner.start();
  await waitFor(() => runner.snapshot().roles.node.lastTickAt);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(runner.snapshot().fleetStatus, null);
  assert.equal(readRecords(recordFile).some((r) => r.kind === "status"), false);
  await runner.stop();
});

test("CLI --check delegates doctor and returns structured JSON / non-zero on failure", () => {
  const file = makeConfig("cli-check");
  const ok = spawnSync(process.execPath, [RUNNER_ENTRY, "--config", file, "--role", "all", "--facet-cli", FAKE_CLI, "--check"], {
    encoding: "utf8",
    env: { ...process.env, FAKE_DOCTOR_FAIL: "" },
  });
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout.trim().split("\n").pop());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.schema, "wanxing-fleet-runner-check/1");
  assert.deepEqual(parsed.roles, ["controller", "node"]);

  const bad = spawnSync(process.execPath, [RUNNER_ENTRY, "--config", file, "--role", "node", "--facet-cli", FAKE_CLI, "--check"], {
    encoding: "utf8",
    env: { ...process.env, FAKE_DOCTOR_FAIL: "node" },
  });
  assert.equal(bad.status, 1);
  const err = JSON.parse(bad.stderr.trim().split("\n").pop());
  assert.equal(err.ok, false);
  assert.equal(err.error.code, "FLEET_RUNNER_DOCTOR_FAILED");
});

test("facade fleet-runners face parses profiles, probes live status, hides tokens, and tolerates failures", async () => {
  assert.deepEqual(parseFleetRunnerProfiles({}).profiles, []);
  const bad = parseFleetRunnerProfiles({ WANXING_FLEET_RUNNERS: "not-json" });
  assert.equal(bad.profiles.length, 0);
  assert.equal(bad.errors[0].code, "FLEET_RUNNERS_CONFIG_INVALID");
  const dup = parseFleetRunnerProfiles({
    WANXING_FLEET_RUNNERS: JSON.stringify([
      { id: "a", statusUrl: "http://127.0.0.1:9/" },
      { id: "a", statusUrl: "http://127.0.0.1:9/" },
      { id: "b", statusUrl: "ftp://example.test" },
    ]),
  });
  assert.equal(dup.profiles.length, 1);
  assert.equal(dup.errors.length, 2);
  const tokenEnvParsed = parseFleetRunnerProfiles({
    WANXING_FLEET_RUNNERS: JSON.stringify([
      { id: "env-ok", statusUrl: "http://127.0.0.1:9/", tokenEnv: "RUNNER_TOKEN_A" },
      { id: "env-empty", statusUrl: "http://127.0.0.1:9/", tokenEnv: "MISSING_TOKEN" },
    ]),
    RUNNER_TOKEN_A: "token-from-env",
  });
  assert.equal(tokenEnvParsed.profiles.length, 1);
  assert.equal(tokenEnvParsed.profiles[0].token, "token-from-env");
  assert.equal(tokenEnvParsed.errors.length, 1);
  assert.match(tokenEnvParsed.errors[0].message, /MISSING_TOKEN/);

  // Live stub runner status endpoint requiring the profile token.
  const stub = http.createServer((req, res) => {
    if (req.url === "/status" && req.headers.authorization === "Bearer secret-runner-token") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        schema: "wanxing-fleet-runner/1",
        service: "wanxing-fleet-runner",
        state: "running",
        space: "tide",
        roles: { controller: { role: "controller", state: "running", pid: 123, restarts: 0, lastTickAt: 1700000000000 } },
      }));
      return;
    }
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "status token required" }));
  });
  await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const stubPort = stub.address().port;
  test.after(() => new Promise((resolve) => stub.close(resolve)));

  // A closed port simulates an unreachable runner.
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const closedPort = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));

  const env = {
    RUNNER_STATUS_TOKEN: "secret-runner-token",
    WANXING_FLEET_RUNNERS: JSON.stringify([
      { id: "runner-ok", label: "Runner One", role: "controller", statusUrl: `http://127.0.0.1:${stubPort}`, tokenEnv: "RUNNER_STATUS_TOKEN" },
      { id: "runner-down", statusUrl: `http://127.0.0.1:${closedPort}` },
      { id: "bad-url", statusUrl: "not-a-url" },
    ]),
  };
  const app = express();
  const face = createFleetRunnersFace({
    env,
    gate: async (req, res) => {
      if (req.headers["x-test-console"] === "yes") return true;
      res.status(401).json({ error: "console required" });
      return false;
    },
    log: () => {},
  });
  face.register(app);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  test.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  assert.equal((await fetch(`${base}/api/wanxing/v1/console/fleet-runners`)).status, 401);
  const res = await fetch(`${base}/api/wanxing/v1/console/fleet-runners`, { headers: { "x-test-console": "yes" } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.schema, "wanxing-fleet-runners/1");
  assert.equal(body.runners.length, 2);
  assert.equal(body.configErrors.length, 1);
  const ok = body.runners.find((r) => r.id === "runner-ok");
  assert.equal(ok.reachable, true);
  assert.equal(ok.status.state, "running");
  assert.equal(ok.status.roles.controller.pid, 123);
  const down = body.runners.find((r) => r.id === "runner-down");
  assert.equal(down.reachable, false);
  assert.equal(down.status, null);
  assert.equal(JSON.stringify(body).includes("secret-runner-token"), false, "runner token must never reach the browser");
});

test("entrypoint guard uses pathToFileURL so Windows paths run the supervisor", () => {
  const self = fileURLToPath(import.meta.url);
  const url = pathToFileURL(self).href;
  assert.equal(isMainModule(url, self), true);
  assert.equal(isMainModule(url, `${self}.other`), false);
  assert.equal(isMainModule(url, ""), false);
});