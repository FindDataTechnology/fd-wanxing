// ── Fleet runners console read face ──────────────────────────────────────────
//
// A thin, read-only bridge between the Wanxing console and independently
// deployed `wanxing-fleet-runner` processes. Runner profiles are static
// deployment configuration (WANXING_FLEET_RUNNERS JSON array); no runner
// state is persisted or duplicated here — every response is a live status
// probe of each runner's `/status` endpoint. Tokens stay server-side and never
// appear in the response.

import express from "express";
import { fetchWithTimeout, timeoutFromEnv } from "./lib/fetchWithTimeout.js";

export const FLEET_RUNNERS_SCHEMA = "wanxing-fleet-runners/1";

function profileError(code, message, details = {}) {
  return { code, message, ...details };
}

function normalizeStatusUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return { error: "missing statusUrl" };
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { error: "statusUrl must be an absolute URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { error: "statusUrl must be http(s)" };
  }
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return { url: parsed.toString().replace(/\/+$/, "") };
}

/**
 * Parse WANXING_FLEET_RUNNERS. Malformed entries are reported in `errors` and
 * skipped rather than crashing the facade — one bad row must not hide the
 * healthy runners.
 */
export function parseFleetRunnerProfiles(env = process.env) {
  const raw = typeof env?.WANXING_FLEET_RUNNERS === "string" ? env.WANXING_FLEET_RUNNERS.trim() : "";
  const profiles = [];
  const errors = [];
  if (!raw) return { profiles, errors };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    errors.push(profileError("FLEET_RUNNERS_CONFIG_INVALID", `WANXING_FLEET_RUNNERS is not valid JSON: ${err?.message || err}`));
    return { profiles, errors };
  }
  if (!Array.isArray(parsed)) {
    errors.push(profileError("FLEET_RUNNERS_CONFIG_INVALID", "WANXING_FLEET_RUNNERS must be a JSON array"));
    return { profiles, errors };
  }
  const seen = new Set();
  parsed.forEach((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push(profileError("FLEET_RUNNERS_CONFIG_INVALID", `entry ${index} must be an object`, { index }));
      return;
    }
    const id = String(item.id ?? "").trim();
    if (!id) {
      errors.push(profileError("FLEET_RUNNERS_CONFIG_INVALID", `entry ${index} needs an id`, { index }));
      return;
    }
    if (seen.has(id)) {
      errors.push(profileError("FLEET_RUNNERS_CONFIG_INVALID", `duplicate runner id: ${id}`, { index, id }));
      return;
    }
    const urlInfo = normalizeStatusUrl(item.statusUrl ?? item.url);
    if (urlInfo.error) {
      errors.push(profileError("FLEET_RUNNERS_CONFIG_INVALID", `runner ${id}: ${urlInfo.error}`, { index, id }));
      return;
    }
    const role = String(item.role ?? "all").trim();
    if (!["controller", "node", "all"].includes(role)) {
      errors.push(profileError("FLEET_RUNNERS_CONFIG_INVALID", `runner ${id}: role must be controller|node|all`, { index, id }));
      return;
    }
    seen.add(id);
    // Either an inline `token` (e.g. local/dev) or `tokenEnv` naming an env
    // var holding the bearer token (GitOps manifests use secretKeyRef so no
    // credential is committed). An explicit tokenEnv that resolves to an empty
    // value is a config error rather than a silent unauthenticated probe.
    let token = typeof item.token === "string" && item.token ? item.token : null;
    const tokenEnv = typeof item.tokenEnv === "string" && item.tokenEnv.trim() ? item.tokenEnv.trim() : null;
    if (!token && tokenEnv) {
      const resolved = typeof env?.[tokenEnv] === "string" ? env[tokenEnv].trim() : "";
      if (!resolved) {
        errors.push(profileError("FLEET_RUNNERS_CONFIG_INVALID", `runner ${id}: tokenEnv ${tokenEnv} is empty`, { index, id }));
        return;
      }
      token = resolved;
    }
    profiles.push({
      id,
      label: String(item.label ?? "").trim() || id,
      role,
      node: String(item.node ?? "").trim() || null,
      statusUrl: urlInfo.url,
      token,
    });
  });
  return { profiles, errors };
}

async function probeRunner(profile, { fetchImpl = null, timeoutMs = 3000, now = Date.now } = {}) {
  const checkedAt = now();
  try {
    const res = await fetchWithTimeout(`${profile.statusUrl}/status`, {
      timeoutMs,
      fetchImpl,
      method: "GET",
      headers: {
        accept: "application/json",
        ...(profile.token ? { authorization: `Bearer ${profile.token}` } : {}),
      },
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        checkedAt,
        reachable: false,
        httpStatus: res.status,
        error: body?.error ? String(body.error) : `HTTP ${res.status}`,
        status: null,
      };
    }
    return {
      checkedAt,
      reachable: true,
      httpStatus: res.status,
      error: null,
      status: body && typeof body === "object" ? body : null,
    };
  } catch (err) {
    return {
      checkedAt,
      reachable: false,
      httpStatus: null,
      error: err?.name === "TimeoutError" ? "status request timed out" : String(err?.message || err),
      status: null,
    };
  }
}

export function createFleetRunnersFace({
  env = process.env,
  gate,
  fetchImpl = null,
  now = Date.now,
  log = () => {},
} = {}) {
  function register(app) {
    app.get("/api/wanxing/v1/console/fleet-runners", async (req, res) => {
      if (!(await gate(req, res))) return;
      const { profiles, errors } = parseFleetRunnerProfiles(env);
      const timeoutMs = timeoutFromEnv(env, "WANXING_FLEET_RUNNER_STATUS_TIMEOUT_MS", 3000);
      const runners = await Promise.all(profiles.map(async (profile) => {
        const probe = await probeRunner(profile, { fetchImpl, timeoutMs, now });
        return {
          id: profile.id,
          label: profile.label,
          role: profile.role,
          node: profile.node,
          statusUrl: profile.statusUrl,
          reachable: probe.reachable,
          httpStatus: probe.httpStatus,
          checkedAt: probe.checkedAt,
          error: probe.error,
          status: probe.status,
        };
      }));
      if (errors.length) {
        for (const err of errors) log(`[wanxing:fleet-runners] ${err.code}: ${err.message}`);
      }
      res.set("Cache-Control", "no-store");
      res.json({
        schema: FLEET_RUNNERS_SCHEMA,
        configured: runners.length > 0,
        runners,
        configErrors: errors,
        generatedAt: now(),
      });
    });
  }
  return { register, parseProfiles: () => parseFleetRunnerProfiles(env) };
}

export { probeRunner };