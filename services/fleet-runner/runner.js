// ── Wanxing fleet runner (wanxing-fleet-runner/1) ────────────────────────────
//
// The Wanxing-cloud entry point for a FACET Fleet deployment. Wanxing owns the
// process lifecycle (start / restart / stop / logs / status HTTP) while every
// scheduling decision stays in the FACET CLI (`facet fleet up` / `fleet node up`)
// and the single Goal Loop + Work ledger kernel behind it.
//
// This module deliberately does NOT import FACET internals: FACET lives in a
// sibling repo and is invoked as a child process (either a globally installed
// `facet` binary or a bundled `facet.js` via WANXING_FACET_CLI), preserving the
// Wanxing borrowed-contract rule. The runner only:
//   - reads the `facet-fleet/1` config enough to know which roles to launch;
//   - runs `facet fleet doctor --role <role>` before launching unless skipped;
//   - supervises one child per role with bounded exponential restart backoff;
//   - forwards child stdout/stderr so container/ops log collection sees FACET's
//     own structured `fleet_controller_tick` / `tick` lines unchanged;
//   - exposes `/healthz` and `/status` for Wanxing console / K8s probes.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { execFile as execFileDefault, spawn as spawnDefault } from "node:child_process";

export const FLEET_RUNNER_SCHEMA = "wanxing-fleet-runner/1";
export const FLEET_CONFIG_SCHEMA = "facet-fleet/1";
export const FLEET_RUNNER_ROLES = Object.freeze(["controller", "node"]);
export const FLEET_STATUS_SUMMARY_SCHEMA = "wanxing-fleet-status-summary/1";

function runnerError(code, message, details = undefined) {
  return Object.assign(new Error(message), {
    code,
    ...(details && typeof details === "object" ? { details } : {}),
  });
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Read only what the supervisor needs from a facet-fleet/1 file. Full schema
 * validation stays in FACET's `fleet doctor` — this is a launch-plan reader,
 * not a second config validator.
 */
export function readFleetConfigInfo(configFile) {
  const file = path.resolve(String(configFile || ""));
  if (!configFile) {
    throw runnerError("FLEET_RUNNER_CONFIG_REQUIRED", "fleet config file is required");
  }
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw runnerError("FLEET_RUNNER_CONFIG_NOT_FOUND", `fleet config not found: ${file}`, { file });
    }
    throw runnerError("FLEET_RUNNER_CONFIG_READ_FAILED", `cannot read fleet config: ${err?.message || err}`, { file });
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw runnerError("FLEET_RUNNER_CONFIG_INVALID", `fleet config is not valid JSON: ${err?.message || err}`, { file });
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw runnerError("FLEET_RUNNER_CONFIG_INVALID", "fleet config must be a JSON object", { file });
  }
  if (raw.schema !== FLEET_CONFIG_SCHEMA) {
    throw runnerError(
      "FLEET_RUNNER_CONFIG_INVALID",
      `fleet config schema must be '${FLEET_CONFIG_SCHEMA}'`,
      { file, actual: raw.schema ?? null },
    );
  }
  const hasController = Boolean(raw.controller && typeof raw.controller === "object" && !Array.isArray(raw.controller));
  const hasNode = Boolean(raw.node && typeof raw.node === "object" && !Array.isArray(raw.node));
  if (!hasController && !hasNode) {
    throw runnerError("FLEET_RUNNER_CONFIG_INVALID", "fleet config needs a controller or node section", { file });
  }
  return {
    file,
    hasController,
    hasNode,
    node: nonEmpty(raw.node?.node),
    space: nonEmpty(raw.node?.space) ?? nonEmpty(raw.controller?.space),
  };
}

export function selectRoles(info, requested = "all") {
  const wanted = requested === undefined || requested === null || requested === "" ? "all" : String(requested);
  if (!["all", "controller", "node"].includes(wanted)) {
    throw runnerError("FLEET_RUNNER_ROLE_INVALID", "--role must be controller|node|all", { role: wanted });
  }
  const roles = [];
  if ((wanted === "all" || wanted === "controller") && info.hasController) roles.push("controller");
  if ((wanted === "all" || wanted === "node") && info.hasNode) roles.push("node");
  if (!roles.length) {
    throw runnerError(
      "FLEET_RUNNER_NO_ROLE",
      `fleet config has no runnable role for request '${wanted}'`,
      { requested: wanted, hasController: info.hasController, hasNode: info.hasNode },
    );
  }
  return roles;
}

/**
 * Decide how to execute the FACET CLI.
 *   WANXING_FACET_CLI=/path/to/facet.js  → run with the current node binary
 *   WANXING_FACET_BIN=/path/to/facet     → run that executable directly
 *   default                               → `facet` on PATH
 */
export function resolveFacetInvocation({ env = process.env, nodePath = process.execPath } = {}) {
  const cli = nonEmpty(env?.WANXING_FACET_CLI);
  if (cli) {
    return {
      command: nonEmpty(env?.WANXING_NODE_BIN) ?? nodePath ?? "node",
      baseArgs: [path.resolve(cli)],
      kind: "cli-js",
    };
  }
  return {
    command: nonEmpty(env?.WANXING_FACET_BIN) ?? "facet",
    baseArgs: [],
    kind: "binary",
  };
}

export function roleArgs(role, configFile) {
  if (role === "controller") return ["fleet", "up", "--config", configFile];
  if (role === "node") return ["fleet", "node", "up", "--config", configFile];
  throw runnerError("FLEET_RUNNER_ROLE_INVALID", `unknown role: ${role}`, { role });
}

export function doctorArgs(role, configFile) {
  return ["fleet", "doctor", "--config", configFile, "--role", role];
}

export function fleetStatusArgs(configFile) {
  return ["fleet", "status", "--config", configFile, "--json"];
}

function fleetStatusError(code, message, at) {
  return {
    schema: FLEET_STATUS_SUMMARY_SCHEMA,
    ok: false,
    fetchedAt: at,
    error: { code, message },
  };
}

/**
 * Reduce `facet fleet status --json` (fleet-status/1) to the small, bounded
 * read-face summary embedded in the runner /status payload. The scheduler
 * remains FACET's; this only projects ledger counts and node liveness for the
 * Wanxing console and deliberately drops the 50-task sample.
 */
export function summarizeFleetStatus(payload, { at = Date.now() } = {}) {
  const fetchedAt = Number.isFinite(Number(at)) ? Number(at) : Date.now();
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return fleetStatusError("FLEET_STATUS_INVALID", "fleet status payload must be an object", fetchedAt);
  }
  if (payload.schema !== "fleet-status/1" || payload.ok !== true) {
    return fleetStatusError(
      "FLEET_STATUS_INVALID",
      `unexpected fleet status payload (schema=${payload.schema ?? "missing"}, ok=${String(payload.ok)})`,
      fetchedAt,
    );
  }
  const goals = Array.isArray(payload.goals) ? payload.goals : [];
  const goalsByStatus = {};
  for (const goal of goals) {
    const status = typeof goal?.status === "string" && goal.status.trim() ? goal.status.trim() : "unknown";
    goalsByStatus[status] = (goalsByStatus[status] ?? 0) + 1;
  }
  const rawStates = payload.work?.states && typeof payload.work.states === "object" && !Array.isArray(payload.work.states)
    ? payload.work.states
    : {};
  const workStates = {};
  for (const [key, value] of Object.entries(rawStates)) {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) workStates[String(key)] = Math.floor(n);
  }
  const nodes = Array.isArray(payload.nodes) ? payload.nodes : [];
  let online = 0;
  let stale = 0;
  const onlineNodes = [];
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const status = typeof node.status === "string" ? node.status : "unknown";
    if (status === "online") {
      online += 1;
      const lastSeenAgoMs = Number(node.lastSeenAgoMs);
      onlineNodes.push({
        nodeId: String(node.nodeId ?? "unknown"),
        harness: typeof node.harness === "string" && node.harness ? node.harness : null,
        projects: Array.isArray(node.projects) ? node.projects.map(String).slice(0, 8) : [],
        capabilities: Array.isArray(node.capabilities) ? node.capabilities.map(String).slice(0, 8) : [],
        lastSeenAgoMs: Number.isFinite(lastSeenAgoMs) ? Math.max(0, Math.round(lastSeenAgoMs)) : null,
      });
    } else if (status === "stale") {
      stale += 1;
    }
  }
  onlineNodes.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  const workCount = Number(payload.work?.count);
  return {
    schema: FLEET_STATUS_SUMMARY_SCHEMA,
    ok: true,
    fetchedAt,
    space: typeof payload.space === "string" && payload.space ? payload.space : null,
    goals: {
      total: goals.length,
      byStatus: goalsByStatus,
    },
    work: {
      count: Number.isFinite(workCount) && workCount >= 0 ? Math.floor(workCount) : 0,
      states: workStates,
    },
    nodes: {
      total: nodes.length,
      online,
      stale,
      onlineNodes: onlineNodes.slice(0, 20),
    },
  };
}

export function restartDelay(attempt, { baseMs = 1000, maxMs = 30_000 } = {}) {
  const n = Math.max(1, Math.floor(Number(attempt) || 1));
  const base = Math.max(1, Number(baseMs) || 1000);
  const cap = Math.max(base, Number(maxMs) || 30_000);
  return Math.min(cap, base * 2 ** Math.min(n - 1, 20));
}

function lastJsonLine(text) {
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === "object") return parsed;
    } catch { /* not JSON — keep scanning backwards */ }
  }
  return null;
}

function safeChecks(checks) {
  if (!Array.isArray(checks)) return null;
  return checks.map((item) => ({
    id: item?.id ?? null,
    ok: Boolean(item?.ok),
    severity: item?.severity ?? "error",
    message: typeof item?.message === "string" ? item.message : "",
  }));
}

function spawnOptions(env, command) {
  return {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    // Windows global installs expose `facet.cmd`; direct spawn needs a shell
    // for those shims. On POSIX (the cloud runner) we always spawn directly.
    shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(String(command || "")),
  };
}

/**
 * Run `facet fleet doctor` for one role and resolve with its structured payload.
 * Rejects with FLEET_RUNNER_DOCTOR_FAILED on a non-zero exit / unhealthy
 * payload, and FLEET_RUNNER_DOCTOR_TIMEOUT after timeoutMs.
 */
export function runDoctorForRole({
  facet,
  role,
  file,
  env = process.env,
  spawnImpl = spawnDefault,
  timeoutMs = 60_000,
  now = Date.now,
} = {}) {
  return new Promise((resolve, reject) => {
    const args = [...(facet.baseArgs ?? []), ...doctorArgs(role, file)];
    let child;
    try {
      child = spawnImpl(facet.command, args, spawnOptions(env, facet.command));
    } catch (err) {
      reject(runnerError("FLEET_RUNNER_DOCTOR_FAILED", `cannot spawn fleet doctor for ${role}: ${err?.message || err}`, { role }));
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* best effort */ }
      finish(() => reject(runnerError("FLEET_RUNNER_DOCTOR_TIMEOUT", `fleet doctor timed out for ${role} after ${timeoutMs}ms`, { role, timeoutMs })));
    }, Math.max(1, Number(timeoutMs) || 60_000));
    timer.unref?.();
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk) => { stdout = `${stdout}${chunk}`.slice(-200_000); });
    child.stderr?.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-20_000); });
    child.on("error", (err) => {
      finish(() => reject(runnerError("FLEET_RUNNER_DOCTOR_FAILED", `fleet doctor failed to launch for ${role}: ${err?.message || err}`, { role })));
    });
    child.on("close", (code, signal) => {
      finish(() => {
        const payload = lastJsonLine(stdout);
        const healthy = code === 0 && payload?.healthy !== false;
        if (!healthy) {
          reject(runnerError(
            "FLEET_RUNNER_DOCTOR_FAILED",
            `fleet doctor failed for ${role} (exit ${code ?? signal ?? "unknown"})`,
            {
              role,
              code: code ?? null,
              signal: signal ?? null,
              healthy: payload?.healthy ?? null,
              checks: safeChecks(payload?.checks),
              stderr: stderr.trim().slice(0, 2000),
              at: now(),
            },
          ));
          return;
        }
        resolve({
          healthy: true,
          role,
          checks: safeChecks(payload?.checks) ?? [],
          at: now(),
        });
      });
    });
  });
}

export async function checkFleetConfig({
  configFile,
  roles = "all",
  facet = null,
  env = process.env,
  spawnImpl = spawnDefault,
  doctorTimeoutMs = 60_000,
  now = Date.now,
} = {}) {
  const info = readFleetConfigInfo(configFile);
  const selected = selectRoles(info, roles);
  const facetInv = facet ?? resolveFacetInvocation({ env });
  const results = [];
  for (const role of selected) {
    results.push(await runDoctorForRole({
      facet: facetInv,
      role,
      file: info.file,
      env,
      spawnImpl,
      timeoutMs: doctorTimeoutMs,
      now,
    }));
  }
  return {
    schema: "wanxing-fleet-runner-check/1",
    ok: true,
    configFile: info.file,
    node: info.node,
    space: info.space,
    roles: selected,
    results,
  };
}

/**
 * Create the process supervisor (no processes are spawned until start()).
 */
export function createFleetRunner({
  configFile,
  roles = "all",
  facet = null,
  env = process.env,
  spawnImpl = spawnDefault,
  skipDoctor = false,
  doctorTimeoutMs = 60_000,
  baseBackoffMs = 1000,
  maxBackoffMs = 30_000,
  stopGraceMs = 5000,
  startupStableMs = 60_000,
  fleetStatusIntervalMs = 30_000,
  fleetStatusInitialDelayMs = 2000,
  fleetStatusTimeoutMs = 10_000,
  now = Date.now,
  log = (line) => console.log(line),
  errLog = (line) => console.error(line),
} = {}) {
  const info = readFleetConfigInfo(configFile);
  const selected = selectRoles(info, roles);
  const facetInv = facet ?? resolveFacetInvocation({ env });

  const state = {
    schema: FLEET_RUNNER_SCHEMA,
    service: "wanxing-fleet-runner",
    state: "idle",
    configFile: info.file,
    node: info.node,
    space: info.space,
    roles: Object.fromEntries(selected.map((role) => [
      role,
      {
        role,
        state: "pending",
        pid: null,
        startedAt: null,
        restarts: 0,
        consecutiveFailures: 0,
        lastStartAt: null,
        lastExit: null,
        lastTickAt: null,
        lastTick: null,
        lastStdoutAt: null,
        lastStderrAt: null,
        lastError: null,
        nextRestartAt: null,
        doctor: null,
      },
    ])),
    startedAt: null,
    stoppedAt: null,
    updatedAt: now(),
    fleetStatus: null,
  };

  let started = false;
  let stopping = false;
  const children = new Map();
  const restartTimers = new Map();
  let fleetStatusTimer = null;
  let fleetStatusInFlight = false;
  let lastFleetStatusError = null;
  let statusServer = null;
  let statusAddress = null;

  function emit(event, extra = {}) {
    state.updatedAt = now();
    const line = {
      schema: FLEET_RUNNER_SCHEMA,
      service: "wanxing-fleet-runner",
      event,
      at: new Date(now()).toISOString(),
      state: state.state,
      ...extra,
    };
    if (typeof log === "function") log(JSON.stringify(line));
  }

  function snapshot() {
    return {
      ...state,
      updatedAt: now(),
      roles: Object.fromEntries(Object.entries(state.roles).map(([role, rs]) => [role, { ...rs }])),
    };
  }

  function allRunning() {
    return selected.every((role) => state.roles[role]?.state === "running");
  }

  function refreshState() {
    if (!started || stopping) return;
    state.state = allRunning() ? "running" : "degraded";
    state.updatedAt = now();
  }

  function clearRestartTimer(role) {
    const timer = restartTimers.get(role);
    if (timer) clearTimeout(timer);
    restartTimers.delete(role);
  }

  function scheduleRestart(role, rs) {
    if (stopping) return;
    const delay = restartDelay(rs.consecutiveFailures, { baseMs: baseBackoffMs, maxMs: maxBackoffMs });
    rs.state = "backoff";
    rs.nextRestartAt = now() + delay;
    refreshState();
    emit("role_exited", {
      role,
      code: rs.lastExit?.code ?? null,
      signal: rs.lastExit?.signal ?? null,
      error: rs.lastError,
      restarts: rs.restarts,
      restartInMs: delay,
    });
    clearRestartTimer(role);
    const timer = setTimeout(() => {
      restartTimers.delete(role);
      if (!stopping) spawnRole(role);
    }, delay);
    timer.unref?.();
    restartTimers.set(role, timer);
  }

  function handleLine(role, line) {
    const rs = state.roles[role];
    if (!rs) return;
    rs.lastStdoutAt = now();
    // Forward FACET's structured lines raw: operators' log parsers rely on the
    // `fleet_controller_tick` / `tick` contract and should not need to unwrap.
    if (typeof log === "function") log(line);
    let parsed;
    try { parsed = JSON.parse(line); } catch { return; }
    if (!parsed || typeof parsed !== "object") return;
    if (parsed.event === "fleet_controller_tick") {
      rs.lastTickAt = now();
      rs.lastTick = {
        kind: "controller",
        cycle: parsed.cycle ?? null,
        activeGoals: parsed.activeGoals ?? null,
        driven: parsed.driven ?? null,
        errors: parsed.errors ?? null,
        at: parsed.at ?? null,
      };
    } else if (parsed.event === "tick") {
      rs.lastTickAt = now();
      rs.lastTick = {
        kind: "node",
        node: parsed.node ?? null,
        ok: parsed.ok === true,
        trigger: parsed.trigger ?? null,
        at: parsed.at ?? null,
      };
    } else if (parsed.event === "up") {
      rs.lastTickAt = rs.lastTickAt ?? now();
      rs.lastTick = {
        kind: "node",
        node: parsed.node ?? null,
        ok: true,
        event: "up",
        at: parsed.at ?? null,
      };
    }
  }

  function handleExit(role, code, signal, err = null) {
    const rs = state.roles[role];
    if (!rs) return;
    const uptime = rs.startedAt ? Math.max(0, now() - rs.startedAt) : 0;
    rs.pid = null;
    rs.startedAt = null;
    rs.nextRestartAt = null;
    rs.lastExit = {
      code: code ?? null,
      signal: signal ?? null,
      at: now(),
      ...(err ? { error: String(err?.message || err) } : {}),
    };
    if (err) rs.lastError = String(err?.message || err);

    if (stopping) {
      rs.state = "stopped";
      emit("role_stopped", { role, code: code ?? null, signal: signal ?? null });
      return;
    }
    if (!started) {
      rs.state = "failed";
      return;
    }
    rs.consecutiveFailures = uptime >= startupStableMs ? 1 : (rs.consecutiveFailures ?? 0) + 1;
    rs.restarts = (rs.restarts ?? 0) + 1;
    scheduleRestart(role, rs);
  }

  function spawnRole(role) {
    if (stopping) return;
    const rs = state.roles[role];
    if (!rs) return;
    clearRestartTimer(role);
    rs.state = "starting";
    rs.pid = null;
    rs.nextRestartAt = null;
    rs.lastStartAt = now();
    const args = [...(facetInv.baseArgs ?? []), ...roleArgs(role, info.file)];
    let child;
    try {
      child = spawnImpl(facetInv.command, args, spawnOptions(env, facetInv.command));
    } catch (err) {
      handleExit(role, null, null, err);
      return;
    }
    children.set(role, child);
    let exited = false;

    child.on("spawn", () => {
      if (children.get(role) !== child || stopping) return;
      rs.state = "running";
      rs.pid = child.pid ?? null;
      rs.startedAt = now();
      rs.lastError = null;
      rs.consecutiveFailures = 0;
      rs.nextRestartAt = null;
      refreshState();
      emit("role_started", { role, pid: child.pid ?? null });
    });

    let stdoutRl = null;
    if (child.stdout) {
      stdoutRl = readline.createInterface({ input: child.stdout });
      stdoutRl.on("line", (line) => {
        if (children.get(role) !== child) return;
        if (line.length > 0) handleLine(role, line);
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding?.("utf8");
      child.stderr.on("data", (chunk) => {
        rs.lastStderrAt = now();
        const text = String(chunk).replace(/\r?\n$/, "");
        if (text && typeof errLog === "function") errLog(`[fleet-runner:${role}] ${text}`);
      });
    }

    const finish = (code, signal, err = null) => {
      if (exited) return;
      exited = true;
      try { stdoutRl?.close(); } catch { /* ignore */ }
      if (children.get(role) === child) children.delete(role);
      handleExit(role, code, signal, err);
    };
    child.on("error", (err) => {
      // A spawn error has no pid and no later close event on some platforms.
      if (!child.pid) finish(null, null, err);
      else rs.lastError = String(err?.message || err);
    });
    child.on("close", (code, signal) => finish(code, signal));
  }

  function clearFleetStatusTimer() {
    if (fleetStatusTimer) clearTimeout(fleetStatusTimer);
    fleetStatusTimer = null;
  }

  function scheduleFleetStatus(delayMs = fleetStatusIntervalMs) {
    if (stopping || fleetStatusTimer || !selected.includes("controller")) return;
    const interval = Number(fleetStatusIntervalMs);
    if (!(interval > 0)) return;
    const delay = Number.isFinite(Number(delayMs)) && Number(delayMs) >= 0 ? Number(delayMs) : interval;
    const timer = setTimeout(() => {
      fleetStatusTimer = null;
      void refreshFleetStatus();
    }, delay);
    timer.unref?.();
    fleetStatusTimer = timer;
  }

  async function refreshFleetStatus() {
    if (stopping || fleetStatusInFlight || !selected.includes("controller")) return;
    const interval = Number(fleetStatusIntervalMs);
    if (!(interval > 0)) return;
    fleetStatusInFlight = true;
    const startedAt = now();
    try {
      const stdout = await new Promise((resolve, reject) => {
        const args = [...(facetInv.baseArgs ?? []), ...fleetStatusArgs(info.file)];
        execFileDefault(facetInv.command, args, {
          env,
          encoding: "utf8",
          timeout: Math.max(1000, Number(fleetStatusTimeoutMs) || 10_000),
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
        }, (err, out, errOut) => {
          if (err) {
            const timedOut = err.killed === true || err.code === "ETIMEDOUT";
            const detail = String(errOut || err.message || err).trim().split(/\r?\n/).pop().slice(0, 200);
            reject(runnerError(
              timedOut ? "FLEET_RUNNER_STATUS_TIMEOUT" : "FLEET_RUNNER_STATUS_FAILED",
              `fleet status failed: ${detail || `exit ${err.code ?? "unknown"}`}`,
            ));
            return;
          }
          resolve(String(out || ""));
        });
      });
      if (stopping) return;
      const parsed = lastJsonLine(stdout);
      if (!parsed) {
        throw runnerError("FLEET_RUNNER_STATUS_INVALID", "fleet status did not print a JSON payload");
      }
      const summary = summarizeFleetStatus(parsed, { at: now() });
      state.fleetStatus = summary;
      if (summary.ok) {
        lastFleetStatusError = null;
        emit("fleet_status_refreshed", {
          space: summary.space,
          goals: summary.goals,
          work: summary.work,
          nodes: { total: summary.nodes.total, online: summary.nodes.online, stale: summary.nodes.stale },
          durationMs: Math.max(0, now() - startedAt),
        });
      } else {
        const message = summary.error?.message || "invalid fleet status payload";
        if (message !== lastFleetStatusError) {
          lastFleetStatusError = message;
          emit("fleet_status_invalid", { message });
        }
      }
    } catch (err) {
      if (stopping) return;
      const code = err?.code ?? "FLEET_RUNNER_STATUS_FAILED";
      const message = String(err?.message || err);
      state.fleetStatus = fleetStatusError(code, message, now());
      if (message !== lastFleetStatusError) {
        lastFleetStatusError = message;
        emit("fleet_status_failed", { code, message });
      }
    } finally {
      fleetStatusInFlight = false;
      if (!stopping) {
        state.updatedAt = now();
        scheduleFleetStatus(fleetStatusIntervalMs);
      }
    }
  }

  async function start() {
    if (started) return snapshot();
    if (stopping) throw runnerError("FLEET_RUNNER_STOPPING", "runner is stopping");
    state.state = "starting";
    state.startedAt = now();
    state.stoppedAt = null;
    emit("runner_starting", { roles: selected });
    try {
      for (const role of selected) {
        if (skipDoctor) {
          state.roles[role].doctor = { skipped: true, at: now() };
          continue;
        }
        state.roles[role].state = "doctor";
        const result = await runDoctorForRole({
          facet: facetInv,
          role,
          file: info.file,
          env,
          spawnImpl,
          timeoutMs: doctorTimeoutMs,
          now,
        });
        state.roles[role].doctor = result;
      }
    } catch (err) {
      const failedRole = err?.details?.role ?? null;
      for (const role of selected) {
        const rs = state.roles[role];
        if (rs?.state === "doctor") rs.state = failedRole === role ? "failed" : "pending";
      }
      state.state = "failed";
      state.stoppedAt = now();
      state.updatedAt = now();
      emit("runner_failed", {
        error: {
          code: err?.code ?? "FLEET_RUNNER_START_FAILED",
          message: String(err?.message ?? err),
          ...(err?.details && typeof err.details === "object" ? { details: err.details } : {}),
        },
      });
      throw err;
    }
    started = true;
    for (const role of selected) {
      state.roles[role].state = "starting";
      spawnRole(role);
    }
    refreshState();
    if (selected.includes("controller") && Number(fleetStatusIntervalMs) > 0) {
      scheduleFleetStatus(fleetStatusInitialDelayMs);
    }
    return snapshot();
  }

  async function stop() {
    if (state.state === "stopped") return snapshot();
    if (stopping) return snapshot();
    stopping = true;
    state.state = "stopping";
    state.updatedAt = now();
    emit("runner_stopping");
    clearFleetStatusTimer();
    for (const role of selected) {
      clearRestartTimer(role);
      const rs = state.roles[role];
      if (rs && rs.state === "backoff") rs.state = "stopping";
    }
    const waits = [];
    for (const [role, child] of [...children.entries()]) {
      const rs = state.roles[role];
      if (rs && rs.state !== "stopped") rs.state = "stopping";
      waits.push(new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(killTimer);
          resolve();
        };
        const killTimer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* best effort */ }
          // Don't hang forever if even SIGKILL cannot produce a close event.
          setTimeout(finish, 500).unref?.();
        }, Math.max(1, Number(stopGraceMs) || 5000));
        killTimer.unref?.();
        child.once("close", finish);
        try {
          if (!child.kill("SIGTERM")) finish();
        } catch {
          finish();
        }
      }));
    }
    await Promise.all(waits);
    for (const role of selected) {
      const rs = state.roles[role];
      if (rs) {
        rs.state = "stopped";
        rs.pid = null;
        rs.startedAt = null;
        rs.nextRestartAt = null;
      }
    }
    if (statusServer) {
      const server = statusServer;
      statusServer = null;
      statusAddress = null;
      await new Promise((resolve) => server.close(() => resolve()));
    }
    state.state = "stopped";
    state.stoppedAt = now();
    state.updatedAt = now();
    emit("runner_stopped");
    return snapshot();
  }

  function healthPayload() {
    const healthy = state.state === "running" && allRunning();
    return {
      ok: healthy,
      schema: `${FLEET_RUNNER_SCHEMA}#health`,
      service: "wanxing-fleet-runner",
      state: state.state,
      roles: Object.fromEntries(selected.map((role) => [role, state.roles[role]?.state ?? "unknown"])),
      at: new Date(now()).toISOString(),
    };
  }

  async function startStatusServer({ port = 3201, host = "127.0.0.1", token = null } = {}) {
    if (statusServer) return statusAddress;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://localhost");
      const send = (status, body) => {
        const text = JSON.stringify(body);
        res.writeHead(status, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "content-length": Buffer.byteLength(text),
        });
        res.end(text);
      };
      if (req.method !== "GET") return send(405, { error: "method not allowed" });
      if (url.pathname === "/healthz") {
        const payload = healthPayload();
        return send(payload.ok ? 200 : 503, payload);
      }
      if (url.pathname === "/status") {
        if (token) {
          const auth = String(req.headers.authorization || "");
          if (auth !== `Bearer ${token}`) return send(401, { error: "status token required" });
        }
        return send(200, snapshot());
      }
      return send(404, { error: "not found" });
    });
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(runnerError("FLEET_RUNNER_STATUS_LISTEN_FAILED", `cannot listen on ${host}:${port}: ${err?.message || err}`, { host, port }));
      server.once("error", onError);
      server.listen(port, host, () => {
        server.off("error", onError);
        resolve();
      });
    });
    statusServer = server;
    statusAddress = { host, port: server.address()?.port ?? port };
    return statusAddress;
  }

  return {
    state,
    start,
    stop,
    snapshot,
    healthPayload,
    startStatusServer,
    statusAddress: () => statusAddress,
    configInfo: () => ({ ...info }),
    roles: () => [...selected],
    facet: () => ({ ...facetInv, baseArgs: [...(facetInv.baseArgs ?? [])] }),
  };
}