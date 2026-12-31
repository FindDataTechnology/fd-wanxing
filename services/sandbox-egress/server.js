// ── sandbox egress proxy (wanxing-sandbox-execution-plane E1) ───────────────
//
// 沙箱里跑的是别人（或未来的自己）写的 agent 代码。给它一张「想连谁就连谁」
// 的网卡等于把平台凭证与内网一起送出去，所以默认拒绝，只放行白名单。
//
// 这个进程做四件事，每件都可审计：
//   1. 认证：沙箱必须带 `Proxy-Authorization: Bearer <lease_id>`，lease 必须
//      真实存在且未释放 —— 一个沙箱偷不到另一个沙箱的出口。
//   2. 放行判定：按 lease 的模板 egress_profile 查白名单（host 精确/后缀通配，
//      端口可选），CONNECT 用 host:port，明文 HTTP 用 Host 头。
//   3. 凭证注入：白名单条目可以带 headers，明文 HTTP 请求由代理补上（沙箱里
//      看不到 token）；CONNECT（TLS）无法注入，这是与 MITM 方案的明确分界，
//      需要 MITM 的场景走 profile.inject_mode="mitm"（v1.1，未启用时显式 501）。
//   4. 审计：每条决定的 host/decision/bytes 批量回传 observer，落
//      sandbox_egress_audit —— "被拒了" 和 "没发起" 必须能分开。
//
// 运行形态：与 observer 同一个镜像，不同 entry（避免为一个小代理再开一条镜像
// 流水线）。见 deployments: Deployment/egress-proxy。

import http from "node:http";
import https from "node:https";
import net from "node:net";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { resolve } from "../wanxing-facade/env.js";

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

const CONFIG = {
  port: num(process.env.EGRESS_PORT, 3128),
  allowlistFile: process.env.EGRESS_ALLOWLIST_FILE || "/etc/sandbox-egress/allowlist.json",
  // 观察面地址是本代理自己的配置（WANXING_ 前缀 = self-config）；凭证借的是
  // observer 的服务凭证，必须走 env 表（FLEET_INGEST_TOKEN），不能再造别名。
  observerUrl: (process.env.WANXING_EGRESS_OBSERVER_URL || "http://fleet-observer:3200").replace(/\/+$/, ""),
  serviceToken: resolve("observer", "ingest", process.env).token ?? "",
  auditFlushMs: num(process.env.EGRESS_AUDIT_FLUSH_MS, 2000),
  authCacheMs: num(process.env.EGRESS_AUTH_CACHE_MS, 30_000),
  connectTimeoutMs: num(process.env.EGRESS_CONNECT_TIMEOUT_MS, 15_000),
  // 未认证也允许的探针路径由 /healthz 承担，不经过代理逻辑。
  maxAuditBuffer: num(process.env.EGRESS_AUDIT_MAX_BUFFER, 500),
};

// ── allowlist ───────────────────────────────────────────────────────────────

const BUILTIN = {
  profiles: {
    // 默认：什么都不放行。模板要出网必须显式指名 profile 与白名单。
    "default-deny": { allow: [], inject: [] },
  },
};

let allowlist = BUILTIN;
let allowlistMtime = 0;

function reloadAllowlist(force = false) {
  try {
    const st = statSync(CONFIG.allowlistFile);
    if (!force && st.mtimeMs === allowlistMtime) return allowlist;
    const parsed = JSON.parse(readFileSync(CONFIG.allowlistFile, "utf8"));
    if (!parsed || typeof parsed !== "object") throw new Error("allowlist must be an object");
    allowlist = { profiles: { ...BUILTIN.profiles, ...(parsed.profiles ?? {}) }, ...parsed };
    allowlistMtime = st.mtimeMs;
    console.log(`[egress] allowlist loaded: ${Object.keys(allowlist.profiles).join(",")}`);
  } catch (e) {
    // 配置读不到时**不**回退成放行：最后一次已知策略继续生效（fail-closed）。
    console.log(`[egress] allowlist reload failed (${e.message}); keeping ${Object.keys(allowlist.profiles).join(",")}`);
  }
  return allowlist;
}

function profileOf(name) {
  const profiles = reloadAllowlist().profiles ?? {};
  return profiles[name] ?? BUILTIN.profiles["default-deny"];
}

function hostMatches(pattern, host) {
  const p = String(pattern).toLowerCase();
  const h = String(host).toLowerCase();
  if (p === h) return true;
  if (p.startsWith("*.")) return h === p.slice(2) || h.endsWith(p.slice(1));
  if (p.startsWith(".")) return h === p.slice(1) || h.endsWith(p);
  return false;
}

export function decide({ profileName, host, port, method }) {
  const profile = profileOf(profileName);
  const entry = (profile.allow ?? []).find((a) => {
    const rule = typeof a === "string" ? { host: a } : a;
    if (!hostMatches(rule.host, host)) return false;
    if (rule.port && Number(rule.port) !== Number(port)) return false;
    if (rule.methods && !rule.methods.map((m) => m.toUpperCase()).includes(String(method ?? "").toUpperCase())) return false;
    return true;
  });
  if (!entry) return { decision: "deny", reason: `not in profile ${profileName}` };
  const rule = typeof entry === "string" ? { host: entry } : entry;
  if (rule.inject_mode === "mitm") return { decision: "deny", reason: "mitm_not_implemented" };
  return { decision: "allow", reason: `profile ${profileName} rule ${rule.host}`, rule };
}

// ── lease auth（带缓存，避免每个请求都打 observer） ─────────────────────────

const authCache = new Map(); // leaseId -> { at, ok, tenant, template, egress_profile, state }

async function resolveLease(leaseId) {
  const cached = authCache.get(leaseId);
  const now = Date.now();
  if (cached && now - cached.at < CONFIG.authCacheMs) return cached;
  let info = { at: now, ok: false, reason: "unverifiable" };
  try {
    const res = await fetch(`${CONFIG.observerUrl}/api/fleet/v1/sandboxes/${encodeURIComponent(leaseId)}`, {
      headers: { authorization: `Bearer ${CONFIG.serviceToken}` },
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const body = await res.json();
      const lease = body.sandbox ?? body;
      info = {
        // warm 池里的 pod 在 provisioning 阶段就要轮询注册中心（runner 启动即拉），
        // 只放 claimed/ready 会让热池里的沙箱永远拿不到网 → 永远 ready 不了 → 死锁。
        // 租约凭证只注入到属于该租约的 pod 里，所以放行 provisioning 不扩大口子。
        at: now, ok: ["provisioning", "ready", "claimed"].includes(lease.state),
        reason: lease.state, tenant: lease.tenant, template: lease.template_id,
        egress_profile: lease.egress_profile || "default-deny", state: lease.state,
      };
    } else if (res.status === 404) {
      info = { at: now, ok: false, reason: "unknown_lease" };
    } else {
      info = { at: now, ok: false, reason: `observer_${res.status}` };
    }
  } catch (e) {
    // observer 不可达时 fail-open 会把"平台挂了"变成"沙箱随便出网"，所以这里
    // 保持 fail-closed，但把原因写进审计。
    info = { at: now, ok: false, reason: `observer_unreachable:${e.message}` };
  }
  authCache.set(leaseId, info);
  return info;
}

const bearerOf = (req) => {
  const raw = req.headers["proxy-authorization"] || "";
  const m = /^Bearer\s+(.+)$/i.exec(String(raw));
  return m ? m[1].trim() : null;
};

// ── audit buffer ────────────────────────────────────────────────────────────

let auditBuffer = [];
let auditTimer = null;

function record(entry) {
  auditBuffer.push(entry);
  if (auditBuffer.length > CONFIG.maxAuditBuffer) auditBuffer = auditBuffer.slice(-CONFIG.maxAuditBuffer);
  console.log(`[egress] ${entry.decision} ${entry.host}:${entry.port} lease=${entry.lease_id || "-"} ${entry.reason || ""}`);
}

async function flushAudit() {
  if (!auditBuffer.length || !CONFIG.serviceToken) return;
  const batch = auditBuffer;
  auditBuffer = [];
  try {
    const res = await fetch(`${CONFIG.observerUrl}/api/fleet/v1/sandboxes/egress-audit`, {
      method: "POST",
      headers: { authorization: `Bearer ${CONFIG.serviceToken}`, "content-type": "application/json" },
      body: JSON.stringify({ rows: batch }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
  } catch (e) {
    console.log(`[egress] audit flush failed (${e.message}); requeue ${batch.length}`);
    auditBuffer = [...batch, ...auditBuffer].slice(-CONFIG.maxAuditBuffer);
  }
}

// ── proxy ───────────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, profiles: Object.keys(allowlist.profiles ?? {}) }));
    return;
  }
  const leaseId = bearerOf(req);
  if (!leaseId) {
    res.writeHead(407, { "proxy-authenticate": 'Bearer realm="wanxing-egress"' });
    res.end("proxy authentication required\n");
    record({ lease_id: "", host: String(req.headers.host ?? ""), port: 80, method: req.method, decision: "deny", reason: "no_proxy_authorization" });
    return;
  }
  const lease = await resolveLease(leaseId);
  if (!lease.ok) {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end(`lease not authorized: ${lease.reason}\n`);
    record({ lease_id: leaseId, host: String(req.headers.host ?? ""), port: 80, method: req.method, decision: "deny", reason: `lease_${lease.reason}` });
    return;
  }
  const target = new URL(req.url.startsWith("http") ? req.url : `http://${req.headers.host}${req.url}`);
  const verdict = decide({ profileName: lease.egress_profile, host: target.hostname, port: target.port || 80, method: req.method });
  if (verdict.decision !== "allow") {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end(`egress denied for ${target.hostname}: ${verdict.reason}\n`);
    record({ lease_id: leaseId, host: target.hostname, port: Number(target.port) || 80, method: req.method, decision: "deny", reason: verdict.reason });
    return;
  }
  const headers = { ...req.headers, host: target.host };
  delete headers["proxy-authorization"];
  delete headers["proxy-connection"];
  for (const [k, v] of Object.entries(verdict.rule.headers ?? {})) headers[k.toLowerCase()] = v;
  const mod = target.protocol === "https:" ? https : http;
  const upstream = mod.request({
    protocol: target.protocol, hostname: target.hostname, port: target.port || (target.protocol === "https:" ? 443 : 80),
    path: `${target.pathname}${target.search}`, method: req.method, headers, timeout: CONFIG.connectTimeoutMs,
  }, (up) => {
    res.writeHead(up.statusCode ?? 502, up.headers);
    let bytes = 0;
    up.on("data", (c) => { bytes += c.length; });
    up.pipe(res);
    up.on("end", () => record({ lease_id: leaseId, host: target.hostname, port: Number(target.port) || 80, method: req.method, decision: "allow", reason: verdict.reason, bytes_out: bytes }));
  });
  upstream.on("timeout", () => upstream.destroy(new Error("upstream timeout")));
  upstream.on("error", (e) => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
    res.end(`egress upstream error: ${e.message}\n`);
    auditBuffer.push({ lease_id: leaseId, host: target.hostname, port: Number(target.port) || 80, method: req.method, decision: "error", reason: e.message });
  });
  req.pipe(upstream);
});

server.on("connect", async (req, socket, head) => {
  const [rawHost, rawPort] = String(req.url).split(":");
  const host = rawHost;
  const port = Number(rawPort) || 443;
  const leaseId = bearerOf(req);
  const deny = (code, reason) => {
    socket.write(`HTTP/1.1 ${code} ${reason}\r\n\r\n`);
    socket.destroy();
    record({ lease_id: leaseId ?? "", host, port, method: "CONNECT", decision: "deny", reason });
  };
  if (!leaseId) return deny(407, "proxy authentication required");
  const lease = await resolveLease(leaseId);
  if (!lease.ok) return deny(403, `lease not authorized: ${lease.reason}`);
  const verdict = decide({ profileName: lease.egress_profile, host, port, method: "CONNECT" });
  if (verdict.decision !== "allow") return deny(403, verdict.reason);

  const upstream = net.connect({ host, port, timeout: CONFIG.connectTimeoutMs }, () => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head?.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  let bytesOut = 0;
  socket.on("data", (c) => { bytesOut += c.length; });
  const close = () => { try { socket.destroy(); } catch { /* ignore */ } try { upstream.destroy(); } catch { /* ignore */ } };
  upstream.on("error", (e) => {
    record({ lease_id: leaseId, host, port, method: "CONNECT", decision: "error", reason: e.message });
    close();
  });
  socket.on("error", close);
  upstream.on("close", () => {
    record({ lease_id: leaseId, host, port, method: "CONNECT", decision: "allow", reason: verdict.reason, bytes_out: bytesOut });
    close();
  });
  socket.setTimeout(CONFIG.connectTimeoutMs * 8, close);
});

export function start() {
  reloadAllowlist(true);
  auditTimer = setInterval(flushAudit, CONFIG.auditFlushMs);
  auditTimer.unref?.();
  server.listen(CONFIG.port, "0.0.0.0", () => {
    console.log(`[egress] listening on 0.0.0.0:${CONFIG.port} allowlist=${CONFIG.allowlistFile} observer=${CONFIG.observerUrl}`);
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const s = start();
  const shutdown = () => { flushAudit().finally(() => s.close(() => process.exit(0))); };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

export { server, CONFIG as EGRESS_CONFIG };
