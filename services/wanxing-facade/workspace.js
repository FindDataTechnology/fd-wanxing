import { resolveBase } from "./env.js";
// ── Facade shared-workspace seam (borrow-shared-agent-workspace) ────────────
//
// The shared workspace service (claim/renew/release/status over HTTP) is the
// sixth borrowed boundary: addressed only through WORKSPACE_SERVICE_URL /
// WORKSPACE_SERVICE_TOKEN, never by touching its directories or database.
// This module resolves the address only — no claim is issued yet (that wiring
// is a later change). Missing url or token is an explicit degradation: the
// caller must report "shared workspace unavailable", never assume a claim.

export function createWorkspaceSeam({ env = process.env } = {}) {
  const ws = resolveBase("facade", "workspace", env);
  const enabled = Boolean(ws.value && ws.token);
  return { enabled, degraded: !enabled, url: ws.value, token: ws.token };
}
