#!/usr/bin/env node
// ── probe-sandbox-turn (sandbox-turn-in-sandbox 3.1 / US-SBX-004 A3+A4) ──────
//
// 判据（见 openspec/changes/sandbox-turn-in-sandbox/acceptance.yaml）：
//   A3  万星 facade 部署的一个 agent 收到一次真实 ACP 回合后……
//       - 承载回合的 pod 内 /proc/version = Linux version 4.19.0-gvisor
//       - GET /api/fleet/v1/sandboxes/:id/egress 有该回合的 allow/deny 行
//       - GET /api/fleet/v1/sandboxes/:id/events 有对应 seq
//       - 模型 key 只在平台侧出口网关，沙箱 env 里没有该 key
//   A4  同一回合在 WANXING_SANDBOX_ENABLED=0 时重跑：
//       被明确拒绝/失败且具名 sandbox_plane_disabled，不静默退回裸跑
//
// 用法：
//   node scripts/probe-sandbox-turn.mjs --scenario A4
//   WANXING_OBSERVER_URL=http://fleet-observer.fd-prod.svc.cluster.local:3200 \
//   WANXING_FLEET_TOKEN=<fleet ingest token> \
//   [WANXING_SANDBOX_TEMPLATE=acp-gvisor] [WANXING_KUBECTL_NS=fd-prod] \
//   [WANXING_SANDBOX_GRANT_KEY=<hex>]（缺省用 kubectl 读 fd-prod/model-egress-creds 的 grant_key）\
//   [WANXING_PROBE_KUBECTL=kubectl] [--wait-ms 120000] [--keep] [--json] \
//   node scripts/probe-sandbox-turn.mjs --scenario A3
//
// 退出码：0 全过；1 有判据不过；2 用法/缺少必需环境。
//
// A3 的授信不靠外部传 grant：探针按 egress-sidecar 的 facetg1 格式现签一枚
// 绑定本次 sessionId 的 grant，POST {entry_path}/bind 绑进沙箱（沙箱内
// session-runner 用 /bind 拿到的 grant 调模型出口），回合后 /unbind 解绑再退池。
//
// A4 在本进程里起一个真的 fleet-observer（WANXING_SANDBOX_ENABLED=0，临时
// dataRoot，127.0.0.1 随机端口），用真 HTTP 打沙箱面：/sandboxes/health 必须
// enabled=false；claim 与 entry/turn 两条路都必须 503 且 error.code 恰为
// SANDBOX_PLANE_DISABLED（小写即 sandbox_plane_disabled）——关掉沙箱面时调用
// 方拿到的只能是具名拒绝，不能是「看起来没有沙箱」而悄悄裸跑。
//
// A3 打 fd-prod 的真实 observer HTTP 面：claim 一个沙箱 → 等 ready →
// 用 entry_path 投递一次 ACP 回合（POST {entry_path}/turn，x-sandbox-authorization
// 由调用方的 grant 提供）→ 回合后按沙箱 id 回查 events/egress，并在 pod 内读
// /proc/version、读 pod env 证明没有模型 key。kubectl 是给「pod 内」两问用的
// （observer HTTP 面不暴露 pod 内 /proc/version 与容器 env）。

import http from "node:http";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// ── args ─────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { scenario: null, json: false, waitMs: 120_000, keep: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--scenario") out.scenario = argv[++i] ?? null;
    else if (a === "--json") out.json = true;
    else if (a === "--keep") out.keep = true;
    else if (a === "--wait-ms") out.waitMs = Number(argv[++i]) || out.waitMs;
    else if (a === "--help" || a === "-h") out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

if (args.help || !["A3", "A4"].includes(args.scenario ?? "")) {
  console.error("usage: node scripts/probe-sandbox-turn.mjs --scenario A3|A4 [--json] [--wait-ms N] [--keep]");
  process.exit(2);
}

// ── tiny result collector ────────────────────────────────────────────────────

function makeReport(scenario) {
  const checks = [];
  const facts = {};
  return {
    checks,
    facts,
    add(name, ok, detail = "") {
      checks.push({ name, ok: !!ok, detail: String(detail) });
      return !!ok;
    },
    get ok() {
      return checks.length > 0 && checks.every((c) => c.ok);
    },
  };
}

function emitReport(report, scenario) {
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ scenario, ok: report.ok, checks: report.checks, facts: report.facts })}\n`);
  } else {
    for (const c of report.checks) {
      console.log(`[${scenario}] ${c.ok ? "PASS" : "FAIL"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
    }
    console.log(`probe-sandbox-turn ${scenario}: ${report.ok ? "PASS" : "FAIL"}`);
  }
  process.exit(report.ok ? 0 : 1);
}

// 判据提前失败时不要直接 process.exit：那会跳过 finally 里的 /unbind 与租约释放，
// 把 warm 沙箱和 lease 留在 claimed 状态（2027-01-01 实测 A3 在 sandbox-bound 失败后
// 01MB6X9V0B217690FD8F3482D7 一直 claimed）。抛 EarlyExit，走正常收尾后再 emitReport。
class EarlyExit extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

async function httpJson(url, { method = "GET", headers = {}, body = null, timeoutMs = 30_000 } = {}) {
  try {
    const res = await fetch(url, {
      method,
      headers: { accept: "application/json", ...(body != null ? { "content-type": "application/json" } : {}), ...headers },
      body: body != null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON body is a fact, not a crash */ }
    return { status: res.status, json, text: text.slice(0, 600) };
  } catch (e) {
    return { status: 0, json: null, text: "", error: String(e?.message ?? e) };
  }
}

// 只对幂等 GET 做重试：观察面在 PG 慢查询/维护回合会偶发连接重置或 5xx（2027-01-01 实测
// 回合后 GET events 一次 status=0，但事件已持久化 seq=4/5）。写操作（/bind /turn /unbind /
// DELETE）绝不自动重试，避免重复投递或重复释放。
async function httpGetJsonRetry(url, opts = {}, { attempts = 4, delayMs = 1500 } = {}) {
  let out;
  for (let i = 0; i < attempts; i += 1) {
    out = await httpJson(url, { ...opts, method: "GET" });
    if (out.status >= 200 && out.status < 300 && out.json) return out;
    if (i < attempts - 1) await sleep(delayMs);
  }
  return out;
}

// 会话授信 grant 的格式与签发方（paas session-plane 调度层）一致：
// `facetg1.<b64url {sid, exp}>.<hmac-sha256(base64url)>`，HMAC key = model-egress-creds.grant_key。
// 探针在这里当「调度层的最小替身」：只为本会话签一张 1 小时授信，用来过 model-egress 的验签。
function mintSessionGrant({ sessionId, key, ttlMs = 3600_000 }) {
  const payload = Buffer.from(JSON.stringify({ sid: String(sessionId), exp: Math.floor((Date.now() + ttlMs) / 1000) })).toString("base64url");
  const sig = createHmac("sha256", key).update(`facetg1.${payload}`).digest("base64url");
  return `facetg1.${payload}.${sig}`;
}

async function resolveGrantKey(ns) {
  if (process.env.WANXING_SANDBOX_GRANT_KEY) return String(process.env.WANXING_SANDBOX_GRANT_KEY);
  const r = await kubectl(["-n", ns, "get", "secret", "model-egress-creds", "-o", "jsonpath={.data.grant_key}"]);
  if (!r.ok) return "";
  try {
    return Buffer.from(String(r.stdout).trim(), "base64").toString("utf8").trim();
  } catch {
    return "";
  }
}

// ── A4: sandbox plane disabled → named sandbox_plane_disabled ────────────────

async function scenarioA4() {
  const report = makeReport("A4");
  const dataRoot = mkdtempSync(path.join(tmpdir(), "probe-sandbox-turn-a4-"));
  const TOKEN = "probe-svc-token";
  let obs = null;
  let srv = null;
  const prevEnabled = process.env.WANXING_SANDBOX_ENABLED;
  try {
    // 关闭沙箱面：与 WANXING_SANDBOX_ENABLED=0 同一语义（truthy: 1/true/yes/on）。
    process.env.WANXING_SANDBOX_ENABLED = "0";
    const { createObserver } = await import("../services/fleet-observer/observer.js");
    obs = createObserver({ dataRoot, ingestToken: TOKEN, now: () => Date.now() });
    srv = http.createServer(obs.app);
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${srv.address().port}`;
    report.facts.observer = base;
    report.facts.enabled_env = process.env.WANXING_SANDBOX_ENABLED;
    report.facts.at = nowIso();

    // 1) health 面必须自报 enabled=false（没有沙箱面就是没有，不是装作有）
    const health = await httpJson(`${base}/api/fleet/v1/sandboxes/health`);
    report.add(
      "health-reports-disabled",
      health.status === 200 && health.json?.enabled === false,
      `status=${health.status} enabled=${health.json?.enabled} templates=${health.json?.templates}`,
    );

    // 2) claim 被拒：503 + 具名 SANDBOX_PLANE_DISABLED（小写 sandbox_plane_disabled）
    const claim = await httpJson(`${base}/api/fleet/v1/sandboxes`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: { template: "acp-gvisor", tenant: "probe-sandbox-turn", holder: "probe-sandbox-turn" },
    });
    const claimCode = String(claim.json?.error?.code ?? "");
    report.facts.claim = { status: claim.status, code: claimCode };
    report.add(
      "claim-refused-named-sandbox_plane_disabled",
      claim.status === 503 && claimCode === "SANDBOX_PLANE_DISABLED",
      `status=${claim.status} code=${claimCode || "(none)"} lower=${claimCode.toLowerCase()}`,
    );

    // 3) 回合入口也被拒：POST /:id/entry/turn 同一具名错误，不静默回落到别处
    const turn = await httpJson(`${base}/api/fleet/v1/sandboxes/probe-none/entry/turn`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "x-sandbox-authorization": "probe-grant" },
      body: { jsonrpc: "2.0", id: "probe-a4", method: "message/send", params: { message: { role: "user", parts: [{ kind: "text", text: "ping" }] } } },
    });
    const turnCode = String(turn.json?.error?.code ?? "");
    report.facts.turn = { status: turn.status, code: turnCode };
    report.add(
      "turn-path-refused-named-sandbox_plane_disabled",
      turn.status === 503 && turnCode === "SANDBOX_PLANE_DISABLED",
      `status=${turn.status} code=${turnCode || "(none)"}`,
    );

    // 4) 「具名」的规范形：小写恰为 sandbox_plane_disabled（A4 文案的具名）
    report.add(
      "named-code-is-sandbox_plane_disabled",
      claimCode.toLowerCase() === "sandbox_plane_disabled" && turnCode.toLowerCase() === "sandbox_plane_disabled",
      `claim=${claimCode.toLowerCase()} turn=${turnCode.toLowerCase()}`,
    );

    // 5) 没有偷偷落一份租约（拒绝 = 什么都没建）
    const list = await httpJson(`${base}/api/fleet/v1/sandboxes`, { headers: { authorization: `Bearer ${TOKEN}` } });
    report.add(
      "no-lease-created-while-disabled",
      list.status === 503 && String(list.json?.error?.code ?? "") === "SANDBOX_PLANE_DISABLED",
      `list_status=${list.status} code=${list.json?.error?.code ?? "(none)"}`,
    );
  } catch (e) {
    report.add("a4-harness", false, String(e?.stack ?? e));
  } finally {
    if (prevEnabled === undefined) delete process.env.WANXING_SANDBOX_ENABLED;
    else process.env.WANXING_SANDBOX_ENABLED = prevEnabled;
    try { srv?.close(); } catch { /* noop */ }
    try { obs?.close?.(); } catch { /* noop */ }
    try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* noop */ }
  }
  emitReport(report, "A4");
}

// ── A3: real ACP turn inside a fd-prod sandbox, turn-level evidence ──────────

// 只算生命周期事件（建池/接管/暂停/释放）——回合证据必须是这之外的、且在
// 回合开始之后才出现的事件（seq 大于回合前的最大 seq）。
const LIFECYCLE_EVENT = /^(pool\.[a-z]+|sandbox\.(claimed|ready|failed|suspended|resumed|released))$/i;
const MODEL_KEY_NAME = /(ANTHROPIC|OPENAI|DEEPSEEK|API_KEY|MODEL_KEY|LLM_KEY|MODEL_API)/i;
const MODEL_KEY_VALUE = /\bsk-[A-Za-z0-9_-]{8,}/;

async function kubectl(argsList, { timeoutMs = 30_000 } = {}) {
  const bin = process.env.WANXING_PROBE_KUBECTL || "kubectl";
  try {
    const { stdout, stderr } = await execFileAsync(bin, argsList, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
    return { ok: true, stdout: String(stdout), stderr: String(stderr) };
  } catch (e) {
    return { ok: false, stdout: String(e?.stdout ?? ""), stderr: String(e?.stderr ?? e?.message ?? e) };
  }
}

async function scenarioA3() {
  const report = makeReport("A3");
  const base = String(process.env.WANXING_OBSERVER_URL || "").replace(/\/+$/, "");
  const token = String(process.env.WANXING_FLEET_TOKEN || process.env.FLEET_INGEST_TOKEN || "");
  if (!base || !token) {
    console.error("A3 needs WANXING_OBSERVER_URL and WANXING_FLEET_TOKEN (or FLEET_INGEST_TOKEN)");
    process.exit(2);
  }
  const templateId = process.env.WANXING_SANDBOX_TEMPLATE || "acp-gvisor";
  const turnAuth = String(process.env.WANXING_SANDBOX_TURN_AUTH || "");
  const ns = process.env.WANXING_KUBECTL_NS || "fd-prod";
  const authHeaders = { authorization: `Bearer ${token}` };
  const sessionId = `probe-sbt-${Date.now().toString(36)}`;
  report.facts.at = nowIso();
  report.facts.observer = base;
  report.facts.session_id = sessionId;
  report.facts.template = templateId;

  let leaseId = null;
  let podName = null;
  let entryPath = null;

  try {
    // 1) 沙箱面必须是开着的（否则这是 A4 的负例，不是 A3）
    const health = await httpJson(`${base}/api/fleet/v1/sandboxes/health`, { headers: authHeaders });
    report.facts.health = health.json;
    if (!report.add(
      "sandbox-plane-enabled",
      health.status === 200 && health.json?.enabled === true,
      `status=${health.status} enabled=${health.json?.enabled} error=${health.json?.error?.code ?? health.error ?? ""}`,
    )) {
      throw new EarlyExit();
    }

    // 2) 模板在册
    const tpls = await httpJson(`${base}/api/fleet/v1/sandboxes/templates`, { headers: authHeaders });
    const tplList = Array.isArray(tpls.json?.templates) ? tpls.json.templates : [];
    const tpl = tplList.find((t) => t?.id === templateId);
    report.facts.template_found = !!tpl;
    if (tpl) report.facts.template_egress_profile = tpl.egress_profile ?? null;
    if (!report.add("sandbox-template-present", !!tpl, `wanted=${templateId} have=${tplList.map((t) => t?.id).join(",") || "(none)"}`)) {
      throw new EarlyExit();
    }

    // 3) claim 一个沙箱（真 HTTP；warm 命中则数毫秒起，冷启最多等 waitMs）
    const claim = await httpJson(`${base}/api/fleet/v1/sandboxes`, {
      method: "POST",
      headers: authHeaders,
      body: { template: templateId, tenant: "probe-sandbox-turn", holder: "probe-sandbox-turn", session_id: sessionId, wait_ms: args.waitMs },
      timeoutMs: Math.max(30_000, args.waitMs + 10_000),
    });
    const sbx0 = claim.json?.sandbox ?? null;
    leaseId = sbx0?.id ?? null;
    entryPath = sbx0?.entry_path ?? (leaseId ? `/api/fleet/v1/sandboxes/${leaseId}/entry` : null);
    report.facts.claim = { status: claim.status, id: leaseId, state: sbx0?.state ?? null, from_pool: claim.json?.from_pool ?? null, entry_path: entryPath, error: claim.json?.error ?? claim.error ?? null };
    if (!report.add("claim-sandbox", claim.status === 201 && !!leaseId, `status=${claim.status} id=${leaseId ?? "(none)"} state=${sbx0?.state ?? "(none)"} from_pool=${claim.json?.from_pool ?? "(none)"}`)) {
      throw new EarlyExit();
    }

    // 4) 等租约 ready（claim 返回时可能还在 provisioning）
    let lease = sbx0;
    const deadline = Date.now() + args.waitMs;
    while (lease && !["ready", "claimed"].includes(String(lease.state)) && !["failed", "released"].includes(String(lease.state)) && Date.now() < deadline) {
      await sleep(1500);
      const got = await httpJson(`${base}/api/fleet/v1/sandboxes/${leaseId}`, { headers: authHeaders });
      lease = got.json?.sandbox ?? lease;
    }
    podName = lease?.pod_name ?? null;
    report.facts.lease = { state: lease?.state ?? null, pod_name: podName, node: lease?.node ?? null };
    if (!report.add("lease-ready", ["ready", "claimed"].includes(String(lease?.state)) && !!podName, `state=${lease?.state} pod=${podName ?? "(none)"} node=${lease?.node ?? "(none)"}`)) {
      throw new EarlyExit();
    }

    // 4.5) /bind：把 warm 沙箱绑到本会话并交付会话授信（grant，调度层签发）。
    //      session-runner 的 /turn 只对已绑定的沙箱开工（未绑 409 NOT_BOUND），
    //      模型出口网关（model-egress）只认 grant（无授信 401 GRANT_REQUIRED）——
    //      所以这一跳是调度层在探针里的最小替身：用同一把 grant_key 签一张本会话授信。
    const grantKey = await resolveGrantKey(ns);
    const grant = grantKey ? mintSessionGrant({ sessionId, key: grantKey }) : "";
    report.facts.bind = { grant_key_found: !!grantKey, grant_preview: grant ? `${grant.slice(0, 12)}…` : "" };
    if (!report.add("grant-minted", !!grant, grantKey ? "model-egress-creds.grant_key 签出本会话授信（1h）" : "拿不到 model-egress-creds.grant_key（kubectl 读不到 secret，可用 WANXING_SANDBOX_GRANT_KEY 覆盖）")) {
      throw new EarlyExit();
    }
    const bind = await httpJson(`${base}${entryPath}/bind`, {
      method: "POST",
      headers: { ...authHeaders, "x-sandbox-authorization": grant },
      body: { sessionId, userId: "probe-sandbox-turn", harness: "doubao-acp", abilityDigest: null, grant },
      timeoutMs: 30_000,
    });
    report.facts.bind.response = { status: bind.status, bound: bind.json?.bound, granted: bind.json?.granted, error: bind.json?.error ?? null };
    if (!report.add(
      "sandbox-bound",
      bind.status === 200 && bind.json?.ok === true && bind.json?.bound === true && bind.json?.granted === true,
      `status=${bind.status} bound=${bind.json?.bound} granted=${bind.json?.granted} err=${JSON.stringify(bind.json?.error ?? null).slice(0, 160)}`,
    )) {
      throw new EarlyExit();
    }

    // 5) 投递一次真实 ACP 回合：经 entry_path 的 /turn（session-runner 契约 {input}），
    //    x-sandbox-authorization 是调用方 grant。
    //    回合前先记基线（seq 最大值 / egress ts 最大值）：回合证据只认「回合开始后新出现的」，
    //    否则热池里 11 小时的 poll 流量与生命周期事件会冒充回合证据。
    const evBefore = await httpGetJsonRetry(`${base}/api/fleet/v1/sandboxes/${leaseId}/events?limit=500`, { headers: authHeaders });
    const seqBefore = (Array.isArray(evBefore.json?.events) ? evBefore.json.events : [])
      .reduce((m, e) => Math.max(m, Number(e?.seq) || 0), 0);
    const egBefore = await httpGetJsonRetry(`${base}/api/fleet/v1/sandboxes/${leaseId}/egress?limit=500`, { headers: authHeaders });
    const egressMaxTsBefore = (Array.isArray(egBefore.json?.egress) ? egBefore.json.egress : [])
      .reduce((m, r) => Math.max(m, Number(r?.ts) || 0), 0);
    report.facts.turn_baseline = { seq_before: seqBefore, egress_max_ts_before: egressMaxTsBefore, turn_started_at: Date.now() };

    const turnHeaders = { ...authHeaders };
    if (turnAuth || grant) turnHeaders["x-sandbox-authorization"] = turnAuth || grant;
    const turnBody = { input: "Reply with the single word: pong.", timeoutMs: 150000 };
    const turn = await httpJson(`${base}${entryPath}/turn`, { method: "POST", headers: turnHeaders, body: turnBody, timeoutMs: 300_000 });
    const turnErr = turn.json?.error ?? null;
    const turnText = typeof turn.json?.output?.text === "string" ? turn.json.output.text : "";
    const turnOk = turn.status >= 200 && turn.status < 300 && !turnErr && turn.json?.ok === true && turnText.trim().length > 0;
    report.facts.turn = { status: turn.status, error: turnErr, body_head: (turn.text || "").slice(0, 300), text: turnText.slice(0, 200) };
    report.add("turn-delivered", turnOk, `status=${turn.status} err=${turnErr ? JSON.stringify(turnErr).slice(0, 200) : "(none)"} text=${JSON.stringify(turnText.slice(0, 80))} body=${(turn.text || "").slice(0, 160)}`);

    // 6) events：按沙箱 id 回查 events，回合开始后新出现的事件里要有「回合级」事件（非生命周期）的 seq
    const ev = await httpGetJsonRetry(`${base}/api/fleet/v1/sandboxes/${leaseId}/events?limit=500`, { headers: authHeaders });
    const events = Array.isArray(ev.json?.events) ? ev.json.events : [];
    const newEvents = events.filter((e) => Number(e?.seq) > seqBefore);
    const turnEvents = newEvents.filter((e) => !LIFECYCLE_EVENT.test(String(e?.kind ?? "")));
    report.facts.events = {
      status: ev.status,
      count: events.length,
      seq_before: seqBefore,
      kinds: [...new Set(events.map((e) => e?.kind))].slice(0, 20),
      seqs: events.map((e) => e?.seq).filter((n) => Number.isFinite(Number(n))).slice(-10),
      new_count: newEvents.length,
      new_kinds: [...new Set(newEvents.map((e) => e?.kind))].slice(0, 20),
      turn_like: turnEvents.map((e) => ({ seq: e.seq, kind: e.kind })).slice(0, 10),
    };
    report.add(
      "events-have-turn-seq",
      turnEvents.length > 0 && turnEvents.some((e) => Number(e?.seq) >= 1),
      `events=${events.length} seq_before=${seqBefore} new=${newEvents.length} turn_like=${turnEvents.length} new_kinds=${report.facts.events.new_kinds.join(",") || "(none)"}`,
    );

    // 7) egress：回合开始之后新落下的 allow/deny 审计行（模型出口走 egress-proxy 就会落行）
    //    背景噪声：沙箱里的 runner 每 60s 轮询自己的 serving registry，会持续给同一个
    //    host 落 allow 行。回合前已出现 >=20 次的 host 视为背景，不算回合证据。
    //    egress-proxy 按 EGRESS_AUDIT_FLUSH_MS（2s）批量回传，回合刚结束时新行可能还在
    //    路上——轮询几次（最多 ~9s）再判，别把回传延迟当红。
    let eg = null;
    let rows = [];
    let hostCountBefore = {};
    let bgHosts = new Set();
    let newRows = [];
    let turnRows = [];
    let decisions = {};
    for (let attempt = 0; attempt < 6; attempt += 1) {
      eg = await httpJson(`${base}/api/fleet/v1/sandboxes/${leaseId}/egress?limit=500`, { headers: authHeaders });
      rows = Array.isArray(eg.json?.egress) ? eg.json.egress : [];
      hostCountBefore = {};
      for (const r of rows) {
        if (Number(r?.ts) > egressMaxTsBefore) continue;
        const h = String(r?.host ?? "");
        if (h) hostCountBefore[h] = (hostCountBefore[h] || 0) + 1;
      }
      bgHosts = new Set(Object.entries(hostCountBefore).filter(([, n]) => n >= 20).map(([h]) => h));
      newRows = rows.filter((r) => Number(r?.ts) > egressMaxTsBefore);
      turnRows = newRows.filter((r) => !bgHosts.has(String(r?.host ?? "")));
      decisions = turnRows.reduce((acc, r) => { const d = String(r?.decision ?? "?"); acc[d] = (acc[d] || 0) + 1; return acc; }, {});
      if (turnRows.length > 0) break;
      await sleep(1800);
    }
    report.facts.egress = {
      status: eg.status,
      count: rows.length,
      max_ts_before: egressMaxTsBefore,
      new_count: newRows.length,
      background_hosts: [...bgHosts],
      turn_rows: turnRows.length,
      turn_decisions: decisions,
      turn_hosts: [...new Set(turnRows.map((r) => r?.host).filter(Boolean))].slice(0, 10),
    };
    report.add(
      "egress-new-allow-deny-rows-after-turn",
      turnRows.length > 0 && (decisions.allow || decisions.deny || 0) > 0,
      `rows=${rows.length} new=${newRows.length} turn_rows=${turnRows.length} decisions=${JSON.stringify(decisions)} turn_hosts=${report.facts.egress.turn_hosts.join(",") || "(none)"} bg=${[...bgHosts].join(",") || "(none)"}`,
    );

    // 8) pod 内 /proc/version = Linux version 4.19.0-gvisor（真进沙箱读）
    const procTry = await kubectl(["-n", ns, "exec", podName, "-c", "sandbox", "--", "cat", "/proc/version"]);
    let procText = procTry.ok ? procTry.stdout.trim() : "";
    if (!procTry.ok) {
      const alt = await kubectl(["-n", ns, "exec", podName, "-c", "sandbox", "--", "node", "-e", "process.stdout.write(require('fs').readFileSync('/proc/version','utf8'))"]);
      procText = alt.ok ? alt.stdout.trim() : "";
      report.facts.proc_exec_fallback = alt.ok ? "node" : String(alt.stderr || procTry.stderr).slice(0, 200);
    }
    report.facts.proc_version = procText.slice(0, 200);
    report.add(
      "pod-proc-version-gvisor",
      /Linux version .*gvisor/i.test(procText) && /4\.19\.0-gvisor/.test(procText),
      `proc_version=${JSON.stringify(procText.slice(0, 160))}`,
    );

    // 9) 沙箱 env 里没有模型 key（并在 pod 上确认 WANXING_SANDBOX_LEASE_ID == 本租约）
    const podJson = await kubectl(["-n", ns, "get", "pod", podName, "-o", "json"]);
    if (!podJson.ok) {
      report.add("sandbox-env-no-model-key", false, `kubectl get pod failed: ${String(podJson.stderr).slice(0, 200)}`);
    } else {
      let pod = null;
      try { pod = JSON.parse(podJson.stdout); } catch { /* handled below */ }
      const containers = pod?.spec?.containers ?? [];
      const hits = [];
      let envCount = 0;
      let leaseSeen = false;
      for (const c of containers) {
        for (const e of c?.env ?? []) {
          envCount += 1;
          const name = String(e?.name ?? "");
          const val = String(e?.value ?? "");
          if (name === "WANXING_SANDBOX_LEASE_ID" && val === leaseId) leaseSeen = true;
          if (MODEL_KEY_NAME.test(name) || MODEL_KEY_VALUE.test(val)) hits.push(`${c.name}:${name}`);
        }
        for (const ef of c?.envFrom ?? []) envCount += 1;
      }
      report.facts.pod_env = { containers: containers.map((c) => c.name), env_entries: envCount, lease_env_seen: leaseSeen, model_key_hits: hits };
      report.add(
        "sandbox-env-no-model-key",
        containers.length > 0 && leaseSeen && hits.length === 0,
        `containers=${containers.map((c) => c.name).join(",") || "(none)"} env=${envCount} lease_env=${leaseSeen} model_key_hits=${hits.join(",") || "(none)"}`,
      );
    }
  } catch (e) {
    if (!(e instanceof EarlyExit)) report.add("a3-harness", false, String(e?.stack ?? e).slice(0, 500));
  } finally {
    if (leaseId && !args.keep) {
      if (entryPath) {
        // 退池前先解绑：warm 复用的沙箱不能带着上一个会话的绑定/授信被下一个会话捡到。
        const ub = await httpJson(`${base}${entryPath}/unbind`, { method: "POST", headers: authHeaders, body: { sessionId }, timeoutMs: 10_000 });
        report.facts.unbind = { status: ub.status, bound: ub.json?.bound ?? null, granted: ub.json?.granted ?? null };
      }
      const rel = await httpJson(`${base}/api/fleet/v1/sandboxes/${leaseId}`, { method: "DELETE", headers: authHeaders });
      report.facts.release = { status: rel.status, state: rel.json?.sandbox?.state ?? null, keep: false };
    }
  }
  emitReport(report, "A3");
}

if (args.scenario === "A4") await scenarioA4();
else await scenarioA3();
