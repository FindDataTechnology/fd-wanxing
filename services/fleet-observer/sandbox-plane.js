// ── Sandbox execution plane (wanxing-sandbox-execution-plane) ────────────────
//
// 万星的 sandbox 执行面：**一会话一 pod**、warm pool、稳定入口、可暂停/唤醒的
// 工作区、事件与 egress 审计。
//
// Why this lives here (and not as a CRD):
//   kubernetes-sigs/agent-sandbox 的语义（Template / WarmPool / Claim /
//   stable identity）是我们想要的，但把 CRD 当生产依赖意味着又多一个控制器、
//   又多一套 RBAC、又多一个版本面。万星已经有 workload / lease / quota 这一层，
//   沙箱就应该是这一层的一个 kind，而不是第二套调度系统（单一内核）。
//   所以这里只抄语义，不抄实现：表、控制器循环、HTTP 面全在 observer 内部。
//
// 隔离策略：RuntimeClass `gvisor`（runsc）。cheap 集群没有 /dev/kvm，Kata/
//   Firecracker 走不通；gVisor 不需要 KVM，是这套硬件上唯一真能落地的用户态
//   内核隔离。RuntimeClass 名字由模板字段 runtimeClass 决定，换成 kata 不需要
//   改代码。
//
// 状态三分（这是与「宠物式容器」的分界线）：
//   1. sandbox 生命周期 —— 本文件（lease 状态机）。
//   2. workspace —— 每个 lease 一个 PVC，suspend 只删 pod 不删 PVC，resume
//      挂回同一个 PVC。这就是「wake(sessionId) 能续上」的物质基础。
//   3. 会话事件 —— sandbox_events append-only，由 harness 通过 HTTP emit，
//      读侧支持切片重放；日志不再只能从 pod 的 stdout 里捞。
//
// 密度：cheap 集群的瓶颈是磁盘不是 CPU（cheap-4 / 已用 79%）。warm pool 深度
//   按「每槽 PVC 大小 + 镜像层」算预算，默认 1，且受 pool 上限约束。

import Database from "better-sqlite3";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import https from "node:https";
import path from "node:path";
import { PgSyncDatabase } from "../../lib/pg-sync.js";
import { resolveStoreBackend } from "../../lib/pg-env.js";
import { ulid } from "./ulid.js";

const DDL = [
  `CREATE TABLE IF NOT EXISTS sandbox_templates (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    harness TEXT NOT NULL DEFAULT 'doubao-acp',
    image TEXT NOT NULL,
    command_json TEXT NOT NULL DEFAULT '[]',
    port INTEGER NOT NULL DEFAULT 8891,
    cpu_milli INTEGER NOT NULL DEFAULT 500,
    mem_mib INTEGER NOT NULL DEFAULT 1024,
    runtime_class TEXT NOT NULL DEFAULT 'gvisor',
    egress_profile TEXT NOT NULL DEFAULT 'default-deny',
    warm_size INTEGER NOT NULL DEFAULT 0,
    workspace_gi INTEGER NOT NULL DEFAULT 2,
    env_json TEXT NOT NULL DEFAULT '{}',
    secret_refs_json TEXT NOT NULL DEFAULT '[]',
    idle_ttl_ms INTEGER,
    max_ttl_ms INTEGER,
    health_path TEXT,
    chown_home INTEGER NOT NULL DEFAULT 1,
    sidecar_image TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sandbox_leases (
    id TEXT PRIMARY KEY,
    template_id TEXT NOT NULL,
    tenant TEXT NOT NULL,
    holder TEXT NOT NULL DEFAULT '',
    session_id TEXT,
    state TEXT NOT NULL,
    warm INTEGER NOT NULL DEFAULT 0,
    pod_name TEXT,
    pod_ip TEXT,
    node TEXT,
    pvc_name TEXT,
    reason TEXT,
    created_at BIGINT NOT NULL,
    claimed_at BIGINT,
    ready_at BIGINT,
    last_active_at BIGINT,
    expires_at BIGINT,
    suspended_at BIGINT,
    released_at BIGINT,
    wake_count INTEGER NOT NULL DEFAULT 0,
    state_since BIGINT
  )`,
  `CREATE TABLE IF NOT EXISTS sandbox_events (
    id TEXT PRIMARY KEY,
    lease_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    ts BIGINT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}'
  )`,
  `CREATE TABLE IF NOT EXISTS sandbox_egress_audit (
    id TEXT PRIMARY KEY,
    lease_id TEXT NOT NULL DEFAULT '',
    ts BIGINT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER,
    method TEXT,
    decision TEXT NOT NULL,
    reason TEXT,
    bytes_out INTEGER NOT NULL DEFAULT 0
  )`,
];

const INDEXES = [
  "CREATE INDEX IF NOT EXISTS sandbox_leases_tenant_state ON sandbox_leases (tenant, state)",
  "CREATE INDEX IF NOT EXISTS sandbox_leases_state_warm ON sandbox_leases (state, warm)",
  "CREATE INDEX IF NOT EXISTS sandbox_events_lease_seq ON sandbox_events (lease_id, seq)",
  "CREATE INDEX IF NOT EXISTS sandbox_egress_lease_ts ON sandbox_egress_audit (lease_id, ts)",
];

export const LEASE_STATES = ["provisioning", "ready", "claimed", "suspended", "released", "failed"];
const LIVE_STATES = ["provisioning", "ready", "claimed"];

// ── store ───────────────────────────────────────────────────────────────────

// 共享 PG 上有多套组件，pg-sync 的 search_path 默认是 facade,observer,stats,public
// —— 未限定的 sandbox_* 会先命中 facade schema 里的同名表（2026-12-31 线上实测：
// 我们的租约写进了 facade.sandbox_leases，observer 自己的表反而空着，随后报
// `column state_since of relation sandbox_leases does not exist`）。沙箱四张表
// 归 observer schema 独有，所以走 PG 时把未限定的表名显式限定到 observer.*。
const SANDBOX_TABLES = ["sandbox_templates", "sandbox_leases", "sandbox_events", "sandbox_egress_audit"];
export function qualifySandboxSql(sql) {
  const text = String(sql);
  if (!text) return text;
  let out = text;
  for (const t of SANDBOX_TABLES) {
    out = out.replace(new RegExp(`(?<!observer\\.)\\b${t}\\b`, "g"), `observer.${t}`);
  }
  return out;
}

function scopedToObserver(db) {
  return {
    prepare: (sql) => db.prepare(qualifySandboxSql(sql)),
    exec: (sql) => db.exec(qualifySandboxSql(sql)),
    pragma: (...a) => db.pragma?.(...a),
    transaction: (fn) => db.transaction(fn),
    close: () => db.close?.(),
  };
}

export function createSandboxStore({ file, pgUri } = {}) {
  const backend = resolveStoreBackend({ file, pgUri });
  let isPg = backend.kind === "pg";
  let degraded = null;
  let db = null;
  if (isPg) {
    try {
      db = scopedToObserver(new PgSyncDatabase(backend.url));
      const ddlFile = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..", "scripts", "sql", "fleet-observer.sql");
      if (existsSync(ddlFile)) db.exec(readFileSync(ddlFile, "utf8"));
    } catch (e) {
      degraded = { reason: String(e?.message ?? e ?? "unknown error"), fallback: "sqlite" };
      isPg = false;
      db = null;
    }
  }
  if (!db) {
    const f = isPg ? file : (degraded && file ? `${file}.degraded.db` : file);
    mkdirSync(path.dirname(f), { recursive: true });
    db = new Database(f);
    db.pragma("journal_mode = WAL");
  }
  // 无论 PG 走 DDL 文件还是 SQLite，这两条 DDL 都必须幂等落地：PG 分支里
  // fleet-observer.sql 已含同样表结构，重复执行是 no-op。
  for (const stmt of DDL) db.exec(stmt);
  for (const stmt of INDEXES) db.exec(stmt);
  // 老库带过来的表没有新列：CREATE TABLE IF NOT EXISTS 不会补列，必须显式 ALTER。
  if (!isPg) {
    try {
      const cols = new Set(db.prepare("PRAGMA table_info(sandbox_templates)").all().map((c) => c.name));
      if (!cols.has("sidecar_image")) db.exec("ALTER TABLE sandbox_templates ADD COLUMN sidecar_image TEXT");
      const lcols = new Set(db.prepare("PRAGMA table_info(sandbox_leases)").all().map((c) => c.name));
      if (!lcols.has("state_since")) db.exec("ALTER TABLE sandbox_leases ADD COLUMN state_since BIGINT");
    } catch { /* 列已存在或表不可读：不影响主路径 */ }
  }

  const nowMs = (v) => Number(v) || 0;
  const rowOf = (t) => (t ? {
    ...t,
    command: safeJson(t.command_json, []),
    env: safeJson(t.env_json, {}),
    secret_refs: safeJson(t.secret_refs_json, []),
    cpu_milli: Number(t.cpu_milli),
    mem_mib: Number(t.mem_mib),
    health_path: t.health_path ?? null,
    chown_home: Number(t.chown_home) !== 0,
    sidecar_image: t.sidecar_image ?? null,
    port: Number(t.port),
    warm_size: Number(t.warm_size),
    workspace_gi: Number(t.workspace_gi),
  } : null);
  const leaseOf = (l) => (l ? {
    ...l,
    warm: Number(l.warm) === 1,
    wake_count: Number(l.wake_count) || 0,
    state_since: l.state_since == null ? null : nowMs(l.state_since),
    created_at: nowMs(l.created_at),
    claimed_at: l.claimed_at == null ? null : nowMs(l.claimed_at),
    ready_at: l.ready_at == null ? null : nowMs(l.ready_at),
    last_active_at: l.last_active_at == null ? null : nowMs(l.last_active_at),
    expires_at: l.expires_at == null ? null : nowMs(l.expires_at),
    suspended_at: l.suspended_at == null ? null : nowMs(l.suspended_at),
    released_at: l.released_at == null ? null : nowMs(l.released_at),
  } : null);

  return {
    backend,
    degraded,
    db,
    close() { try { db.close?.(); } catch { /* ignore */ } },

    upsertTemplate(t) {
      const ts = Date.now();
      const existing = db.prepare("SELECT id, created_at FROM sandbox_templates WHERE id = ?").get(t.id);
      const vals = [
        t.display_name, t.harness, t.image, JSON.stringify(t.command ?? []), t.port,
        t.cpu_milli, t.mem_mib, t.runtime_class, t.egress_profile, t.warm_size,
        t.workspace_gi, JSON.stringify(t.env ?? {}), JSON.stringify(t.secret_refs ?? []),
        t.idle_ttl_ms ?? null, t.max_ttl_ms ?? null, t.health_path ?? null, t.chown_home === false ? 0 : 1,
        t.sidecar_image ?? null, ts,
      ];
      if (existing) {
        db.prepare(`UPDATE sandbox_templates SET display_name=?,harness=?,image=?,command_json=?,port=?,cpu_milli=?,mem_mib=?,runtime_class=?,egress_profile=?,warm_size=?,workspace_gi=?,env_json=?,secret_refs_json=?,idle_ttl_ms=?,max_ttl_ms=?,health_path=?,chown_home=?,sidecar_image=?,updated_at=? WHERE id=?`)
          .run(...vals, t.id);
      } else {
        db.prepare(`INSERT INTO sandbox_templates (id,display_name,harness,image,command_json,port,cpu_milli,mem_mib,runtime_class,egress_profile,warm_size,workspace_gi,env_json,secret_refs_json,idle_ttl_ms,max_ttl_ms,health_path,chown_home,sidecar_image,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(t.id, ...vals.slice(0, 18), ts, ts);
      }
      return rowOf(db.prepare("SELECT * FROM sandbox_templates WHERE id = ?").get(t.id));
    },
    listTemplates() {
      return db.prepare("SELECT * FROM sandbox_templates ORDER BY id").all().map(rowOf);
    },
    getTemplate(id) {
      return rowOf(db.prepare("SELECT * FROM sandbox_templates WHERE id = ?").get(id));
    },

    insertLease(l) {
      db.prepare(`INSERT INTO sandbox_leases (id,template_id,tenant,holder,session_id,state,warm,pod_name,pvc_name,created_at,expires_at,state_since)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(l.id, l.template_id, l.tenant, l.holder ?? "", l.session_id ?? null, l.state, l.warm ? 1 : 0,
          l.pod_name ?? null, l.pvc_name ?? null, l.created_at, l.expires_at ?? null, l.created_at);
      return this.getLease(l.id);
    },
    updateLease(id, patch) {
      const cols = [];
      const args = [];
      for (const [k, v] of Object.entries(patch)) {
        cols.push(`${k}=?`);
        args.push(typeof v === "boolean" ? (v ? 1 : 0) : v);
      }
      if (!cols.length) return this.getLease(id);
      // 状态迁移自动记时间戳：provisioning 超时靠它判断"这次等多久了"，
      // 否则一次 suspend→resume 会沿用几十秒前的 created_at 被立刻判超时。
      if (Object.prototype.hasOwnProperty.call(patch, "state") && !Object.prototype.hasOwnProperty.call(patch, "state_since")) {
        cols.push("state_since=?");
        args.push(Date.now());
      }
      db.prepare(`UPDATE sandbox_leases SET ${cols.join(",")} WHERE id=?`).run(...args, id);
      return this.getLease(id);
    },
    getLease(id) {
      return leaseOf(db.prepare("SELECT * FROM sandbox_leases WHERE id = ?").get(id));
    },
    listLeases({ tenant = null, state = null, limit = 200 } = {}) {
      const where = [];
      const args = [];
      if (tenant) { where.push("tenant=?"); args.push(tenant); }
      if (state) { where.push("state=?"); args.push(state); }
      const sql = `SELECT * FROM sandbox_leases ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ?`;
      return db.prepare(sql).all(...args, limit).map(leaseOf);
    },
    countLive({ tenant, templateId = null } = {}) {
      const args = [tenant, ...LIVE_STATES];
      let sql = `SELECT COUNT(*) AS n FROM sandbox_leases WHERE tenant=? AND state IN (?,?,?) AND warm=0`;
      if (templateId) { sql += " AND template_id=?"; args.push(templateId); }
      return Number(db.prepare(sql).get(...args)?.n) || 0;
    },
    readyWarm(templateId) {
      return db.prepare("SELECT * FROM sandbox_leases WHERE template_id=? AND warm=1 AND state='ready' ORDER BY ready_at ASC")
        .all(templateId).map(leaseOf);
    },
    countWarm(templateId) {
      return db.prepare("SELECT COUNT(*) AS n FROM sandbox_leases WHERE template_id=? AND warm=1 AND state IN ('provisioning','ready')")
        .get(templateId)?.n ?? 0;
    },
    expiredLeases(now, { idle = true } = {}) {
      const rows = db.prepare(`SELECT * FROM sandbox_leases WHERE warm=0 AND state IN ('provisioning','ready','claimed') AND expires_at IS NOT NULL AND expires_at < ?`)
        .all(now);
      if (!idle) return rows.map(leaseOf);
      const staleWarm = db.prepare(`SELECT * FROM sandbox_leases WHERE warm=1 AND state IN ('provisioning','ready') AND created_at < ?`)
        .all(now - 24 * 3600_000);
      return [...rows, ...staleWarm].map(leaseOf);
    },

    appendEvent(leaseId, kind, payload, ts = Date.now()) {
      const seq = (Number(db.prepare("SELECT MAX(seq) AS s FROM sandbox_events WHERE lease_id=?").get(leaseId)?.s) || 0) + 1;
      const id = ulid();
      db.prepare("INSERT INTO sandbox_events (id,lease_id,seq,ts,kind,payload) VALUES (?,?,?,?,?,?)")
        .run(id, leaseId, seq, ts, kind, JSON.stringify(payload ?? {}));
      return { id, lease_id: leaseId, seq, ts, kind, payload: payload ?? {} };
    },
    listEvents(leaseId, { since = 0, limit = 200 } = {}) {
      return db.prepare("SELECT * FROM sandbox_events WHERE lease_id=? AND seq>? ORDER BY seq ASC LIMIT ?")
        .all(leaseId, Number(since) || 0, Number(limit) || 200)
        .map((r) => ({ id: r.id, lease_id: r.lease_id, seq: Number(r.seq), ts: nowMs(r.ts), kind: r.kind, payload: safeJson(r.payload, {}) }));
    },
    recordEgress(rows) {
      let n = 0;
      for (const r of rows) {
        db.prepare("INSERT INTO sandbox_egress_audit (id,lease_id,ts,host,port,method,decision,reason,bytes_out) VALUES (?,?,?,?,?,?,?,?,?)")
          .run(ulid(), r.lease_id ?? "", Number(r.ts) || Date.now(), String(r.host ?? ""), r.port ?? null,
            r.method ?? null, String(r.decision ?? "deny"), r.reason ?? null, Number(r.bytes_out) || 0);
        n += 1;
      }
      return n;
    },
    listEgress(leaseId, { limit = 200 } = {}) {
      return db.prepare("SELECT * FROM sandbox_egress_audit WHERE lease_id=? ORDER BY ts DESC LIMIT ?")
        .all(leaseId, Number(limit) || 200);
    },
    egressDecisionCounts(now, windowMs = 3600_000) {
      return db.prepare(`SELECT decision, COUNT(*) AS n FROM sandbox_egress_audit WHERE ts > ? GROUP BY decision`)
        .all(now - windowMs).map((r) => ({ decision: r.decision, n: Number(r.n) }));
    },
  };
}

function safeJson(text, fallback) {
  try { return JSON.parse(text); } catch { return fallback; }
}

// ── Kubernetes REST client（只用 fetch/HTTPS，不引 client-node） ─────────────
//
// 为什么要自己写：observer 只需要 create/get/delete pod 与 pvc 这几个动作，拉
// @kubernetes/client-node 会多一棵依赖树进镜像，且它自带的 watch 会在长连接上
// 悄悄泄漏。这里每个调用都是有界超时的单次请求。

export function createKubeClient({ host, port = 443, token, ca, fetchImpl = null, timeoutMs = 8000, log = () => {} } = {}) {
  const base = `https://${host}:${port}`;
  const agent = ca ? new https.Agent({ ca, keepAlive: false }) : undefined;
  const call = async (method, p, body) => {
    const url = `${base}${p}`;
    const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
    if (body) headers["content-type"] = "application/json";
    if (fetchImpl) {
      const res = await fetchImpl(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
      const text = await res.text();
      return { status: res.status, body: text ? safeJson(text, { raw: text }) : {} };
    }
    return await new Promise((resolve, reject) => {
      const req = https.request(url, { method, headers, agent, timeout: timeoutMs }, (res) => {
        let data = "";
        res.on("data", (c) => { data += c; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data ? safeJson(data, { raw: data }) : {} }));
      });
      req.on("timeout", () => req.destroy(new Error(`kube ${method} ${p} timeout after ${timeoutMs}ms`)));
      req.on("error", reject);
      if (body) req.write(JSON.stringify(body));
      req.end();
    });
  };
  return {
    async createPod(namespace, manifest) {
      const r = await call("POST", `/api/v1/namespaces/${namespace}/pods`, manifest);
      if (r.status >= 300) throw new Error(`createPod ${r.status}: ${JSON.stringify(r.body).slice(0, 400)}`);
      return r.body;
    },
    async deletePod(namespace, name, { graceSeconds = 0 } = {}) {
      const r = await call("DELETE", `/api/v1/namespaces/${namespace}/pods/${name}?gracePeriodSeconds=${graceSeconds}`);
      if (r.status === 404) return false;
      if (r.status >= 300) throw new Error(`deletePod ${r.status}: ${JSON.stringify(r.body).slice(0, 400)}`);
      return true;
    },
    async getPod(namespace, name) {
      const r = await call("GET", `/api/v1/namespaces/${namespace}/pods/${name}`);
      if (r.status === 404) return null;
      if (r.status >= 300) throw new Error(`getPod ${r.status}`);
      return podState(r.body);
    },
    async listPods(namespace, labelSelector) {
      const r = await call("GET", `/api/v1/namespaces/${namespace}/pods?labelSelector=${encodeURIComponent(labelSelector)}`);
      if (r.status >= 300) throw new Error(`listPods ${r.status}`);
      return (r.body.items ?? []).map(podState);
    },
    async createPvc(namespace, manifest) {
      const r = await call("POST", `/api/v1/namespaces/${namespace}/persistentvolumeclaims`, manifest);
      // 409 = 已存在（warm 槽复用在 resume 路径上会撞到），不是错误。
      if (r.status >= 300 && r.status !== 409) throw new Error(`createPvc ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}`);
      return r.body;
    },
    async deletePvc(namespace, name) {
      const r = await call("DELETE", `/api/v1/namespaces/${namespace}/persistentvolumeclaims/${name}`);
      if (r.status === 404) return false;
      if (r.status >= 300) throw new Error(`deletePvc ${r.status}`);
      return true;
    },
    async getConfigMap(namespace, name) {
      const r = await call("GET", `/api/v1/namespaces/${namespace}/configmaps/${name}`);
      if (r.status === 404) return null;
      if (r.status >= 300) throw new Error(`getConfigMap ${r.status}`);
      return r.body?.data ?? null;
    },
    async getSecret(namespace, name) {
      const r = await call("GET", `/api/v1/namespaces/${namespace}/secrets/${name}`);
      if (r.status === 404) return null;
      if (r.status >= 300) throw new Error(`getSecret ${r.status}`);
      return r.body?.data ?? {};
    },
    log,
  };
}

function podState(p) {
  const cs = p?.status?.containerStatuses?.[0] ?? null;
  return {
    name: p?.metadata?.name ?? "",
    phase: p?.status?.phase ?? "Unknown",
    ip: p?.status?.podIP ?? null,
    node: p?.spec?.nodeName ?? null,
    ready: cs?.ready === true,
    restarts: Number(cs?.restartCount) || 0,
    waiting: cs?.state?.waiting?.reason ?? null,
    reason: p?.status?.reason ?? cs?.state?.waiting?.reason ?? null,
    labels: p?.metadata?.labels ?? {},
    createdAt: p?.metadata?.creationTimestamp ?? null,
  };
}

// ── config ──────────────────────────────────────────────────────────────────

export function parseSandboxConfig(env = process.env) {
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  const truthy = (v) => ["1", "true", "yes", "on"].includes(String(v ?? "").toLowerCase());
  let templates = [];
  if (env.WANXING_SANDBOX_TEMPLATES) {
    try {
      const parsed = JSON.parse(env.WANXING_SANDBOX_TEMPLATES);
      if (Array.isArray(parsed)) templates = parsed;
    } catch { templates = []; }
  }
  return {
    enabled: truthy(env.WANXING_SANDBOX_ENABLED),
    namespace: env.WANXING_SANDBOX_NAMESPACE || "fd-prod",
    storageClass: env.WANXING_SANDBOX_STORAGE_CLASS || "local-path",
    egressProxy: env.WANXING_SANDBOX_EGRESS_PROXY || "http://egress-proxy.fd-prod.svc.cluster.local:3128",
    egressAllowlistConfigMap: env.WANXING_SANDBOX_ALLOWLIST_CONFIGMAP || "sandbox-egress-allowlist",
    // 边车镜像默认跟随 observer 自身镜像（同仓同 image，只是另一个入口）。
    egressSidecarImage: env.WANXING_SANDBOX_SIDECAR_IMAGE || env.WANXING_OBSERVER_IMAGE || "",
    tickIntervalMs: num(env.WANXING_SANDBOX_TICK_SECS, 3) * 1000,
    claimWaitMs: num(env.WANXING_SANDBOX_CLAIM_WAIT_MS, 8000),
    provisionTimeoutMs: num(env.WANXING_SANDBOX_PROVISION_TIMEOUT_SECS, 180) * 1000,
    claimTtlMs: num(env.WANXING_SANDBOX_CLAIM_TTL_SECS, 1800) * 1000,
    warmMaxAgeMs: num(env.WANXING_SANDBOX_WARM_MAX_AGE_SECS, 1800) * 1000,
    tenantMaxConcurrent: num(env.WANXING_SANDBOX_TENANT_MAX_CONCURRENT, 4),
    poolMaxTotal: num(env.WANXING_SANDBOX_POOL_MAX, 4),
    // 明确排除的节点（容器运行时劣化的节点：镜像拉取/创建 pod 动辄 1-3 分钟，
    // 冷启会在 180s 内根本起不来）。逗号分隔 hostname；调度期用 nodeAffinity NotIn 排除。
    nodeExclude: String(env.WANXING_SANDBOX_NODE_EXCLUDE || "").split(",").map((x) => x.trim()).filter(Boolean),
    templates,
    // 集群内 API server 坐标：kubelet 会注入 KUBERNETES_SERVICE_HOST/PORT。
    kube: {
      host: env.KUBERNETES_SERVICE_HOST || "kubernetes.default.svc",
      port: num(env.KUBERNETES_SERVICE_PORT, 443),
      token: env.WANXING_SANDBOX_SA_TOKEN || readFileSafe("/var/run/secrets/kubernetes.io/serviceaccount/token"),
      ca: env.WANXING_SANDBOX_SA_CA || readFileSafe("/var/run/secrets/kubernetes.io/serviceaccount/ca.crt"),
    },
  };
}

function readFileSafe(p) {
  try { return readFileSync(p, "utf8"); } catch { return null; }
}

// ── plane ───────────────────────────────────────────────────────────────────

export function createSandboxPlane({
  store,
  kube,
  config = {},
  now = Date.now,
  log = () => {},
  proxyRequest = null, // (req,res,target) => void，由 observer 注入（避免这里依赖 express）
} = {}) {
  const cfg = {
    namespace: "fd-prod",
    storageClass: "local-path",
    egressProxy: "",
    egressAllowlistConfigMap: "sandbox-egress-allowlist",
    egressSidecarImage: "",
    provisionTimeoutMs: 180_000,
    claimWaitMs: 8000,
    claimTtlMs: 30 * 60_000,
    warmMaxAgeMs: 30 * 60_000,
    tenantMaxConcurrent: 4,
    poolMaxTotal: 4,
    nodeExclude: [],
    ...config,
  };
  const ns = cfg.namespace;

  const podNameFor = (leaseId) => `sbx-${leaseId.slice(-10).toLowerCase()}`;

  // egress 白名单是代理与"域名钉住"共同的真源：统一读同一个 ConfigMap，
  // 不在清单里维护第二份 host 列表，避免两处漂移。
  const allowCache = { at: 0, profiles: null };
  async function egressHostsFor(template) {
    const profile = template?.egress_profile;
    if (!profile || typeof kube.getConfigMap !== "function") return [];
    const cmName = cfg.egressAllowlistConfigMap || "sandbox-egress-allowlist";
    if (!allowCache.profiles || now() - allowCache.at > 30_000) {
      try {
        const data = await kube.getConfigMap(ns, cmName);
        const raw = data?.["allowlist.json"] ?? data?.profiles ?? null;
        const parsed = raw ? JSON.parse(raw) : null;
        allowCache.profiles = parsed?.profiles ?? {};
        allowCache.at = now();
      } catch (err) {
        // 读不到就按"空白名单"走：沙箱起得来但没有钉住的域名 → 出网被
        // NetworkPolicy 直接丢，等于默认拒绝。fail-closed 而不是 fail-open。
        log(`egress allowlist unavailable (${err.message}) — sandbox starts with no pinned hosts`);
      }
    }
    const allow = allowCache.profiles?.[profile]?.allow ?? [];
    const hosts = allow
      .filter((e) => Number(e.port ?? 443) === 443)
      .map((e) => String(e.host ?? "").toLowerCase())
      .filter((h) => h && !h.startsWith("*"));
    return [...new Set(hosts)];
  }
  const pvcNameFor = (leaseId) => `sbx-ws-${leaseId.slice(-10).toLowerCase()}`;

  function podManifest({ lease, template, pvcName, warm, egressHosts = [] }) {
    const env = [];
    for (const [k, v] of Object.entries(template.env ?? {})) env.push({ name: k, value: String(v) });
    env.push(
      { name: "WANXING_SANDBOX_LEASE_ID", value: lease.id },
      { name: "WANXING_SANDBOX_TEMPLATE", value: template.id },
      { name: "WANXING_SANDBOX_TENANT", value: lease.tenant },
      { name: "WANXING_SANDBOX_WARM", value: warm ? "1" : "0" },
      { name: "WANXING_SANDBOX_EVENT_ENDPOINT", value: `${cfg.eventEndpoint || ""}` },
      { name: "WANXING_SANDBOX_EGRESS_TOKEN", value: lease.id },
      // 不再给 HTTP_PROXY/HTTPS_PROXY：Node 的 fetch/undici 完全忽略它，curl 会
      // 带上却发不出 Proxy-Authorization → 407。出网一律走 egressForwardSidecar
      // 的"hostAliases 钉住 + 边车转发"，不依赖客户端是否支持代理。
      { name: "NO_PROXY", value: "localhost,127.0.0.1,.svc,.cluster.local" },
    );
    for (const ref of template.secret_refs ?? []) {
      env.push({ name: ref.env ?? ref.name, valueFrom: { secretKeyRef: { name: ref.name, key: ref.key ?? ref.name, optional: true } } });
    }
    const labels = {
      app: "sandbox-runner",
      "facet.io/plane": "session-sandbox",
      "wanxing.dev/lease": lease.id,
      "wanxing.dev/template": template.id,
      ...(warm ? { "wanxing.dev/warm": "1" } : {}),
    };
    const command = template.command?.length ? template.command : ["node", "agent-runner/index.js"];
    // egress 边车：在 pod 网络命名空间里占住 127.0.0.1:443/:80，把被钉住的域名
    // 的流量以 CONNECT 方式经集中代理出网（带本租约凭证，策略与审计只有一份）。
    const sidecarImage = template.sidecar_image || cfg.egressSidecarImage;
    const sidecar = egressHosts.length && sidecarImage ? [{
      name: "egress-forward",
      image: sidecarImage,
      imagePullPolicy: "IfNotPresent",
      command: ["node", "services/sandbox-egress/forward.js"],
      env: [
        { name: "WANXING_SANDBOX_LEASE_ID", value: lease.id },
        { name: "WANXING_EGRESS_PROXY", value: cfg.egressProxy },
        // 8899：平台侧模型出口网关（model-egress:8899，明文 HTTP）也走 egress-proxy
        // 的 CONNECT 转发 —— 与 443/80 同一份白名单/审计，模型回合的出口在 egress 审计
        // 里留 allow 行（A3 的「回合后新 allow/deny 行」取证靠这条）。hostAliases 由
        // sandbox-egress-allowlist 的 model-egress 档里的 host 决定。
        { name: "WANXING_EGRESS_FORWARD_PORTS", value: "443,80,8899" },
      ],
      resources: {
        requests: { cpu: "10m", memory: "32Mi" },
        limits: { cpu: "200m", memory: "128Mi" },
      },
      // 绑 80/443 要特权端口；只给这一条能力，其余全 drop。
      securityContext: { runAsUser: 0, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"], add: ["NET_BIND_SERVICE"] } },
      // 探针不能用 tcpSocket：边车只绑 127.0.0.1（pod 内可达、pod 外不可达），
      // kubelet 的 tcp 探针打的是 pod IP → 永远 connection refused → pod 永远
      // NotReady → warm 租约永远停在 provisioning（2026-12-31 线上实测）。
      readinessProbe: {
        exec: { command: ["node", "-e", "const s=require('net').connect(443,'127.0.0.1');s.on('connect',()=>{s.end();process.exit(0)});s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),1500)"] },
        initialDelaySeconds: 1, periodSeconds: 5, failureThreshold: 3,
      },
    }] : [];
    return {
      apiVersion: "v1",
      kind: "Pod",
      metadata: {
        name: lease.pod_name,
        namespace: ns,
        labels,
        annotations: {
          "wanxing.dev/tenant": lease.tenant,
          "wanxing.dev/claimed": warm ? "0" : "1",
        },
      },
      spec: {
        // 用户态内核：不共享宿主内核，container escape 面从这里断开。
        runtimeClassName: template.runtime_class || "gvisor",
        enableServiceLinks: false,
        automountServiceAccountToken: false,
        ...((cfg.nodeExclude ?? []).length ? {
          affinity: {
            nodeAffinity: {
              requiredDuringSchedulingIgnoredDuringExecution: {
                nodeSelectorTerms: [{ matchExpressions: [{ key: "kubernetes.io/hostname", operator: "NotIn", values: cfg.nodeExclude }] }],
              },
            },
          },
        } : {}),
        terminationGracePeriodSeconds: 5,
        restartPolicy: "Always",
        // 钉住：白名单里的域名在 pod 内一律解析到 127.0.0.1，由 egress 边车接住。
        // 不在名单里的域名解析到公网 IP 后，被 NetworkPolicy（只放 DNS+代理）丢弃。
        ...(egressHosts.length ? { hostAliases: egressHosts.map((h) => ({ ip: "127.0.0.1", hostnames: [h] })) } : {}),
        containers: [{
          name: "sandbox",
          image: template.image,
          imagePullPolicy: "IfNotPresent",
          command,
          ports: [{ name: "http", containerPort: template.port || 8891 }],
          env,
          envFrom: [],
          resources: {
            requests: { cpu: `${Math.max(100, Math.round((template.cpu_milli || 500) / 2))}m`, memory: `${Math.max(128, Math.round((template.mem_mib || 1024) / 2))}Mi` },
            limits: { cpu: `${template.cpu_milli || 500}m`, memory: `${template.mem_mib || 1024}Mi` },
          },
          volumeMounts: [{ name: "workspace", mountPath: "/data" }],
          securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
          // 探针形态按模板声明：platform 的 agent-runner /healthz 要凭证，TCP 探针
          // 只问"端口起来了没有"，这是"pod 可用"与"调用方能过"的正确分界。
          readinessProbe: template.health_path
            ? { httpGet: { path: template.health_path, port: template.port || 8891 }, initialDelaySeconds: 2, periodSeconds: 5, failureThreshold: 6 }
            : { tcpSocket: { port: template.port || 8891 }, initialDelaySeconds: 2, periodSeconds: 5, failureThreshold: 6 },
        }, ...sidecar],
        // 新 PVC 是 root 所有的；runner 以 uid 1000 跑，写不进 /data 就会在启动期
        // 直接失败。这一步与平台侧 agent-runner 的 chown-home init 一致。
        initContainers: template.chown_home === false ? [] : [{
          name: "chown-home",
          image: template.image,
          command: ["sh", "-c", "chown -R 1000:1000 /data || true"],
          securityContext: { runAsUser: 0 },
          volumeMounts: [{ name: "workspace", mountPath: "/data" }],
          resources: { requests: { cpu: "10m", memory: "16Mi" } },
        }],
        volumes: [{ name: "workspace", persistentVolumeClaim: { claimName: pvcName } }],
      },
    };
  }

  function pvcManifest({ lease, template }) {
    return {
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: {
        name: lease.pvc_name,
        namespace: ns,
        labels: { "app": "sandbox-workspace", "wanxing.dev/template": template.id, "wanxing.dev/lease": lease.id },
      },
      spec: {
        accessModes: ["ReadWriteOnce"],
        storageClassName: cfg.storageClass,
        resources: { requests: { storage: `${template.workspace_gi || 2}Gi` } },
      },
    };
  }

  async function spawnLease({ template, tenant, holder, sessionId, warm }) {
    const id = ulid();
    const ts = now();
    const lease = store.insertLease({
      id,
      template_id: template.id,
      tenant,
      holder,
      session_id: sessionId ?? null,
      state: "provisioning",
      warm,
      pod_name: podNameFor(id),
      pvc_name: pvcNameFor(id),
      created_at: ts,
      expires_at: warm ? null : ts + cfg.claimTtlMs,
    });
    try {
      const egressHosts = await egressHostsFor(template);
      await kube.createPvc(ns, pvcManifest({ lease, template }));
      await kube.createPod(ns, podManifest({ lease, template, pvcName: lease.pvc_name, warm, egressHosts }));
      store.appendEvent(lease.id, warm ? "pool.provisioning" : "sandbox.provisioning",
        { template: template.id, tenant, warm, runtime_class: template.runtime_class, image: template.image }, ts);
      return store.getLease(lease.id);
    } catch (e) {
      store.updateLease(lease.id, { state: "failed", reason: String(e?.message ?? e).slice(0, 500) });
      store.appendEvent(lease.id, "sandbox.failed", { reason: String(e?.message ?? e).slice(0, 500) }, now());
      log(`sandbox spawn failed ${lease.id}: ${e?.message ?? e}`);
      return store.getLease(lease.id);
    }
  }

  async function deletePodQuiet(leaseId, podName) {
    if (!podName) return;
    try { await kube.deletePod(ns, podName); } catch (e) { log(`sandbox deletePod ${podName} failed: ${e?.message ?? e}`); }
  }

  const api = {
    config: cfg,

    registerTemplate(spec) {
      if (!spec?.id || !spec?.image) throw new Error("template requires id and image");
      return store.upsertTemplate({
        id: spec.id,
        display_name: spec.display_name ?? spec.id,
        harness: spec.harness ?? "doubao-acp",
        image: spec.image,
        command: spec.command ?? [],
        port: Number(spec.port) || 8891,
        cpu_milli: Number(spec.cpu_milli) || 500,
        mem_mib: Number(spec.mem_mib) || 1024,
        runtime_class: spec.runtime_class ?? "gvisor",
        egress_profile: spec.egress_profile ?? "default-deny",
        warm_size: Number(spec.warm_size) || 0,
        workspace_gi: Number(spec.workspace_gi) || 2,
        env: spec.env ?? {},
        secret_refs: spec.secret_refs ?? [],
        idle_ttl_ms: spec.idle_ttl_ms ?? null,
        max_ttl_ms: spec.max_ttl_ms ?? null,
        health_path: spec.health_path ?? null,
        chown_home: spec.chown_home !== false,
        sidecar_image: spec.sidecar_image ?? null,
      });
    },
    listTemplates() { return store.listTemplates(); },
    getTemplate(id) { return store.getTemplate(id); },

    list({ tenant = null, state = null, limit = 200 } = {}) {
      return store.listLeases({ tenant, state, limit });
    },
    get(id) { return store.getLease(id); },

    async claim({ template: templateId, tenant = "default", holder = "", session_id = null, ttl_ms = null, wait_ms = 0 } = {}) {
      const template = store.getTemplate(templateId);
      if (!template) {
        const err = new Error(`unknown sandbox template: ${templateId}`);
        err.statusCode = 404;
        throw err;
      }
      const live = store.countLive({ tenant });
      if (live >= cfg.tenantMaxConcurrent) {
        const err = new Error(`tenant ${tenant} sandbox concurrency ${live} >= ${cfg.tenantMaxConcurrent}`);
        err.statusCode = 429;
        err.code = "sandbox_quota_exceeded";
        throw err;
      }
      // 先吃 warm pool：这是「<2s 分配」与「10–30s 冷启」的全部差别。
      const warm = store.readyWarm(template.id)[0];
      if (warm) {
        const ts = now();
        const claimed = store.updateLease(warm.id, {
          warm: 0, state: "claimed", tenant, holder, session_id, claimed_at: ts, last_active_at: ts, state_since: ts,
          expires_at: ts + (Number(ttl_ms) || cfg.claimTtlMs),
        });
        store.appendEvent(warm.id, "sandbox.claimed", { from_pool: true, tenant, holder, latency_ms: ts - (warm.ready_at ?? ts) }, ts);
        return { lease: claimed, from_pool: true };
      }
      const lease = await spawnLease({ template, tenant, holder, sessionId: session_id, warm: false });
      if (Number(ttl_ms)) store.updateLease(lease.id, { expires_at: now() + Number(ttl_ms) });
      const waitMs = Math.max(0, Math.min(Number(wait_ms) || 0, 60_000));
      if (waitMs > 0) {
        const ready = await api.waitForReady(lease.id, waitMs);
        return { lease: ready, from_pool: false };
      }
      return { lease: store.getLease(lease.id), from_pool: false };
    },

    async waitForReady(id, waitMs) {
      const deadline = now() + waitMs;
      while (now() < deadline) {
        const lease = store.getLease(id);
        if (!lease) return null;
        if (lease.state === "ready" || lease.state === "claimed") return lease;
        if (lease.state === "failed") return lease;
        await sleep(250);
        await api.reconcileLease(id);
      }
      return store.getLease(id);
    },

    async reconcileLease(id) {
      const lease = store.getLease(id);
      if (!lease || !lease.pod_name) return lease;
      if (["released", "suspended", "failed"].includes(lease.state)) return lease;
      let pod = null;
      try { pod = await kube.getPod(ns, lease.pod_name); } catch (e) { log(`sandbox getPod ${lease.pod_name}: ${e?.message ?? e}`); return lease; }
      if (!pod) {
        if (lease.state === "provisioning") store.updateLease(id, { state: "failed", reason: "pod_missing", state_since: now() });
        return store.getLease(id);
      }
      if (pod.ready && lease.state === "provisioning") {
        const ts = now();
        const patch = { state: lease.warm ? "ready" : "claimed", pod_ip: pod.ip, node: pod.node, ready_at: ts, last_active_at: ts };
        if (!lease.warm) patch.claimed_at = lease.claimed_at ?? ts;
        store.updateLease(id, patch);
        store.appendEvent(id, lease.warm ? "pool.ready" : "sandbox.ready", { pod: pod.name, ip: pod.ip, node: pod.node }, ts);
      } else if (pod.ip && pod.ip !== lease.pod_ip) {
        store.updateLease(id, { pod_ip: pod.ip, node: pod.node });
      }
      // 第三路：pod 起来了但探针长期不过（端口错/镜像错/死锁），state 会一直挂在
      // provisioning，既占着租户并发额度又占 warm 计数，池子再也补不上。
      if (lease.state === "provisioning") {
        const since = lease.state_since ?? lease.created_at ?? 0;
        if (since && now() - since > cfg.provisionTimeoutMs) {
          const reason = `provision_timeout(${Math.round((now() - since) / 1000)}s)`;
          store.updateLease(id, { state: "failed", reason, pod_ip: null, state_since: now() });
          store.appendEvent(id, "sandbox.failed", { reason, phase: pod.phase }, now());
          return store.getLease(id);
        }
      }
      // 失败判定两路：pod phase=Failed，以及容器在 Running phase 里反复崩
      // （CrashLoopBackOff 时 phase 一直是 Running/restarts 涨）。只判 phase 会让
      // 一个坏槽位永远占着 warm 计数、池子再也补不上——2026-12-31 实测踩过。
      const crashloop = !pod.ready && (pod.restarts >= 3 || pod.waiting === "CrashLoopBackOff");
      if (pod.phase === "Failed" || (crashloop && ["provisioning", "claimed"].includes(lease.state))) {
        const reason = pod.phase === "Failed" ? (pod.reason ?? "pod_failed") : `crashloop:${pod.waiting ?? "restarts"}(${pod.restarts})`;
        store.updateLease(id, { state: "failed", reason, pod_ip: null });
        store.appendEvent(id, "sandbox.failed", { reason, phase: pod.phase, restarts: pod.restarts }, now());
      }
      return store.getLease(id);
    },

    async suspend(id, { reason = "suspend" } = {}) {
      const lease = store.getLease(id);
      if (!lease) return null;
      if (lease.state === "released") return lease;
      await deletePodQuiet(id, lease.pod_name);
      const ts = now();
      const next = store.updateLease(id, { state: "suspended", state_since: ts, suspended_at: ts, pod_ip: null, reason, expires_at: null });
      store.appendEvent(id, "sandbox.suspended", { reason, workspace: lease.pvc_name }, ts);
      return next;
    },

    async resume(id, { ttl_ms = null } = {}) {
      const lease = store.getLease(id);
      if (!lease) return null;
      const template = store.getTemplate(lease.template_id);
      if (!template) return lease;
      if (!["suspended", "failed"].includes(lease.state)) return lease;
      // 同一个 PVC：wake 之后 /data 还是原来那个工作区。
      const ts = now();
      store.updateLease(id, {
        state: "provisioning", state_since: ts, wake_count: (lease.wake_count || 0) + 1, suspended_at: null,
        expires_at: ts + (Number(ttl_ms) || cfg.claimTtlMs), last_active_at: ts,
      });
      const revived = store.getLease(id);
      try {
        const egressHosts = await egressHostsFor(template);
        await kube.createPvc(ns, pvcManifest({ lease: revived, template }));
        await kube.createPod(ns, podManifest({ lease: revived, template, pvcName: revived.pvc_name, warm: false, egressHosts }));
        store.appendEvent(id, "sandbox.resumed", { wake_count: revived.wake_count, workspace: revived.pvc_name }, ts);
      } catch (e) {
        store.updateLease(id, { state: "failed", reason: String(e?.message ?? e).slice(0, 500) });
        store.appendEvent(id, "sandbox.failed", { reason: String(e?.message ?? e).slice(0, 500) }, now());
      }
      return store.getLease(id);
    },

    async release(id, { keep_workspace = false, reason = "release" } = {}) {
      const lease = store.getLease(id);
      if (!lease) return null;
      if (lease.state === "released") return lease;
      await deletePodQuiet(id, lease.pod_name);
      if (!keep_workspace && lease.pvc_name) {
        try { await kube.deletePvc(ns, lease.pvc_name); } catch (e) { log(`sandbox deletePvc ${lease.pvc_name}: ${e?.message ?? e}`); }
      }
      const ts = now();
      const next = store.updateLease(id, { state: "released", state_since: ts, released_at: ts, pod_ip: null, reason, expires_at: null });
      store.appendEvent(id, "sandbox.released", { reason, keep_workspace }, ts);
      return next;
    },

    events(id, { since = 0, limit = 200 } = {}) {
      if (!store.getLease(id)) return null;
      return store.listEvents(id, { since, limit });
    },
    async emit(id, kind, payload = {}) {
      const lease = store.getLease(id);
      if (!lease) return null;
      if (kind === "turn_ended" && lease.state === "claimed") store.updateLease(id, { last_active_at: now() });
      return store.appendEvent(id, String(kind).slice(0, 64), payload);
    },
    egress(id, { limit = 200 } = {}) {
      if (!store.getLease(id)) return null;
      return store.listEgress(id, { limit });
    },
    recordEgress(rows) { return store.recordEgress(rows); },
    egressSummary(windowMs = 3600_000) {
      return { window_ms: windowMs, decisions: store.egressDecisionCounts(now(), windowMs) };
    },

    entryTarget(id) {
      const lease = store.getLease(id);
      if (!lease) {
        const err = new Error("sandbox not found");
        err.statusCode = 404;
        throw err;
      }
      if (!lease.pod_ip) {
        const err = new Error(`sandbox ${id} has no address (state=${lease.state})`);
        err.statusCode = 409;
        err.code = "sandbox_not_ready";
        throw err;
      }
      const template = store.getTemplate(lease.template_id);
      const port = template?.port || 8891;
      store.updateLease(id, { last_active_at: now() });
      return { host: lease.pod_ip, port, lease };
    },

    // 控制器循环：把 pod 真实状态抄回 lease、补 warm pool、回收过期租约。
    async tick() {
      const t = now();
      const live = store.listLeases({ limit: 500 }).filter((l) => ["provisioning", "ready", "claimed"].includes(l.state));
      for (const l of live) await api.reconcileLease(l.id);

      for (const l of store.expiredLeases(t)) {
        if (l.warm) { await api.release(l.id, { reason: "warm_aged_out" }); continue; }
        const template = store.getTemplate(l.template_id);
        const idleLimit = template?.idle_ttl_ms ? Math.max(0, t - (l.last_active_at ?? t)) > template.idle_ttl_ms : false;
        if (l.state === "claimed" && !idleLimit) {
          await api.suspend(l.id, { reason: "ttl_expired" });
        } else if (l.state === "claimed" && idleLimit) {
          await api.release(l.id, { reason: "idle_ttl_expired" });
        } else {
          await api.release(l.id, { reason: "ttl_expired" });
        }
      }

      // 失败租约的回收：pod 删掉、卷删掉，别让坏槽位长期吃磁盘与 warm 计数。
      for (const l of store.listLeases({ limit: 200 })) {
        if (l.state !== "failed" || (!l.pod_name && !l.pvc_name)) continue;
        await deletePodQuiet(l.id, l.pod_name);
        if (l.pvc_name) { try { await kube.deletePvc(ns, l.pvc_name); } catch (e) { log(`sandbox failed-pvc ${l.pvc_name}: ${e?.message ?? e}`); } }
        store.updateLease(l.id, { pod_name: null, pvc_name: null });
      }

      // warm pool 保温（受总池上限约束，按磁盘算的不是按 CPU）。
      const templates = store.listTemplates().filter((tm) => Number(tm.warm_size) > 0);
      let poolTotal = store.listLeases({ limit: 500 }).filter((l) => l.warm && ["provisioning", "ready"].includes(l.state)).length;
      for (const tm of templates) {
        let have = store.countWarm(tm.id);
        while (have < Number(tm.warm_size) && poolTotal < cfg.poolMaxTotal) {
          await spawnLease({ template: tm, tenant: "warm", holder: "warm-pool", sessionId: null, warm: true });
          have += 1;
          poolTotal += 1;
        }
      }
    },

    // 同步（store 是同步的）：早先是 async，路由里直接 res.json 就把 Promise
    // 序列化成了 {}——线上实测 `warm: {}`，读面等于废了。
    warmStatus() {
      const rows = store.listTemplates().map((tm) => ({
        template: tm.id, warm_size: tm.warm_size, ready: store.readyWarm(tm.id).length, provisioning: store.countWarm(tm.id),
      }));
      return rows;
    },
  };

  return api;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
