#!/usr/bin/env node
// M3 us-wx-mission-roundtrip 探针（A1–A4）：对 fd-prod 的 wanxing-facade 真接口求值。
//
// 跑法（需要 ops 凭证；缺则退出码 2）：
//   WANXING_FACADE_URL=http://wanxing-facade.fd-prod:3080 \
//   WANXING_OPS_TOKEN=... \
//   node scripts/probe-wanxing-mission-roundtrip.mjs --scenario A1
//
// 环境变量：
//   WANXING_FACADE_URL            默认 http://wanxing-facade.fd-prod:3080
//   WANXING_CONSOLE_TOKEN         控制台 ops 凭证（FLEET_OBSERVER_TOKEN / ingest_token；缺则退回 WANXING_OPS_TOKEN）
//   WANXING_OPS_TOKEN             /api/wanxing/v1/ops/turns 的服务凭证（registry_token；缺则 exit 2）
//   WANXING_MISSION_OWNER_EMAIL   探针建 mission 用的 owner（ops 代建要它；
//                                 缺省从现有 mission 列表里的 ownerEmail 取一个）
//   WANXING_MISSION_WAIT_MS       A1 等 planning 的时限（默认 60000）
//   WANXING_MISSION_CUTOFF        A2/A3/A4 的「基线之后」分界，默认 2026-12-31T00:00:00+08:00
//
// 场景：
//   A1  合法四元组 → draft；非法四元组结构化拒绝且不落行；PUT 无更新面；
//       submit → planning（需 MISSION_PLANNER_SLUG）；进入 planning 后四元组
//       原样；abort 是唯一出口（结束时清理，除非 --keep）。
//   A2  planner 已配置；基线后有真被派发的 mission；派发回合带
//       context_id=mission:<id> 归因（ops/turns 或任务详情 spentMinutes>0）。
//   A3  基线后有 reported mission；详情可见 planner 产物（plan+report）；
//       费用可回溯（spentMinutes 数字 + ops/turns 的 mission:<id> 行）。
//   A4  基线 5 行 / 最新 2026-10-12 → 现在行数 > 5 且新增行走到 reported 且
//       可对账（在基线数据上先红后绿）。
//
// 注意：A1 会真的建一条 mission 并 abort 掉（清理）；加 --keep 留着排障。
const BASELINE_ROWS = 5;
const BASELINE_LATEST_ISO = "2026-10-12T00:00:00.000Z";
const DEFAULT_CUTOFF_ISO = "2026-12-31T00:00:00+08:00";
const LIVE_STATES = new Set(["submitted", "planning", "awaiting_approval", "auto_approved", "scheduled", "executing"]);

function parseArgs(argv) {
  const out = { scenario: null, json: false, waitMs: 60_000, keep: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--scenario") out.scenario = argv[++i] ?? null;
    else if (a === "--json") out.json = true;
    else if (a === "--wait-ms") out.waitMs = Math.max(1000, Number(argv[++i]) || 60_000);
    else if (a === "--keep") out.keep = true;
    else if (a === "--help" || a === "-h") out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !["A1", "A2", "A3", "A4"].includes(args.scenario ?? "")) {
  console.error("usage: node scripts/probe-wanxing-mission-roundtrip.mjs --scenario A1|A2|A3|A4 [--json] [--wait-ms N] [--keep]");
  process.exit(args.help ? 0 : 2);
}

const BASE = String(process.env.WANXING_FACADE_URL || "http://wanxing-facade.fd-prod:3080").replace(/\/+$/, "");
// 两个门不是同一把钥匙（读代码得出）：console/missions 认 FLEET_OBSERVER_TOKEN
// （ingest_token，consoleToken() = resolve("facade","observer").token），
// ops/turns 认 AGENT_SERVING_REGISTRY_TOKEN（registry_token，registryToken()）。
const OPS_TOKEN = String(process.env.WANXING_OPS_TOKEN || "").trim();
const CONSOLE_TOKEN = String(process.env.WANXING_CONSOLE_TOKEN || process.env.FLEET_OBSERVER_TOKEN || OPS_TOKEN).trim();
if (!OPS_TOKEN) {
  console.error("A1–A4 need WANXING_OPS_TOKEN (facade ops credential for /ops/turns) and WANXING_CONSOLE_TOKEN/FLEET_OBSERVER_TOKEN (console missions)");
  process.exit(2);
}
const CUTOFF_MS = Date.parse(process.env.WANXING_MISSION_CUTOFF || DEFAULT_CUTOFF_ISO) || Date.parse(DEFAULT_CUTOFF_ISO);
const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeReport(scenario) {
  const report = { scenario, ok: true, checks: [], facts: {} };
  report.add = (name, ok, detail = "") => {
    report.checks.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
    if (!ok) report.ok = false;
    return Boolean(ok);
  };
  return report;
}

function emitReport(report, scenario) {
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ scenario, ok: report.ok, checks: report.checks, facts: report.facts })}\n`);
  } else {
    for (const c of report.checks) console.log(`[${scenario}] ${c.ok ? "PASS" : "FAIL"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
    console.log(`probe-wanxing-mission-roundtrip ${scenario}: ${report.ok ? "PASS" : "FAIL"}`);
  }
  process.exit(report.ok ? 0 : 1);
}

async function httpJson(url, { method = "GET", headers = {}, body = null, timeoutMs = 30_000, token = null } = {}) {
  const h = { authorization: `Bearer ${token ?? CONSOLE_TOKEN}`, ...headers };
  let payload = null;
  if (body !== null) {
    h["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  let r;
  try {
    r = await fetch(url, { method, headers: h, body: payload, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    return { status: 0, json: null, text: "", error: String(e?.message ?? e) };
  }
  const text = await r.text().catch(() => "");
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON (express 404 HTML etc.) */ }
  return { status: r.status, json, text, error: null };
}

// console lane：Bearer CONSOLE_TOKEN（missions 路由）；ops turns 走 opToken。
const api = (path, opts) => httpJson(`${BASE}${path}`, opts);
const opsApi = (path, opts) => httpJson(`${BASE}${path}`, { ...opts, token: OPS_TOKEN });

async function listMissions() {
  const r = await api("/api/wanxing/v1/console/missions");
  const missions = Array.isArray(r.json?.missions) ? r.json.missions : null;
  return { r, missions, plannerConfigured: r.json?.plannerConfigured === true };
}

async function missionDetail(id) {
  const r = await api(`/api/wanxing/v1/console/missions/${encodeURIComponent(id)}`);
  return { r, mission: r.json?.mission ?? null };
}

const fourTupleOf = (m) => ({
  goal: m?.goal, model: m?.model, windowStart: m?.windowStart, windowEnd: m?.windowEnd,
  costCapMinutes: m?.costCapMinutes, approval: m?.approval,
});

function sameTuple(a, b) {
  return JSON.stringify(fourTupleOf(a)) === JSON.stringify(fourTupleOf(b));
}

// ── A1: 合法四元组落库 + planning 不可变 ───────────────────────────────────
async function scenarioA1() {
  const report = makeReport("A1");
  const created = [];

  try {
    // 1) facade 可达 + 现有 mission 列表（找 ownerEmail 用）
    const { r: lr, missions, plannerConfigured } = await listMissions();
    report.facts.facade = BASE;
    report.facts.planner_configured = plannerConfigured;
    report.facts.missions_before = missions ? missions.length : null;
    if (!report.add("facade-reachable", lr.status === 200 && Array.isArray(missions), `status=${lr.status} error=${lr.error ?? lr.json?.error ?? ""}`)) {
      emitReport(report, "A1");
    }
    const ownerEmail = String(process.env.WANXING_MISSION_OWNER_EMAIL || "").trim().toLowerCase()
      || String(missions.find((m) => m?.ownerEmail)?.ownerEmail || "").trim().toLowerCase();
    report.facts.owner_email = ownerEmail || "(none)";
    if (!report.add("owner-email-known", Boolean(ownerEmail), `ownerEmail=${ownerEmail || "(none)"} (现有 mission 的 ownerEmail 或 WANXING_MISSION_OWNER_EMAIL)`)) {
      emitReport(report, "A1");
    }

    const now = Date.now();
    const good = {
      ownerEmail, goal: `probe mission roundtrip ${now.toString(36)}`, model: "probe-model",
      windowStart: now - 60_000, windowEnd: now + 2 * 3600_000, costCapMinutes: 5, approval: "human",
    };

    // 2) 非法四元组结构化拒绝且不落行
    const beforeInvalid = missions.length;
    const badCases = [
      { label: "blank-goal", body: { ...good, goal: "   " } },
      { label: "zero-cap", body: { ...good, costCapMinutes: 0 } },
      { label: "window-inverted", body: { ...good, windowStart: now + 1000, windowEnd: now - 1000 } },
    ];
    const badFacts = [];
    let allBadRejected = true;
    for (const bc of badCases) {
      const br = await api("/api/wanxing/v1/console/missions", { method: "POST", body: bc.body });
      const err = br.json?.error ?? br.text.slice(0, 120);
      badFacts.push({ case: bc.label, status: br.status, error: String(typeof err === "string" ? err : JSON.stringify(err)).slice(0, 160) });
      if (!(br.status === 400 && br.json?.error)) allBadRejected = false;
    }
    report.facts.invalid_inputs = badFacts;
    const afterInvalid = await listMissions();
    report.facts.missions_after_invalid = afterInvalid.missions ? afterInvalid.missions.length : null;
    report.add(
      "invalid-four-tuple-rejected",
      allBadRejected && afterInvalid.missions && afterInvalid.missions.length === beforeInvalid,
      `cases=${badFacts.map((b) => `${b.case}:${b.status}`).join(",")} rows ${beforeInvalid}→${afterInvalid.missions?.length}`,
    );

    // 3) 合法四元组落 draft
    const cr = await api("/api/wanxing/v1/console/missions", { method: "POST", body: good });
    const m0 = cr.json?.mission ?? null;
    if (m0?.id) created.push(m0.id);
    report.facts.created = m0 ? { id: m0.id, status: m0.status, ...fourTupleOf(m0) } : { status: cr.status, body: cr.text.slice(0, 200) };
    const createdOk = cr.status === 201 && m0?.status === "draft" && sameTuple(m0, good);
    if (!report.add("valid-four-tuple-draft", createdOk, `status=${cr.status} id=${m0?.id ?? "(none)"} state=${m0?.status ?? "(none)"}`)) {
      emitReport(report, "A1");
    }

    // 4) 没有「改 mission」的更新面：PUT 404，detail 里四元组原样
    const put1 = await api(`/api/wanxing/v1/console/missions/${m0.id}`, { method: "PUT", body: { ...good, goal: "probe rewrite attempt" } });
    const d1 = await missionDetail(m0.id);
    report.facts.put_on_draft = { status: put1.status, goal_after: d1.mission?.goal ?? null };
    report.add(
      "no-update-surface",
      put1.status === 404 && sameTuple(d1.mission, good),
      `PUT status=${put1.status} goal_unchanged=${d1.mission?.goal === good.goal}`,
    );

    // 5) submit → planning（要 planner 已配置；未配置是具名 503）
    const sr = await api(`/api/wanxing/v1/console/missions/${m0.id}/submit`, { method: "POST", body: {} });
    report.facts.submit = { status: sr.status, body: sr.json ?? sr.text.slice(0, 200) };
    let m = m0;
    const PLANNED_STATES = ["planning", "awaiting_approval", "auto_approved", "scheduled", "executing", "reported"];
    let reachedPlanning = false;
    if (sr.status === 200 && sr.json?.ok) {
      const deadline = Date.now() + args.waitMs;
      while (Date.now() < deadline) {
        const d = await missionDetail(m0.id);
        m = d.mission ?? m;
        if (PLANNED_STATES.includes(String(m?.status)) || ["failed", "aborted"].includes(String(m?.status))) break;
        await sleep(1000);
      }
      reachedPlanning = PLANNED_STATES.includes(String(m?.status));
    }
    report.facts.after_submit = { status: m?.status ?? null };
    report.add(
      "submit-reaches-planning",
      reachedPlanning,
      sr.status === 200 ? `status_after=${m?.status}` : `submit status=${sr.status} error=${JSON.stringify(sr.json?.error ?? sr.text.slice(0, 120))}`,
    );

    // 6) 进入 planning（及之后）四元组不可改写：PUT 仍 404 且字段原样
    if (reachedPlanning) {
      const put2 = await api(`/api/wanxing/v1/console/missions/${m0.id}`, { method: "PUT", body: { ...good, goal: "probe rewrite after planning" } });
      const d2 = await missionDetail(m0.id);
      report.facts.put_on_planning = { status: put2.status, goal_after: d2.mission?.goal ?? null };
      report.add(
        "four-tuple-frozen-after-planning",
        put2.status === 404 && sameTuple(d2.mission, good),
        `PUT status=${put2.status} tuple_unchanged=${sameTuple(d2.mission, good)}`,
      );
    }

    // 7) abort 是唯一出口：从 live 态能 abort；abort 后四元组原样。
    //    已被系统判 failed 的（planner 派发失败）不算过了这条。
    const beforeAbort = (await missionDetail(m0.id)).mission;
    if (beforeAbort && ["failed", "aborted", "reported"].includes(String(beforeAbort.status))) {
      report.facts.abort = { skipped: true, state: beforeAbort.status };
      report.add("abort-is-only-exit", false, `mission already terminal state=${beforeAbort.status} (nothing live to abort)`);
    } else {
      const ab = await api(`/api/wanxing/v1/console/missions/${m0.id}/abort`, { method: "POST", body: {} });
      const d3 = await missionDetail(m0.id);
      report.facts.abort = { status: ab.status, body: ab.json ?? ab.text.slice(0, 160), after: d3.mission?.status ?? null };
      report.add(
        "abort-is-only-exit",
        ab.status === 200 && d3.mission?.status === "aborted" && sameTuple(d3.mission, good),
        `abort status=${ab.status} state=${d3.mission?.status ?? "(none)"} tuple_unchanged=${sameTuple(d3.mission, good)}`,
      );
    }
  } catch (e) {
    report.add("a1-harness", false, String(e?.stack ?? e).slice(0, 500));
  } finally {
    if (!args.keep) {
      for (const id of created) {
        // 只在还活着的时候清；abort 过的再 abort 是 409，忽略
        const d = await missionDetail(id);
        if (d.mission && LIVE_STATES.has(String(d.mission.status)) === true) {
          await api(`/api/wanxing/v1/console/missions/${id}/abort`, { method: "POST", body: {} });
        }
      }
    }
  }
  emitReport(report, "A1");
}

// ── A2/A3/A4 的公共读面 ─────────────────────────────────────────────────────
async function newEraMissions(report) {
  const { r, missions, plannerConfigured } = await listMissions();
  if (!report.add("facade-reachable", r.status === 200 && Array.isArray(missions), `status=${r.status} error=${r.error ?? r.json?.error ?? ""}`)) {
    return null;
  }
  const all = missions;
  const fresh = all.filter((m) => Number(m?.createdAt) > CUTOFF_MS);
  report.facts.facade = BASE;
  report.facts.missions_total = all.length;
  report.facts.missions_after_cutoff = fresh.length;
  report.facts.cutoff = new Date(CUTOFF_MS).toISOString();
  report.facts.planner_configured = plannerConfigured;
  return { all, fresh, plannerConfigured };
}

async function turnsSince(sinceMs) {
  const r = await opsApi(`/api/wanxing/v1/ops/turns?since=${Math.max(0, Number(sinceMs) || 0)}&limit=1000`);
  return { r, turns: Array.isArray(r.json?.turns) ? r.json.turns : null };
}

// ── A2: 派发归因 + 成本硬闸 ────────────────────────────────────────────────
async function scenarioA2() {
  const report = makeReport("A2");
  try {
    const era = await newEraMissions(report);
    if (!era) emitReport(report, "A2");
    report.add("planner-configured", era.plannerConfigured, `plannerConfigured=${era.plannerConfigured}`);

    const dispatched = era.fresh.filter((m) => !["draft", "aborted"].includes(String(m?.status)));
    report.facts.dispatched = dispatched.map((m) => ({ id: m.id, status: m.status, spent: m.spentMinutes, cap: m.costCapMinutes }));
    if (!report.add("dispatched-mission-exists", dispatched.length > 0, `基线后 mission=${era.fresh.length} 已派发=${dispatched.length}`)) {
      emitReport(report, "A2");
    }

    // 归因：ops/turns 里有 context_id=mission:<id> 的回合行，或该 mission 的
    // ledger 花费 > 0（settler=mission 的派发行）
    let attributed = null;
    for (const m of dispatched) {
      const since = Math.max(0, Number(m.createdAt) - 60_000);
      const { turns } = await turnsSince(since);
      const tagged = (turns ?? []).filter((t) => String(t?.context_id ?? "") === `mission:${m.id}` || String(t?.context_id ?? "") === `srv-mission-${m.id}`);
      const spent = Number(m.spentMinutes) || 0;
      if (tagged.length > 0 || spent > 0) {
        attributed = { id: m.id, status: m.status, tagged_turns: tagged.length, spent };
        break;
      }
    }
    report.facts.attribution = attributed;
    report.add(
      "dispatch-attribution",
      Boolean(attributed),
      attributed ? `mission=${attributed.id} tagged_turns=${attributed.tagged_turns} spent=${attributed.spent}` : "没有一条已派发 mission 带 mission:<id> 归因回合或 ledger 花费",
    );

    // 成本硬闸：spent 由 ledger 推导（数字）；已花到 cap 的 mission 不得停在可再派发的前置态
    const withSpend = era.fresh.filter((m) => (Number(m?.spentMinutes) || 0) > 0);
    const atCapStillOpen = withSpend.filter((m) => Number(m.spentMinutes) >= Number(m.costCapMinutes) && ["planning", "awaiting_approval", "auto_approved", "scheduled"].includes(String(m.status)));
    report.facts.spend = withSpend.map((m) => ({ id: m.id, status: m.status, spent: m.spentMinutes, cap: m.costCapMinutes }));
    report.add(
      "cost-cap-observed",
      withSpend.length > 0 && atCapStillOpen.length === 0,
      `有花费 mission=${withSpend.length} 到 cap 仍开着=${atCapStillOpen.length}`,
    );
  } catch (e) {
    report.add("a2-harness", false, String(e?.stack ?? e).slice(0, 500));
  }
  emitReport(report, "A2");
}

// ── A3: reported 与结算明细对账 ─────────────────────────────────────────────
async function scenarioA3() {
  const report = makeReport("A3");
  try {
    const era = await newEraMissions(report);
    if (!era) emitReport(report, "A3");
    const reported = era.fresh.filter((m) => String(m?.status) === "reported");
    report.facts.reported = reported.map((m) => ({ id: m.id, spent: m.spentMinutes, cap: m.costCapMinutes }));
    if (!report.add("reported-mission-exists", reported.length > 0, `基线后 mission=${era.fresh.length} reported=${reported.length}`)) {
      emitReport(report, "A3");
    }

    let reconciled = null;
    for (const m of reported) {
      const d = await missionDetail(m.id);
      const detail = d.mission;
      const hasArtifacts = Boolean(detail && detail.plan && detail.report);
      const { turns } = await turnsSince(Math.max(0, Number(m.createdAt) - 60_000));
      const tagged = (turns ?? []).filter((t) => String(t?.context_id ?? "") === `mission:${m.id}` || String(t?.context_id ?? "") === `srv-mission-${m.id}`);
      const spentNum = typeof detail?.spentMinutes === "number";
      if (hasArtifacts && spentNum && tagged.length > 0) {
        reconciled = { id: m.id, spent: detail.spentMinutes, tagged_turns: tagged.length, plan: Boolean(detail.plan), report: Boolean(detail.report) };
        break;
      }
      if (!reconciled) {
        report.facts.reconcile_candidate = { id: m.id, has_artifacts: hasArtifacts, spent_num: spentNum, tagged_turns: tagged.length };
      }
    }
    report.facts.reconciled = reconciled;
    report.add(
      "reported-artifacts-and-cost-reconcilable",
      Boolean(reconciled),
      reconciled ? `mission=${reconciled.id} spent=${reconciled.spent} tagged_turns=${reconciled.tagged_turns}` : `没有 reported mission 同时具备 plan+report 产物与可回溯的回合/结算行（候选=${JSON.stringify(report.facts.reconcile_candidate ?? null)}）`,
    );
  } catch (e) {
    report.add("a3-harness", false, String(e?.stack ?? e).slice(0, 500));
  }
  emitReport(report, "A3");
}

// ── A4: 基线先红后绿 ────────────────────────────────────────────────────────
async function scenarioA4() {
  const report = makeReport("A4");
  try {
    const era = await newEraMissions(report);
    if (!era) emitReport(report, "A4");
    const all = era.all;
    const latest = all.reduce((mx, m) => Math.max(mx, Number(m?.createdAt) || 0), 0);
    report.facts.baseline = { rows: BASELINE_ROWS, latest: BASELINE_LATEST_ISO };
    report.facts.observed = { rows: all.length, latest: latest ? new Date(latest).toISOString() : null };
    report.add(
      "row-count-above-baseline",
      all.length > BASELINE_ROWS,
      `rows=${all.length} baseline=${BASELINE_ROWS} latest=${latest ? new Date(latest).toISOString() : "(none)"}`,
    );
    const newReported = all.filter((m) => Number(m?.createdAt) > CUTOFF_MS && String(m?.status) === "reported");
    report.facts.new_reported = newReported.map((m) => ({ id: m.id, createdAt: m.createdAt, spent: m.spentMinutes }));
    if (!report.add("new-reported-row", newReported.length > 0, `基线后 reported=${newReported.length}`)) {
      emitReport(report, "A4");
    }
    const top = newReported[0];
    const d = await missionDetail(top.id);
    const ok = Boolean(d.mission?.plan && d.mission?.report && typeof d.mission?.spentMinutes === "number");
    report.add(
      "new-row-reconcilable",
      ok,
      `mission=${top.id} plan=${Boolean(d.mission?.plan)} report=${Boolean(d.mission?.report)} spent=${d.mission?.spentMinutes}`,
    );
  } catch (e) {
    report.add("a4-harness", false, String(e?.stack ?? e).slice(0, 500));
  }
  emitReport(report, "A4");
}

if (args.scenario === "A1") await scenarioA1();
else if (args.scenario === "A2") await scenarioA2();
else if (args.scenario === "A3") await scenarioA3();
else await scenarioA4();
