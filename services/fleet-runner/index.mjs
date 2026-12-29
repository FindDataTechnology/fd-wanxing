#!/usr/bin/env node
// ── Wanxing fleet runner entrypoint ──────────────────────────────────────────
//
//   node services/fleet-runner/index.mjs --config ./fleet.json [--role all]
//   WANXING_FACET_CLI=/path/to/facet.js node services/fleet-runner/index.mjs \
//     --config ./fleet.json --status-port 3201
//
// Runs as a Wanxing-managed cloud/local service. FACET CLI owns the Goal Loop
// and Work ledger kernel; this process only supervises `facet fleet up` /
// `facet fleet node up`, exposes /healthz and /status, and forwards logs.

import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkFleetConfig, createFleetRunner, resolveFacetInvocation } from "./runner.js";

const USAGE = [
  "usage: node services/fleet-runner/index.mjs [options]",
  "",
  "  --config <path>        facet-fleet/1 config (default WANXING_FLEET_CONFIG > FACET_FLEET_CONFIG > ~/.facet/fleet.json)",
  "  --role <role>          controller | node | all (default all)",
  "  --facet-cli <file>     path to a bundled facet.js (requires node)",
  "  --facet-bin <cmd>      facet executable name/path (default `facet` on PATH)",
  "  --skip-doctor          skip `facet fleet doctor` before launch",
  "  --check                run doctor only, print JSON, exit 0/1",
  "  --status-host <host>   status server bind host (default 127.0.0.1)",
  "  --status-port <port>   status server port (default 3201; 0 = ephemeral)",
  "  --status-token <tok>   require Bearer token on /status (recommended off-localhost)",
  "  --no-status            do not start the status HTTP server",
  "  --help                 show this help",
].join("\n");

function parseArgs(argv) {
  const flags = { _: [] };
  const valueFlags = new Set([
    "config", "role", "facet-cli", "facet-bin",
    "status-host", "status-port", "status-token",
  ]);
  const boolFlags = new Set(["skip-doctor", "check", "no-status", "help"]);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      flags._.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    const name = (eq >= 0 ? token.slice(2, eq) : token.slice(2));
    if (boolFlags.has(name)) {
      flags[name] = eq >= 0 ? token.slice(eq + 1) !== "false" : true;
      continue;
    }
    if (!valueFlags.has(name)) {
      throw Object.assign(new Error(`unknown option --${name}`), { code: "USAGE", exitCode: 2 });
    }
    let value;
    if (eq >= 0) value = token.slice(eq + 1);
    else if (i + 1 < argv.length) {
      value = argv[i + 1];
      i += 1;
    } else {
      throw Object.assign(new Error(`--${name} requires a value`), { code: "USAGE", exitCode: 2 });
    }
    flags[name] = value;
  }
  return flags;
}

function parseMsEnv(env, name, fallback) {
  const raw = typeof env?.[name] === "string" ? env[name].trim() : "";
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function parsePort(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw Object.assign(new Error(`invalid status port: ${value}`), { code: "USAGE", exitCode: 2 });
  }
  return n;
}

function errorLine(err) {
  return JSON.stringify({
    schema: "wanxing-fleet-runner-error/1",
    ok: false,
    error: {
      code: err?.code ?? "FLEET_RUNNER_ERROR",
      message: String(err?.message ?? err),
      ...(err?.details && typeof err.details === "object" ? { details: err.details } : {}),
    },
  });
}

function resolveConfigPath(flags, env) {
  if (flags.config) return path.resolve(String(flags.config));
  for (const key of ["WANXING_FLEET_CONFIG", "FACET_FLEET_CONFIG"]) {
    const value = typeof env?.[key] === "string" ? env[key].trim() : "";
    if (value) return path.resolve(value);
  }
  return path.join(os.homedir(), ".facet", "fleet.json");
}

function facetFromFlags(flags, env) {
  if (flags["facet-cli"]) {
    return { command: process.execPath, baseArgs: [path.resolve(String(flags["facet-cli"]))], kind: "cli-js" };
  }
  if (flags["facet-bin"]) {
    return { command: String(flags["facet-bin"]), baseArgs: [], kind: "binary" };
  }
  return resolveFacetInvocation({ env });
}

async function main(argv = process.argv.slice(2)) {
  let flags;
  try {
    flags = parseArgs(argv);
  } catch (err) {
    console.error(errorLine(err));
    console.error(USAGE);
    return err?.exitCode ?? 2;
  }
  if (flags.help) {
    console.log(USAGE);
    return 0;
  }
  const env = process.env;
  const configFile = resolveConfigPath(flags, env);
  const role = flags.role ? String(flags.role) : "all";
  const facet = facetFromFlags(flags, env);

  if (flags.check) {
    try {
      const out = await checkFleetConfig({
        configFile,
        roles: role,
        facet,
        env,
        now: Date.now,
      });
      console.log(JSON.stringify(out));
      return 0;
    } catch (err) {
      console.error(errorLine(err));
      return err?.code === "USAGE" ? 2 : 1;
    }
  }

  let statusPort = null;
  let statusHost = null;
  let statusToken = null;
  if (!flags["no-status"]) {
    try {
      statusPort = parsePort(
        flags["status-port"] ?? env.WANXING_FLEET_RUNNER_STATUS_PORT,
        3201,
      );
      statusHost = String(flags["status-host"] ?? env.WANXING_FLEET_RUNNER_STATUS_HOST ?? "127.0.0.1");
      statusToken = flags["status-token"] ?? env.WANXING_FLEET_RUNNER_STATUS_TOKEN ?? null;
    } catch (err) {
      console.error(errorLine(err));
      return err?.exitCode ?? 2;
    }
  }

  let runner;
  try {
    runner = createFleetRunner({
      configFile,
      roles: role,
      facet,
      env,
      skipDoctor: Boolean(flags["skip-doctor"]),
      fleetStatusIntervalMs: parseMsEnv(env, "WANXING_FLEET_RUNNER_FLEET_STATUS_MS", 30_000),
      log: (line) => console.log(line),
      errLog: (line) => console.error(line),
    });
    await runner.start();
    if (statusPort !== null) {
      const address = await runner.startStatusServer({
        port: statusPort,
        host: statusHost,
        token: statusToken,
      });
      console.log(JSON.stringify({
        schema: "wanxing-fleet-runner/1",
        event: "status_listening",
        at: new Date().toISOString(),
        host: address.host,
        port: address.port,
        auth: Boolean(statusToken),
      }));
    }
  } catch (err) {
    console.error(errorLine(err));
    try { await runner?.stop(); } catch { /* ignore */ }
    return err?.code === "USAGE" ? 2 : 1;
  }

  let requestedSignal = null;
  await new Promise((resolve) => {
    const onSignal = (signal) => {
      if (requestedSignal) return;
      requestedSignal = signal;
      resolve();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  });
  await runner.stop();
  return 0;
}

// Compare via pathToFileURL: `file://${argv[1]}` never matches on Windows
// (`C:\facet\...` vs `file:///C:/facet/...`), so the supervisor silently exited
// 0 without starting any role under Task Scheduler (measured 2026-12-29).
export function isMainModule(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return metaUrl === pathToFileURL(path.resolve(argv1)).href;
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch((err) => {
      console.error(errorLine(err));
      process.exitCode = 1;
    });
}

export { main, parseArgs, resolveConfigPath };