#!/usr/bin/env node
// ── sandbox execution plane tests (wanxing-sandbox-execution-plane) ─────────
//
// 覆盖两侧：
//   1. sandbox plane 状态机（warm 接管 / 冷启 / 配额 / suspend-resume 的 PVC
//      复用 / release 的工作区策略 / 事件切片 / egress 审计）。kube 用 fake：
//      这些断言问的是"我们的决策对不对"，不是"集群通不通"。
//   2. egress proxy 的真行为：407（无凭证）、403（白名单外）、200（白名单内且
//      凭证被注入）、审计回传。代理是被真连的，不是被 mock 的。
//
//   node --test scripts/test-sandbox-plane.mjs

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { test } from "node:test";

const tmp = mkdtempSync(path.join(tmpdir(), "sandbox-plane-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const { createSandboxStore, createSandboxPlane } = await import("../services/fleet-observer/sandbox-plane.js");

// ── fake kube ───────────────────────────────────────────────────────────────

function fakeKube({ readyAfter = 1, crashloop = true } = {}) {
  const pods = new Map();
  const pvcs = new Map();
  const calls = { createPod: 0, deletePod: 0, createPvc: 0, deletePvc: 0 };
  return {
    pods, pvcs, calls,
    async createPvc(ns, m) { calls.createPvc += 1; pvcs.set(m.metadata.name, m); return m; },
    async deletePvc(ns, name) { calls.deletePvc += 1; return pvcs.delete(name); },
    async createPod(ns, m) {
      calls.createPod += 1;
      pods.set(m.metadata.name, { manifest: m, polls: 0 });
      return m;
    },
    async deletePod(ns, name) { calls.deletePod += 1; return pods.delete(name); },
    async getPod(ns, name) {
      const p = pods.get(name);
      if (!p) return null;
      p.polls += 1;
      const ready = p.polls >= readyAfter;
      return {
        name, phase: "Running", ready,
        // 未 ready 时模拟容器在 Running phase 里反复崩（CrashLoopBackOff）；
        // crashloop:false 则模拟"容器活着但探针就是不过"（端口/路径配错）。
        restarts: crashloop && !ready ? p.polls : 0,
        waiting: crashloop && !ready ? "CrashLoopBackOff" : null,
        ip: ready ? `10.42.9.${pods.size}` : null, node: "cheap-4",
        reason: null, labels: p.manifest.metadata.labels, createdAt: null,
      };
    },
    async listPods() { return []; },
    async getSecret() { return null; },
    async getConfigMap() {
      return {
        "allowlist.json": JSON.stringify({
          profiles: {
            "default-deny": { allow: [] },
            "model-egress": { allow: [
              { host: "api.openai.com", port: 443 },
              { host: "api.anthropic.com", port: 443 },
            ] },
            "egress-test": { allow: [
              { host: "api.openai.com", port: 443 },
              { host: "api.anthropic.com", port: 443 },
            ] },
          },
        }),
      };
    },
    log() {},
  };
}

const makePlane = ({ kube, over = {}, clock = null } = {}) => {
  const store = createSandboxStore({ file: path.join(tmp, `sbx-${Math.random().toString(36).slice(2)}.db`) });
  const plane = createSandboxPlane({
    store,
    kube,
    now: clock ? () => clock.t : () => Date.now(),
    log: () => {},
    config: { namespace: "fd-prod", storageClass: "local-path", claimTtlMs: 60_000, tenantMaxConcurrent: 2, poolMaxTotal: 2, ...over },
  });
  plane.registerTemplate({
    id: "acp-gvisor", display_name: "ACP agent sandbox", image: "zhiyantai-platform:test",
    command: ["node", "agent-runner/index.js"], cpu_milli: 1000, mem_mib: 2048,
    runtime_class: "gvisor", egress_profile: "egress-test", warm_size: 0, workspace_gi: 2,
    sidecar_image: "fleet-observer:test",
  });
  return { store, plane };
};

// ── plane: 生命周期 ─────────────────────────────────────────────────────────

test("sandbox: 冷启 → provisioning → tick 后 claimed 并带上 pod 地址", async () => {
  const kube = fakeKube();
  const { store, plane } = makePlane({ kube });
  try {
    const { lease, from_pool } = await plane.claim({ template: "acp-gvisor", tenant: "t1", holder: "u1", session_id: "s1" });
    assert.equal(from_pool, false);
    assert.equal(lease.state, "provisioning");
    assert.match(lease.pod_name, /^sbx-/);
    // pod 模板必须是 gvisor + 独立 PVC + 不挂 SA token
    const manifest = kube.pods.get(lease.pod_name).manifest;
    assert.equal(manifest.spec.runtimeClassName, "gvisor");
    assert.equal(manifest.spec.automountServiceAccountToken, false);
    assert.equal(manifest.spec.volumes[0].persistentVolumeClaim.claimName, lease.pvc_name);
    assert.ok(kube.pvcs.has(lease.pvc_name), "PVC created with the lease");
    // egress 网关：白名单域名被钉到 127.0.0.1，边车占住 443/80 转发
    const pinned = (manifest.spec.hostAliases ?? []).map((h) => `${h.hostnames[0]}->${h.ip}`);
    assert.deepEqual(pinned.sort(), ["api.anthropic.com->127.0.0.1", "api.openai.com->127.0.0.1"]);
    const sidecar = (manifest.spec.containers ?? []).find((c) => c.name === "egress-forward");
    assert.ok(sidecar, "egress-forward sidecar present");
    assert.deepEqual(sidecar.command, ["node", "services/sandbox-egress/forward.js"]);
    assert.equal(sidecar.env.find((e) => e.name === "WANXING_SANDBOX_LEASE_ID").value, lease.id);
    assert.ok(sidecar.securityContext.capabilities.add.includes("NET_BIND_SERVICE"));
    // 主容器仍然是 drop ALL，且不再靠 HTTP_PROXY 出网
    assert.deepEqual(manifest.spec.containers[0].securityContext.capabilities.drop, ["ALL"]);
    assert.equal(manifest.spec.containers[0].env.some((e) => e.name === "HTTP_PROXY"), false);
    // 第一次 poll 就 Running/ready → tick 把状态抄回
    await plane.tick();
    const after = plane.get(lease.id);
    assert.equal(after.state, "claimed");
    assert.ok(after.pod_ip, "pod ip recorded");
    const events = plane.events(lease.id).map((e) => e.kind);
    assert.deepEqual(events, ["sandbox.provisioning", "sandbox.ready"]);
  } finally { store.close(); }
});

test("sandbox: 冷启带 wait_ms → 轮询到 claimed 再返回（不能因 waitForReady 未定义 500）", async () => {
  const kube = fakeKube();
  const { store, plane } = makePlane({ kube });
  try {
    const { lease, from_pool } = await plane.claim({ template: "acp-gvisor", tenant: "t1", holder: "u1", session_id: "s1", wait_ms: 5000 });
    assert.equal(from_pool, false);
    assert.equal(lease.state, "claimed");
    assert.ok(lease.pod_ip);
  } finally { store.close(); }
});

test("sandbox: 节点排除名单写进 nodeAffinity（劣化节点不再接冷启 pod）", async () => {
  const kube = fakeKube();
  const { store, plane } = makePlane({ kube, over: { nodeExclude: ["cheap-4"] } });
  try {
    const { lease } = await plane.claim({ template: "acp-gvisor", tenant: "t1", holder: "u1", session_id: "s1" });
    const affinity = kube.pods.get(lease.pod_name).manifest.spec.affinity;
    const expr = affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0];
    assert.equal(expr.key, "kubernetes.io/hostname");
    assert.equal(expr.operator, "NotIn");
    assert.deepEqual(expr.values, ["cheap-4"]);
  } finally { store.close(); }
});

test("sandbox: warm pool 保温 + 接管（from_pool=true 且复用同一 PVC）", async () => {
  const kube = fakeKube();
  const { store, plane } = makePlane({ kube, over: { poolMaxTotal: 1 } });
  try {
    plane.registerTemplate({
      id: "acp-warm", display_name: "warm", image: "img", runtime_class: "gvisor", egress_profile: "egress-test", warm_size: 1,
    });
    await plane.tick();          // 建 warm pod
    await plane.tick();          // 抄回 ready
    // warmStatus 必须是同步值：路由直接 res.json 它，Promise 会被序列化成 {}
    assert.ok(Array.isArray(plane.warmStatus()), "warmStatus 必须同步返回数组");
    const warm0 = plane.warmStatus();
    assert.equal(warm0.find((w) => w.template === "acp-warm").ready, 1);
    const warmPvc = [...kube.pvcs.keys()][0];

    const { lease, from_pool } = await plane.claim({ template: "acp-warm", tenant: "t1", holder: "u2", session_id: "s2" });
    assert.equal(from_pool, true);
    assert.equal(lease.state, "claimed");
    assert.equal(lease.pvc_name, warmPvc, "warm slot 的 PVC 被同一 lease 接管");
    assert.equal(lease.warm, false, "接管后不再是 pool 成员");
    // 池子被吃空后下一轮 tick 会补一个
    await plane.tick();
    const warm1 = (await plane.warmStatus()).find((w) => w.template === "acp-warm");
    assert.ok(warm1.ready + warm1.provisioning >= 1, `pool refilled (${JSON.stringify(warm1)})`);
  } finally { store.close(); }
});

test("sandbox: 租户并发配额 → 429 sandbox_quota_exceeded", async () => {
  const kube = fakeKube();
  const { store, plane } = makePlane({ kube, over: { tenantMaxConcurrent: 1 } });
  try {
    await plane.claim({ template: "acp-gvisor", tenant: "t1", holder: "u1" });
    await assert.rejects(
      () => plane.claim({ template: "acp-gvisor", tenant: "t1", holder: "u1" }),
      (e) => e.statusCode === 429 && e.code === "sandbox_quota_exceeded",
    );
    // 别的租户不受影响
    const other = await plane.claim({ template: "acp-gvisor", tenant: "t2", holder: "u2" });
    assert.ok(other.lease.id);
  } finally { store.close(); }
});

test("sandbox: suspend 删 pod 留 PVC；resume 用同一个 PVC 且 wake_count+1", async () => {
  const kube = fakeKube();
  const { store, plane } = makePlane({ kube });
  try {
    const { lease } = await plane.claim({ template: "acp-gvisor", tenant: "t1", holder: "u1" });
    await plane.tick();
    const suspended = await plane.suspend(lease.id);
    assert.equal(suspended.state, "suspended");
    assert.equal(kube.pods.size, 0, "pod deleted on suspend");
    assert.ok(kube.pvcs.has(lease.pvc_name), "workspace PVC kept");

    const resumed = await plane.resume(lease.id);
    assert.equal(resumed.state, "provisioning");
    assert.equal(resumed.wake_count, 1);
    const manifest = kube.pods.get(resumed.pod_name).manifest;
    assert.equal(manifest.spec.volumes[0].persistentVolumeClaim.claimName, lease.pvc_name);
    await plane.tick();
    assert.equal(plane.get(lease.id).state, "claimed");
    const kinds = plane.events(lease.id).map((e) => e.kind);
    assert.ok(kinds.includes("sandbox.suspended") && kinds.includes("sandbox.resumed"));
  } finally { store.close(); }
});

test("sandbox: release 默认删工作区；keep_workspace=1 保留；事件读侧按 seq 切片", async () => {
  const kube = fakeKube();
  const { store, plane } = makePlane({ kube });
  try {
    const a = (await plane.claim({ template: "acp-gvisor", tenant: "t1", holder: "u1" })).lease;
    await plane.release(a.id);
    assert.equal(plane.get(a.id).state, "released");
    assert.equal(kube.pvcs.has(a.pvc_name), false, "workspace deleted by default");

    const b = (await plane.claim({ template: "acp-gvisor", tenant: "t1", holder: "u1" })).lease;
    await plane.emit(b.id, "turn_started", { turn: 1 });
    await plane.emit(b.id, "turn_ended", { turn: 1 });
    const first = plane.events(b.id, { since: 0 });
    assert.equal(first[0].seq, 1);
    const tail = plane.events(b.id, { since: first[0].seq });
    assert.equal(tail.length, first.length - 1, "since 是排他的 seq 游标");
    await plane.release(b.id, { keep_workspace: true });
    assert.equal(kube.pvcs.has(b.pvc_name), true, "keep_workspace 保留 PVC");
  } finally { store.close(); }
});

test("sandbox: 未知模板 404；egress 审计落库并按 decision 汇总", async () => {
  const kube = fakeKube();
  const { store, plane } = makePlane({ kube });
  try {
    await assert.rejects(() => plane.claim({ template: "nope", tenant: "t1" }), (e) => e.statusCode === 404);
    const live = (await plane.claim({ template: "acp-gvisor", tenant: "t9", holder: "u9" })).lease;
    const n = plane.recordEgress([
      { lease_id: live.id, host: "api.example.com", port: 443, decision: "allow", reason: "rule", bytes_out: 12 },
      { lease_id: live.id, host: "evil.example.com", port: 443, decision: "deny", reason: "not in profile" },
      { lease_id: live.id, host: "bad", port: 443, decision: "made-up" },
    ]);
    assert.equal(n, 3);
    const summary = plane.egressSummary().decisions.sort((a, b) => a.decision.localeCompare(b.decision));
    assert.deepEqual(summary, [{ decision: "allow", n: 1 }, { decision: "deny", n: 1 }, { decision: "made-up", n: 1 }]);
    assert.equal(plane.egress(live.id).length, 3);
    assert.equal(plane.egress("no-such-lease"), null, "未知 lease 的审计读是 404 不是空数组");
  } finally { store.close(); }
});

// ── egress proxy: 真连一遍 ─────────────────────────────────────────────────

test("egress: 407 无凭证 / 403 白名单外 / 200 白名单内并注入凭证 / 审计回传", async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ got_auth: req.headers.authorization ?? null, path: req.url }));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;

  const auditRows = [];
  const observer = http.createServer((req, res) => {
    if (req.url === "/api/fleet/v1/sandboxes/lease-ok") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sandbox: { id: "lease-ok", state: "claimed", tenant: "t1", template_id: "acp-gvisor", egress_profile: "egress-test" } }));
      return;
    }
    if (req.url === "/api/fleet/v1/sandboxes/egress-audit") {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => { try { auditRows.push(...(JSON.parse(body).rows ?? [])); } catch { /* ignore */ } res.end("{}"); });
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => observer.listen(0, "127.0.0.1", r));
  const observerPort = observer.address().port;

  const allowlistFile = path.join(tmp, "allowlist.json");
  writeFileSync(allowlistFile, JSON.stringify({
    profiles: {
      "egress-test": {
        allow: [
          { host: "127.0.0.1", port: upPort, headers: { Authorization: "Bearer injected-by-proxy" } },
        ],
      },
    },
  }));

  const proxyPort = 30000 + Math.floor(Math.random() * 5000);
  process.env.EGRESS_ALLOWLIST_FILE = allowlistFile;
  process.env.WANXING_EGRESS_OBSERVER_URL = `http://127.0.0.1:${observerPort}`;
  process.env.FLEET_INGEST_TOKEN = "svc";
  process.env.EGRESS_PORT = String(proxyPort);
  process.env.EGRESS_AUDIT_FLUSH_MS = "100";

  const mod = await import("../services/sandbox-egress/server.js?case=egress");
  const server = mod.start();
  await new Promise((r) => server.once("listening", r));

  const through = ({ lease, target }) => new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1", port: proxyPort, method: "GET",
      path: `http://127.0.0.1:${target}/hello`,
      headers: lease ? { "proxy-authorization": `Bearer ${lease}` } : {},
    }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", () => resolve({ status: 0, body: "" }));
    req.end();
  });

  try {
    const noAuth = await through({ lease: null, target: upPort });
    assert.equal(noAuth.status, 407);

    const denied = await through({ lease: "lease-ok", target: 9 }); // 端口 9 不在白名单
    assert.equal(denied.status, 403);

    const allowed = await through({ lease: "lease-ok", target: upPort });
    assert.equal(allowed.status, 200);
    const payload = JSON.parse(allowed.body);
    assert.equal(payload.got_auth, "Bearer injected-by-proxy", "上游收到的是代理注入的凭证");
    assert.equal(payload.path, "/hello");

    await new Promise((r) => setTimeout(r, 400));
    const decisions = auditRows.map((r) => r.decision);
    assert.ok(decisions.includes("deny"), `audit has deny (${decisions})`);
    assert.ok(decisions.includes("allow"), `audit has allow (${decisions})`);
    const allow = auditRows.find((r) => r.decision === "allow");
    assert.equal(allow.lease_id, "lease-ok");
    assert.ok(allow.bytes_out > 0, "bytes_out recorded");
  } finally {
    server.close();
    upstream.close();
    observer.close();
  }
});

// ── observer 的 HTTP 面：关掉时必须是显式 503，不是"看起来没有沙箱" ────────

test("sandbox API: 未启用时 /sandboxes 503、health 报 enabled=false", async () => {
  const { createObserver } = await import("../services/fleet-observer/observer.js");
  const obs = createObserver({ dataRoot: path.join(tmp, "obs-off"), ingestToken: "svc", now: () => Date.now() });
  const srv = http.createServer(obs.app);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const health = await (await fetch(`${base}/api/fleet/v1/sandboxes/health`)).json();
    assert.equal(health.enabled, false);
    const list = await fetch(`${base}/api/fleet/v1/sandboxes`, { headers: { authorization: "Bearer svc" } });
    assert.equal(list.status, 503);
    assert.equal((await list.json()).error.code, "SANDBOX_PLANE_DISABLED");
    const unauth = await fetch(`${base}/api/fleet/v1/sandboxes`);
    assert.equal(unauth.status, 401);
  } finally { obs.close(); srv.close(); }
});

test("sandbox: 容器 CrashLoopBackOff（phase 仍 Running）判 failed，坏槽位被清理且热池重建", async () => {
  const kube = fakeKube({ readyAfter: 999 });          // 永远不 ready
  const { store, plane } = makePlane({ kube, over: { poolMaxTotal: 1 } });
  try {
    const { lease } = await plane.claim({ template: "acp-gvisor", tenant: "t1", holder: "u1" });
    await plane.tick(); await plane.tick(); await plane.tick();   // restarts 累计到 >=3
    const after = plane.get(lease.id);
    assert.equal(after.state, "failed", `expected failed, got ${after.state}`);
    assert.match(String(after.reason), /crashloop/);
    assert.ok(plane.events(lease.id).some((e) => e.kind === "sandbox.failed"));
    await plane.tick();                                            // 失败租约清理
    assert.equal(kube.pods.size, 0, "坏槽位的 pod 被删掉");
    assert.equal(kube.pvcs.size, 0, "坏槽位的卷被删掉");
  } finally { store.close(); }
});

test("sandbox: pod 起来了但探针长期不过 → provision_timeout 判 failed 并被回收（不卡住 warm 池）", async () => {
  const kube = fakeKube({ readyAfter: 999, crashloop: false });   // 容器活着但永远不 ready
  const clock = { t: 1_000_000 };
  const { store, plane } = makePlane({ kube, clock, over: { provisionTimeoutMs: 10_000, poolMaxTotal: 1 } });
  try {
    plane.registerTemplate({
      id: "acp-stuck", display_name: "stuck", image: "img", runtime_class: "gvisor",
      egress_profile: "egress-test", warm_size: 1, sidecar_image: "fleet-observer:test",
    });
    await plane.tick();                     // 建 warm pod（provisioning）
    const lease = plane.list().find((l) => l.template_id === "acp-stuck");
    assert.equal(lease.state, "provisioning");
    clock.t += 5_000;
    await plane.tick();
    assert.equal(plane.get(lease.id).state, "provisioning", "未超时不判死");
    clock.t += 6_000;                        // 累计 11s > 10s
    await plane.tick();
    const after = plane.get(lease.id);
    assert.equal(after.state, "failed");
    assert.match(after.reason, /provision_timeout/);
    assert.ok(plane.events(lease.id).some((e) => e.kind === "sandbox.failed" && /provision_timeout/.test(e.payload?.reason ?? "")));
    await plane.tick();                      // failed 回收：删 pod + 删 PVC
    assert.equal(kube.pods.has(lease.pod_name), false, "stuck pod deleted");
    assert.equal(kube.pvcs.has(lease.pvc_name), false, "stuck pvc deleted");
    // 池子恢复：下一 tick 会补一个新 warm 槽位
    const fresh = plane.list().filter((l) => l.template_id === "acp-stuck" && l.state === "provisioning");
    assert.equal(fresh.length, 1);
    assert.notEqual(fresh[0].id, lease.id);
  } finally { store.close(); }
});

test("sandbox: suspend→resume 后的 pod 也带 hostAliases 与 egress 边车（不会唤醒成裸 pod）", async () => {
  const kube = fakeKube();
  const { store, plane } = makePlane({ kube });
  try {
    const { lease } = await plane.claim({ template: "acp-gvisor", tenant: "t1", holder: "u1", session_id: "s1" });
    await plane.tick();
    await plane.suspend(lease.id);
    const r = await plane.resume(lease.id);
    assert.equal(r.state, "provisioning");
    const revived = kube.pods.get(r.pod_name).manifest;
    const pinned = (revived.spec.hostAliases ?? []).map((h) => h.hostnames[0]).sort();
    assert.deepEqual(pinned, ["api.anthropic.com", "api.openai.com"]);
    assert.ok(revived.spec.containers.some((c) => c.name === "egress-forward"), "sidecar present after resume");
    const ef = revived.spec.containers.find((c) => c.name === "egress-forward");
    const ports = (ef?.env ?? []).find((e) => e.name === "WANXING_EGRESS_FORWARD_PORTS")?.value;
    assert.equal(ports, "443,80,8899", "egress 边车也接住 model-egress:8899（模型回合出口走同一份 egress 审计）");
  } finally { store.close(); }
});

test("sandbox store: PG 下 sandbox_* 表名被限定到 observer schema（不与 facade 同名表串台）", async () => {
  const { qualifySandboxSql } = await import("../services/fleet-observer/sandbox-plane.js");
  assert.equal(qualifySandboxSql("SELECT * FROM sandbox_leases WHERE id=?"), "SELECT * FROM observer.sandbox_leases WHERE id=?");
  assert.equal(qualifySandboxSql("INSERT INTO sandbox_events (id) VALUES (?)"), "INSERT INTO observer.sandbox_events (id) VALUES (?)");
  // 已经带 schema 的不重复加前缀
  assert.equal(qualifySandboxSql("CREATE TABLE IF NOT EXISTS observer.sandbox_templates (id TEXT)"), "CREATE TABLE IF NOT EXISTS observer.sandbox_templates (id TEXT)");
  // 非 sandbox 表不动
  assert.equal(qualifySandboxSql("SELECT * FROM events WHERE ts >= ?"), "SELECT * FROM events WHERE ts >= ?");
});

// ── 沙箱稳定入口代理：真 express.json + 真 HTTP 上游（POST JSON body 必须转发）──
// fd-prod 2027-01-01 实测回归：observer 的 app.use(express.json()) 在进入入口代理
// 之前就把 JSON 请求流读完了，req.pipe(upstream) 发不出任何字节而 content-length
// 头还在 → 上游等到 30s 超时，POST /entry/turn 恒 502 "sandbox entry timeout"。
test("sandbox entry proxy: POST JSON body 经 express.json 之后仍完整转发，x-sandbox-authorization→authorization，不卡 30s 超时", async () => {
  const { createSandboxEntryHandler } = await import("../services/fleet-observer/observer.js");
  const express = (await import("express")).default;
  const http = await import("node:http");

  let seen = null;
  const upstream = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => { b += c; });
    req.on("end", () => {
      seen = { method: req.method, url: req.url, authorization: req.headers.authorization ?? null, body: b };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;

  const emitted = [];
  const handler = createSandboxEntryHandler({
    getPlane: () => ({
      entryTarget: () => ({ host: "127.0.0.1", port: upPort }),
      emit: (id, kind, payload) => { emitted.push({ id, kind, payload }); return Promise.resolve({ seq: emitted.length, kind, payload }); },
    }),
    requireToken: (req, res) => {
      if (req.headers.authorization !== "Bearer svc-token") {
        res.status(401).json({ error: "fleet service credential required" });
        return false;
      }
      return true;
    },
    sandboxOff: (res) => res.status(503).json({ error: { code: "SANDBOX_PLANE_DISABLED" } }),
    sandboxErr: (res, e) => res.status(e?.statusCode ?? 500).json({ error: { code: e?.code ?? "SANDBOX_ERROR", message: String(e?.message ?? e) } }),
  });

  const app = express();
  app.use(express.json({ limit: "4mb" }));
  app.all("/api/fleet/v1/sandboxes/:id/entry", handler);
  app.all("/api/fleet/v1/sandboxes/:id/entry/*", handler);
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const body = {
      jsonrpc: "2.0", id: "t1", method: "message/send",
      params: { context_id: "probe-1", message: { role: "user", parts: [{ kind: "text", text: "pong" }] } },
    };
    const t0 = Date.now();
    const res = await fetch(`${base}/api/fleet/v1/sandboxes/sbx-1/entry/turn`, {
      method: "POST",
      headers: { authorization: "Bearer svc-token", "x-sandbox-authorization": "runner-grant-1", "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const out = await res.json();
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 200);
    assert.equal(out.ok, true);
    assert.ok(elapsed < 5000, `entry POST 不应卡进 30s 超时（实测 ${elapsed}ms）`);
    assert.equal(seen.method, "POST");
    assert.equal(seen.url, "/turn");
    assert.equal(seen.authorization, "runner-grant-1", "x-sandbox-authorization 改写成 authorization，观察面凭证不透传");
    assert.deepEqual(JSON.parse(seen.body), body, "JSON body 必须原样到达 runner");

    // 回合级留痕：入口 /turn 在 sandbox_events 记 turn_started → turn_ended（status + duration_ms），
    // 否则探针只能看到 pool.*/sandbox.* 生命周期事件，对不上「哪一回合」。
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(emitted.map((e) => e.kind).slice(0, 2), ["turn_started", "turn_ended"]);
    assert.equal(emitted[0].id, "sbx-1");
    assert.equal(emitted[0].payload.method, "POST");
    assert.equal(emitted[0].payload.path, "/turn");
    const endedEv = emitted.find((e) => e.kind === "turn_ended");
    assert.equal(endedEv.payload.status, 200);
    assert.equal(typeof endedEv.payload.duration_ms, "number");
    const afterTurn = emitted.length;

    // GET 经入口仍通（无 body 的路径不受影响），且不带 runner 凭证
    const g = await fetch(`${base}/api/fleet/v1/sandboxes/sbx-1/entry/health`, { headers: { authorization: "Bearer svc-token" } });
    assert.equal(g.status, 200);
    assert.equal(seen.method, "GET");
    assert.equal(seen.url, "/health");
    assert.equal(seen.authorization, null, "没有 x-sandbox-authorization 时不得带 runner 凭证");

    // 观察面凭证缺失 → 401，不打上游
    const before = seen;
    const deny = await fetch(`${base}/api/fleet/v1/sandboxes/sbx-1/entry/health`);
    assert.equal(deny.status, 401);
    assert.equal(seen, before, "401 的请求不得触达上游");
    assert.equal(emitted.length, afterTurn, "非 /turn 请求（/health、401）不得写回合事件");
  } finally {
    srv.close();
    upstream.close();
  }
});

// 回合是长操作：入口 /turn 的预算独立于探活（默认 240s），可经
// WANXING_SANDBOX_TURN_TIMEOUT_MS 收紧；同一入口上的非 /turn 路径（/bind、
// /health）仍走 30s 预算。这里用 150ms vs 上游慢 500ms 的红绿对照证明两条
// 预算互不串台。
test("sandbox entry proxy: /turn 走 WANXING_SANDBOX_TURN_TIMEOUT_MS 的独立预算，非 /turn 不受影响", async () => {
  const { createSandboxEntryHandler } = await import("../services/fleet-observer/observer.js");
  const express = (await import("express")).default;
  const http = await import("node:http");

  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, path: req.url }));
      }, 500);
    });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;

  const emitted = [];
  const handler = createSandboxEntryHandler({
    getPlane: () => ({
      entryTarget: () => ({ host: "127.0.0.1", port: upPort }),
      emit: (id, kind, payload) => { emitted.push({ id, kind, payload }); return Promise.resolve({ seq: emitted.length }); },
    }),
    requireToken: () => true,
    sandboxOff: (res) => res.status(503).end(),
    sandboxErr: (res, e) => res.status(500).json({ error: { code: e?.code ?? "ERR" } }),
  });
  const app = express();
  app.use(express.json({ limit: "4mb" }));
  app.all("/api/fleet/v1/sandboxes/:id/entry", handler);
  app.all("/api/fleet/v1/sandboxes/:id/entry/*", handler);
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  process.env.WANXING_SANDBOX_TURN_TIMEOUT_MS = "150";
  try {
    // 1) /turn 超 150ms → 502 sandbox entry timeout，并留一条 turn_ended(error)
    const t0 = Date.now();
    const turn = await fetch(`${base}/api/fleet/v1/sandboxes/sbx-t/entry/turn`, {
      method: "POST",
      headers: { authorization: "Bearer svc-token", "content-type": "application/json" },
      body: JSON.stringify({ input: "ping" }),
      signal: AbortSignal.timeout(5000),
    });
    const out = await turn.json();
    const el = Date.now() - t0;
    assert.equal(turn.status, 502);
    assert.equal(out.error.code, "SANDBOX_UNREACHABLE");
    assert.match(String(out.error.message), /sandbox entry timeout/);
    assert.ok(el < 450, `turn 预算 150ms 应远早于上游 500ms 返回（实测 ${el}ms）`);
    await new Promise((r) => setTimeout(r, 30));
    const ended = emitted.find((e) => e.kind === "turn_ended");
    assert.ok(ended, "超时的回合也要落 turn_ended");
    assert.equal(ended.payload.status, 502);
    assert.match(String(ended.payload.error ?? ""), /sandbox entry timeout/);

    // 2) 同一入口的非 /turn 路径（/bind）仍走 30s 预算：上游慢 500ms 也照样 200
    const bind = await fetch(`${base}/api/fleet/v1/sandboxes/sbx-t/entry/bind`, {
      method: "POST",
      headers: { authorization: "Bearer svc-token", "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s1" }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(bind.status, 200);
    const bindOut = await bind.json();
    assert.equal(bindOut.path, "/bind");
  } finally {
    delete process.env.WANXING_SANDBOX_TURN_TIMEOUT_MS;
    srv.close();
    upstream.close();
  }
});
