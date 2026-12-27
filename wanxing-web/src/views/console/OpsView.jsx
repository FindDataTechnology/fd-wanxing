// 运维面 (refactor-console-ia, M4④ 前置): the ops surfaces — the fleet board
// (30s poll while this tab is shown), the per-agent timeline drill-down, the
// ops plan manager, and the plan-request queue it adjudicates
// (add-plan-requests-and-move-statement). Moved verbatim from the ConsoleView
// monolith; the ops token's management gate is unchanged (logged-in
// identities read).
import { Fragment, useEffect, useState } from "react";
import { authFetch } from "../../auth.js";
import { fmtAgo, fmtMs, planRequestBadge, fmtSpan, healthCauseLabel } from "./shared.jsx";
import { SkeletonLines, SkeletonCards } from "../../components/Skeleton.jsx";

const fmtWhen = (ms) => (ms ? new Date(Number(ms)).toLocaleString("zh-CN", { hour12: false }) : "");
const ALERT_EVENT_FIELDS = [
  ["budget", "预算告警"],
  ["managed_infra", "被管对象退化"],
  ["workload_health", "工作负载健康"],
  ["sla_breach", "SLA 违约"],
  ["managed_sla_breach", "被管 SLA 阈值"],
  ["managed_cost_threshold", "被管成本阈值"],
  // Runtime plane v20 preventive ops signals.
  ["caller_error_rate", "调用方错误率"],
  ["lease_stale", "租约心跳停滞"],
  ["caller_key_expiring", "凭据即将到期"],
];
const ALERT_EVENT_LABEL = Object.fromEntries(ALERT_EVENT_FIELDS);
const WORKLOAD_FILTER_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;

// Runtime plane v16: parse a comma/whitespace separated workload id list for
// alert webhook scoping. Empty input = no filter (all workloads).
const parseWorkloadFilterInput = (raw) => {
  const parts = String(raw ?? "").split(/[\s,，;；]+/).map((x) => x.trim()).filter(Boolean);
  const ids = [...new Set(parts)].sort();
  if (ids.length > 50) throw new Error("工作负载过滤最多 50 个 workload id");
  const bad = ids.filter((id) => !WORKLOAD_FILTER_ID_RE.test(id));
  if (bad.length) throw new Error(`工作负载 id 不合法：${bad.join(", ")}（需匹配 ^[a-z0-9][a-z0-9._-]{1,63}$）`);
  return ids;
};

// Runner lifecycle vocabulary (unify-wanxing-surface-language D4). Deliberately
// its OWN words, not the agent status badges: this row answers "who is running
// right now", while the badges answer "is this agent healthy". Sharing labels
// would conflate the two.
export const RUNNER_STATE_LABEL = {
  serving: "在役",
  resident: "常驻",
  paused: "已暂停",
  starting: "启动中",
  draining: "退出中",
  warm: "预热",
  unknown: "未知",
};

// A few lifecycle kinds carry an OPERATOR decision the raw JSON hides. Only
// those get a sentence; everything else keeps its original rendering on
// purpose — an unknown kind must stay visible as itself, never be swallowed by
// a label table that does not know it.
//
// `connector_identity_unregistered` (paas add-served-agent-connector-access):
// the facade records it when a turn's visitor→actor registration failed, which
// means that turn's connector call is refused (fail-closed — the platform does
// not silently fall back to the deployer). The code tells apart "our link is
// broken" from "this visitor has not signed in", and those two get fixed by
// different people.
export const EVENT_LINE = {
  connector_identity_unregistered: (payload) => {
    const parts = ["访客身份登记未完成——本回合的连接器调用会被拒绝（不回落部署者）"];
    if (payload?.code) parts.push(`code=${payload.code}`);
    if (payload?.tier) parts.push(`tier=${payload.tier}`);
    if (payload?.status != null) parts.push(`HTTP ${payload.status}`);
    return parts.join(" · ");
  },
};

export function eventLine(event) {
  const render = EVENT_LINE[event?.kind];
  if (!render) return JSON.stringify(event?.payload ?? {});
  try {
    return render(event.payload ?? {});
  } catch {
    // A payload shaped differently than expected must not blank the row.
    return JSON.stringify(event.payload ?? {});
  }
}

export function OpsView() {
  const [board, setBoard] = useState(null);
  const [boardErr, setBoardErr] = useState(null);
  const [agent, setAgent] = useState("");
  const [timeline, setTimeline] = useState(null);
  const [tlErr, setTlErr] = useState(null);
  // Ops plan manager (add-serving-plans).
  const [plans, setPlans] = useState(null);
  const [planErr, setPlanErr] = useState("");
  // Ops-panel visibility (wanxing-first-visitor 5.1): the plans list doubles
  // as the ops-role probe — 403 means "not ops", and the two ops-only panels
  // (queue + management) stay hidden instead of rendering into guaranteed
  // 403 error text. null = probe in flight.
  const [opsOk, setOpsOk] = useState(null);
  const [planDraft, setPlanDraft] = useState({ email: "", limit: "", note: "" });
  const [planBusy, setPlanBusy] = useState(false);
  // Plan-request queue (add-plan-requests-and-move-statement 2.3): loaded
  // only once the plans list proved the ops credential — a logged-in
  // identity would get its OWN rows back from the same GET, and a queue
  // whose buttons can only 403 is worse than none.
  const [queue, setQueue] = useState(null); // { requests, pending }
  // Auto-minted key lifecycle (auto-billing-key 5.1b): ops lists a deployer's
  // keys and can delete orphans (names minted by the deploy flow are wanxing:*).
  const [keyEmail, setKeyEmail] = useState("");
  const [keys, setKeys] = useState(null);
  const [keyErr, setKeyErr] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [queueErr, setQueueErr] = useState("");
  const [qNotes, setQNotes] = useState({}); // ref → decision note draft
  const [qBusy, setQBusy] = useState(""); // ref in flight
  // Line copilot bindings (unify-cross-line-copilot 3.1).
  const [lineCopilots, setLineCopilots] = useState(null); // null = not loaded / not ops
  const [lineErr, setLineErr] = useState("");
  const [lineBusy, setLineBusy] = useState(false);
  const [unbindArm, setUnbindArm] = useState(null); // line awaiting the second click
  const [lineDraft, setLineDraft] = useState({ line: "", agentSlug: "", accent: "", anonymous: false });
  // Runtime plane (AI 运行面 v1): lifecycle actions from the ops panel.
  const [workloadBusy, setWorkloadBusy] = useState(null); // `${id}:${action}`
  const [workloadErr, setWorkloadErr] = useState("");
  // Runtime plane v2: console self-service declaration + per-workload call trace.
  const [workloadTrace, setWorkloadTrace] = useState({}); // id -> {loading, error, data}
  const [workloadTraceId, setWorkloadTraceId] = useState(null); // expanded row
  const [workloadTraceWindow, setWorkloadTraceWindow] = useState("all"); // all | 1h | 24h
  // Runtime plane v4: versions + caller credentials per workload.
  const [workloadMeta, setWorkloadMeta] = useState({}); // id -> {loading, error, data:{versions, keys}}
  const [workloadMetaId, setWorkloadMetaId] = useState(null);
  const [workloadMetaBusy, setWorkloadMetaBusy] = useState(null); // `${id}:${op}`
  const [workloadMetaErr, setWorkloadMetaErr] = useState("");
  const [versionDrafts, setVersionDrafts] = useState({}); // id -> {version, entry_url}
  const [rolloutDrafts, setRolloutDrafts] = useState({}); // id -> {candidate_version, weight_percent, reason, auto_promote_after_secs, auto_promote_min_calls}
  // Runtime plane v16: inline weight adjust for an active rollout.
  const [rolloutWeightDrafts, setRolloutWeightDrafts] = useState({}); // id -> {weight_percent, reason}
  const [keyDrafts, setKeyDrafts] = useState({}); // id -> {label, pinned_version, tenant}
  const [issuedWorkloadKey, setIssuedWorkloadKey] = useState(null); // {workload_id,label,key,pinned_version}
  // Runtime plane v5: settlement records + billing disputes per workload.
  const [workloadBilling, setWorkloadBilling] = useState({}); // id -> {loading,error,data:{settlements},detail,detailLoading,detailError}
  const [workloadBillingId, setWorkloadBillingId] = useState(null);
  const [workloadBillingBusy, setWorkloadBillingBusy] = useState(null); // `${id}:create` | `${id}:dispute:${invId}`
  const [workloadBillingErr, setWorkloadBillingErr] = useState("");
  // Runtime plane v6: catalog listing review + retirement notice per workload.
  const [workloadListingId, setWorkloadListingId] = useState(null);
  const [workloadListingBusy, setWorkloadListingBusy] = useState(null); // `${id}:listing-submit|approve|reject`
  const [workloadListingErr, setWorkloadListingErr] = useState("");
  const [listingDrafts, setListingDrafts] = useState({}); // id -> {description,category,calling_method,playground_enabled,playground_path,playground_method}
  const [listingRejectDrafts, setListingRejectDrafts] = useState({}); // id -> reason
  const [retireDrafts, setRetireDrafts] = useState({}); // id -> {reason, migration_advice}
  // Runtime plane v7: admission allowlist + spend budget guard per workload.
  const [workloadGuardId, setWorkloadGuardId] = useState(null);
  const [workloadGuardBusy, setWorkloadGuardBusy] = useState(null); // `${id}:admission|budget|budget/clear`
  const [workloadGuardErr, setWorkloadGuardErr] = useState("");
  const [admissionDrafts, setAdmissionDrafts] = useState({}); // id -> {mode, tenants}
  const [budgetDrafts, setBudgetDrafts] = useState({}); // id -> {limit_usd, period, alert_percent}
  // Runtime plane v14: per-workload capacity ceilings (concurrency / calls per minute).
  const [limitDrafts, setLimitDrafts] = useState({}); // id -> {max_concurrent_leases, max_calls_per_minute}
  // Runtime plane v15: planned maintenance windows + key rotation grace drafts.
  const [maintenanceDrafts, setMaintenanceDrafts] = useState({}); // id -> {minutes, reason}
  const [keyGraceDrafts, setKeyGraceDrafts] = useState({}); // `${workloadId}:${keyId}` -> string
  // Runtime plane v8: tenant-level budget, budget alerts, key permission scopes
  // and console managed-infra register/re-point + probe.
  const [tenantBudgets, setTenantBudgets] = useState([]);
  const [budgetAlerts, setBudgetAlerts] = useState(null); // {alerts, summary}
  const [tenantBudgetDrafts, setTenantBudgetDrafts] = useState({ tenant: "", limit_usd: "", period: "monthly", alert_percent: "80" });
  const [tenantBudgetBusy, setTenantBudgetBusy] = useState(null); // "save" | `clear:${tenant}`
  const [tenantBudgetErr, setTenantBudgetErr] = useState("");
  const [managedDetail, setManagedDetail] = useState({ loading: false, error: "", data: null });
  const [managedFormOpen, setManagedFormOpen] = useState(false);
  const [managedBusy, setManagedBusy] = useState(null); // "register" | `probe:${id}`
  const [managedErr, setManagedErr] = useState("");
  const [managedDraft, setManagedDraft] = useState({ id: "", kind: "runner-fleet", display_name: "", owner: "", health: "", capacity: "", usage: "", sla: "", cost: "", sla_min_availability: "", cost_max_usd: "", cost_period: "day" });
  // Runtime plane v9: tenant quota console editing, alert webhook management
  // (budget + managed-infra), delivery log, global audit feed.
  const [tenantQuotaDrafts, setTenantQuotaDrafts] = useState({ tenant: "", max_concurrent_leases: "", max_calls_per_minute: "" });
  const [tenantQuotaBusy, setTenantQuotaBusy] = useState(false);
  const [tenantQuotaErr, setTenantQuotaErr] = useState("");
  const [tenantQuotaMsg, setTenantQuotaMsg] = useState("");
  const [alertWebhooks, setAlertWebhooks] = useState([]);
  const [alertDeliveries, setAlertDeliveries] = useState([]);
  // Runtime plane v21: alert delivery health summary, filters and CSV export.
  const [alertDeliveryStats, setAlertDeliveryStats] = useState(null);
  const [alertDeliveryFilter, setAlertDeliveryFilter] = useState({ event: "", state: "", webhook_id: "" });
  const [alertDeliveryExportBusy, setAlertDeliveryExportBusy] = useState(false);
  const [alertDeliveryExportErr, setAlertDeliveryExportErr] = useState("");
  const [alertBusy, setAlertBusy] = useState(null); // "create" | "dispatch" | `test:${id}` | `delete:${id}`
  const [alertErr, setAlertErr] = useState("");
  const [alertMsg, setAlertMsg] = useState("");
  const [alertDraft, setAlertDraft] = useState({ label: "", url: "", events: { budget: true, managed_infra: true, workload_health: false, sla_breach: false, managed_sla_breach: false, managed_cost_threshold: false, caller_error_rate: false, lease_stale: false, caller_key_expiring: false }, workload_ids: "", cooldown_secs: "300", max_attempts: "4", retry_base_secs: "60" });
  const [issuedWebhookSecret, setIssuedWebhookSecret] = useState(null); // {id,label,secret,rotated} shown once
  // Runtime plane v14: inline edit for alert webhook config (label/url/events/cooldown).
  const [alertEditId, setAlertEditId] = useState(null);
  const [alertEditDraft, setAlertEditDraft] = useState({ label: "", url: "", cooldown_secs: "300", max_attempts: "4", retry_base_secs: "60", workload_ids: "", events: {} });
  // Runtime plane v11: alert silences (maintenance windows).
  const [alertSilences, setAlertSilences] = useState([]);
  const [alertSilenceDraft, setAlertSilenceDraft] = useState({ event: "", target: "", reason: "", duration_secs: "3600" });
  const [alertSilenceBusy, setAlertSilenceBusy] = useState(null); // "create" | `cancel:${id}`
  const [alertSilenceErr, setAlertSilenceErr] = useState("");
  const [alertSilenceMsg, setAlertSilenceMsg] = useState("");
  const [audit, setAudit] = useState(null); // {events,total,shown}
  const [auditErr, setAuditErr] = useState("");
  // Runtime plane v17: audit CSV export, online SLA target adjustment and
  // active-lease administrative reclaim.
  const [auditExportBusy, setAuditExportBusy] = useState(false);
  const [auditExportErr, setAuditExportErr] = useState("");
  const [slaDrafts, setSlaDrafts] = useState({}); // id -> {sla_target (percent), reason}
  const [leasePanel, setLeasePanel] = useState(null); // {summary, leases}
  const [leaseErr, setLeaseErr] = useState("");
  const [leaseBusy, setLeaseBusy] = useState(null);
  const [leaseReclaimDrafts, setLeaseReclaimDrafts] = useState({}); // lease_id -> reason
  // Runtime plane v18: caller-key policy editing, bulk active-lease reclaim,
  // and invocation trace CSV export.
  const [keyEdit, setKeyEdit] = useState(null); // {key: `${workloadId}:${keyId}`, draft:{label, methods, prefixes, rate_limit_per_minute, expires_secs}}
  const [leaseBulkDraft, setLeaseBulkDraft] = useState({ workload_id: "", reason: "" });
  const [leaseBulkMsg, setLeaseBulkMsg] = useState("");
  const [traceExportBusy, setTraceExportBusy] = useState(null);
  const [traceExportErr, setTraceExportErr] = useState("");
  // Runtime plane v19: bulk caller-key revoke, administrative lease extend and
  // per-workload invocation caller/error aggregation.
  const [keyBulkDrafts, setKeyBulkDrafts] = useState({}); // workloadId -> {reason, keep_key_id}
  const [keyBulkMsg, setKeyBulkMsg] = useState({}); // workloadId -> string
  const [leaseExtendDrafts, setLeaseExtendDrafts] = useState({}); // lease_id -> seconds string
  const [leaseMsg, setLeaseMsg] = useState("");
  // Runtime plane v20: read-only stale-heartbeat summary and expiring keys.
  const [leaseStale, setLeaseStale] = useState(null);
  const [workloadTraceStats, setWorkloadTraceStats] = useState({}); // id -> {loading,error,data}
  // Runtime plane v10: tenant-level config audit (quota set/reset + tenant
  // budget set/clear), alongside the workload audit above.
  const [tenantAudit, setTenantAudit] = useState(null); // {events,total,shown}
  const [tenantAuditErr, setTenantAuditErr] = useState("");
  // Runtime plane v22: tenant operating overview + tenant audit / settlement
  // detail CSV export.
  const [tenantOverviewDraft, setTenantOverviewDraft] = useState({ tenant: "", window_hours: "24" });
  const [tenantOverview, setTenantOverview] = useState(null);
  const [tenantOverviewBusy, setTenantOverviewBusy] = useState(false);
  const [tenantOverviewErr, setTenantOverviewErr] = useState("");
  const [tenantAuditExportBusy, setTenantAuditExportBusy] = useState(false);
  const [tenantAuditExportErr, setTenantAuditExportErr] = useState("");
  const [settlementExportBusy, setSettlementExportBusy] = useState(null); // `${workloadId}:${settlementId}`
  const [settlementExportErr, setSettlementExportErr] = useState("");
  const [declareOpen, setDeclareOpen] = useState(false);
  const [declareBusy, setDeclareBusy] = useState(false);
  const [declareErr, setDeclareErr] = useState("");
  const [declareMsg, setDeclareMsg] = useState("");
  const [declareForm, setDeclareForm] = useState({
    id: "", display_name: "", kind: "agent-service", owner: "", tenant: "platform",
    entry_url: "", health_url: "", timeout_ms: "15000", concurrency: "16", replicas: "1",
    sla_target: "0.99", unit_price_usd: "", credentials: "",
  });

  useEffect(() => {
    let live = true;
    const load = () =>
      authFetch("/api/fleet/v1/board")
        .then(async (r) => {
          if (!r.ok) throw new Error(`board HTTP ${r.status}`);
          return r.json();
        })
        .then((d) => live && (setBoard(d), setBoardErr(null)))
        .catch((e) => live && setBoardErr(String(e?.message || e)));
    load();
    loadTenantBudgets();
    loadManagedInfra();
    loadAlertWebhooks();
    loadAuditEvents();
    loadTenantAuditEvents();
    loadActiveLeases();
    const t = setInterval(load, 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 壹座舰队镜像 (add-fleet-cockpit-projection): read-only projection from the
  // paas cell sampler's second lane. An observer that predates the read face
  // (404) or an empty mirror HIDES the whole section — never render stale-or-
  // absent as live; decommissioning is as quiet as the endpoint disappearing.
  const [mirror, setMirror] = useState(null); // null = hide section
  useEffect(() => {
    let live = true;
    const load = () =>
      authFetch("/api/fleet/v1/cell-fleets")
        .then(async (r) => {
          if (!r.ok) throw new Error(`cell-fleets HTTP ${r.status}`);
          return r.json();
        })
        .then((d) => live && setMirror(typeof d?.cells === "object" && d.cells !== null ? d.cells : {}))
        .catch(() => live && setMirror(null));
    load();
    loadTenantBudgets();
    loadManagedInfra();
    const t = setInterval(load, 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!agent) return;
    let live = true;
    setTlErr(null);
    authFetch(`/api/fleet/v1/agents/${encodeURIComponent(agent)}/timeline?limit=50`)
      .then(async (r) => {
        if (!r.ok) throw new Error(`timeline HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => live && setTimeline(d))
      .catch((e) => live && setTlErr(String(e?.message || e)));
    return () => {
      live = false;
    };
  }, [agent]);

  const loadQueue = () =>
    authFetch("/api/wanxing/v1/console/plan-requests")
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => (setQueue(d), setQueueErr("")))
      .catch((e) => setQueueErr(String(e?.message || e)));

  const loadPlans = () =>
    authFetch("/api/wanxing/v1/console/plans")
      .then(async (r) => {
        if (r.status === 403) { setOpsOk(false); setPlanErr(""); return; }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        setOpsOk(true);
        return r.json();
      })
      .then((d) => { if (d) { setPlans(d); setPlanErr(""); loadQueue(); loadLineCopilots(); } })
      .catch((e) => setPlanErr(String(e?.message || e)));

  // ── Line copilot bindings (unify-cross-line-copilot 3.1) ─────────────────
  // Ops-only governance list. Every row shows INTENT (what the line asked for)
  // next to EFFECT (what the gates currently do) — an unopened anonymous gate
  // must read as a visible configuration gap, not a silent trap for visitors.
  const loadLineCopilots = () =>
    authFetch("/api/wanxing/v1/console/line-copilots")
      .then(async (r) => {
        if (r.status === 403) { setLineCopilots(null); return; }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => { if (d) { setLineCopilots(d.bindings ?? []); setLineErr(""); } })
      .catch((e) => setLineErr(String(e?.message || e)));

  const saveLineBinding = async (e) => {
    e.preventDefault();
    const line = lineDraft.line.trim().toLowerCase();
    const agentSlug = lineDraft.agentSlug.trim();
    if (!line || !agentSlug) { setLineErr("线 id 与部署 slug 都要填"); return; }
    setLineBusy(true);
    setLineErr("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/line-copilots/${encodeURIComponent(line)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentSlug,
          accent: lineDraft.accent.trim(),
          anonymousIntent: lineDraft.anonymous,
        }),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      setLineDraft({ line: "", agentSlug: "", accent: "", anonymous: false });
      await loadLineCopilots();
    } catch (err) {
      setLineErr(String(err?.message || err));
    } finally {
      setLineBusy(false);
    }
  };

  const unbindLine = async (line) => {
    if (unbindArm !== line) { setUnbindArm(line); return; }
    setUnbindArm(null);
    setLineBusy(true);
    try {
      const r = await authFetch(`/api/wanxing/v1/console/line-copilots/${encodeURIComponent(line)}`, { method: "DELETE" });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      await loadLineCopilots();
    } catch (err) {
      setLineErr(String(err?.message || err));
    } finally {
      setLineBusy(false);
    }
  };

  const loadWorkloadTrace = async (id, windowKey = workloadTraceWindow) => {
    setWorkloadTrace((prev) => ({ ...prev, [id]: { loading: true, error: "", data: prev[id]?.data ?? null } }));
    setWorkloadTraceStats((prev) => ({ ...prev, [id]: { loading: true, error: "", data: prev[id]?.data ?? null } }));
    const since = windowKey === "1h" ? `&since=${Date.now() - 3600000}` : windowKey === "24h" ? `&since=${Date.now() - 86400000}` : "";
    const statsHours = windowKey === "1h" ? 1 : windowKey === "24h" ? 24 : 168;
    const statsPromise = authFetch(`/api/fleet/v1/workloads/${encodeURIComponent(id)}/invocations/stats?window_hours=${statsHours}`)
      .then(async (rs) => ({ ok: rs.ok, status: rs.status, d: await rs.json().catch(() => null) }))
      .catch((e) => ({ ok: false, status: 0, d: null, err: e }));
    try {
      const r = await authFetch(`/api/fleet/v1/workloads/${encodeURIComponent(id)}/invocations?limit=50${since}`);
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      setWorkloadTrace((prev) => ({ ...prev, [id]: { loading: false, error: "", data: d } }));
    } catch (err) {
      setWorkloadTrace((prev) => ({ ...prev, [id]: { loading: false, error: String(err?.message || err), data: prev[id]?.data ?? null } }));
    }
    const statsRes = await statsPromise;
    if (statsRes.ok && statsRes.d) {
      setWorkloadTraceStats((prev) => ({ ...prev, [id]: { loading: false, error: "", data: statsRes.d } }));
    } else {
      const msg = statsRes.d?.error?.message || statsRes.d?.error || statsRes.err?.message || `HTTP ${statsRes.status || "error"}`;
      setWorkloadTraceStats((prev) => ({ ...prev, [id]: { loading: false, error: String(msg), data: prev[id]?.data ?? null } }));
    }
  };

  const changeWorkloadTraceWindow = async (id, key) => {
    setWorkloadTraceWindow(key);
    await loadWorkloadTrace(id, key);
  };

  const toggleWorkloadTrace = async (id) => {
    if (workloadTraceId === id) {
      setWorkloadTraceId(null);
      return;
    }
    setWorkloadTraceId(id);
    if (!workloadTrace[id]?.data) await loadWorkloadTrace(id, workloadTraceWindow);
  };

  const exportWorkloadTraceCsv = async (id) => {
    setTraceExportBusy(id);
    setTraceExportErr("");
    try {
      const since = workloadTraceWindow === "1h" ? `&since=${Date.now() - 3600000}` : workloadTraceWindow === "24h" ? `&since=${Date.now() - 86400000}` : "";
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/invocations/export?limit=5000${since}`);
      if (!r.ok) {
        const d = await r.json().catch(() => null);
        throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      }
      const blob = await r.blob();
      const cd = r.headers?.get?.("content-disposition") || "";
      const match = /filename="?([^";]+)"?/.exec(cd);
      const filename = match ? match[1] : `wanxing-invocations-${id}.csv`;
      if (typeof document !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      setTraceExportErr(String(err?.message || err));
    } finally {
      setTraceExportBusy(null);
    }
  };

  const submitWorkloadDeclaration = async (e) => {
    e.preventDefault();
    setDeclareBusy(true);
    setDeclareErr("");
    setDeclareMsg("");
    try {
      const f = declareForm;
      const requirements = {};
      if (f.health_url.trim()) requirements.health_url = f.health_url.trim();
      if (f.timeout_ms !== "") requirements.timeout_ms = Number(f.timeout_ms);
      if (f.concurrency !== "") requirements.concurrency = Number(f.concurrency);
      if (f.replicas !== "") requirements.replicas = Number(f.replicas);
      const creds = f.credentials.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
      if (creds.length) requirements.credentials = creds;
      const body = {
        id: f.id.trim(), display_name: f.display_name.trim(), kind: f.kind,
        owner: f.owner.trim(), tenant: f.tenant.trim(), entry_url: f.entry_url.trim(), requirements,
      };
      if (f.sla_target !== "") body.sla_target = Number(f.sla_target);
      if (f.unit_price_usd !== "") body.unit_price_usd = Number(f.unit_price_usd);
      const r = await authFetch("/api/wanxing/v1/console/workloads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        const err = d?.error;
        const detail = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${detail}`);
      }
      setDeclareMsg(`已提交 ${d.id}（${d.status}）· 稳定入口 ${d.entry?.stable_path || ""}`);
      const b = await authFetch("/api/fleet/v1/board");
      if (b.ok) setBoard(await b.json());
      if (String(d.id) === workloadTraceId) await loadWorkloadTrace(d.id);
    } catch (err) {
      setDeclareErr(String(err?.message || err));
    } finally {
      setDeclareBusy(false);
    }
  };

  const runWorkloadAction = async (id, action, extra = {}) => {
    setWorkloadBusy(`${id}:${action}`);
    setWorkloadErr("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(extra ?? {}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      const b = await authFetch("/api/fleet/v1/board");
      if (b.ok) setBoard(await b.json());
    } catch (err) {
      setWorkloadErr(String(err?.message || err));
    } finally {
      setWorkloadBusy(null);
    }
  };

  const reloadWorkloadBoard = async () => {
    const b = await authFetch("/api/fleet/v1/board");
    if (b.ok) setBoard(await b.json());
  };

  // Runtime plane v8: configured tenant budgets + active budget alerts. Both
  // are read-only console faces; absence/zero alerts stays honest (empty list).
  const loadTenantBudgets = async () => {
    try {
      const [br, ar] = await Promise.all([
        authFetch("/api/fleet/v1/tenant-budgets"),
        authFetch("/api/fleet/v1/budget-alerts"),
      ]);
      if (br.ok) {
        const d = await br.json().catch(() => null);
        if (d) setTenantBudgets(Array.isArray(d.budgets) ? d.budgets : []);
      }
      if (ar.ok) {
        const d = await ar.json().catch(() => null);
        if (d) setBudgetAlerts(d);
      }
    } catch { /* quiet: the panel simply keeps its last readout */ }
  };

  const loadManagedInfra = async () => {
    setManagedDetail((prev) => ({ loading: true, error: "", data: prev?.data ?? null }));
    try {
      const r = await authFetch("/api/fleet/v1/managed-infra");
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        // Non-ops identities have no console gate; leave the board fallback in place.
        if (r.status === 401 || r.status === 403) {
          setManagedDetail({ loading: false, error: "", data: null });
          return;
        }
        throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      }
      setManagedDetail({ loading: false, error: "", data: d });
    } catch (err) {
      setManagedDetail((prev) => ({ loading: false, error: String(err?.message || err), data: prev?.data ?? null }));
    }
  };

  const submitManagedInfra = async (e) => {
    e.preventDefault();
    setManagedBusy("register");
    setManagedErr("");
    try {
      const d = managedDraft;
      const endpoints = { health: d.health.trim() };
      if (d.capacity.trim()) endpoints.capacity = d.capacity.trim();
      if (d.usage.trim()) endpoints.usage = d.usage.trim();
      if (d.sla.trim()) endpoints.sla = d.sla.trim();
      if (d.cost.trim()) endpoints.cost = d.cost.trim();
      const thresholds = {};
      if (String(d.sla_min_availability ?? "").trim()) {
        const v = Number(d.sla_min_availability);
        if (!Number.isFinite(v) || v <= 0 || v > 1) throw new Error("SLA 最低可用率必须是 (0, 1] 的数字，例如 0.99");
        thresholds.sla_min_availability = v;
      }
      if (String(d.cost_max_usd ?? "").trim()) {
        const v = Number(d.cost_max_usd);
        if (!Number.isFinite(v) || v <= 0) throw new Error("成本上限必须是正数（USD）");
        thresholds.cost_max_usd = v;
        if (d.cost_period) thresholds.cost_period = d.cost_period;
      }
      const payload = { id: d.id.trim(), kind: d.kind, display_name: d.display_name.trim(), owner: d.owner.trim(), endpoints };
      if (Object.keys(thresholds).length) payload.thresholds = thresholds;
      const r = await authFetch("/api/wanxing/v1/console/managed-infra", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await r.json().catch(() => null);
      if (!r.ok) {
        const details = Array.isArray(body?.details) ? `：${body.details.join("；")}` : "";
        throw new Error(`${body?.error?.message || body?.error || `HTTP ${r.status}`}${details}`);
      }
      setManagedDraft({ id: "", kind: "runner-fleet", display_name: "", owner: "", health: "", capacity: "", usage: "", sla: "", cost: "", sla_min_availability: "", cost_max_usd: "", cost_period: "day" });
      await loadManagedInfra();
      await reloadWorkloadBoard();
    } catch (err) {
      setManagedErr(String(err?.message || err));
    } finally {
      setManagedBusy(null);
    }
  };

  const probeManagedInfra = async (id) => {
    setManagedBusy(`probe:${id}`);
    setManagedErr("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/managed-infra/${encodeURIComponent(id)}/probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      await loadManagedInfra();
      await reloadWorkloadBoard();
    } catch (err) {
      setManagedErr(String(err?.message || err));
    } finally {
      setManagedBusy(null);
    }
  };

  const saveTenantBudget = async (e) => {
    e.preventDefault();
    setTenantBudgetBusy("save");
    setTenantBudgetErr("");
    try {
      const d = tenantBudgetDrafts;
      const tenant = String(d.tenant ?? "").trim();
      if (!tenant) throw new Error("请填写租户 ID");
      const limit = Number(d.limit_usd);
      if (!Number.isFinite(limit)) throw new Error("租户预算上限必须是数字（USD）");
      const body = { limit_usd: limit, period: d.period || "monthly" };
      if (String(d.alert_percent ?? "").trim()) {
        const pct = Number(d.alert_percent);
        if (!Number.isFinite(pct)) throw new Error("告警阈值必须是 1–100 的数字");
        body.alert_percent = pct;
      }
      const r = await authFetch(`/api/wanxing/v1/console/tenants/${encodeURIComponent(tenant)}/budget`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const res = await r.json().catch(() => null);
      if (!r.ok) {
        const err = res?.error;
        const details = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${details}`);
      }
      await loadTenantBudgets();
      await reloadWorkloadBoard();
      await loadTenantAuditEvents();
    } catch (err) {
      setTenantBudgetErr(String(err?.message || err));
    } finally {
      setTenantBudgetBusy(null);
    }
  };

  const clearTenantBudget = async (tenant) => {
    setTenantBudgetBusy(`clear:${tenant}`);
    setTenantBudgetErr("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/tenants/${encodeURIComponent(tenant)}/budget/clear`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      await loadTenantBudgets();
      await reloadWorkloadBoard();
      await loadTenantAuditEvents();
    } catch (err) {
      setTenantBudgetErr(String(err?.message || err));
    } finally {
      setTenantBudgetBusy(null);
    }
  };

  // Runtime plane v9: alert webhooks + delivery log, global audit feed, tenant
  // quota editing and managed-infra removal. Every write goes through the
  // console gate; the observer stays the single validator.
  // Runtime plane v21: alert delivery list + 24h health statistics, sharing the
  // same webhook/event/state filters. Stats only consumes webhook_id.
  const alertDeliverySearch = (f) => {
    const q = new URLSearchParams();
    if (f?.webhook_id) q.set("webhook_id", f.webhook_id);
    if (f?.event) q.set("event", f.event);
    if (f?.state) q.set("state", f.state);
    return q.toString();
  };
  const fetchAlertDeliveries = async (f = alertDeliveryFilter) => {
    const listQ = alertDeliverySearch(f);
    const statsQ = new URLSearchParams({ window_hours: "24" });
    if (f?.webhook_id) statsQ.set("webhook_id", f.webhook_id);
    const [dr, str] = await Promise.all([
      authFetch(`/api/fleet/v1/alert-deliveries?limit=20${listQ ? `&${listQ}` : ""}`),
      authFetch(`/api/fleet/v1/alert-deliveries/stats?${statsQ.toString()}`),
    ]);
    const out = {};
    if (dr.ok) {
      const d = await dr.json().catch(() => null);
      if (d) out.deliveries = Array.isArray(d.deliveries) ? d.deliveries : [];
    }
    if (str.ok) {
      const d = await str.json().catch(() => null);
      if (d) out.stats = d;
    }
    return out;
  };
  const reloadAlertDeliveries = async (nextFilter = alertDeliveryFilter) => {
    try {
      const read = await fetchAlertDeliveries(nextFilter);
      if (read.deliveries) setAlertDeliveries(read.deliveries);
      if (read.stats) setAlertDeliveryStats(read.stats);
    } catch { /* quiet: keep last readout */ }
  };
  const applyAlertDeliveryFilter = async (patch) => {
    const next = { ...alertDeliveryFilter, ...patch };
    setAlertDeliveryFilter(next);
    await reloadAlertDeliveries(next);
  };
  const loadAlertWebhooks = async () => {
    try {
      const [wr, sr, deliveryRead] = await Promise.all([
        authFetch("/api/fleet/v1/alert-webhooks"),
        authFetch("/api/fleet/v1/alert-silences"),
        fetchAlertDeliveries(alertDeliveryFilter),
      ]);
      if (wr.ok) {
        const d = await wr.json().catch(() => null);
        if (d) setAlertWebhooks(Array.isArray(d.webhooks) ? d.webhooks : []);
      }
      if (deliveryRead.deliveries) setAlertDeliveries(deliveryRead.deliveries);
      if (deliveryRead.stats) setAlertDeliveryStats(deliveryRead.stats);
      if (sr.ok) {
        const d = await sr.json().catch(() => null);
        if (d) setAlertSilences(Array.isArray(d.silences) ? d.silences : []);
      }
    } catch { /* quiet: keep last readout */ }
  };
  const exportAlertDeliveriesCsv = async () => {
    setAlertDeliveryExportBusy(true);
    setAlertDeliveryExportErr("");
    try {
      const q = alertDeliverySearch(alertDeliveryFilter);
      const r = await authFetch(`/api/wanxing/v1/console/alert-deliveries/export?limit=5000${q ? `&${q}` : ""}`);
      if (!r.ok) {
        const d = await r.json().catch(() => null);
        throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      }
      const blob = await r.blob();
      const cd = r.headers?.get?.("content-disposition") || "";
      const match = /filename="?([^";]+)"?/.exec(cd);
      const filename = match ? match[1] : "wanxing-alert-deliveries.csv";
      if (typeof document !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      setAlertDeliveryExportErr(String(err?.message || err));
    } finally {
      setAlertDeliveryExportBusy(false);
    }
  };

  const loadAuditEvents = async () => {
    try {
      const r = await authFetch("/api/fleet/v1/audit?limit=20");
      if (r.status === 401 || r.status === 403) return;
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      setAudit(d);
      setAuditErr("");
    } catch (err) {
      setAuditErr(String(err?.message || err));
    }
  };

  const loadActiveLeases = async () => {
    try {
      const [r, sr] = await Promise.all([
        authFetch("/api/fleet/v1/leases?status=active&limit=20"),
        authFetch("/api/fleet/v1/leases/stale"),
      ]);
      if (r.status === 401 || r.status === 403) return;
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      setLeasePanel(d);
      if (sr.ok) setLeaseStale(await sr.json().catch(() => null));
      else setLeaseStale(null);
      setLeaseErr("");
    } catch (err) {
      setLeaseErr(String(err?.message || err));
    }
  };

  const exportAuditCsv = async () => {
    setAuditExportBusy(true);
    setAuditExportErr("");
    try {
      const r = await authFetch("/api/wanxing/v1/console/audit/export?limit=5000");
      if (!r.ok) {
        const d = await r.json().catch(() => null);
        throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      }
      const blob = await r.blob();
      const cd = r.headers?.get?.("content-disposition") || "";
      const match = /filename="?([^";]+)"?/.exec(cd);
      const filename = match ? match[1] : "wanxing-audit.csv";
      if (typeof document !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      setAuditExportErr(String(err?.message || err));
    } finally {
      setAuditExportBusy(false);
    }
  };

  const reclaimLease = async (leaseId) => {
    setLeaseBusy(leaseId);
    setLeaseErr("");
    setLeaseMsg("");
    try {
      const reason = String(leaseReclaimDrafts[leaseId] ?? "").trim();
      const r = await authFetch(`/api/wanxing/v1/console/leases/${encodeURIComponent(leaseId)}/reclaim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reason ? { reason } : {}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        const err = d?.error;
        const detail = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${detail}`);
      }
      setLeaseReclaimDrafts((prev) => {
        const next = { ...prev };
        delete next[leaseId];
        return next;
      });
      await loadActiveLeases();
      await loadAuditEvents();
      await reloadWorkloadBoard();
    } catch (err) {
      setLeaseErr(String(err?.message || err));
    } finally {
      setLeaseBusy(null);
    }
  };

  // Runtime plane v19: administrative extension of an active lease; ttl_ms is
  // 1..300s from now while never shortening the current expiry.
  const extendLease = async (leaseId) => {
    const secsRaw = String(leaseExtendDrafts[leaseId] ?? "60").trim();
    const secs = Number(secsRaw);
    if (!Number.isInteger(secs) || secs < 1 || secs > 300) {
      setLeaseErr("延长秒数必须是 1–300 的整数");
      return;
    }
    setLeaseBusy(`extend:${leaseId}`);
    setLeaseErr("");
    setLeaseMsg("");
    try {
      const reason = String(leaseReclaimDrafts[leaseId] ?? "").trim();
      const body = { ttl_ms: secs * 1000 };
      if (reason) body.reason = reason;
      const r = await authFetch(`/api/wanxing/v1/console/leases/${encodeURIComponent(leaseId)}/extend`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        const err = d?.error;
        const detail = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${detail}`);
      }
      setLeaseExtendDrafts((prev) => {
        const next = { ...prev };
        delete next[leaseId];
        return next;
      });
      setLeaseMsg(d?.changed === false
        ? `租约 ${leaseId} 未变化（新到期时间不晚于当前）`
        : `已延长租约 ${leaseId} 至 ${fmtWhen(d?.lease?.expires_at)}`);
      await loadActiveLeases();
      await loadAuditEvents();
      await reloadWorkloadBoard();
    } catch (err) {
      setLeaseErr(String(err?.message || err));
    } finally {
      setLeaseBusy(null);
    }
  };

  const bulkReclaimLeases = async (e) => {
    e.preventDefault();
    const workloadId = String(leaseBulkDraft.workload_id ?? "").trim();
    if (!workloadId) {
      setLeaseErr("请填写要批量回收的工作负载 ID");
      return;
    }
    setLeaseBusy("__bulk__");
    setLeaseErr("");
    setLeaseMsg("");
    setLeaseBulkMsg("");
    try {
      const reason = String(leaseBulkDraft.reason ?? "").trim();
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(workloadId)}/leases/reclaim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reason ? { reason } : {}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        const err = d?.error;
        const detail = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${detail}`);
      }
      const n = Number(d?.reclaimed_count) || 0;
      setLeaseBulkMsg(n > 0 ? `已回收 ${workloadId} 的 ${n} 个活跃租约` : `${workloadId} 当前没有活跃租约`);
      setLeaseBulkDraft((prev) => ({ ...prev, reason: "" }));
      await loadActiveLeases();
      await loadAuditEvents();
      await reloadWorkloadBoard();
    } catch (err) {
      setLeaseErr(String(err?.message || err));
    } finally {
      setLeaseBusy(null);
    }
  };

  const loadTenantAuditEvents = async () => {
    try {
      const r = await authFetch("/api/fleet/v1/tenant-audit?limit=20");
      if (r.status === 401 || r.status === 403) return;
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      setTenantAudit(d);
      setTenantAuditErr("");
    } catch (err) {
      setTenantAuditErr(String(err?.message || err));
    }
  };

  const downloadCsvBlob = async (r, fallbackName) => {
    if (!r.ok) {
      const d = await r.json().catch(() => null);
      throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
    }
    const blob = await r.blob();
    const cd = r.headers?.get?.("content-disposition") || "";
    const match = /filename="?([^";]+)"?/.exec(cd);
    const filename = match ? match[1] : fallbackName;
    if (typeof document !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    }
  };

  const loadTenantOverview = async (e) => {
    if (e?.preventDefault) e.preventDefault();
    setTenantOverviewBusy(true);
    setTenantOverviewErr("");
    try {
      const tenant = String(tenantOverviewDraft.tenant ?? "").trim();
      if (!tenant) throw new Error("请填写租户 ID");
      const hours = String(tenantOverviewDraft.window_hours ?? "24").trim() || "24";
      const r = await authFetch(`/api/wanxing/v1/console/tenants/${encodeURIComponent(tenant)}/overview?window_hours=${encodeURIComponent(hours)}`);
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      setTenantOverview(d);
    } catch (err) {
      setTenantOverviewErr(String(err?.message || err));
    } finally {
      setTenantOverviewBusy(false);
    }
  };

  const exportTenantAuditCsv = async () => {
    setTenantAuditExportBusy(true);
    setTenantAuditExportErr("");
    try {
      const r = await authFetch("/api/wanxing/v1/console/tenant-audit/export?limit=5000");
      await downloadCsvBlob(r, "wanxing-tenant-audit.csv");
    } catch (err) {
      setTenantAuditExportErr(String(err?.message || err));
    } finally {
      setTenantAuditExportBusy(false);
    }
  };

  const createAlertWebhook = async (e) => {
    e.preventDefault();
    setAlertBusy("create");
    setAlertErr("");
    setAlertMsg("");
    setIssuedWebhookSecret(null);
    try {
      const d = alertDraft;
      const label = String(d.label ?? "").trim();
      const url = String(d.url ?? "").trim();
      if (!label) throw new Error("请填写 Webhook 名称");
      if (!url) throw new Error("请填写 Webhook URL");
      const events = Object.keys(d.events ?? {}).filter((k) => d.events[k]);
      if (events.length === 0) throw new Error("至少选择一个告警事件");
      const body = { label, url, events };
      const wids = parseWorkloadFilterInput(d.workload_ids);
      if (wids.length) body.workload_ids = wids;
      if (String(d.cooldown_secs ?? "").trim()) {
        const cd = Number(d.cooldown_secs);
        if (!Number.isInteger(cd) || cd < 0 || cd > 86400) throw new Error("冷却秒数必须是 0–86400 的整数");
        body.cooldown_secs = cd;
      }
      const maRaw = String(d.max_attempts ?? "").trim();
      const ma = maRaw === "" ? 4 : Number(maRaw);
      if (!Number.isInteger(ma) || ma < 1 || ma > 10) throw new Error("重试次数必须是 1–10 的整数");
      const rbRaw = String(d.retry_base_secs ?? "").trim();
      const rb = rbRaw === "" ? 60 : Number(rbRaw);
      if (!Number.isInteger(rb) || rb < 1 || rb > 3600) throw new Error("重试基础间隔秒数必须是 1–3600 的整数");
      body.max_attempts = ma;
      body.retry_base_secs = rb;
      const r = await authFetch("/api/wanxing/v1/console/alert-webhooks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const res = await r.json().catch(() => null);
      if (!r.ok) {
        const err = res?.error;
        const details = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${details}`);
      }
      setIssuedWebhookSecret({ id: res.id, label: res.label, secret: res.secret });
      setAlertDraft({ label: "", url: "", events: { budget: true, managed_infra: true, workload_health: false, sla_breach: false, managed_sla_breach: false, managed_cost_threshold: false, caller_error_rate: false, lease_stale: false, caller_key_expiring: false }, workload_ids: "", cooldown_secs: "300", max_attempts: "4", retry_base_secs: "60" });
      setAlertMsg("已创建告警 Webhook（签名密钥只在下方显示一次）");
      await loadAlertWebhooks();
    } catch (err) {
      setAlertErr(String(err?.message || err));
    } finally {
      setAlertBusy(null);
    }
  };

  const removeAlertWebhook = async (id) => {
    setAlertBusy(`delete:${id}`);
    setAlertErr("");
    setAlertMsg("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/alert-webhooks/${encodeURIComponent(id)}/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      setIssuedWebhookSecret((prev) => (prev?.id === id ? null : prev));
      setAlertMsg("已移除告警 Webhook");
      await loadAlertWebhooks();
    } catch (err) {
      setAlertErr(String(err?.message || err));
    } finally {
      setAlertBusy(null);
    }
  };

  const testAlertWebhook = async (id) => {
    setAlertBusy(`test:${id}`);
    setAlertErr("");
    setAlertMsg("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/alert-webhooks/${encodeURIComponent(id)}/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      const dl = d?.delivery;
      setAlertMsg(dl?.status === "delivered"
        ? `测试通知已送达（HTTP ${dl.http_status}）`
        : `测试通知失败：${dl?.error || dl?.status || "unknown"}`);
      await loadAlertWebhooks();
    } catch (err) {
      setAlertErr(String(err?.message || err));
    } finally {
      setAlertBusy(null);
    }
  };

  const dispatchAlerts = async () => {
    setAlertBusy("dispatch");
    setAlertErr("");
    setAlertMsg("");
    try {
      const r = await authFetch("/api/wanxing/v1/console/alert-webhooks/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      setAlertMsg(`已扫描 ${d.evaluated ?? 0} 条告警：尝试 ${d.attempted ?? 0}，送达 ${d.delivered ?? 0}，失败 ${d.failed ?? 0}，冷却跳过 ${d.skipped ?? 0}，静默跳过 ${d.silenced ?? 0}，重试 ${d.retried ?? 0}（送达 ${d.retry_delivered ?? 0}），死信 ${d.dead_lettered ?? 0}`);
      await loadAlertWebhooks();
    } catch (err) {
      setAlertErr(String(err?.message || err));
    } finally {
      setAlertBusy(null);
    }
  };

  const replayAlertDelivery = async (id) => {
    setAlertBusy(`replay:${id}`);
    setAlertErr("");
    setAlertMsg("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/alert-deliveries/${encodeURIComponent(id)}/replay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      setAlertMsg(`已重放投递 ${d.replayed_from || id} → 新任务 ${d.delivery?.job_id || d.delivery?.id || ""}：${d.delivery?.state === "delivered" ? "送达" : d.delivery?.state === "retrying" ? "失败，已安排重试" : "进入死信"}`);
      await loadAlertWebhooks();
    } catch (err) {
      setAlertErr(String(err?.message || err));
    } finally {
      setAlertBusy(null);
    }
  };

  // Runtime plane v13: batch replay all unreplayed dead letters for one
  // webhook (oldest first, server skips already replayed jobs).
  const replayAlertWebhookDeadLetters = async (webhookId) => {
    setAlertBusy(`replay-dead:${webhookId}`);
    setAlertErr("");
    setAlertMsg("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/alert-webhooks/${encodeURIComponent(webhookId)}/replay-dead-letters`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      setAlertMsg(`批量重放完成：发现 ${d.found ?? 0} 条未重放死信，成功 ${d.replayed ?? 0} 条${d.failed ? `，失败 ${d.failed} 条` : ""}`);
      await loadAlertWebhooks();
    } catch (err) {
      setAlertErr(String(err?.message || err));
    } finally {
      setAlertBusy(null);
    }
  };

  // Runtime plane v14: edit webhook config, toggle enabled and rotate signing
  // secret. Observer stays the single validator; the new secret is shown once.
  const startEditAlertWebhook = (w) => {
    setAlertErr("");
    setAlertMsg("");
    if (alertEditId === w.id) {
      setAlertEditId(null);
      return;
    }
    const events = {};
    for (const [key] of ALERT_EVENT_FIELDS) events[key] = false;
    for (const ev of (w.events ?? [])) if (Object.prototype.hasOwnProperty.call(events, ev)) events[ev] = true;
    setAlertEditDraft({
      label: w.label ?? "",
      url: w.url ?? "",
      cooldown_secs: String(w.cooldown_secs ?? 300),
      max_attempts: String(w.max_attempts ?? 4),
      retry_base_secs: String(w.retry_base_secs ?? 60),
      workload_ids: (w.workload_ids ?? []).join(", "),
      events,
    });
    setAlertEditId(w.id);
  };

  const saveAlertWebhook = async (e, id) => {
    e.preventDefault();
    setAlertBusy(`edit:${id}`);
    setAlertErr("");
    setAlertMsg("");
    try {
      const d = alertEditDraft;
      const label = String(d.label ?? "").trim();
      const url = String(d.url ?? "").trim();
      if (!label) throw new Error("请填写 Webhook 名称");
      if (!url) throw new Error("请填写 Webhook URL");
      const events = ALERT_EVENT_FIELDS.map(([k]) => k).filter((k) => d.events?.[k]);
      if (events.length === 0) throw new Error("至少选择一个告警事件");
      const cd = Number(d.cooldown_secs);
      if (!Number.isInteger(cd) || cd < 0 || cd > 86400) throw new Error("冷却秒数必须是 0–86400 的整数");
      const ma = Number(d.max_attempts);
      if (!Number.isInteger(ma) || ma < 1 || ma > 10) throw new Error("重试次数必须是 1–10 的整数");
      const rb = Number(d.retry_base_secs);
      if (!Number.isInteger(rb) || rb < 1 || rb > 3600) throw new Error("重试基础间隔秒数必须是 1–3600 的整数");
      const wids = parseWorkloadFilterInput(d.workload_ids);
      const r = await authFetch(`/api/wanxing/v1/console/alert-webhooks/${encodeURIComponent(id)}/update`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label, url, events, workload_ids: wids, cooldown_secs: cd, max_attempts: ma, retry_base_secs: rb }),
      });
      const res = await r.json().catch(() => null);
      if (!r.ok) {
        const err = res?.error;
        const details = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${details}`);
      }
      setAlertEditId(null);
      setAlertMsg("已更新告警 Webhook 配置（签名密钥保持不变）");
      await loadAlertWebhooks();
    } catch (err) {
      setAlertErr(String(err?.message || err));
    } finally {
      setAlertBusy(null);
    }
  };

  const toggleAlertWebhookEnabled = async (w) => {
    setAlertBusy(`toggle:${w.id}`);
    setAlertErr("");
    setAlertMsg("");
    try {
      const next = !(w.enabled !== false);
      const r = await authFetch(`/api/wanxing/v1/console/alert-webhooks/${encodeURIComponent(w.id)}/update`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        const err = d?.error;
        const details = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${details}`);
      }
      setAlertMsg(next ? "已启用告警 Webhook" : "已停用告警 Webhook（待重试投递保留，重新启用后继续处理）");
      await loadAlertWebhooks();
    } catch (err) {
      setAlertErr(String(err?.message || err));
    } finally {
      setAlertBusy(null);
    }
  };

  const rotateAlertWebhookSecret = async (id) => {
    setAlertBusy(`rotate:${id}`);
    setAlertErr("");
    setAlertMsg("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/alert-webhooks/${encodeURIComponent(id)}/rotate-secret`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const res = await r.json().catch(() => null);
      if (!r.ok) {
        const err = res?.error;
        const details = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${details}`);
      }
      setIssuedWebhookSecret({ id: res.id, label: res.label, secret: res.secret, rotated: true });
      setAlertMsg("已轮换签名密钥（旧密钥立即失效，新密钥仅显示一次）");
      await loadAlertWebhooks();
    } catch (err) {
      setAlertErr(String(err?.message || err));
    } finally {
      setAlertBusy(null);
    }
  };

  // Runtime plane v11: alert silences (maintenance windows). A silence skips
  // matching alerts at dispatch time; test deliveries bypass silence.
  const createAlertSilence = async (e) => {
    e.preventDefault();
    setAlertSilenceBusy("create");
    setAlertSilenceErr("");
    setAlertSilenceMsg("");
    try {
      const d = alertSilenceDraft;
      const body = {};
      if (d.event) body.event = d.event;
      if (d.target.trim()) body.target = d.target.trim();
      if (d.reason.trim()) body.reason = d.reason.trim();
      if (String(d.duration_secs).trim()) body.duration_secs = Number(d.duration_secs);
      const r = await authFetch("/api/wanxing/v1/console/alert-silences", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const out = await r.json().catch(() => null);
      if (!r.ok) {
        const details = Array.isArray(out?.details) ? `：${out.details.join("；")}` : "";
        throw new Error(`${out?.error?.message || out?.error || `HTTP ${r.status}`}${details}`);
      }
      setAlertSilenceDraft({ event: "", target: "", reason: "", duration_secs: "3600" });
      setAlertSilenceMsg(`已创建静默 ${out?.id || ""}，到期时间 ${fmtWhen(out?.expires_at)}`);
      await loadAlertWebhooks();
    } catch (err) {
      setAlertSilenceErr(String(err?.message || err));
    } finally {
      setAlertSilenceBusy(null);
    }
  };

  const cancelAlertSilence = async (id) => {
    setAlertSilenceBusy(`cancel:${id}`);
    setAlertSilenceErr("");
    setAlertSilenceMsg("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/alert-silences/${encodeURIComponent(id)}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const out = await r.json().catch(() => null);
      if (!r.ok) throw new Error(out?.error?.message || out?.error || `HTTP ${r.status}`);
      setAlertSilenceMsg(out?.cancelled ? `已取消静默 ${id}` : `静默 ${id} 之前已取消`);
      await loadAlertWebhooks();
    } catch (err) {
      setAlertSilenceErr(String(err?.message || err));
    } finally {
      setAlertSilenceBusy(null);
    }
  };

  const saveTenantQuota = async (e) => {
    e.preventDefault();
    setTenantQuotaBusy(true);
    setTenantQuotaErr("");
    setTenantQuotaMsg("");
    try {
      const d = tenantQuotaDrafts;
      const tenant = String(d.tenant ?? "").trim();
      if (!tenant) throw new Error("请填写租户 ID");
      const body = {};
      for (const field of ["max_concurrent_leases", "max_calls_per_minute"]) {
        const raw = String(d[field] ?? "").trim();
        if (!raw) continue;
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1) throw new Error(`${field === "max_concurrent_leases" ? "最大并发租约" : "每分钟调用上限"}必须是正整数`);
        body[field] = n;
      }
      if (Object.keys(body).length === 0) throw new Error("至少填写一项配额");
      const r = await authFetch(`/api/wanxing/v1/console/tenants/${encodeURIComponent(tenant)}/quota`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const res = await r.json().catch(() => null);
      if (!r.ok) {
        const err = res?.error;
        const details = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${details}`);
      }
      setTenantQuotaMsg(`已保存租户 ${res.tenant ?? tenant} 配额：并发 ${res.max_concurrent_leases} · 每分钟 ${res.max_calls_per_minute}（${res.source ?? "configured"}）`);
      await reloadWorkloadBoard();
      await loadTenantAuditEvents();
    } catch (err) {
      setTenantQuotaErr(String(err?.message || err));
    } finally {
      setTenantQuotaBusy(false);
    }
  };

  // Runtime plane v10: delete the tenant's quota override via console gate
  // (observer DELETE); effective quota falls back to deployment defaults.
  const resetTenantQuota = async () => {
    setTenantQuotaBusy(true);
    setTenantQuotaErr("");
    setTenantQuotaMsg("");
    try {
      const tenant = String(tenantQuotaDrafts.tenant ?? "").trim();
      if (!tenant) throw new Error("请填写租户 ID");
      const r = await authFetch(`/api/wanxing/v1/console/tenants/${encodeURIComponent(tenant)}/quota/reset`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const res = await r.json().catch(() => null);
      if (!r.ok) {
        const err = res?.error;
        const details = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${details}`);
      }
      setTenantQuotaMsg(`已恢复租户 ${tenant} 默认配额：并发 ${res.max_concurrent_leases} · 每分钟 ${res.max_calls_per_minute}（${res.reset ? "已删除覆盖配置" : "原本即默认"}）`);
      await reloadWorkloadBoard();
      await loadTenantAuditEvents();
    } catch (err) {
      setTenantQuotaErr(String(err?.message || err));
    } finally {
      setTenantQuotaBusy(false);
    }
  };

  const removeManagedInfra = async (id) => {
    setManagedBusy(`remove:${id}`);
    setManagedErr("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/managed-infra/${encodeURIComponent(id)}/remove`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      await loadManagedInfra();
      await reloadWorkloadBoard();
      await loadAuditEvents();
    } catch (err) {
      setManagedErr(String(err?.message || err));
    } finally {
      setManagedBusy(null);
    }
  };

  const listingDraftFor = (w) => listingDrafts[w.id] || {
    description: w.listing?.description ?? "",
    category: w.listing?.category ?? "",
    calling_method: w.listing?.calling_method ?? `ANY /api/fleet/v1/workloads/${w.id}/entry`,
    playground_enabled: w.listing?.playground?.enabled !== false,
    playground_path: w.listing?.playground?.path ?? "/",
    playground_method: w.listing?.playground?.method ?? "GET",
  };

  const toggleWorkloadListing = (w) => {
    setWorkloadListingErr("");
    if (workloadListingId === w.id) {
      setWorkloadListingId(null);
      return;
    }
    setListingDrafts((prev) => (prev[w.id] ? prev : { ...prev, [w.id]: listingDraftFor(w) }));
    setWorkloadListingId(w.id);
  };

  const postListingAction = async (id, action, body = {}) => {
    setWorkloadListingBusy(`${id}:listing-${action}`);
    setWorkloadListingErr("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/listing/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        const err = d?.error;
        const detail = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${detail}`);
      }
      if (action === "submit" && d?.listing) {
        setListingDrafts((prev) => ({
          ...prev,
          [id]: {
            description: d.listing.description ?? "",
            category: d.listing.category ?? "",
            calling_method: d.listing.calling_method ?? "",
            playground_enabled: d.listing.playground?.enabled !== false,
            playground_path: d.listing.playground?.path ?? "/",
            playground_method: d.listing.playground?.method ?? "GET",
          },
        }));
      }
      if (action === "reject") setListingRejectDrafts((prev) => ({ ...prev, [id]: "" }));
      await reloadWorkloadBoard();
      return d;
    } catch (err) {
      setWorkloadListingErr(String(err?.message || err));
      return null;
    } finally {
      setWorkloadListingBusy(null);
    }
  };

  const submitWorkloadListing = async (e, id) => {
    e.preventDefault();
    const draft = listingDrafts[id] || {};
    await postListingAction(id, "submit", {
      description: String(draft.description ?? "").trim(),
      category: String(draft.category ?? "").trim(),
      calling_method: String(draft.calling_method ?? "").trim(),
      playground_enabled: draft.playground_enabled !== false,
      playground_path: String(draft.playground_path ?? "/").trim() || "/",
      playground_method: draft.playground_method || "GET",
    });
  };

  const approveWorkloadListing = (id) => postListingAction(id, "approve", {});
  const rejectWorkloadListing = (id) => postListingAction(id, "reject", { reason: String(listingRejectDrafts[id] ?? "").trim() });

  const toggleWorkloadGuard = (w) => {
    setWorkloadGuardErr("");
    if (workloadGuardId === w.id) {
      setWorkloadGuardId(null);
      return;
    }
    setAdmissionDrafts((prev) => (prev[w.id] ? prev : {
      ...prev,
      [w.id]: { mode: w.admission?.mode ?? "open", tenants: (w.admission?.allowed_tenants ?? []).join(", ") },
    }));
    setBudgetDrafts((prev) => (prev[w.id] ? prev : {
      ...prev,
      [w.id]: {
        limit_usd: w.budget?.configured ? String(w.budget.limit_usd) : "",
        period: w.budget?.period ?? "monthly",
        alert_percent: w.budget?.configured && w.budget?.alert_percent != null ? String(w.budget.alert_percent) : "80",
      },
    }));
    setLimitDrafts((prev) => (prev[w.id] ? prev : {
      ...prev,
      [w.id]: {
        max_concurrent_leases: w.limits?.max_concurrent_leases != null ? String(w.limits.max_concurrent_leases) : "",
        max_calls_per_minute: w.limits?.max_calls_per_minute != null ? String(w.limits.max_calls_per_minute) : "",
      },
    }));
    setMaintenanceDrafts((prev) => (prev[w.id] ? prev : {
      ...prev,
      [w.id]: { minutes: "30", reason: "" },
    }));
    setWorkloadGuardId(w.id);
  };

  const postGuardAction = async (id, path, body) => {
    setWorkloadGuardBusy(`${id}:${path}`);
    setWorkloadGuardErr("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        const err = d?.error;
        const detail = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${detail}`);
      }
      if (path === "admission" && d?.admission) {
        setAdmissionDrafts((prev) => ({
          ...prev,
          [id]: { mode: d.admission.mode, tenants: (d.admission.allowed_tenants ?? []).join(", ") },
        }));
      }
      if (path === "budget" && d?.budget?.configured) {
        setBudgetDrafts((prev) => ({
          ...prev,
          [id]: { limit_usd: String(d.budget.limit_usd), period: d.budget.period, alert_percent: d.budget.alert_percent != null ? String(d.budget.alert_percent) : "80" },
        }));
      }
      if (path === "budget/clear") {
        setBudgetDrafts((prev) => ({ ...prev, [id]: { limit_usd: "", period: prev[id]?.period ?? "monthly", alert_percent: prev[id]?.alert_percent ?? "80" } }));
      }
      if (path === "limits" && d?.limits) {
        setLimitDrafts((prev) => ({
          ...prev,
          [id]: {
            max_concurrent_leases: d.limits.max_concurrent_leases != null ? String(d.limits.max_concurrent_leases) : "",
            max_calls_per_minute: d.limits.max_calls_per_minute != null ? String(d.limits.max_calls_per_minute) : "",
          },
        }));
      }
      if (path === "sla-target") {
        setSlaDrafts((prev) => ({
          ...prev,
          [id]: {
            sla_target: d?.sla_target != null ? String(Number((Number(d.sla_target) * 100).toFixed(4))) : "",
            reason: "",
          },
        }));
      }
      await reloadWorkloadBoard();
      await loadTenantBudgets();
      return d;
    } catch (err) {
      setWorkloadGuardErr(String(err?.message || err));
      return null;
    } finally {
      setWorkloadGuardBusy(null);
    }
  };

  const saveAdmission = async (e, id) => {
    e.preventDefault();
    const draft = admissionDrafts[id] || { mode: "open", tenants: "" };
    const tenants = String(draft.tenants ?? "").split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
    const body = draft.mode === "allowlist" ? { mode: "allowlist", allowed_tenants: tenants } : { mode: "open" };
    await postGuardAction(id, "admission", body);
  };

  const saveBudget = async (e, id) => {
    e.preventDefault();
    const draft = budgetDrafts[id] || { limit_usd: "", period: "monthly", alert_percent: "" };
    const limit = Number(draft.limit_usd);
    if (!Number.isFinite(limit)) {
      setWorkloadGuardErr("预算上限必须是数字（USD）");
      return;
    }
    const body = { limit_usd: limit, period: draft.period || "monthly" };
    if (String(draft.alert_percent ?? "").trim()) {
      const pct = Number(draft.alert_percent);
      if (!Number.isFinite(pct)) {
        setWorkloadGuardErr("告警阈值必须是 1–100 的数字");
        return;
      }
      body.alert_percent = pct;
    }
    await postGuardAction(id, "budget", body);
  };

  const clearBudget = (id) => postGuardAction(id, "budget/clear", {});

  const saveLimits = async (e, id) => {
    e.preventDefault();
    const draft = limitDrafts[id] || { max_concurrent_leases: "", max_calls_per_minute: "" };
    const parseLimit = (raw, label, max) => {
      const text = String(raw ?? "").trim();
      if (!text) return null;
      const n = Number(text);
      if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`${label}必须是 1–${max} 的整数（留空=不限）`);
      return n;
    };
    let body;
    try {
      body = {
        max_concurrent_leases: parseLimit(draft.max_concurrent_leases, "并发上限", 100000),
        max_calls_per_minute: parseLimit(draft.max_calls_per_minute, "每分钟调用上限", 1000000),
      };
    } catch (err) {
      setWorkloadGuardErr(String(err?.message || err));
      return;
    }
    await postGuardAction(id, "limits", body);
  };

  const clearLimits = (id) => postGuardAction(id, "limits", { max_concurrent_leases: null, max_calls_per_minute: null });

  const saveSlaTarget = async (e, id) => {
    e.preventDefault();
    const draft = slaDrafts[id] || { sla_target: "", reason: "" };
    const text = String(draft.sla_target ?? "").trim();
    const pct = Number(text);
    if (!text || !Number.isFinite(pct) || pct <= 0 || pct > 100) {
      setWorkloadGuardErr("SLA 可用性目标必须是 (0, 100] 的数字（留空请使用清除 SLA 目标）");
      return;
    }
    const reason = String(draft.reason ?? "").trim();
    if (/[\r\n]/.test(reason) || reason.length > 500) {
      setWorkloadGuardErr("SLA 调整原因必须是单行且 ≤500 字符");
      return;
    }
    const body = { sla_target: pct / 100 };
    if (reason) body.reason = reason;
    const res = await postGuardAction(id, "sla-target", body);
    if (res) await loadAuditEvents();
  };

  const clearSlaTarget = async (id) => {
    const res = await postGuardAction(id, "sla-target", { sla_target: null });
    if (res) await loadAuditEvents();
  };

  // Runtime plane v15: schedule an immediate maintenance window (duration in
  // minutes) or cancel an upcoming/active one; observer validates overlaps.
  const scheduleMaintenance = async (e, id) => {
    e.preventDefault();
    const draft = maintenanceDrafts[id] || { minutes: "30", reason: "" };
    const minutes = Number(draft.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
      setWorkloadGuardErr("维护时长必须是 1–10080 分钟的整数");
      return;
    }
    const body = { duration_secs: minutes * 60 };
    if (String(draft.reason ?? "").trim()) body.reason = String(draft.reason).trim();
    await postGuardAction(id, "maintenance", body);
  };

  const cancelMaintenance = async (id, maintenanceId) => {
    await postGuardAction(id, `maintenance/${maintenanceId}/cancel`, {});
  };

  const loadWorkloadMeta = async (id) => {
    setWorkloadMeta((prev) => ({ ...prev, [id]: { loading: true, error: "", data: prev[id]?.data ?? null } }));
    try {
      const enc = encodeURIComponent(id);
      const [vr, kr, rr, er] = await Promise.all([
        authFetch(`/api/fleet/v1/workloads/${enc}/versions`),
        authFetch(`/api/fleet/v1/workloads/${enc}/keys`),
        authFetch(`/api/fleet/v1/workloads/${enc}/rollout`),
        authFetch(`/api/fleet/v1/workloads/${enc}/keys/expiring?within_hours=168`),
      ]);
      const vd = await vr.json().catch(() => null);
      const kd = await kr.json().catch(() => null);
      const rd = await rr.json().catch(() => null);
      const ed = await er.json().catch(() => null);
      if (!vr.ok) throw new Error(vd?.error?.message || vd?.error || `HTTP ${vr.status}`);
      if (!kr.ok) throw new Error(kd?.error?.message || kd?.error || `HTTP ${kr.status}`);
      if (!rr.ok) throw new Error(rd?.error?.message || rd?.error || `HTTP ${rr.status}`);
      setWorkloadMeta((prev) => ({ ...prev, [id]: { loading: false, error: "", data: { versions: vd, keys: kd, rollout: rd, expiring: er.ok ? ed : null } } }));
    } catch (err) {
      setWorkloadMeta((prev) => ({ ...prev, [id]: { loading: false, error: String(err?.message || err), data: prev[id]?.data ?? null } }));
    }
  };

  const refreshWorkloadMeta = async (id) => {
    const b = await authFetch("/api/fleet/v1/board");
    if (b.ok) setBoard(await b.json());
    await loadWorkloadMeta(id);
    if (workloadTraceId === id) await loadWorkloadTrace(id);
  };

  const toggleWorkloadMeta = async (id) => {
    setWorkloadMetaErr("");
    if (workloadMetaId === id) {
      setWorkloadMetaId(null);
      return;
    }
    setWorkloadMetaId(id);
    if (!workloadMeta[id]?.data) await loadWorkloadMeta(id);
  };

  const submitWorkloadVersion = async (e, id) => {
    e.preventDefault();
    setWorkloadMetaBusy(`${id}:publish`);
    setWorkloadMetaErr("");
    try {
      const draft = versionDrafts[id] || { version: "", entry_url: "" };
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/versions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: draft.version.trim(), entry_url: draft.entry_url.trim() }),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        const err = d?.error;
        const detail = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${detail}`);
      }
      setVersionDrafts((prev) => ({ ...prev, [id]: { version: "", entry_url: "" } }));
      await refreshWorkloadMeta(id);
    } catch (err) {
      setWorkloadMetaErr(String(err?.message || err));
    } finally {
      setWorkloadMetaBusy(null);
    }
  };

  const retireWorkloadVersion = async (id, version) => {
    setWorkloadMetaBusy(`${id}:retire:${version}`);
    setWorkloadMetaErr("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/retire`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        const err = d?.error;
        const pins = Array.isArray(err?.pinned_by) && err.pinned_by.length
          ? `（仍锁定：${err.pinned_by.map((p) => `${p.label} ${p.key_prefix}`).join("、")}）`
          : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${pins}`);
      }
      await refreshWorkloadMeta(id);
    } catch (err) {
      setWorkloadMetaErr(String(err?.message || err));
    } finally {
      setWorkloadMetaBusy(null);
    }
  };

  // Runtime plane v11: explicit activate / rollback to a non-retired version
  // without re-posting the entry URL; idempotent when already active.
  const activateWorkloadVersion = async (id, version) => {
    setWorkloadMetaBusy(`${id}:activate:${version}`);
    setWorkloadMetaErr("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/activate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      await refreshWorkloadMeta(id);
    } catch (err) {
      setWorkloadMetaErr(String(err?.message || err));
    } finally {
      setWorkloadMetaBusy(null);
    }
  };

  // Runtime plane v12: canary rollout start / promote / abort under the
  // console gate; observer handles routing + auto-abort audit.
  const startWorkloadRollout = async (e, id, fallbackCandidate = "") => {
    if (e?.preventDefault) e.preventDefault();
    setWorkloadMetaBusy(`${id}:rollout-start`);
    setWorkloadMetaErr("");
    try {
      const draft = rolloutDrafts[id] || { candidate_version: "", weight_percent: "10", reason: "", auto_promote_after_secs: "", auto_promote_min_calls: "" };
      const candidate = String(draft.candidate_version || fallbackCandidate || "").trim();
      if (!candidate) throw new Error("请选择灰度候选版本");
      const weight = Number(draft.weight_percent);
      if (!Number.isInteger(weight) || weight < 1 || weight > 99) throw new Error("灰度权重必须是 1–99 的整数");
      const body = { candidate_version: candidate, weight_percent: weight };
      if (String(draft.reason || "").trim()) body.reason = String(draft.reason).trim();
      const autoSecsRaw = String(draft.auto_promote_after_secs ?? "").trim();
      const autoCallsRaw = String(draft.auto_promote_min_calls ?? "").trim();
      if (autoSecsRaw) {
        const secs = Number(autoSecsRaw);
        if (!Number.isInteger(secs) || secs < 30 || secs > 86400) throw new Error("自动晋级等待秒数必须是 30–86400 的整数");
        body.auto_promote_after_secs = secs;
        if (autoCallsRaw) {
          const calls = Number(autoCallsRaw);
          if (!Number.isInteger(calls) || calls < 0 || calls > 100000) throw new Error("最少候选调用数必须是 0–100000 的整数");
          body.auto_promote_min_calls = calls;
        }
      } else if (autoCallsRaw) {
        throw new Error("填写最少候选调用数前需先填写自动晋级等待秒数");
      }
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/rollout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        const err = d?.error;
        const detail = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${detail}`);
      }
      setRolloutDrafts((prev) => ({ ...prev, [id]: { candidate_version: "", weight_percent: "10", reason: "", auto_promote_after_secs: "", auto_promote_min_calls: "" } }));
      await refreshWorkloadMeta(id);
    } catch (err) {
      setWorkloadMetaErr(String(err?.message || err));
    } finally {
      setWorkloadMetaBusy(null);
    }
  };

  const promoteWorkloadRollout = async (id) => {
    setWorkloadMetaBusy(`${id}:rollout-promote`);
    setWorkloadMetaErr("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/rollout/promote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      await refreshWorkloadMeta(id);
    } catch (err) {
      setWorkloadMetaErr(String(err?.message || err));
    } finally {
      setWorkloadMetaBusy(null);
    }
  };

  const abortWorkloadRollout = async (id) => {
    setWorkloadMetaBusy(`${id}:rollout-abort`);
    setWorkloadMetaErr("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/rollout/abort`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      await refreshWorkloadMeta(id);
    } catch (err) {
      setWorkloadMetaErr(String(err?.message || err));
    } finally {
      setWorkloadMetaBusy(null);
    }
  };

  // Runtime plane v16: online weight adjust for an active rollout.
  const adjustWorkloadRolloutWeight = async (e, id) => {
    if (e?.preventDefault) e.preventDefault();
    setWorkloadMetaBusy(`${id}:rollout-weight`);
    setWorkloadMetaErr("");
    try {
      const draft = rolloutWeightDrafts[id] || { weight_percent: "", reason: "" };
      const weight = Number(String(draft.weight_percent ?? "").trim());
      if (!Number.isInteger(weight) || weight < 1 || weight > 99) throw new Error("灰度权重必须是 1–99 的整数");
      const body = { weight_percent: weight };
      if (String(draft.reason || "").trim()) body.reason = String(draft.reason).trim();
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/rollout/weight`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        const err = d?.error;
        const detail = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${detail}`);
      }
      setRolloutWeightDrafts((prev) => ({ ...prev, [id]: { weight_percent: "", reason: "" } }));
      await refreshWorkloadMeta(id);
    } catch (err) {
      setWorkloadMetaErr(String(err?.message || err));
    } finally {
      setWorkloadMetaBusy(null);
    }
  };

  const createWorkloadKey = async (e, id) => {
    e.preventDefault();
    setWorkloadMetaBusy(`${id}:key-create`);
    setWorkloadMetaErr("");
    try {
      const draft = keyDrafts[id] || { label: "", pinned_version: "", tenant: "", methods: "", path_prefixes: "", expires_in_secs: "", rate_limit_per_minute: "" };
      const body = { label: draft.label.trim() };
      if (draft.pinned_version.trim()) body.pinned_version = draft.pinned_version.trim();
      if (draft.tenant.trim()) body.tenant = draft.tenant.trim();
      const expiresSecsRaw = String(draft.expires_in_secs ?? "").trim();
      if (expiresSecsRaw) {
        const secs = Number(expiresSecsRaw);
        if (!Number.isInteger(secs) || secs < 1 || secs > 31536000) throw new Error("有效期秒数必须是 1–31536000 的整数");
        body.expires_at = Date.now() + secs * 1000;
      }
      const keyRateRaw = String(draft.rate_limit_per_minute ?? "").trim();
      if (keyRateRaw) {
        const limit = Number(keyRateRaw);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100000) throw new Error("每分钟调用上限必须是 1–100000 的整数");
        body.rate_limit_per_minute = limit;
      }
      const scopeMethods = String(draft.methods ?? "").split(/[,\s]+/).map((m) => m.trim().toUpperCase()).filter(Boolean);
      const scopePrefixes = String(draft.path_prefixes ?? "").split(/[,\s]+/).map((m) => m.trim()).filter(Boolean);
      if (scopeMethods.length || scopePrefixes.length) {
        body.permissions = {};
        if (scopeMethods.length) body.permissions.methods = scopeMethods;
        if (scopePrefixes.length) body.permissions.path_prefixes = scopePrefixes;
      }
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/keys`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        const err = d?.error;
        const detail = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${detail}`);
      }
      setIssuedWorkloadKey({
        workload_id: id, label: d.label, key: d.key, pinned_version: d.pinned_version, key_prefix: d.key_prefix,
        expires_at: d.expires_at ?? null, rate_limit_per_minute: d.rate_limit_per_minute ?? null,
      });
      setKeyDrafts((prev) => ({ ...prev, [id]: { label: "", pinned_version: draft.pinned_version, tenant: draft.tenant, methods: draft.methods ?? "", path_prefixes: draft.path_prefixes ?? "", expires_in_secs: "", rate_limit_per_minute: "" } }));
      await refreshWorkloadMeta(id);
    } catch (err) {
      setWorkloadMetaErr(String(err?.message || err));
    } finally {
      setWorkloadMetaBusy(null);
    }
  };

  const revokeWorkloadKey = async (id, keyId) => {
    setWorkloadMetaBusy(`${id}:key-revoke:${keyId}`);
    setWorkloadMetaErr("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/keys/${encodeURIComponent(keyId)}/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      if (issuedWorkloadKey?.key_id === keyId) setIssuedWorkloadKey(null);
      await refreshWorkloadMeta(id);
    } catch (err) {
      setWorkloadMetaErr(String(err?.message || err));
    } finally {
      setWorkloadMetaBusy(null);
    }
  };

  // Runtime plane v14: rotate a caller credential; default revokes the old key
  // in the same observer transaction and returns the new secret exactly once.
  const rotateWorkloadKey = async (id, keyId) => {
    setWorkloadMetaErr("");
    const graceRaw = String(keyGraceDrafts[`${id}:${keyId}`] ?? "").trim();
    const body = {};
    if (graceRaw) {
      const g = Number(graceRaw);
      if (!Number.isInteger(g) || g < 1 || g > 86400) {
        setWorkloadMetaErr("宽限秒数必须是 1–86400 的整数");
        return;
      }
      body.grace_period_secs = g;
    } else {
      body.revoke_old = true;
    }
    setWorkloadMetaBusy(`${id}:key-rotate:${keyId}`);
    try {
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/keys/${encodeURIComponent(keyId)}/rotate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        const err = d?.error;
        const details = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${details}`);
      }
      if (d?.key?.key) {
        setIssuedWorkloadKey({
          workload_id: id,
          label: d.key.label,
          key: d.key.key,
          pinned_version: d.key.pinned_version,
          expires_at: d.key.expires_at,
          rate_limit_per_minute: d.key.rate_limit_per_minute,
          rotated_from: d.rotated_from || d.key.rotated_from || keyId,
          grace_period_secs: d.grace_period_secs ?? null,
          grace_expires_at: d.grace_expires_at ?? d.previous_key?.expires_at ?? null,
        });
      }
      setKeyGraceDrafts((prev) => ({ ...prev, [`${id}:${keyId}`]: "" }));
      await refreshWorkloadMeta(id);
    } catch (err) {
      setWorkloadMetaErr(String(err?.message || err));
    } finally {
      setWorkloadMetaBusy(null);
    }
  };

  // Runtime plane v19: bulk revoke every active caller key of one workload,
  // optionally keeping one active key; each revoked key writes a [bulk] audit.
  const bulkRevokeWorkloadKeys = async (e, id) => {
    e.preventDefault();
    const draft = keyBulkDrafts[id] || { reason: "", keep_key_id: "" };
    setWorkloadMetaBusy(`${id}:keys-bulk-revoke`);
    setWorkloadMetaErr("");
    setKeyBulkMsg((prev) => ({ ...prev, [id]: "" }));
    try {
      const body = {};
      const reason = String(draft.reason ?? "").trim();
      if (reason) body.reason = reason;
      const keep = String(draft.keep_key_id ?? "").trim();
      if (keep) body.keep_key_id = keep;
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/keys/revoke-all`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        const err = d?.error;
        const details = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${details}`);
      }
      const n = Number(d?.revoked_count) || 0;
      setKeyBulkMsg((prev) => ({
        ...prev,
        [id]: n > 0 ? `已吊销 ${n} 个活跃凭据${d?.kept_key_id ? `（保留 ${d.kept_key_id}）` : ""}` : "没有可吊销的活跃凭据",
      }));
      if (issuedWorkloadKey?.workload_id === id) setIssuedWorkloadKey(null);
      setKeyBulkDrafts((prev) => ({ ...prev, [id]: { reason: "", keep_key_id: "" } }));
      await refreshWorkloadMeta(id);
      await loadAuditEvents();
    } catch (err) {
      setWorkloadMetaErr(String(err?.message || err));
    } finally {
      setWorkloadMetaBusy(null);
    }
  };

  const openWorkloadKeyEdit = (w, k) => {
    setWorkloadMetaErr("");
    setKeyEdit({
      key: `${w.id}:${k.key_id}`,
      draft: {
        label: k.label || "",
        methods: (k.permissions?.methods ?? []).join(", "),
        prefixes: (k.permissions?.path_prefixes ?? []).join(", "),
        rate_limit_per_minute: k.rate_limit_per_minute == null ? "" : String(k.rate_limit_per_minute),
        expires_secs: "",
      },
    });
  };

  const closeWorkloadKeyEdit = () => {
    setKeyEdit(null);
    setWorkloadMetaErr("");
  };

  const saveWorkloadKeyEdit = async (id, keyId) => {
    if (!keyEdit || keyEdit.key !== `${id}:${keyId}`) return;
    const draft = keyEdit.draft || {};
    setWorkloadMetaBusy(`${id}:key-update:${keyId}`);
    setWorkloadMetaErr("");
    try {
      const body = { label: String(draft.label ?? "").trim() };
      const scopeMethods = String(draft.methods ?? "").split(/[,\s]+/).map((m) => m.trim().toUpperCase()).filter(Boolean);
      const scopePrefixes = String(draft.prefixes ?? "").split(/[,\s]+/).map((m) => m.trim()).filter(Boolean);
      if (scopeMethods.length || scopePrefixes.length) {
        body.permissions = {};
        if (scopeMethods.length) body.permissions.methods = scopeMethods;
        if (scopePrefixes.length) body.permissions.path_prefixes = scopePrefixes;
      } else {
        body.permissions = null;
      }
      const rateRaw = String(draft.rate_limit_per_minute ?? "").trim();
      if (rateRaw !== "") {
        if (rateRaw === "0") body.rate_limit_per_minute = null;
        else {
          const rate = Number(rateRaw);
          if (!Number.isInteger(rate) || rate < 1 || rate > 100000) throw new Error("每分钟调用上限必须是 1–100000 的整数（0=不限，空=保持不变）");
          body.rate_limit_per_minute = rate;
        }
      }
      const expiresRaw = String(draft.expires_secs ?? "").trim();
      if (expiresRaw !== "") {
        if (expiresRaw === "0") body.expires_at = null;
        else {
          const secs = Number(expiresRaw);
          if (!Number.isInteger(secs) || secs < 1 || secs > 31536000) throw new Error("有效秒数必须是 1–31536000 的整数（0=永久，空=保持不变）");
          body.expires_at = Date.now() + secs * 1000;
        }
      }
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/keys/${encodeURIComponent(keyId)}/update`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        const err = d?.error;
        const details = Array.isArray(err?.details) ? `：${err.details.join("；")}` : "";
        throw new Error(`${err?.message || err || `HTTP ${r.status}`}${details}`);
      }
      setKeyEdit(null);
      await refreshWorkloadMeta(id);
      await loadAuditEvents();
    } catch (err) {
      setWorkloadMetaErr(String(err?.message || err));
    } finally {
      setWorkloadMetaBusy(null);
    }
  };

  const loadWorkloadBilling = async (id) => {
    setWorkloadBilling((prev) => ({ ...prev, [id]: { ...(prev[id] ?? {}), loading: true, error: "" } }));
    try {
      const r = await authFetch(`/api/fleet/v1/workloads/${encodeURIComponent(id)}/settlements?limit=50`);
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      setWorkloadBilling((prev) => ({ ...prev, [id]: { ...(prev[id] ?? {}), loading: false, error: "", data: d } }));
    } catch (err) {
      setWorkloadBilling((prev) => ({ ...prev, [id]: { ...(prev[id] ?? {}), loading: false, error: String(err?.message || err), data: prev[id]?.data ?? null } }));
    }
  };

  const toggleWorkloadBilling = async (id) => {
    setWorkloadBillingErr("");
    if (workloadBillingId === id) {
      setWorkloadBillingId(null);
      return;
    }
    setWorkloadBillingId(id);
    await loadWorkloadBilling(id);
  };

  const createWorkloadSettlement = async (id) => {
    setWorkloadBillingBusy(`${id}:create`);
    setWorkloadBillingErr("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/settlements`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      await loadWorkloadBilling(id);
    } catch (err) {
      setWorkloadBillingErr(String(err?.message || err));
    } finally {
      setWorkloadBillingBusy(null);
    }
  };

  const loadSettlementDetail = async (id, settlementId) => {
    setWorkloadBilling((prev) => ({ ...prev, [id]: { ...(prev[id] ?? {}), detailLoading: true, detailError: "" } }));
    try {
      const r = await authFetch(`/api/fleet/v1/workloads/${encodeURIComponent(id)}/settlements/${encodeURIComponent(settlementId)}`);
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      setWorkloadBilling((prev) => ({ ...prev, [id]: { ...(prev[id] ?? {}), detailLoading: false, detailError: "", detail: d } }));
    } catch (err) {
      setWorkloadBilling((prev) => ({ ...prev, [id]: { ...(prev[id] ?? {}), detailLoading: false, detailError: String(err?.message || err) } }));
    }
  };

  const exportSettlementCsv = async (id, settlementId) => {
    const key = `${id}:${settlementId}`;
    setSettlementExportBusy(key);
    setSettlementExportErr("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/settlements/${encodeURIComponent(settlementId)}/export?limit=5000`);
      await downloadCsvBlob(r, `wanxing-settlement-${settlementId}.csv`);
    } catch (err) {
      setSettlementExportErr(String(err?.message || err));
    } finally {
      setSettlementExportBusy(null);
    }
  };

  const disputeWorkloadInvocation = async (id, invocationId) => {
    setWorkloadBillingBusy(`${id}:dispute:${invocationId}`);
    setWorkloadBillingErr("");
    try {
      const r = await authFetch(`/api/wanxing/v1/console/workloads/${encodeURIComponent(id)}/invocations/${encodeURIComponent(invocationId)}/dispute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "控制台标记争议" }),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error?.message || d?.error || `HTTP ${r.status}`);
      await loadWorkloadBilling(id);
      const detailId = workloadBilling[id]?.detail?.settlement?.id;
      if (detailId) await loadSettlementDetail(id, detailId);
      if (workloadTraceId === id) await loadWorkloadTrace(id);
    } catch (err) {
      setWorkloadBillingErr(String(err?.message || err));
    } finally {
      setWorkloadBillingBusy(null);
    }
  };

  useEffect(() => {
    loadPlans();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Adjudicate one request; a success reloads BOTH lists (approval lands as
  // a plan row below). The error reads at the queue, next to the buttons.
  const decideRequest = async (ref, status) => {
    setQBusy(ref);
    try {
      const r = await authFetch(`/api/wanxing/v1/console/plan-requests/${encodeURIComponent(ref)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status, note: qNotes[ref] || "" }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      setQNotes((p) => {
        const next = { ...p };
        delete next[ref];
        return next;
      });
      setQueueErr("");
      await loadPlans();
    } catch (err) {
      setQueueErr(String(err?.message || err));
    } finally {
      setQBusy("");
    }
  };

  const loadKeys = async () => {
    setKeyErr("");
    setKeyBusy(true);
    try {
      const r = await authFetch(`/api/wanxing/v1/console/ops/keys?email=${encodeURIComponent(keyEmail.trim())}`);
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      setKeys(Array.isArray(d.keys) ? d.keys : []);
    } catch (err) {
      setKeys(null);
      setKeyErr(String(err?.message || err));
    } finally {
      setKeyBusy(false);
    }
  };

  const deleteKey = async (k) => {
    if (!window.confirm(`删除 ${k.name || k.id}？此操作不可撤销。`)) return;
    // The delete is scoped to the account the list was loaded for; user-created
    // keys need an explicit second confirmation and the server's force flag.
    const force = !k.autoMinted;
    if (force && !window.confirm(`「${k.name || k.id}」不是 wanxing: 自动铸造的 key，确认强制删除？`)) return;
    setKeyBusy(true);
    setKeyErr("");
    try {
      const qs = new URLSearchParams({ email: keyEmail.trim() });
      if (force) qs.set("force", "1");
      const r = await authFetch(`/api/wanxing/v1/console/ops/keys/${Number(k.id)}?${qs}`, { method: "DELETE" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      await loadKeys();
    } catch (err) {
      setKeyErr(String(err?.message || err));
    } finally {
      setKeyBusy(false);
    }
  };

  const savePlan = async (e) => {
    e.preventDefault();
    setPlanBusy(true);
    try {
      const limit = Number(planDraft.limit);
      const r = await authFetch("/api/wanxing/v1/console/plans", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: planDraft.email, limitMinutes: limit, note: planDraft.note }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      setPlanDraft({ email: "", limit: "", note: "" });
      loadPlans();
    } catch (err) {
      setPlanErr(String(err?.message || err));
    } finally {
      setPlanBusy(false);
    }
  };

  const states = board?.states ?? {};
  const runners = Object.entries(board?.runners ?? {});
  // 存活判定 (add-agent-led-multi-host-lease 2.x): board.runners 只是"最近 30 分钟说过话
  // 的快照"，机器一停键就消失，界面上"安静"和"死了"长得一样。liveness 直接回答
  // "上次听到它是什么时候"，三态 ok/stale/lost；缺失=observer 未升级，要说明而不是当正常。
  const liveness = board?.runner_liveness ?? null;
  const liveOf = (id) => (liveness ? liveness[id] ?? null : null);
  const presenceCls = (p) =>
    p === "ok" ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300"
      : p === "stale" ? "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300"
        : p === "lost" ? "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300"
          : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300";
  const presenceLabel = (p) => (p === "ok" ? "在线" : p === "stale" ? "迟报" : p === "lost" ? "失联" : "未知");
  // 失联的 runner 已经从 30 分钟快照里掉出去了——那正是它们最需要被看见的时候，
  // 所以先把 liveness 里没进快照的补进列表，否则"掉线"反而在界面上消失。
  const silentOnly = Object.keys(liveness ?? {}).filter((id) => !(id in (board?.runners ?? {})));
  const lag = board?.ingest_lag ?? [];
  const pending = board?.settled_pending ?? {};
  const wake = board?.wake_ms ?? {};
  // 被管基础设施 (契约纳管 v0/v8): the full console detail (readings included)
  // comes from GET /managed-infra; board.managed_infra is the summary fallback.
  // Opening the panel never triggers probes — only the explicit 探测 button does.
  const managedInfra = managedDetail?.data ?? board?.managed_infra ?? null;
  const MANAGED_SUMMARY_STATUS_KEYS = ["healthy", "unhealthy", "unreachable", "unknown", "no_data"];
  const MANAGED_KIND_OPTIONS = ["runner-fleet", "model-gateway", "registry", "memory", "shared-workspace", "sandbox", "crawl-data", "other"];
  const BUDGET_ALERT_LABEL = { none: "未配置", ok: "正常", warning: "接近上限", exceeded: "已超预算", unknown: "暂无读数" };
  const budgetAlertCls = (level) =>
    level === "exceeded" ? "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300"
      : level === "warning" ? "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300"
        : level === "ok" ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300"
          : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300";
  const keyScopeLabel = (p) => {
    if (!p?.restricted) return "不限";
    const methods = p.methods ? p.methods.join(",") : "ANY";
    const prefixes = p.path_prefixes ? p.path_prefixes.join(",") : "/*";
    return `${methods} ${prefixes}`;
  };
  const MANAGED_STATUS_LABEL = {
    healthy: "健康",
    unhealthy: "异常",
    unreachable: "不可达",
    unknown: "未知",
    no_data: "暂无数据",
  };
  const managedStatusCls = (s) =>
    s === "healthy" ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300"
      : s === "unhealthy" ? "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300"
        : s === "unreachable" ? "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300"
          : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300";
  // AI 运行面 (AI 运行面 v1): board.workloads rides the board snapshot (no
  // probes on read). Unknown metrics stay「暂无数据」— never a fabricated 100%.
  const runtimePlane = board?.workloads ?? null;
  const WORKLOAD_STATUS_LABEL = { online: "在线", paused: "已暂停", retired: "已退役" };
  const LISTING_STATUS_LABEL = { unlisted: "未上架", pending: "待审核", approved: "已上架", rejected: "已驳回" };
  const LISTING_STATUS_CLS = (s) =>
    s === "approved" ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300"
      : s === "pending" ? "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300"
        : s === "rejected" ? "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300"
          : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300";
  const INVOCATION_OUTCOME_LABEL = { ok: "成功", failed: "失败", pending: "进行中", rejected: "已拒绝" };
  const INVOCATION_OUTCOME_CLS = (s) =>
    s === "ok" ? "text-emerald-600 dark:text-emerald-400"
      : s === "rejected" ? "text-rose-600 dark:text-rose-400 font-medium"
        : s === "failed" ? "text-rose-600 dark:text-rose-400"
          : "text-amber-600 dark:text-amber-400";
  const wInputCls = "w-full px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs";
  const WORKLOAD_STATUS_CLS = (s) =>
    s === "online" ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300"
      : s === "paused" ? "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300"
        : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300";
  // 短期执行 (add-fleet-cell-views): cell 遥测段——board.cells 缺席=observer 未升级。
  const cells = Object.entries(board?.cells ?? {});
  const st = board?.shortterm ?? null;
  const queueRows = queue?.requests ?? [];
  const pendingRows = queueRows.filter((r) => r.status === "pending");
  const decidedRows = queueRows.filter((r) => r.status !== "pending");
  const qInputCls = "px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs";

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <h2 className="text-xl font-semibold">机群总览</h2>
        <span className="text-xs text-slate-400">{board ? `${board.window ?? "24h"} 窗口 · 30s 自动刷新` : ""}</span>
      </div>

      {boardErr ? (
        <div className="rounded-lg border border-amber-400 bg-amber-50 dark:bg-amber-950 text-amber-800 dark:text-amber-200 px-4 py-3 text-sm">
          观测面读取失败（{boardErr}）
        </div>
      ) : board ? (
        <>
          <div className="flex flex-wrap gap-2 items-center">
            <span className="text-2xl font-semibold">{board.agents_total ?? 0}</span>
            <span className="text-sm text-slate-500 mr-2">agents</span>
            {Object.entries(states).map(([k, v]) => (
              <span
                key={k}
                className="text-xs px-2 py-1 rounded-full bg-slate-100 dark:bg-slate-800"
                title={`runner 生命周期状态：${k}（与目录的 agent 状态不是同一套词汇）`}
              >
                {RUNNER_STATE_LABEL[k] ?? k} <b>{Number(v)}</b>
              </span>
            ))}
            {st && (
              <span className="text-xs px-2 py-1 rounded-full bg-slate-100 dark:bg-slate-800">
                短期在跑 <b>{st.running}</b> · 排队 <b>{st.queued}</b> · cells <b>{st.cells}</b>
              </span>
            )}
          </div>
          {/* 口径脚注（D4）：板的 agents_total 是「窗口内被观测到的」，页脚状态条是「公开目录在役数」。
              两个数字不相等是正常的，界面上不解释就等于让读者以为数据错了。 */}
          <p className="text-[11px] text-slate-400 -mt-1" data-testid="ops-scope-note">
            此处统计<b>窗口内被观测到</b>的 agent（{board.window ?? "24h"}）；页脚「N 个 agent 在役」是公开目录口径。
            两者范围不同——数字不相等不是故障。悬停任一状态可读原始枚举值。
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 text-sm space-y-1.5">
              <div className="font-semibold mb-1">24h</div>
              <div>回合 / 错误：<b>{board.turns ?? 0}</b> / <b>{board.errors ?? 0}</b></div>
              <div>唤醒 p50/p95：<b>{fmtMs(wake.p50)}</b> / <b>{fmtMs(wake.p95)}</b></div>
              <div>budget kill / 退温：<b>{board.budget_kills ?? 0}</b> / <b>{board.reaped ?? 0}</b></div>
              <div>计费：<b>{board.minutes_billed ?? 0}</b> 分钟 · <b>${Number(board.usd ?? 0).toFixed(2)}</b></div>
              <div className={pending.count ? "text-amber-600 dark:text-amber-400" : ""}>
                结算 pending：<b>{pending.count ?? 0}</b>{pending.usd ? `（$${Number(pending.usd).toFixed(2)}）` : ""}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 text-sm space-y-2">
              <div className="font-semibold">runners</div>
              {!liveness && runners.length === 0 && <div className="text-slate-500">窗口内无 runner_stats——runner 尚未上报，或上报停在了窗口外。runner 一上报就会出现在这里（观测面 30s 自动刷新）。</div>}
              {liveness === null && runners.length > 0 && (
                <div className="text-xs text-slate-500">存活判定不可用（observer 未升级）</div>
              )}
              {runners.map(([id, s]) => {
                const lv = liveOf(id);
                return (
                  <div key={id} className="font-mono text-xs">
                    {id}{s.pod ? <span className="ml-1 px-1 rounded bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300" title="pod 共宿模式（密度档）">pod</span> : null}
                    {lv && (
                      <span className={`ml-1 px-1 rounded ${presenceCls(lv.presence)}`} title={`最后一拍 ${fmtAgo(lv.age_ms)} 前 · 窗口内 ${lv.beats ?? 0} 拍`}>
                        {presenceLabel(lv.presence)} {fmtAgo(lv.age_ms)}
                      </span>
                    )}
                    {" "}— child {s.children ?? "?"}/{s.agents ?? "?"} · {Math.round(s.budget_mb ?? 0)}/{s.budget_mb_limit ?? "?"}MB{Number(s.queued) > 0 ? ` · 排队 ${s.queued}` : ""}
                  </div>
                );
              })}
              {silentOnly.map((id) => {
                const lv = liveOf(id);
                return (
                  <div key={id} className="font-mono text-xs">
                    {id}
                    <span className={`ml-1 px-1 rounded ${presenceCls(lv.presence)}`} title={`最后一拍 ${fmtAgo(lv.age_ms)} 前 · 窗口内 ${lv.beats ?? 0} 拍`}>
                      {presenceLabel(lv.presence)} {fmtAgo(lv.age_ms)}
                    </span>
                    <span className="text-slate-500 ml-1">已脱离 30m 快照</span>
                  </div>
                );
              })}
              <div className="font-semibold pt-2">任务（24h）</div>
              {board.missions === undefined && <div className="text-slate-500">暂无数据（observer 未升级）</div>}
              {board.missions?.length === 0 && <div className="text-slate-500">窗口内无任务——本窗口没有任务被提交或推进；任务由「我的任务」提交，提交后这里按 24h 窗口显示。</div>}
              {(board.missions ?? []).slice(0, 8).map((m) => (
                <div key={m.id} className="text-xs flex gap-2 items-center">
                  <span className={`px-1.5 rounded font-mono ${m.status === "reported" ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300" : m.status === "failed" || m.status === "aborted" ? "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300" : "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300"}`}>{m.status}</span>
                  <span className="font-mono text-slate-400">{(m.id || "").slice(0, 12)}</span>
                  <span className="truncate">{m.owner || "—"}</span>
                  {m.spent != null && <span>{m.spent} 分钟</span>}
                </div>
              ))}
              <div className="font-semibold pt-2">工作租约</div>
              {!board.leases ? (
                <div className="text-slate-500">租约读取面不可用（observer 未升级）</div>
              ) : !board.leases.available ? (
                // 空流 ≠ 健康流：没有发送方时明说，不渲染成"没有卡住的租约"。
                <div className="text-slate-500">无租约事件（发送方尚未上线）</div>
              ) : (
                <>
                  <div className="text-xs">
                    在持 <b>{board.leases.active}</b> · 窗口内过期 <b className={board.leases.expired_in_window > 0 ? "text-rose-600 dark:text-rose-400" : ""}>{board.leases.expired_in_window}</b>
                  </div>
                  {(board.leases.units ?? []).slice(0, 5).map((u) => (
                    <div key={u.unit} className="font-mono text-xs flex gap-2 items-center">
                      <span className={`px-1.5 rounded ${u.state === "expired" ? "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300" : "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300"}`}>{u.state}</span>
                      <span className="truncate">{u.unit}</span>
                      {u.holder && <span className="text-slate-400 truncate">{u.holder}</span>}
                      <span className="text-slate-400">{fmtAgo(u.age_ms)}</span>
                    </div>
                  ))}
                </>
              )}
              <div className="font-semibold pt-2">摄取滞后</div>
              {lag.length === 0 && <div className="text-slate-500">无近期事件</div>}
              {lag.map((l) => (
                <div key={l.source} className="font-mono text-xs flex justify-between">
                  <span>{l.source}</span>
                  <span className={Number(l.event_age_ms) > 300_000 ? "text-amber-600 dark:text-amber-400" : ""}>
                    事件 {fmtAgo(l.event_age_ms)} · 到达 {fmtAgo(l.arrival_age_ms)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </>
      ) : (
        <SkeletonCards cards={2} />
      )}

      <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 text-sm space-y-3" data-testid="managed-infra-panel">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-semibold">
            被管基础设施 <span className="text-xs font-normal text-slate-400">（契约纳管 · 只读 · 产权归原主）</span>
          </div>
          {managedInfra?.summary && (
            <div className="text-xs text-slate-500">
              共 <b>{managedInfra.summary.total ?? 0}</b> 个
              {MANAGED_SUMMARY_STATUS_KEYS.map((k) => (
                <span key={k} className="ml-2">{MANAGED_STATUS_LABEL[k] ?? k} <b>{Number(managedInfra.summary[k] ?? 0)}</b></span>
              ))}
              {managedInfra.summary.capacity_reported != null && (
                <span className="ml-2">容量读数 <b>{Number(managedInfra.summary.capacity_reported)}</b></span>
              )}
              {managedInfra.summary.usage_reported != null && (
                <span className="ml-2">用量读数 <b>{Number(managedInfra.summary.usage_reported)}</b></span>
              )}
              {managedInfra.summary.sla_reported != null && (
                <span className="ml-2">SLA 读数 <b>{Number(managedInfra.summary.sla_reported)}</b></span>
              )}
              {managedInfra.summary.cost_reported != null && (
                <span className="ml-2">成本读数 <b>{Number(managedInfra.summary.cost_reported)}</b></span>
              )}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="managed-infra-form-toggle"
            onClick={() => { setManagedFormOpen((v) => !v); setManagedErr(""); }}
            className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs"
          >{managedFormOpen ? "收起登记" : "＋ 登记 / 重指向被管对象"}</button>
          <button
            type="button"
            data-testid="managed-infra-refresh"
            disabled={managedDetail?.loading}
            onClick={() => loadManagedInfra()}
            className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
          >{managedDetail?.loading ? "刷新中…" : "刷新读数"}</button>
          <span className="text-xs text-slate-400">只读契约端点（health 必选 · capacity/usage/sla/cost 可选）；同一 id 再提交即重指向；探测需显式点击</span>
        </div>
        {managedErr && <div className="text-xs text-rose-600 dark:text-rose-400" data-testid="managed-infra-error">操作失败：{managedErr}</div>}
        {managedDetail?.error && <div className="text-xs text-rose-600 dark:text-rose-400">读数加载失败：{managedDetail.error}</div>}
        {managedFormOpen && (
          <form onSubmit={submitManagedInfra} data-testid="managed-infra-form" className="rounded-lg border border-slate-100 dark:border-slate-900 p-3 space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
              <label className="text-xs space-y-1">
                <span className="block text-slate-500">对象 ID *</span>
                <input data-testid="managed-infra-id" className={wInputCls} value={managedDraft.id} placeholder="例如 runner-fleet-prod"
                  onChange={(e) => setManagedDraft((d) => ({ ...d, id: e.target.value }))} />
              </label>
              <label className="text-xs space-y-1">
                <span className="block text-slate-500">类型</span>
                <select data-testid="managed-infra-kind" className={wInputCls} value={managedDraft.kind}
                  onChange={(e) => setManagedDraft((d) => ({ ...d, kind: e.target.value }))}>
                  {MANAGED_KIND_OPTIONS.map((k) => <option key={k} value={k}>{k}</option>)}
                </select>
              </label>
              <label className="text-xs space-y-1">
                <span className="block text-slate-500">名称 *</span>
                <input data-testid="managed-infra-name" className={wInputCls} value={managedDraft.display_name} placeholder="Runner Fleet"
                  onChange={(e) => setManagedDraft((d) => ({ ...d, display_name: e.target.value }))} />
              </label>
              <label className="text-xs space-y-1">
                <span className="block text-slate-500">归属（原主）*</span>
                <input data-testid="managed-infra-owner" className={wInputCls} value={managedDraft.owner} placeholder="platform"
                  onChange={(e) => setManagedDraft((d) => ({ ...d, owner: e.target.value }))} />
              </label>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <label className="text-xs space-y-1">
                <span className="block text-slate-500">health URL *</span>
                <input data-testid="managed-infra-health" className={wInputCls} value={managedDraft.health} placeholder="http://svc:8080/health"
                  onChange={(e) => setManagedDraft((d) => ({ ...d, health: e.target.value }))} />
              </label>
              <label className="text-xs space-y-1">
                <span className="block text-slate-500">capacity URL（可空）</span>
                <input data-testid="managed-infra-capacity" className={wInputCls} value={managedDraft.capacity} placeholder="http://svc:8080/capacity"
                  onChange={(e) => setManagedDraft((d) => ({ ...d, capacity: e.target.value }))} />
              </label>
              <label className="text-xs space-y-1">
                <span className="block text-slate-500">usage URL（可空）</span>
                <input data-testid="managed-infra-usage" className={wInputCls} value={managedDraft.usage} placeholder="http://svc:8080/usage"
                  onChange={(e) => setManagedDraft((d) => ({ ...d, usage: e.target.value }))} />
              </label>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <label className="text-xs space-y-1">
                <span className="block text-slate-500">sla URL（可用性 / SLO 读数，可空）</span>
                <input data-testid="managed-infra-sla" className={wInputCls} value={managedDraft.sla} placeholder="http://svc:8080/sla"
                  onChange={(e) => setManagedDraft((d) => ({ ...d, sla: e.target.value }))} />
              </label>
              <label className="text-xs space-y-1">
                <span className="block text-slate-500">cost URL（成本读数，可空）</span>
                <input data-testid="managed-infra-cost" className={wInputCls} value={managedDraft.cost} placeholder="http://svc:8080/cost"
                  onChange={(e) => setManagedDraft((d) => ({ ...d, cost: e.target.value }))} />
              </label>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <label className="text-xs space-y-1">
                <span className="block text-slate-500">SLA 最低可用率阈值（可空，0–1）</span>
                <input data-testid="managed-infra-threshold-sla" className={wInputCls} value={managedDraft.sla_min_availability} placeholder="例如 0.99"
                  onChange={(e) => setManagedDraft((d) => ({ ...d, sla_min_availability: e.target.value }))} />
              </label>
              <label className="text-xs space-y-1">
                <span className="block text-slate-500">成本上限 USD（可空）</span>
                <input data-testid="managed-infra-threshold-cost" className={wInputCls} value={managedDraft.cost_max_usd} placeholder="例如 100"
                  onChange={(e) => setManagedDraft((d) => ({ ...d, cost_max_usd: e.target.value }))} />
              </label>
              <label className="text-xs space-y-1">
                <span className="block text-slate-500">成本周期</span>
                <select data-testid="managed-infra-threshold-period" className={wInputCls} value={managedDraft.cost_period}
                  onChange={(e) => setManagedDraft((d) => ({ ...d, cost_period: e.target.value }))}>
                  <option value="day">day</option>
                  <option value="month">month</option>
                  <option value="total">total</option>
                </select>
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button type="submit" data-testid="managed-infra-submit" disabled={Boolean(managedBusy)}
                className="px-2 py-0.5 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs disabled:opacity-50"
              >{managedBusy === "register" ? "提交中…" : "登记 / 重指向"}</button>
              <span className="text-xs text-slate-400">只发 GET · 只存最近一次读数 · 阈值仅对已声明且 state=ok 的对应读数告警（SLA 读 availability，成本读 cost_usd）</span>
            </div>
          </form>
        )}
        {board?.managed_infra === undefined && !managedInfra && (
          <div className="text-slate-500">此段不可用（observer 未升级到携带 managed_infra）——升级 observer 后自动出现。</div>
        )}
        {managedInfra && (managedInfra.objects ?? []).length === 0 && (
          <div className="text-slate-500">尚未登记被管对象——点上方「登记 / 重指向被管对象」声明契约端点后，这里按最近一次探测显示状态与容量/用量/SLA/成本读数。</div>
        )}
        {(managedInfra?.objects ?? []).map((o) => {
          const rd = o.readings ?? null;
          const readingLine = (key) => {
            const r = rd?.[key];
            if (!r) return null;
            if (r.state === "ok") {
              let text = "";
              try { text = JSON.stringify(r.data); } catch { text = String(r.data); }
              if (text.length > 180) text = `${text.slice(0, 180)}…`;
              return <span className="text-slate-600 dark:text-slate-300 break-all">:{key} <code className="font-mono">{text}</code></span>;
            }
            if (r.state === "no_data") return <span className="text-slate-400">:{key} 暂无数据{r.reason ? `（${r.reason}）` : ""}</span>;
            return <span className="text-rose-600 dark:text-rose-400">:{key} 不可达{r.reason ? `（${r.reason}）` : ""}</span>;
          };
          return (
            <div key={o.id} className="rounded-lg border border-slate-100 dark:border-slate-900 p-3 space-y-1" data-testid={`managed-infra-item-${o.id}`}>
              <div className="flex flex-wrap items-center gap-2">
                <span className={`px-1.5 rounded text-xs ${managedStatusCls(o.status)}`}>{MANAGED_STATUS_LABEL[o.status] ?? o.status}</span>
                <span className="font-medium">{o.display_name}</span>
                <span className="text-xs text-slate-400 font-mono">{o.id}</span>
                <span className="text-xs text-slate-500">{o.kind}</span>
                <span className="text-xs text-slate-400 ml-auto">{o.probed_at ? `探测于 ${fmtAgo(Date.now() - Number(o.probed_at))} 前` : "尚未探测"}</span>
                <button
                  type="button"
                  data-testid={`managed-infra-probe-${o.id}`}
                  disabled={Boolean(managedBusy)}
                  onClick={() => probeManagedInfra(o.id)}
                  className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
                >{managedBusy === `probe:${o.id}` ? "探测中…" : "重新探测"}</button>
                <button
                  type="button"
                  data-testid={`managed-infra-remove-${o.id}`}
                  disabled={Boolean(managedBusy)}
                  onClick={() => removeManagedInfra(o.id)}
                  className="px-2 py-0.5 rounded border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 text-xs disabled:opacity-50"
                >{managedBusy === `remove:${o.id}` ? "移除中…" : "移除纳管"}</button>
              </div>
              <div className="text-xs text-slate-500">
                归属：{o.owner}（不改归属 · 只读契约读数）
                {o.status_reason ? ` · 原因：${o.status_reason}` : ""}
              </div>
              {rd && (
                <div className="text-xs flex flex-wrap gap-x-3 gap-y-1" data-testid={`managed-infra-readings-${o.id}`}>
                  {readingLine("health")}
                  {readingLine("capacity")}
                  {readingLine("usage")}
                  {readingLine("sla")}
                  {readingLine("cost")}
                </div>
              )}
              {o.threshold_status && (o.threshold_status.sla?.declared || o.threshold_status.cost?.declared) && (
                <div className="text-xs flex flex-wrap gap-x-3 gap-y-1" data-testid={`managed-infra-thresholds-${o.id}`}>
                  {o.threshold_status.sla?.declared && (
                    <span className={o.threshold_status.sla.state === "breached" ? "text-rose-600 dark:text-rose-400" : "text-slate-500"}>
                      SLA 阈值 {o.threshold_status.sla.threshold}
                      {o.threshold_status.sla.value != null ? ` · 读数 ${o.threshold_status.sla.value}` : ""}
                      {" · "}{o.threshold_status.sla.state}{o.threshold_status.sla.reason ? `（${o.threshold_status.sla.reason}）` : ""}
                    </span>
                  )}
                  {o.threshold_status.cost?.declared && (
                    <span className={o.threshold_status.cost.state === "breached" ? "text-rose-600 dark:text-rose-400" : "text-slate-500"}>
                      成本阈值 ${o.threshold_status.cost.threshold}/{o.threshold_status.cost.period}
                      {o.threshold_status.cost.value != null ? ` · 读数 $${o.threshold_status.cost.value}` : ""}
                      {" · "}{o.threshold_status.cost.state}{o.threshold_status.cost.reason ? `（${o.threshold_status.cost.reason}）` : ""}
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 text-sm space-y-3" data-testid="runtime-workloads-panel">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-semibold">
            AI 运行面 · workloads <span className="text-xs font-normal text-slate-400">（一次声明即上线 · 租约/配额 · 生命周期动作）</span>
          </div>
          {runtimePlane?.summary && (
            <div className="text-xs text-slate-500">
              共 <b>{runtimePlane.summary.total ?? 0}</b> 个 · 在线 <b>{runtimePlane.summary.online ?? 0}</b>
              · 暂停 <b>{runtimePlane.summary.paused ?? 0}</b> · 退役 <b>{runtimePlane.summary.retired ?? 0}</b>
              {runtimePlane.leases && (
                <span>
                  {" "}· 租约 活跃 <b>{runtimePlane.leases.active ?? 0}</b>
                  / 已回收 <b>{runtimePlane.leases.expired ?? 0}</b>
                  / 泄漏 <b>{runtimePlane.leases.leaked_active ?? 0}</b>
                </span>
              )}
            </div>
          )}
        </div>
        <div className="rounded border border-slate-100 dark:border-slate-900 p-2 space-y-2" data-testid="runtime-leases-panel">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-medium">
              活跃租约管理 <span className="font-normal text-slate-400">（GET /api/fleet/v1/leases?status=active · 强制回收立即释放并发配额并写 workload 审计 lease_reclaimed）</span>
            </div>
            <button
              type="button"
              data-testid="runtime-leases-refresh"
              onClick={() => loadActiveLeases()}
              className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs"
            >刷新租约</button>
          </div>
          {leaseErr && <div data-testid="runtime-leases-error" className="text-xs text-rose-600 dark:text-rose-400">租约操作失败：{leaseErr}</div>}
          {leaseMsg && <div data-testid="runtime-leases-msg" className="text-xs text-emerald-700 dark:text-emerald-300">{leaseMsg}</div>}
          {leasePanel?.summary && (
            <div className="text-[11px] text-slate-400">
              活跃 <b>{leasePanel.summary.active ?? 0}</b> · 已释放 {leasePanel.summary.released ?? 0} · 已过期 {leasePanel.summary.expired ?? 0} · 强制回收 {leasePanel.summary.reclaimed ?? 0} · 泄漏 {leasePanel.summary.leaked_active ?? 0}
            </div>
          )}
          {leaseStale?.summary && (
            <div data-testid="runtime-leases-stale" className={`text-[11px] rounded px-2 py-1 ${(leaseStale.summary.stale ?? 0) > 0 ? "bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300" : "text-slate-400"}`}>
              心跳停滞（&gt; {leaseStale.threshold_secs ?? 90}s 未心跳且未到期）：<b>{leaseStale.summary.stale ?? 0}</b> / 活跃 {leaseStale.summary.active_total ?? 0}
              {(leaseStale.leases ?? []).slice(0, 3).map((l) => ` · ${l.workload_id}/${l.lease_id}（${l.holder || "—"}，${Math.round((l.heartbeat_age_ms ?? 0) / 1000)}s）`).join("")}
            </div>
          )}
          {leasePanel && (leasePanel.leases ?? []).length === 0 && <div className="text-xs text-slate-400">当前没有活跃租约。</div>}
          {(leasePanel?.leases ?? []).map((l) => (
            <div key={l.lease_id} className="flex flex-wrap items-center gap-2 text-xs" data-testid={`runtime-lease-row-${l.lease_id}`}>
              <span className="font-mono">{l.lease_id}</span>
              <span className="font-mono font-medium">{l.workload_id}</span>
              <span className="text-slate-500">{l.tenant} / {l.holder || "—"}</span>
              <span className="text-slate-400">到期 {fmtWhen(l.expires_at)}</span>
              <input
                data-testid={`lease-extend-secs-${l.lease_id}`}
                className={`${wInputCls} w-20`}
                value={leaseExtendDrafts[l.lease_id] ?? "60"}
                placeholder="秒 1–300"
                title="延长后的剩余有效期（当前+秒数，若晚于原到期时间则更新；不会缩短）"
                onChange={(e) => setLeaseExtendDrafts((prev) => ({ ...prev, [l.lease_id]: e.target.value }))}
              />
              <button
                type="button"
                data-testid={`lease-extend-${l.lease_id}`}
                disabled={Boolean(leaseBusy)}
                onClick={() => extendLease(l.lease_id)}
                className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 disabled:opacity-50"
              >{leaseBusy === `extend:${l.lease_id}` ? "延长中…" : "延长有效期"}</button>
              <input
                data-testid={`lease-reclaim-reason-${l.lease_id}`}
                className={`${wInputCls} max-w-[14rem]`}
                value={leaseReclaimDrafts[l.lease_id] ?? ""}
                placeholder="操作原因（回收/延长，可空）"
                onChange={(e) => setLeaseReclaimDrafts((prev) => ({ ...prev, [l.lease_id]: e.target.value }))}
              />
              <button
                type="button"
                data-testid={`lease-reclaim-${l.lease_id}`}
                disabled={Boolean(leaseBusy)}
                onClick={() => reclaimLease(l.lease_id)}
                className="px-2 py-0.5 rounded border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 disabled:opacity-50"
              >{leaseBusy === l.lease_id ? "回收中…" : "强制回收"}</button>
            </div>
          ))}
          <form onSubmit={bulkReclaimLeases} data-testid="runtime-leases-bulk-form" className="flex flex-wrap gap-2 items-end border-t border-slate-100 dark:border-slate-900 pt-2">
            <label className="text-xs space-y-1">
              <span className="block text-slate-500">工作负载 ID *</span>
              <input
                data-testid="runtime-leases-bulk-workload"
                className={wInputCls}
                value={leaseBulkDraft.workload_id}
                placeholder="例如 wx-demo"
                onChange={(e) => setLeaseBulkDraft((d) => ({ ...d, workload_id: e.target.value }))}
              />
            </label>
            <label className="text-xs space-y-1">
              <span className="block text-slate-500">回收原因（可空）</span>
              <input
                data-testid="runtime-leases-bulk-reason"
                className={`${wInputCls} max-w-[16rem]`}
                value={leaseBulkDraft.reason}
                placeholder="批量回收原因"
                onChange={(e) => setLeaseBulkDraft((d) => ({ ...d, reason: e.target.value }))}
              />
            </label>
            <button
              type="submit"
              data-testid="runtime-leases-bulk-reclaim"
              disabled={Boolean(leaseBusy)}
              className="px-2 py-0.5 rounded border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 disabled:opacity-50"
            >{leaseBusy === "__bulk__" ? "批量回收中…" : "批量回收该负载全部活跃租约"}</button>
            {leaseBulkMsg && <span data-testid="runtime-leases-bulk-msg" className="text-xs text-emerald-700 dark:text-emerald-300">{leaseBulkMsg}</span>}
            <span className="text-[11px] text-slate-400 w-full">POST /workloads/:id/leases/reclaim · 一次回收该负载全部活跃租约（无分页上限），每个租约写 lease_reclaimed [bulk] 审计并立即释放并发配额</span>
          </form>
        </div>
        {budgetAlerts && (budgetAlerts.summary?.total ?? 0) > 0 && (
          <div data-testid="budget-alerts-panel" className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50/50 dark:bg-amber-900/10 p-2 text-xs space-y-1">
            <div className="font-medium">
              预算告警：超限 <b>{budgetAlerts.summary.exceeded ?? 0}</b> · 接近上限 <b>{budgetAlerts.summary.warning ?? 0}</b>
              <span className="ml-2 font-normal text-slate-400">超限后后续已定价调用将被 429 拒绝；告警只列出已配置且越过阈值的预算</span>
            </div>
            <div className="flex flex-wrap gap-1">
              {(budgetAlerts.alerts ?? []).map((a) => (
                <span
                  key={`${a.scope}:${a.id}`}
                  data-testid={`budget-alert-${a.scope}-${a.id}`}
                  className={`px-1.5 py-0.5 rounded ${budgetAlertCls(a.level)}`}
                >
                  {a.scope === "tenant" ? "租户" : "workload"} {a.display_name} · {BUDGET_ALERT_LABEL[a.level] ?? a.level}
                  {a.percent_used != null ? ` ${a.percent_used}%` : ""}
                  {" "}（{a.spent_usd}/{a.limit_usd}，阈值 {a.threshold_percent}%）
                </span>
              ))}
            </div>
          </div>
        )}
        <div data-testid="tenant-overview-panel" className="rounded-lg border border-slate-100 dark:border-slate-900 p-2 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium">租户运行总览</span>
            <span className="text-xs text-slate-400">只读汇总该租户有效配额、预算、工作负载状态/健康、活跃租约与时间窗调用（默认 24h，范围 1–720h）</span>
          </div>
          <form onSubmit={loadTenantOverview} data-testid="tenant-overview-form" className="flex flex-wrap gap-2 items-end">
            <label className="text-xs space-y-1">
              <span className="block text-slate-500">租户 ID *</span>
              <input
                data-testid="tenant-overview-tenant"
                className={wInputCls}
                value={tenantOverviewDraft.tenant}
                placeholder="例如 tenant-a"
                onChange={(e) => setTenantOverviewDraft((d) => ({ ...d, tenant: e.target.value }))}
              />
            </label>
            <label className="text-xs space-y-1">
              <span className="block text-slate-500">时间窗（小时，1–720）</span>
              <input
                data-testid="tenant-overview-window"
                className={wInputCls}
                value={tenantOverviewDraft.window_hours}
                placeholder="24"
                onChange={(e) => setTenantOverviewDraft((d) => ({ ...d, window_hours: e.target.value }))}
              />
            </label>
            <button
              type="submit"
              data-testid="tenant-overview-load"
              disabled={tenantOverviewBusy}
              className="px-2 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs disabled:opacity-50"
            >{tenantOverviewBusy ? "加载中…" : "查看租户总览"}</button>
          </form>
          {tenantOverviewErr && <div data-testid="tenant-overview-error" className="text-xs text-rose-600 dark:text-rose-400">总览加载失败：{tenantOverviewErr}</div>}
          {tenantOverview && (
            <div data-testid="tenant-overview-summary" className="rounded border border-slate-100 dark:border-slate-900 p-2 text-xs space-y-1">
              <div data-testid="tenant-overview-workloads">
                租户 <b className="font-mono">{tenantOverview.tenant}</b>{tenantOverview.known ? "" : "（暂无配置/负载记录）"} · 工作负载共 <b>{tenantOverview.workloads?.total ?? 0}</b>（在线 {tenantOverview.workloads?.online ?? 0} / 暂停 {tenantOverview.workloads?.paused ?? 0} / 退役 {tenantOverview.workloads?.retired ?? 0}）· 健康 健康 {tenantOverview.health?.healthy ?? 0} / 异常 {tenantOverview.health?.unhealthy ?? 0} / 不可达 {tenantOverview.health?.unreachable ?? 0} / 未知 {tenantOverview.health?.unknown ?? 0} / 无数据 {tenantOverview.health?.no_data ?? 0}
              </div>
              <div data-testid="tenant-overview-calls">
                最近 {tenantOverview.window_hours}h 调用：总计 <b>{tenantOverview.calls?.total ?? 0}</b> · 已受理 {tenantOverview.calls?.accepted ?? 0}（成功 {tenantOverview.calls?.ok ?? 0} / 失败 {tenantOverview.calls?.failed ?? 0} / 进行中 {tenantOverview.calls?.pending ?? 0}）· 已拒绝 {tenantOverview.calls?.rejected ?? 0} · 可用率 {tenantOverview.calls?.availability == null ? "—" : `${Math.round(tenantOverview.calls.availability * 10000) / 100}%`}
              </div>
              <div data-testid="tenant-overview-leases">活跃租约 <b>{tenantOverview.leases?.active ?? 0}</b></div>
              <div data-testid="tenant-overview-quota">
                有效配额：并发 {tenantOverview.quota?.max_concurrent_leases ?? "—"} · 每分钟 {tenantOverview.quota?.max_calls_per_minute ?? "—"}（{tenantOverview.quota?.source === "configured" ? "租户覆盖" : "部署默认"}）
              </div>
              <div data-testid="tenant-overview-budget">
                租户预算：{tenantOverview.budget?.configured ? `已用 $${tenantOverview.budget.spent_usd} / $${tenantOverview.budget.limit_usd} · 剩余 $${tenantOverview.budget.remaining_usd} · ${tenantOverview.budget.calls_in_period} 次 · ${tenantOverview.budget.period === "daily" ? "每日" : "每月"} UTC` : "未配置（不设租户级花费上限）"}
              </div>
            </div>
          )}
        </div>
        <div data-testid="tenant-budget-panel" className="rounded-lg border border-slate-100 dark:border-slate-900 p-2 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium">租户级花费预算</span>
            <span className="text-xs text-slate-400">跨该租户所有已定价 workload 聚合（UTC 日/月）· 超限返回 429 TENANT_BUDGET_EXCEEDED + Retry-After · 未定价 workload 不计费也不受拦</span>
          </div>
          <form onSubmit={saveTenantBudget} data-testid="tenant-budget-form" className="flex flex-wrap gap-2 items-end">
            <label className="text-xs space-y-1">
              <span className="block text-slate-500">租户 ID *</span>
              <input
                data-testid="tenant-budget-tenant"
                className={wInputCls}
                value={tenantBudgetDrafts.tenant}
                placeholder="例如 tenant-a"
                onChange={(e) => setTenantBudgetDrafts((d) => ({ ...d, tenant: e.target.value }))}
              />
            </label>
            <label className="text-xs space-y-1">
              <span className="block text-slate-500">上限 USD *</span>
              <input
                data-testid="tenant-budget-limit"
                className={wInputCls}
                value={tenantBudgetDrafts.limit_usd}
                placeholder="例如 5"
                onChange={(e) => setTenantBudgetDrafts((d) => ({ ...d, limit_usd: e.target.value }))}
              />
            </label>
            <label className="text-xs space-y-1">
              <span className="block text-slate-500">周期（UTC）</span>
              <select
                data-testid="tenant-budget-period"
                className={wInputCls}
                value={tenantBudgetDrafts.period}
                onChange={(e) => setTenantBudgetDrafts((d) => ({ ...d, period: e.target.value }))}
              >
                <option value="monthly">每月</option>
                <option value="daily">每日</option>
              </select>
            </label>
            <label className="text-xs space-y-1">
              <span className="block text-slate-500">告警阈值 %（1–100）</span>
              <input
                data-testid="tenant-budget-alert"
                className={wInputCls}
                value={tenantBudgetDrafts.alert_percent}
                placeholder="80"
                onChange={(e) => setTenantBudgetDrafts((d) => ({ ...d, alert_percent: e.target.value }))}
              />
            </label>
            <button
              type="submit"
              data-testid="tenant-budget-save"
              disabled={Boolean(tenantBudgetBusy)}
              className="px-2 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs disabled:opacity-50"
            >{tenantBudgetBusy === "save" ? "保存中…" : "保存租户预算"}</button>
          </form>
          {tenantBudgetErr && <div data-testid="tenant-budget-error" className="text-xs text-rose-600 dark:text-rose-400">操作失败：{tenantBudgetErr}</div>}
          {tenantBudgets.length > 0 && (
            <div className="space-y-1">
              {tenantBudgets.map((tb) => (
                <div key={tb.tenant} data-testid={`tenant-budget-row-${tb.tenant}`} className="flex flex-wrap items-center gap-2 text-xs rounded border border-slate-100 dark:border-slate-900 p-1.5">
                  <span className="font-mono font-medium">{tb.tenant}</span>
                  <span className={`px-1.5 rounded ${budgetAlertCls(tb.alert?.level)}`} data-testid={`tenant-budget-alert-badge-${tb.tenant}`}>
                    {BUDGET_ALERT_LABEL[tb.alert?.level] ?? tb.alert?.level ?? "—"}
                    {tb.alert?.percent_used != null ? ` ${tb.alert.percent_used}%` : ""}
                  </span>
                  <span className="text-slate-500">
                    已用 <b>${tb.spent_usd}</b> / ${tb.limit_usd} · 剩余 ${tb.remaining_usd} · {tb.calls_in_period} 次 · {tb.period === "daily" ? "每日" : "每月"} UTC
                    {tb.alert?.threshold_percent != null ? ` · 告警线 ${tb.alert.threshold_percent}%` : ""}
                    {tb.exceeded ? " · 已触顶" : ""}
                  </span>
                  {tb.resets_at && <span className="text-slate-400">重置 {fmtWhen(tb.resets_at)}</span>}
                  <span className="ml-auto flex items-center gap-1">
                    <button
                      type="button"
                      data-testid={`tenant-budget-edit-${tb.tenant}`}
                      onClick={() => setTenantBudgetDrafts({
                        tenant: tb.tenant, limit_usd: String(tb.limit_usd), period: tb.period,
                        alert_percent: String(tb.alert_percent ?? 80),
                      })}
                      className="px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700"
                    >编辑</button>
                    <button
                      type="button"
                      data-testid={`tenant-budget-clear-${tb.tenant}`}
                      disabled={Boolean(tenantBudgetBusy)}
                      onClick={() => clearTenantBudget(tb.tenant)}
                      className="px-1.5 py-0.5 rounded border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 disabled:opacity-50"
                    >{tenantBudgetBusy === `clear:${tb.tenant}` ? "清除中…" : "清除"}</button>
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
        <div data-testid="tenant-quota-panel" className="rounded-lg border border-slate-100 dark:border-slate-900 p-2 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium">租户并发与速率配额</span>
            <span className="text-xs text-slate-400">按租户覆盖最大并发租约 / 每分钟调用上限（未配置走部署默认值）· 超限返回 429 TENANT_QUOTA_EXCEEDED / TENANT_RATE_LIMITED</span>
          </div>
          <form onSubmit={saveTenantQuota} data-testid="tenant-quota-form" className="flex flex-wrap gap-2 items-end">
            <label className="text-xs space-y-1">
              <span className="block text-slate-500">租户 ID *</span>
              <input
                data-testid="tenant-quota-tenant"
                className={wInputCls}
                value={tenantQuotaDrafts.tenant}
                placeholder="例如 tenant-a"
                onChange={(e) => setTenantQuotaDrafts((d) => ({ ...d, tenant: e.target.value }))}
              />
            </label>
            <label className="text-xs space-y-1">
              <span className="block text-slate-500">最大并发租约（可空）</span>
              <input
                data-testid="tenant-quota-concurrency"
                className={wInputCls}
                value={tenantQuotaDrafts.max_concurrent_leases}
                placeholder="例如 16"
                onChange={(e) => setTenantQuotaDrafts((d) => ({ ...d, max_concurrent_leases: e.target.value }))}
              />
            </label>
            <label className="text-xs space-y-1">
              <span className="block text-slate-500">每分钟调用上限（可空）</span>
              <input
                data-testid="tenant-quota-rate"
                className={wInputCls}
                value={tenantQuotaDrafts.max_calls_per_minute}
                placeholder="例如 600"
                onChange={(e) => setTenantQuotaDrafts((d) => ({ ...d, max_calls_per_minute: e.target.value }))}
              />
            </label>
            <button
              type="submit"
              data-testid="tenant-quota-save"
              disabled={tenantQuotaBusy}
              className="px-2 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs disabled:opacity-50"
            >{tenantQuotaBusy ? "处理中…" : "保存租户配额"}</button>
            <button
              type="button"
              data-testid="tenant-quota-reset"
              disabled={tenantQuotaBusy}
              onClick={() => resetTenantQuota()}
              className="px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
            >{tenantQuotaBusy ? "处理中…" : "恢复默认配额"}</button>
          </form>
          {tenantQuotaErr && <div data-testid="tenant-quota-error" className="text-xs text-rose-600 dark:text-rose-400">操作失败：{tenantQuotaErr}</div>}
          {tenantQuotaMsg && <div data-testid="tenant-quota-ok" className="text-xs text-emerald-600 dark:text-emerald-400">{tenantQuotaMsg}</div>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="runtime-declare-toggle"
            onClick={() => { setDeclareOpen((v) => !v); setDeclareErr(""); setDeclareMsg(""); }}
            className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs"
          >{declareOpen ? "收起声明" : "＋ 声明 / 更新 workload"}</button>
          <span className="text-xs text-slate-400">同一 id 再次提交即更新或重指向，调用方稳定入口不变</span>
          {declareMsg && <span data-testid="runtime-declare-ok" className="text-xs text-emerald-600 dark:text-emerald-400">{declareMsg}</span>}
        </div>
        {declareOpen && (
          <form data-testid="runtime-declare-form" onSubmit={submitWorkloadDeclaration} className="rounded-lg border border-slate-100 dark:border-slate-900 p-3 space-y-2">
            <div className="text-xs text-slate-500">一份声明即上线：由 observer 统一校验，缺字段或缺失凭据会逐项报错且不落库（无半上线状态）。</div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {[
                ["id", "ID *", "例如 my-agent"],
                ["display_name", "显示名 *", "例如 我的智能体"],
                ["owner", "归属团队 *", "例如 platform/my-team"],
                ["tenant", "租户", "例如 platform"],
                ["entry_url", "入口 URL *", "http://svc.ns.svc.cluster.local:8080"],
                ["health_url", "健康检查 URL 或路径", "/health"],
                ["timeout_ms", "超时 ms", "15000"],
                ["concurrency", "并发", "16"],
                ["replicas", "副本", "1"],
                ["sla_target", "SLA 目标 (0,1]", "0.99"],
                ["unit_price_usd", "单次调用价 USD（留空=未定价）", ""],
                ["credentials", "凭据名（逗号分隔，可选）", "例如 API_KEY"],
              ].map(([key, label, ph]) => (
                <label key={key} className="text-xs space-y-1">
                  <span className="block text-slate-500">{label}</span>
                  <input
                    data-testid={`runtime-declare-${key}`}
                    className={wInputCls}
                    value={declareForm[key]}
                    placeholder={ph}
                    onChange={(e) => setDeclareForm((f) => ({ ...f, [key]: e.target.value }))}
                  />
                </label>
              ))}
              <label className="text-xs space-y-1">
                <span className="block text-slate-500">类型</span>
                <select
                  data-testid="runtime-declare-kind"
                  className={wInputCls}
                  value={declareForm.kind}
                  onChange={(e) => setDeclareForm((f) => ({ ...f, kind: e.target.value }))}
                >
                  {["agent-service", "model-endpoint", "mcp-tool", "sandbox", "data-job", "other"].map((k) => (
                    <option key={k} value={k}>{k}</option>
                  ))}
                </select>
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                data-testid="runtime-declare-submit"
                disabled={declareBusy}
                className="px-2 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs disabled:opacity-50"
              >{declareBusy ? "提交中…" : "提交声明"}</button>
              {declareErr && <span data-testid="runtime-declare-error" className="text-xs text-rose-600 dark:text-rose-400">声明失败：{declareErr}</span>}
            </div>
          </form>
        )}
        {board?.workloads === undefined && (
          <div className="text-slate-500">此段不可用（observer 未升级到携带 workloads）——升级 observer 后自动出现。</div>
        )}
        {runtimePlane && (runtimePlane.workloads ?? []).length === 0 && (
          <div className="text-slate-500">尚无 workload 声明——点上方「＋ 声明 / 更新 workload」或经控制台 POST /api/wanxing/v1/console/workloads 提交声明后，按统一字段显示状态、最近调用、用量、成本与 SLA 窗口。</div>
        )}
        {workloadErr && <div className="text-xs text-rose-600 dark:text-rose-400">动作失败：{workloadErr}</div>}
        {(runtimePlane?.workloads ?? []).map((w) => {
          const busy = (a) => workloadBusy === `${w.id}:${a}`;
          const availability = w.sla_window?.availability;
          const latency = w.sla_window?.latency_ms;
          const slaNoData = availability == null || latency?.p50_ms == null;
          const listing = w.listing ?? { status: "unlisted" };
          const listingStatus = listing.status ?? "unlisted";
          const listingDraft = listingDraftFor(w);
          const retireDraft = retireDrafts[w.id] || { reason: "", migration_advice: "" };
          const listingBusy = (a) => workloadListingBusy === `${w.id}:listing-${a}`;
          const retirement = w.retirement ?? {};
          return (
            <div key={w.id} className="rounded-lg border border-slate-100 dark:border-slate-900 p-3 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`px-1.5 rounded text-xs ${WORKLOAD_STATUS_CLS(w.status)}`}>{WORKLOAD_STATUS_LABEL[w.status] ?? w.status}</span>
                <span className={`px-1.5 rounded text-xs ${managedStatusCls(w.health?.status)}`}>{MANAGED_STATUS_LABEL[w.health?.status] ?? w.health?.status}</span>
                <span className={`px-1.5 rounded text-xs ${LISTING_STATUS_CLS(listingStatus)}`} data-testid={`workload-listing-status-${w.id}`}>
                  上架：{LISTING_STATUS_LABEL[listingStatus] ?? listingStatus}
                </span>
                <span className="font-medium">{w.display_name}</span>
                <span className="text-xs text-slate-400 font-mono">{w.id}</span>
                <span className="text-xs text-slate-500">{w.kind}</span>
                <span className="text-xs text-slate-500">版本 <b>{w.active_version ?? "v1"}</b></span>
                <span className="text-xs text-slate-400">归属 {w.owner} · 租户 {w.tenant}</span>
                <span className="ml-auto flex gap-1">
                  {w.status === "online" && (
                    <button
                      type="button"
                      disabled={Boolean(workloadBusy)}
                      onClick={() => runWorkloadAction(w.id, "pause")}
                      className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-xs disabled:opacity-50"
                    >{busy("pause") ? "暂停中…" : "暂停"}</button>
                  )}
                  {w.status === "paused" && (
                    <button
                      type="button"
                      disabled={Boolean(workloadBusy)}
                      onClick={() => runWorkloadAction(w.id, "resume")}
                      className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-xs disabled:opacity-50"
                    >{busy("resume") ? "恢复中…" : "恢复"}</button>
                  )}
                  {w.status !== "retired" && (
                    <button
                      type="button"
                      disabled={Boolean(workloadBusy)}
                      onClick={() => runWorkloadAction(w.id, "retire", {
                        ...(retireDraft.reason.trim() ? { reason: retireDraft.reason.trim() } : {}),
                        ...(retireDraft.migration_advice.trim() ? { migration_advice: retireDraft.migration_advice.trim() } : {}),
                      })}
                      className="px-2 py-0.5 rounded border border-rose-200 dark:border-rose-800 text-xs text-rose-600 dark:text-rose-400 disabled:opacity-50"
                    >{busy("retire") ? "退役中…" : "退役"}</button>
                  )}
                </span>
              </div>
              <div className="text-xs text-slate-500 flex flex-wrap gap-x-4 gap-y-1">
                <span>最近调用：<b>{w.last_call_at ? `${fmtAgo(Date.now() - Number(w.last_call_at))}前` : "暂无数据"}</b></span>
                <span>用量：<b>{w.usage?.calls_total ?? 0}</b> 次（成功 {w.usage?.calls_ok ?? 0} / 失败 {w.usage?.calls_failed ?? 0}）</span>
                <span>成本：<b>{w.cost?.usd != null ? `$${w.cost.usd}` : "暂无数据"}</b></span>
                <span data-testid={`workload-sla-${w.id}`}>
                  SLA 可用率：<b>{availability != null ? `${(Number(availability) * 100).toFixed(1)}%` : "暂无数据"}</b>
                  {latency?.p50_ms != null ? (
                    <> · 延迟 P50 <b>{latency.p50_ms} ms</b> / P95 <b>{latency.p95_ms} ms</b> / max <b>{latency.max_ms} ms</b></>
                  ) : <> · 延迟：<b>暂无数据</b></>}
                  （近 {w.sla_window?.window_hours ?? 24}h · {slaNoData ? "暂无数据" : `${w.sla_window?.calls ?? 0} 次（成功 ${w.sla_window?.ok ?? 0} / 失败 ${w.sla_window?.failed ?? 0}）`}
                  {w.sla_window?.window_start ? ` · 窗口 ${fmtWhen(w.sla_window.window_start)} → ${fmtWhen(w.sla_window.window_end)}` : ""}
                  {w.sla_window?.target != null ? ` · 目标 ${Number(w.sla_window.target) * 100}%` : ""}）
                </span>
                <span>租约：<b>{w.quota?.active_leases ?? 0}</b>/{w.quota?.max_concurrent_leases ?? "-"} 并发 · 配额 {w.quota?.max_calls_per_minute ?? "-"}/min（近 1 分钟 {w.quota?.calls_last_minute ?? 0}）</span>
                <span data-testid={`workload-guard-summary-${w.id}`}>
                  准入：<b>{w.admission?.mode === "allowlist" ? `白名单 ${w.admission.allowed_tenants?.length ?? 0} 租户` : "开放"}</b>
                  {" "}· 预算：<b>{w.budget?.configured
                    ? `${w.budget.period === "daily" ? "每日" : "每月"} $${w.budget.limit_usd}（已用 $${w.budget.spent_usd ?? "—"}${w.budget.exceeded ? " · 已触顶" : ""}）`
                    : "未设置"}</b>
                </span>
                <span data-testid={`workload-limits-summary-${w.id}`}>
                  工作负载上限：并发 <b>{w.limits?.max_concurrent_leases ?? "不限"}</b> · 每分钟 <b>{w.limits?.max_calls_per_minute ?? "不限"}</b>
                </span>
                <span data-testid={`workload-maintenance-summary-${w.id}`}>
                  维护：<b>{w.maintenance?.active
                    ? `维护中（至 ${fmtWhen(w.maintenance.active.ends_at)}）`
                    : w.maintenance?.upcoming
                      ? `计划 ${fmtWhen(w.maintenance.upcoming.starts_at)}`
                      : "无"}</b>
                  {w.maintenance?.active?.reason ? ` · ${w.maintenance.active.reason}` : w.maintenance?.upcoming?.reason ? ` · ${w.maintenance.upcoming.reason}` : ""}
                </span>
              </div>
              <div className="text-xs text-slate-400 font-mono truncate" title={w.entry?.stable_path}>
                稳定入口：{w.entry?.stable_path}
                {w.health?.reason ? ` · 健康原因：${w.health.reason}` : ""}
              </div>
              {listingStatus === "rejected" && listing.rejection_reason && (
                <div className="text-xs text-rose-600 dark:text-rose-400" data-testid={`workload-listing-reason-${w.id}`}>
                  上架未通过原因：{listing.rejection_reason}
                  {listing.reviewed_by ? `（审核人 ${listing.reviewed_by}）` : ""}
                </div>
              )}
              {w.status === "retired" && retirement.migration_advice && (
                <div className="text-xs text-slate-500" data-testid={`workload-retirement-hint-${w.id}`}>
                  已下架 · 迁移建议：{retirement.migration_advice}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <button
                  type="button"
                  data-testid={`workload-listing-toggle-${w.id}`}
                  onClick={() => toggleWorkloadListing(w)}
                  className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-xs"
                >{workloadListingId === w.id ? "收起上架与退役" : "上架与退役"}</button>
                <button
                  type="button"
                  data-testid={`workload-guard-toggle-${w.id}`}
                  onClick={() => toggleWorkloadGuard(w)}
                  className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-xs"
                >{workloadGuardId === w.id ? "收起准入与预算" : "准入与预算"}</button>
                <button
                  type="button"
                  data-testid={`workload-meta-toggle-${w.id}`}
                  onClick={() => toggleWorkloadMeta(w.id)}
                  className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-xs"
                >{workloadMetaId === w.id ? "收起版本与凭据" : "版本与凭据"}</button>
                <button
                  type="button"
                  data-testid={`workload-trace-toggle-${w.id}`}
                  onClick={() => toggleWorkloadTrace(w.id)}
                  className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-xs"
                >{workloadTraceId === w.id ? "收起调用轨迹" : "查看调用轨迹"}</button>
                <button
                  type="button"
                  data-testid={`workload-billing-toggle-${w.id}`}
                  onClick={() => toggleWorkloadBilling(w.id)}
                  className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-xs"
                >{workloadBillingId === w.id ? "收起结算与争议" : "结算与争议"}</button>
                <span className="text-xs text-slate-400">immutable versions · caller keys (wxk_) · SLA 读数 · settlements · disputes</span>
              </div>
              {workloadListingId === w.id && (
                <div className="mt-2 rounded border border-slate-100 dark:border-slate-900 p-2 space-y-3" data-testid={`workload-listing-${w.id}`}>
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-medium">上架审核</span>
                    <span className={`px-1.5 rounded ${LISTING_STATUS_CLS(listingStatus)}`}>{LISTING_STATUS_LABEL[listingStatus] ?? listingStatus}</span>
                    {listing.reviewed_by && (
                      <span className="text-slate-400">审核人 {listing.reviewed_by}{listing.reviewed_at ? ` · ${fmtWhen(listing.reviewed_at)}` : ""}</span>
                    )}
                    <span className="text-slate-400">
                      定价取自 workload 声明 unit_price_usd = {w.unit_price_usd != null ? `$${w.unit_price_usd}` : "未定价"}
                    </span>
                  </div>
                  {workloadListingErr && (
                    <div className="text-xs text-rose-600 dark:text-rose-400" data-testid={`workload-listing-error-${w.id}`}>操作失败：{workloadListingErr}</div>
                  )}
                  {listing.rejection_reason && (
                    <div className="text-xs text-rose-600 dark:text-rose-400" data-testid={`workload-listing-rejected-${w.id}`}>驳回原因：{listing.rejection_reason}</div>
                  )}
                  <form onSubmit={(e) => submitWorkloadListing(e, w.id)} className="space-y-2">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <label className="text-xs space-y-1 sm:col-span-2">
                        <span className="block text-slate-500">目录描述 *（提供者可见）</span>
                        <textarea
                          data-testid={`workload-listing-description-${w.id}`}
                          className={wInputCls}
                          rows={2}
                          value={listingDraft.description ?? ""}
                          onChange={(e) => setListingDrafts((prev) => ({ ...prev, [w.id]: { ...listingDraft, description: e.target.value } }))}
                          placeholder="这个服务做什么、适合什么场景"
                        />
                      </label>
                      <label className="text-xs space-y-1">
                        <span className="block text-slate-500">分类 *</span>
                        <input
                          data-testid={`workload-listing-category-${w.id}`}
                          className={wInputCls}
                          value={listingDraft.category ?? ""}
                          onChange={(e) => setListingDrafts((prev) => ({ ...prev, [w.id]: { ...listingDraft, category: e.target.value } }))}
                          placeholder="例如 mcp-tool / model-endpoint"
                        />
                      </label>
                      <label className="text-xs space-y-1">
                        <span className="block text-slate-500">调用方式 *</span>
                        <input
                          data-testid={`workload-listing-calling-method-${w.id}`}
                          className={wInputCls}
                          value={listingDraft.calling_method ?? ""}
                          onChange={(e) => setListingDrafts((prev) => ({ ...prev, [w.id]: { ...listingDraft, calling_method: e.target.value } }))}
                          placeholder={`ANY /api/fleet/v1/workloads/${w.id}/entry`}
                        />
                      </label>
                      <label className="text-xs space-y-1">
                        <span className="block text-slate-500">试调默认路径</span>
                        <input
                          data-testid={`workload-listing-playground-path-${w.id}`}
                          className={wInputCls}
                          value={listingDraft.playground_path ?? "/"}
                          onChange={(e) => setListingDrafts((prev) => ({ ...prev, [w.id]: { ...listingDraft, playground_path: e.target.value } }))}
                          placeholder="/echo"
                        />
                      </label>
                      <label className="text-xs space-y-1">
                        <span className="block text-slate-500">试调默认方法</span>
                        <select
                          data-testid={`workload-listing-playground-method-${w.id}`}
                          className={wInputCls}
                          value={listingDraft.playground_method ?? "GET"}
                          onChange={(e) => setListingDrafts((prev) => ({ ...prev, [w.id]: { ...listingDraft, playground_method: e.target.value } }))}
                        >
                          <option value="GET">GET</option>
                          <option value="POST">POST</option>
                        </select>
                      </label>
                      <label className="text-xs flex items-center gap-2 sm:col-span-2">
                        <input
                          type="checkbox"
                          data-testid={`workload-listing-playground-enabled-${w.id}`}
                          checked={listingDraft.playground_enabled !== false}
                          onChange={(e) => setListingDrafts((prev) => ({ ...prev, [w.id]: { ...listingDraft, playground_enabled: e.target.checked } }))}
                        />
                        <span>开启目录试调（不扣额度、不计费；关闭后目录显示「试调未开通」）</span>
                      </label>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="submit"
                        data-testid={`workload-listing-submit-${w.id}`}
                        disabled={Boolean(workloadListingBusy)}
                        className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
                      >{listingBusy("submit") ? "提交中…" : listingStatus === "approved" ? "重新提交上架审核" : "提交上架审核"}</button>
                      {listingStatus === "pending" && (
                        <button
                          type="button"
                          data-testid={`workload-listing-approve-${w.id}`}
                          disabled={Boolean(workloadListingBusy)}
                          onClick={() => approveWorkloadListing(w.id)}
                          className="px-2 py-0.5 rounded border border-emerald-300 dark:border-emerald-700 text-xs text-emerald-700 dark:text-emerald-300 disabled:opacity-50"
                        >{listingBusy("approve") ? "审核中…" : "审核通过（上架）"}</button>
                      )}
                      <span className="text-xs text-slate-400">提交后为待审核；审核通过才会出现在公共目录</span>
                    </div>
                  </form>
                  {listingStatus === "pending" && (
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        data-testid={`workload-listing-reject-reason-${w.id}`}
                        className={wInputCls}
                        value={listingRejectDrafts[w.id] ?? ""}
                        onChange={(e) => setListingRejectDrafts((prev) => ({ ...prev, [w.id]: e.target.value }))}
                        placeholder="驳回原因（必填，提供者可见）"
                      />
                      <button
                        type="button"
                        data-testid={`workload-listing-reject-${w.id}`}
                        disabled={Boolean(workloadListingBusy)}
                        onClick={() => rejectWorkloadListing(w.id)}
                        className="px-2 py-0.5 rounded border border-rose-200 dark:border-rose-800 text-xs text-rose-600 dark:text-rose-400 disabled:opacity-50"
                      >{listingBusy("reject") ? "驳回中…" : "驳回"}</button>
                    </div>
                  )}
                  <div className="border-t border-slate-100 dark:border-slate-900 pt-2 space-y-2">
                    <div className="text-xs font-medium">下架与迁移提示</div>
                    {w.status === "retired" ? (
                      <div className="text-xs text-slate-500 space-y-1" data-testid={`workload-retirement-${w.id}`}>
                        <div>下架时间：{retirement.retired_at ? fmtWhen(retirement.retired_at) : "—"} · 原因：{retirement.reason ?? "—"}</div>
                        <div>迁移建议：<b>{retirement.migration_advice || retirement.notice || "该服务已下架，请联系服务提供方获取迁移建议。"}</b></div>
                        <div>
                          存量订阅者通知：<b>{(retirement.subscribers_notified ?? []).length}</b> 个
                          {(retirement.subscribers_notified ?? []).length > 0
                            ? `（${(retirement.subscribers_notified ?? []).map((s) => `${s.label} ${s.key_prefix}`).join("、")}）`
                            : "（无活跃调用方凭据）"}
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <label className="text-xs space-y-1">
                            <span className="block text-slate-500">下架原因</span>
                            <input
                              data-testid={`workload-retire-reason-${w.id}`}
                              className={wInputCls}
                              value={retireDraft.reason}
                              placeholder="例如 sunset / 迁移到新服务"
                              onChange={(e) => setRetireDrafts((prev) => ({ ...prev, [w.id]: { ...retireDraft, reason: e.target.value } }))}
                            />
                          </label>
                          <label className="text-xs space-y-1">
                            <span className="block text-slate-500">迁移建议（调用方 410 错误里原样返回）</span>
                            <input
                              data-testid={`workload-retire-migration-${w.id}`}
                              className={wInputCls}
                              value={retireDraft.migration_advice}
                              placeholder="例如 请迁移到 wx-v2；旧入口历史保留"
                              onChange={(e) => setRetireDrafts((prev) => ({ ...prev, [w.id]: { ...retireDraft, migration_advice: e.target.value } }))}
                            />
                          </label>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            data-testid={`workload-retire-submit-${w.id}`}
                            disabled={Boolean(workloadBusy)}
                            onClick={() => runWorkloadAction(w.id, "retire", {
                              ...(retireDraft.reason.trim() ? { reason: retireDraft.reason.trim() } : {}),
                              ...(retireDraft.migration_advice.trim() ? { migration_advice: retireDraft.migration_advice.trim() } : {}),
                            })}
                            className="px-2 py-0.5 rounded border border-rose-200 dark:border-rose-800 text-xs text-rose-600 dark:text-rose-400 disabled:opacity-50"
                          >{busy("retire") ? "下架中…" : "下架并发送迁移提示"}</button>
                          <span className="text-xs text-slate-400">下架后目录不再列出；调用返回 410 + 迁移建议；历史用量与结算保持可查</span>
                        </div>
                      </>
                    )}
                  </div>
                </div>
              )}
              {workloadGuardId === w.id && (() => {
                const ad = admissionDrafts[w.id] || {
                  mode: w.admission?.mode ?? "open",
                  tenants: (w.admission?.allowed_tenants ?? []).join(", "),
                };
                const bd = budgetDrafts[w.id] || {
                  limit_usd: w.budget?.configured ? String(w.budget.limit_usd) : "",
                  period: w.budget?.period ?? "monthly",
                  alert_percent: w.budget?.configured && w.budget?.alert_percent != null ? String(w.budget.alert_percent) : "80",
                };
                const budget = w.budget ?? {};
                const ld = limitDrafts[w.id] || {
                  max_concurrent_leases: w.limits?.max_concurrent_leases != null ? String(w.limits.max_concurrent_leases) : "",
                  max_calls_per_minute: w.limits?.max_calls_per_minute != null ? String(w.limits.max_calls_per_minute) : "",
                };
                const sd = slaDrafts[w.id] || {
                  sla_target: w.sla_target != null ? String(Number((Number(w.sla_target) * 100).toFixed(4))) : "",
                  reason: "",
                };
                const guardBusy = (p) => workloadGuardBusy === `${w.id}:${p}`;
                return (
                  <div className="mt-2 rounded border border-slate-100 dark:border-slate-900 p-2 space-y-3" data-testid={`workload-guard-${w.id}`}>
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-medium">准入与预算护栏</span>
                      <span className="text-slate-400">谁可以被调 · 本期还能花多少</span>
                      <span className="text-slate-400">拒绝调用返回 403 CALLER_NOT_ALLOWED / 429 WORKLOAD_BUDGET_EXCEEDED / TENANT_BUDGET_EXCEEDED / 403 KEY_SCOPE_DENIED / 429 WORKLOAD_QUOTA_EXCEEDED / WORKLOAD_RATE_LIMITED，并记入调用轨迹（不计费）</span>
                    </div>
                    {workloadGuardErr && (
                      <div className="text-xs text-rose-600 dark:text-rose-400" data-testid={`workload-guard-error-${w.id}`}>操作失败：{workloadGuardErr}</div>
                    )}
                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                      <form onSubmit={(e) => saveAdmission(e, w.id)} className="rounded border border-slate-100 dark:border-slate-900 p-2 space-y-2" data-testid={`workload-admission-form-${w.id}`}>
                        <div className="text-xs font-medium">准入白名单</div>
                        <label className="text-xs space-y-1 block">
                          <span className="block text-slate-500">模式</span>
                          <select
                            data-testid={`workload-admission-mode-${w.id}`}
                            className={wInputCls}
                            value={ad.mode}
                            onChange={(e) => setAdmissionDrafts((prev) => ({ ...prev, [w.id]: { ...ad, mode: e.target.value } }))}
                          >
                            <option value="open">开放（所有租户可调）</option>
                            <option value="allowlist">白名单（仅下列租户可调）</option>
                          </select>
                        </label>
                        {ad.mode === "allowlist" && (
                          <label className="text-xs space-y-1 block">
                            <span className="block text-slate-500">允许的租户（逗号分隔，至少 1 个）</span>
                            <input
                              data-testid={`workload-admission-tenants-${w.id}`}
                              className={wInputCls}
                              value={ad.tenants ?? ""}
                              placeholder="tenant-a, tenant-b"
                              onChange={(e) => setAdmissionDrafts((prev) => ({ ...prev, [w.id]: { ...ad, tenants: e.target.value } }))}
                            />
                          </label>
                        )}
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="submit"
                            data-testid={`workload-admission-save-${w.id}`}
                            disabled={Boolean(workloadGuardBusy)}
                            className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
                          >{guardBusy("admission") ? "保存中…" : "保存准入策略"}</button>
                          <span className="text-xs text-slate-400">
                            当前：{w.admission?.mode === "allowlist" ? `白名单 ${(w.admission.allowed_tenants ?? []).join("、") || "—"}` : "开放"}
                            {w.admission?.updated_by ? ` · ${w.admission.updated_by}` : ""}
                          </span>
                        </div>
                      </form>
                      <form onSubmit={(e) => saveBudget(e, w.id)} className="rounded border border-slate-100 dark:border-slate-900 p-2 space-y-2" data-testid={`workload-budget-form-${w.id}`}>
                        <div className="text-xs font-medium">花费预算上限（按当前单价预扣判定）</div>
                        {budget.configured && (
                          <div className="text-xs text-slate-500" data-testid={`workload-budget-readout-${w.id}`}>
                            本期已用 <b>${budget.spent_usd != null ? budget.spent_usd : "暂无数据"}</b> / ${budget.limit_usd}
                            {budget.remaining_usd != null ? ` · 剩余 $${budget.remaining_usd}` : ""}
                            {budget.remaining_calls != null ? ` · 还可调用 ${budget.remaining_calls} 次` : ""}
                            {budget.resets_at ? ` · 重置 ${fmtWhen(budget.resets_at)}（UTC ${budget.period === "daily" ? "每日" : "每月"}）` : ""}
                            {budget.exceeded ? " · 已触顶，后续调用将被拒" : ""}
                            <span className="ml-1" data-testid={`workload-budget-alert-${w.id}`}>
                              <span className={`px-1.5 rounded ${budgetAlertCls(budget.alert?.level)}`}>{BUDGET_ALERT_LABEL[budget.alert?.level] ?? budget.alert?.level ?? "—"}</span>
                              {budget.alert?.percent_used != null ? ` ${budget.alert.percent_used}%` : ""}
                              {budget.alert?.threshold_percent != null ? ` / 告警线 ${budget.alert.threshold_percent}%` : ""}
                            </span>
                          </div>
                        )}
                        {!budget.priced && (
                          <div className="text-xs text-amber-600 dark:text-amber-400">该 workload 未设置正的 unit_price_usd，无法配置花费预算。</div>
                        )}
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                          <label className="text-xs space-y-1">
                            <span className="block text-slate-500">上限 USD *</span>
                            <input
                              data-testid={`workload-budget-limit-${w.id}`}
                              className={wInputCls}
                              value={bd.limit_usd}
                              placeholder="例如 0.01"
                              onChange={(e) => setBudgetDrafts((prev) => ({ ...prev, [w.id]: { ...bd, limit_usd: e.target.value } }))}
                            />
                          </label>
                          <label className="text-xs space-y-1">
                            <span className="block text-slate-500">周期（UTC）</span>
                            <select
                              data-testid={`workload-budget-period-${w.id}`}
                              className={wInputCls}
                              value={bd.period}
                              onChange={(e) => setBudgetDrafts((prev) => ({ ...prev, [w.id]: { ...bd, period: e.target.value } }))}
                            >
                              <option value="monthly">每月</option>
                              <option value="daily">每日</option>
                            </select>
                          </label>
                          <label className="text-xs space-y-1">
                            <span className="block text-slate-500">告警阈值 %（1–100，默认 80）</span>
                            <input
                              data-testid={`workload-budget-alert-input-${w.id}`}
                              className={wInputCls}
                              value={bd.alert_percent ?? "80"}
                              placeholder="80"
                              onChange={(e) => setBudgetDrafts((prev) => ({ ...prev, [w.id]: { ...bd, alert_percent: e.target.value } }))}
                            />
                          </label>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="submit"
                            data-testid={`workload-budget-save-${w.id}`}
                            disabled={Boolean(workloadGuardBusy) || !budget.priced}
                            className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
                          >{guardBusy("budget") ? "保存中…" : "保存预算上限"}</button>
                          {budget.configured && (
                            <button
                              type="button"
                              data-testid={`workload-budget-clear-${w.id}`}
                              disabled={Boolean(workloadGuardBusy)}
                              onClick={() => clearBudget(w.id)}
                              className="px-2 py-0.5 rounded border border-rose-200 dark:border-rose-800 text-xs text-rose-600 dark:text-rose-400 disabled:opacity-50"
                            >{guardBusy("budget/clear") ? "清除中…" : "清除预算"}</button>
                          )}
                          <span className="text-xs text-slate-400">达到上限后按本次单价预判，超额调用直接拒绝，不产生租约/计量</span>
                        </div>
                      </form>
                      <form onSubmit={(e) => saveLimits(e, w.id)} className="rounded border border-slate-100 dark:border-slate-900 p-2 space-y-2 lg:col-span-2" data-testid={`workload-limits-form-${w.id}`}>
                        <div className="text-xs font-medium">工作负载容量上限（可空 = 不限；先于租户配额生效）</div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <label className="text-xs space-y-1">
                            <span className="block text-slate-500">最大并发租约（1–100000，留空=不限）</span>
                            <input
                              data-testid={`workload-limits-concurrency-${w.id}`}
                              className={wInputCls}
                              value={ld.max_concurrent_leases ?? ""}
                              placeholder="例如 5"
                              onChange={(e) => setLimitDrafts((prev) => ({ ...prev, [w.id]: { ...ld, max_concurrent_leases: e.target.value } }))}
                            />
                          </label>
                          <label className="text-xs space-y-1">
                            <span className="block text-slate-500">每分钟最大调用数（1–1000000，留空=不限）</span>
                            <input
                              data-testid={`workload-limits-rate-${w.id}`}
                              className={wInputCls}
                              value={ld.max_calls_per_minute ?? ""}
                              placeholder="例如 60"
                              onChange={(e) => setLimitDrafts((prev) => ({ ...prev, [w.id]: { ...ld, max_calls_per_minute: e.target.value } }))}
                            />
                          </label>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="submit"
                            data-testid={`workload-limits-save-${w.id}`}
                            disabled={Boolean(workloadGuardBusy)}
                            className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
                          >{guardBusy("limits") ? "保存中…" : "保存容量上限"}</button>
                          <button
                            type="button"
                            data-testid={`workload-limits-clear-${w.id}`}
                            disabled={Boolean(workloadGuardBusy)}
                            onClick={() => clearLimits(w.id)}
                            className="px-2 py-0.5 rounded border border-rose-200 dark:border-rose-800 text-xs text-rose-600 dark:text-rose-400 disabled:opacity-50"
                          >{guardBusy("limits") ? "清除中…" : "清除容量上限"}</button>
                          <span className="text-xs text-slate-400">
                            当前：并发 {w.limits?.max_concurrent_leases ?? "不限"} · 每分钟 {w.limits?.max_calls_per_minute ?? "不限"}（近 60 秒 {w.quota?.calls_last_minute ?? 0} 次租约）；超出返回 429 WORKLOAD_QUOTA_EXCEEDED / WORKLOAD_RATE_LIMITED + Retry-After: 1
                          </span>
                        </div>
                      </form>
                      <form onSubmit={(e) => saveSlaTarget(e, w.id)} className="rounded border border-slate-100 dark:border-slate-900 p-2 space-y-2 lg:col-span-2" data-testid={`workload-sla-form-${w.id}`}>
                        <div className="text-xs font-medium">SLA 目标在线调整（无需重新声明；立即影响 sla_breach 告警与灰度自动回滚/晋级）</div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <label className="text-xs space-y-1">
                            <span className="block text-slate-500">可用性目标（%，(0, 100]，留空=无目标）</span>
                            <input
                              data-testid={`workload-sla-value-${w.id}`}
                              className={wInputCls}
                              value={sd.sla_target ?? ""}
                              placeholder="例如 99.5"
                              onChange={(e) => setSlaDrafts((prev) => ({ ...prev, [w.id]: { ...sd, sla_target: e.target.value } }))}
                            />
                          </label>
                          <label className="text-xs space-y-1">
                            <span className="block text-slate-500">调整原因（可空，单行 ≤500）</span>
                            <input
                              data-testid={`workload-sla-reason-${w.id}`}
                              className={wInputCls}
                              value={sd.reason ?? ""}
                              placeholder="例如 重新承诺本季度可用性"
                              onChange={(e) => setSlaDrafts((prev) => ({ ...prev, [w.id]: { ...sd, reason: e.target.value } }))}
                            />
                          </label>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="submit"
                            data-testid={`workload-sla-save-${w.id}`}
                            disabled={Boolean(workloadGuardBusy)}
                            className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
                          >{guardBusy("sla-target") ? "保存中…" : "保存 SLA 目标"}</button>
                          <button
                            type="button"
                            data-testid={`workload-sla-clear-${w.id}`}
                            disabled={Boolean(workloadGuardBusy)}
                            onClick={() => clearSlaTarget(w.id)}
                            className="px-2 py-0.5 rounded border border-rose-200 dark:border-rose-800 text-xs text-rose-600 dark:text-rose-400 disabled:opacity-50"
                          >{guardBusy("sla-target") ? "清除中…" : "清除 SLA 目标"}</button>
                          <span className="text-xs text-slate-400">
                            当前：{w.sla_target != null ? `${(Number(w.sla_target) * 100).toFixed(2)}%` : "未设置"}；变更写入审计 sla_target_updated，非法值返回 400 INVALID_SLA_TARGET
                          </span>
                        </div>
                      </form>
                      <form onSubmit={(e) => scheduleMaintenance(e, w.id)} className="rounded border border-slate-100 dark:border-slate-900 p-2 space-y-2 lg:col-span-2" data-testid={`workload-maintenance-form-${w.id}`}>
                        <div className="text-xs font-medium">计划维护窗口（立即开始；窗口内稳定入口与显式租约返回 503 WORKLOAD_MAINTENANCE + Retry-After，不建租约、不写调用、不计费；到点自动恢复）</div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <label className="text-xs space-y-1">
                            <span className="block text-slate-500">持续时长（1–10080 分钟）</span>
                            <input
                              data-testid={`workload-maintenance-minutes-${w.id}`}
                              className={wInputCls}
                              value={(maintenanceDrafts[w.id] || { minutes: "30", reason: "" }).minutes ?? ""}
                              placeholder="30"
                              onChange={(e) => {
                                const cur = maintenanceDrafts[w.id] || { minutes: "30", reason: "" };
                                setMaintenanceDrafts((prev) => ({ ...prev, [w.id]: { ...cur, minutes: e.target.value } }));
                              }}
                            />
                          </label>
                          <label className="text-xs space-y-1">
                            <span className="block text-slate-500">原因（可空，单行 ≤200）</span>
                            <input
                              data-testid={`workload-maintenance-reason-${w.id}`}
                              className={wInputCls}
                              value={(maintenanceDrafts[w.id] || { minutes: "30", reason: "" }).reason ?? ""}
                              placeholder="例如 升级模型权重"
                              onChange={(e) => {
                                const cur = maintenanceDrafts[w.id] || { minutes: "30", reason: "" };
                                setMaintenanceDrafts((prev) => ({ ...prev, [w.id]: { ...cur, reason: e.target.value } }));
                              }}
                            />
                          </label>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="submit"
                            data-testid={`workload-maintenance-schedule-${w.id}`}
                            disabled={Boolean(workloadGuardBusy)}
                            className="px-2 py-0.5 rounded border border-amber-300 dark:border-amber-800 text-xs text-amber-700 dark:text-amber-300 disabled:opacity-50"
                          >{guardBusy("maintenance") ? "安排中…" : "立即开始维护窗口"}</button>
                          <span className="text-xs text-slate-400">
                            当前：{w.maintenance?.active ? `维护中至 ${fmtWhen(w.maintenance.active.ends_at)}` : w.maintenance?.upcoming ? `计划 ${fmtWhen(w.maintenance.upcoming.starts_at)}` : "无维护窗口"}；重叠窗口返回 409 MAINTENANCE_OVERLAP
                          </span>
                        </div>
                        {(w.maintenance?.active || w.maintenance?.upcoming) && (
                          <div className="space-y-1">
                            {[w.maintenance?.active, w.maintenance?.upcoming].filter(Boolean).map((m) => (
                              <div key={m.id} className="flex flex-wrap items-center gap-2 text-xs" data-testid={`workload-maintenance-row-${w.id}-${m.id}`}>
                                <span className={`px-1.5 rounded ${m.state === "active" ? "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300" : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"}`}>
                                  {m.state === "active" ? "维护中" : "即将维护"}
                                </span>
                                <span>{fmtWhen(m.starts_at)} → {fmtWhen(m.ends_at)}</span>
                                {m.reason && <span className="text-slate-500">{m.reason}</span>}
                                <button
                                  type="button"
                                  data-testid={`workload-maintenance-cancel-${w.id}-${m.id}`}
                                  disabled={Boolean(workloadGuardBusy)}
                                  onClick={() => cancelMaintenance(w.id, m.id)}
                                  className="px-1.5 py-0.5 rounded border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 disabled:opacity-50"
                                >{guardBusy(`maintenance/${m.id}/cancel`) ? "取消中…" : "取消窗口"}</button>
                              </div>
                            ))}
                          </div>
                        )}
                      </form>
                    </div>
                  </div>
                );
              })()}
              {workloadMetaId === w.id && (() => {
                const meta = workloadMeta[w.id] || {};
                const activeVersion = meta.data?.versions?.active_version ?? w.active_version ?? "v1";
                const versions = meta.data?.versions?.versions ?? [];
                const keys = meta.data?.keys?.keys ?? [];
                const expiringKeys = meta.data?.expiring?.keys ?? [];
                const vd = versionDrafts[w.id] || { version: "", entry_url: "" };
                const kd = keyDrafts[w.id] || { label: "", pinned_version: "", tenant: "", methods: "", path_prefixes: "" };
                const kbd = keyBulkDrafts[w.id] || { reason: "", keep_key_id: "" };
                const rolloutData = meta.data?.rollout || null;
                const activeRollout = rolloutData?.active_rollout || null;
                const rolloutHistory = Array.isArray(rolloutData?.rollouts) ? rolloutData.rollouts : [];
                const rolloutDraft = rolloutDrafts[w.id] || { candidate_version: "", weight_percent: "10", reason: "", auto_promote_after_secs: "", auto_promote_min_calls: "" };
                const rolloutCandidates = versions.filter((v) => !v.active && v.status !== "retired");
                return (
                  <div className="mt-2 rounded border border-slate-100 dark:border-slate-900 p-2 space-y-2" data-testid={`workload-meta-${w.id}`}>
                    {workloadMetaErr && <div className="text-xs text-rose-600 dark:text-rose-400">操作失败：{workloadMetaErr}</div>}
                    {issuedWorkloadKey?.workload_id === w.id && (
                      <div data-testid={`workload-key-issued-${w.id}`} className="rounded border border-amber-200 dark:border-amber-800 p-2 text-xs space-y-1">
                        <div>新签发调用方凭据{issuedWorkloadKey.rotated_from
                          ? (issuedWorkloadKey.grace_period_secs
                            ? `（由旧凭据轮换，旧凭据宽限 ${issuedWorkloadKey.grace_period_secs}s 保留至 ${issuedWorkloadKey.grace_expires_at ? fmtWhen(issuedWorkloadKey.grace_expires_at) : "到期"}）`
                            : "（由旧凭据轮换，旧凭据已吊销）")
                          : ""}（<b>仅此次显示</b>，请立即保存）：{issuedWorkloadKey.label} · {issuedWorkloadKey.pinned_version ? `锁定 ${issuedWorkloadKey.pinned_version}` : "跟随 active 版本"}{issuedWorkloadKey.expires_at ? ` · ${fmtWhen(issuedWorkloadKey.expires_at)} 过期` : ""}{issuedWorkloadKey.rate_limit_per_minute != null ? ` · ${issuedWorkloadKey.rate_limit_per_minute} 次/分` : ""}</div>
                        {issuedWorkloadKey.rotated_from && <div className="text-slate-400 font-mono" data-testid={`workload-key-rotated-from-${w.id}`}>rotated_from: {issuedWorkloadKey.rotated_from}</div>}
                        <code className="block break-all font-mono">{issuedWorkloadKey.key}</code>
                      </div>
                    )}
                    {meta.error && <div className="text-xs text-rose-600 dark:text-rose-400">加载失败：{meta.error}</div>}
                    {meta.loading && !meta.data && <div className="text-xs text-slate-500">加载中…</div>}
                    {meta.data && (
                      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                        <div className="space-y-1.5">
                          <div className="text-xs font-medium">版本（active <span className="font-mono">{activeVersion}</span> · 已发布版本不可变）</div>
                          <div className="overflow-x-auto rounded border border-slate-100 dark:border-slate-900">
                            <table className="w-full text-xs">
                              <thead>
                                <tr className="text-left text-slate-400 border-b border-slate-100 dark:border-slate-900">
                                  <th className="px-2 py-1 font-normal">版本</th>
                                  <th className="px-2 py-1 font-normal">状态</th>
                                  <th className="px-2 py-1 font-normal">入口</th>
                                  <th className="px-2 py-1 font-normal">锁定凭据</th>
                                  <th className="px-2 py-1 font-normal">操作</th>
                                </tr>
                              </thead>
                              <tbody>
                                {versions.map((v) => (
                                  <tr key={v.version} className="border-b last:border-0 border-slate-50 dark:border-slate-900">
                                    <td className="px-2 py-1 font-mono">{v.version}{v.active ? " · active" : ""}</td>
                                    <td className="px-2 py-1">{v.status === "retired" ? "已退役" : "可用"}</td>
                                    <td className="px-2 py-1 font-mono max-w-56 truncate" title={v.entry_url}>{v.entry_url}</td>
                                    <td className="px-2 py-1">{v.pinned_keys ?? 0}</td>
                                    <td className="px-2 py-1">
                                      {!v.active && v.status !== "retired" ? (
                                        <span className="flex flex-wrap items-center gap-1">
                                          <button
                                            type="button"
                                            data-testid={`workload-version-activate-${w.id}-${v.version}`}
                                            disabled={Boolean(workloadMetaBusy)}
                                            onClick={() => activateWorkloadVersion(w.id, v.version)}
                                            className="px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
                                          >{workloadMetaBusy === `${w.id}:activate:${v.version}` ? "切换中…" : "设为当前"}</button>
                                          <button
                                            type="button"
                                            data-testid={`workload-version-retire-${w.id}-${v.version}`}
                                            disabled={Boolean(workloadMetaBusy)}
                                            onClick={() => retireWorkloadVersion(w.id, v.version)}
                                            className="px-1.5 py-0.5 rounded border border-rose-200 dark:border-rose-800 text-xs text-rose-600 dark:text-rose-400 disabled:opacity-50"
                                          >{workloadMetaBusy === `${w.id}:retire:${v.version}` ? "下线中…" : "下线"}</button>
                                        </span>
                                      ) : "—"}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                          <form onSubmit={(e) => submitWorkloadVersion(e, w.id)} className="flex flex-wrap gap-1 items-end">
                            <label className="text-xs space-y-1">
                              <span className="block text-slate-500">新版本 *</span>
                              <input
                                data-testid={`workload-version-input-${w.id}`}
                                className={wInputCls}
                                value={vd.version}
                                placeholder="例如 v2"
                                onChange={(e) => setVersionDrafts((prev) => ({ ...prev, [w.id]: { ...vd, version: e.target.value } }))}
                              />
                            </label>
                            <label className="text-xs space-y-1 flex-1 min-w-48">
                              <span className="block text-slate-500">入口 URL *</span>
                              <input
                                data-testid={`workload-version-entry-${w.id}`}
                                className={wInputCls}
                                value={vd.entry_url}
                                placeholder="http://svc.ns.svc.cluster.local:8080"
                                onChange={(e) => setVersionDrafts((prev) => ({ ...prev, [w.id]: { ...vd, entry_url: e.target.value } }))}
                              />
                            </label>
                            <button
                              type="submit"
                              data-testid={`workload-version-publish-${w.id}`}
                              disabled={Boolean(workloadMetaBusy)}
                              className="px-2 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs disabled:opacity-50"
                            >{workloadMetaBusy === `${w.id}:publish` ? "发布中…" : "发布版本"}</button>
                          </form>
                          <div className="text-xs text-slate-400">发布新版本会切 active；可把非退役旧版本一键「设为当前」回滚（记 version_activated 审计）；锁定旧版本的调用方继续走旧版本；有锁定凭据时旧版本下线会被拒绝并列出锁定方。</div>
                          <div className="rounded border border-slate-100 dark:border-slate-900 p-2 space-y-1.5" data-testid={`workload-rollout-panel-${w.id}`}>
                            <div className="text-xs font-medium">灰度发布（canary · 按 tenant/holder 稳定分桶 · X-Wanxing-Version 标注）</div>
                            {activeRollout ? (
                              <div className="space-y-1 text-xs" data-testid={`workload-rollout-active-${w.id}`}>
                                <div>
                                  进行中 <span className="font-mono">{activeRollout.id}</span>：stable <span className="font-mono">{activeRollout.stable_version}</span>
                                  {" → "}candidate <span className="font-mono">{activeRollout.candidate_version}</span> · <b>{activeRollout.weight_percent}%</b>
                                </div>
                                <div className="text-slate-500">
                                  候选健康：{activeRollout.candidate_health?.status || "no_data"}
                                  {activeRollout.candidate_health?.reason ? `（${activeRollout.candidate_health.reason}）` : ""}
                                  {" · "}候选 24h SLA：{activeRollout.candidate_sla_window?.availability != null ? `${activeRollout.candidate_sla_window.availability}（${activeRollout.candidate_sla_window.ok}/${activeRollout.candidate_sla_window.calls}）` : "无已接受调用"}
                                  {activeRollout.candidate_sla_window?.target != null ? ` · 目标 ${activeRollout.candidate_sla_window.target}` : ""}
                                </div>
                                {activeRollout.auto_promote && (
                                  <div className="text-slate-500" data-testid={`workload-rollout-auto-${w.id}`}>
                                    自动晋级策略：{activeRollout.auto_promote.after_secs}s 后且候选健康为 healthy + 至少 {activeRollout.auto_promote.min_calls} 次候选调用
                                    {activeRollout.candidate_sla_window?.target != null ? " + 候选 24h SLA 不低于目标" : ""} → 自动提升（actor=system）· 到期 {fmtWhen(activeRollout.auto_promote.due_at)}
                                  </div>
                                )}
                                <form onSubmit={(e) => adjustWorkloadRolloutWeight(e, w.id)} className="flex flex-wrap gap-1 items-end" data-testid={`workload-rollout-weight-form-${w.id}`}>
                                  <label className="text-xs space-y-1 w-20">
                                    <span className="block text-slate-500">新权重 %（1–99）</span>
                                    <input
                                      data-testid={`workload-rollout-weight-adjust-${w.id}`}
                                      className={wInputCls}
                                      value={rolloutWeightDrafts[w.id]?.weight_percent ?? ""}
                                      placeholder={String(activeRollout.weight_percent ?? "")}
                                      onChange={(e) => setRolloutWeightDrafts((prev) => ({ ...prev, [w.id]: { ...(prev[w.id] || { reason: "" }), weight_percent: e.target.value } }))}
                                    />
                                  </label>
                                  <label className="text-xs space-y-1 flex-1 min-w-28">
                                    <span className="block text-slate-500">调整原因（可空）</span>
                                    <input
                                      data-testid={`workload-rollout-weight-reason-${w.id}`}
                                      className={wInputCls}
                                      value={rolloutWeightDrafts[w.id]?.reason ?? ""}
                                      onChange={(e) => setRolloutWeightDrafts((prev) => ({ ...prev, [w.id]: { ...(prev[w.id] || { weight_percent: "" }), reason: e.target.value } }))}
                                    />
                                  </label>
                                  <button
                                    type="submit"
                                    data-testid={`workload-rollout-weight-save-${w.id}`}
                                    disabled={Boolean(workloadMetaBusy)}
                                    className="px-1.5 py-0.5 rounded border border-sky-300 dark:border-sky-800 text-sky-700 dark:text-sky-300 text-xs disabled:opacity-50"
                                  >{workloadMetaBusy === `${w.id}:rollout-weight` ? "调整中…" : "调整权重"}</button>
                                  <span className="text-slate-400">即时生效，不重启计时/健康；写 <span className="font-mono">rollout_weight_changed</span> 审计（同权重不写）</span>
                                </form>
                                <div className="flex flex-wrap gap-1">
                                  <button
                                    type="button"
                                    data-testid={`workload-rollout-promote-${w.id}`}
                                    disabled={Boolean(workloadMetaBusy)}
                                    onClick={() => promoteWorkloadRollout(w.id)}
                                    className="px-1.5 py-0.5 rounded border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs disabled:opacity-50"
                                  >{workloadMetaBusy === `${w.id}:rollout-promote` ? "提升中…" : "提升为当前"}</button>
                                  <button
                                    type="button"
                                    data-testid={`workload-rollout-abort-${w.id}`}
                                    disabled={Boolean(workloadMetaBusy)}
                                    onClick={() => abortWorkloadRollout(w.id)}
                                    className="px-1.5 py-0.5 rounded border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 text-xs disabled:opacity-50"
                                  >{workloadMetaBusy === `${w.id}:rollout-abort` ? "中止中…" : "中止灰度"}</button>
                                </div>
                              </div>
                            ) : (
                              <form onSubmit={(e) => startWorkloadRollout(e, w.id, rolloutCandidates[0]?.version || "")} className="flex flex-wrap gap-1 items-end">
                                <label className="text-xs space-y-1">
                                  <span className="block text-slate-500">候选版本</span>
                                  <select
                                    data-testid={`workload-rollout-candidate-${w.id}`}
                                    className={wInputCls}
                                    value={rolloutDraft.candidate_version}
                                    onChange={(e) => setRolloutDrafts((prev) => ({ ...prev, [w.id]: { ...rolloutDraft, candidate_version: e.target.value } }))}
                                  >
                                    <option value="">{rolloutCandidates.length ? "请选择" : "无可用候选版本"}</option>
                                    {rolloutCandidates.map((v) => <option key={v.version} value={v.version}>{v.version}</option>)}
                                  </select>
                                </label>
                                <label className="text-xs space-y-1 w-20">
                                  <span className="block text-slate-500">权重 %</span>
                                  <input
                                    data-testid={`workload-rollout-weight-${w.id}`}
                                    className={wInputCls}
                                    value={rolloutDraft.weight_percent}
                                    onChange={(e) => setRolloutDrafts((prev) => ({ ...prev, [w.id]: { ...rolloutDraft, weight_percent: e.target.value } }))}
                                  />
                                </label>
                                <label className="text-xs space-y-1 w-24">
                                  <span className="block text-slate-500">自动晋级秒数</span>
                                  <input
                                    data-testid={`workload-rollout-auto-secs-${w.id}`}
                                    className={wInputCls}
                                    value={rolloutDraft.auto_promote_after_secs ?? ""}
                                    placeholder="空=关闭"
                                    onChange={(e) => setRolloutDrafts((prev) => ({ ...prev, [w.id]: { ...rolloutDraft, auto_promote_after_secs: e.target.value } }))}
                                  />
                                </label>
                                <label className="text-xs space-y-1 w-24">
                                  <span className="block text-slate-500">最少候选调用</span>
                                  <input
                                    data-testid={`workload-rollout-auto-calls-${w.id}`}
                                    className={wInputCls}
                                    value={rolloutDraft.auto_promote_min_calls ?? ""}
                                    placeholder="默认 1"
                                    onChange={(e) => setRolloutDrafts((prev) => ({ ...prev, [w.id]: { ...rolloutDraft, auto_promote_min_calls: e.target.value } }))}
                                  />
                                </label>
                                <label className="text-xs space-y-1 flex-1 min-w-32">
                                  <span className="block text-slate-500">原因（可空）</span>
                                  <input
                                    data-testid={`workload-rollout-reason-${w.id}`}
                                    className={wInputCls}
                                    value={rolloutDraft.reason}
                                    onChange={(e) => setRolloutDrafts((prev) => ({ ...prev, [w.id]: { ...rolloutDraft, reason: e.target.value } }))}
                                  />
                                </label>
                                <button
                                  type="submit"
                                  data-testid={`workload-rollout-start-${w.id}`}
                                  disabled={Boolean(workloadMetaBusy) || rolloutCandidates.length === 0}
                                  className="px-2 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs disabled:opacity-50"
                                >{workloadMetaBusy === `${w.id}:rollout-start` ? "启动中…" : "开始灰度"}</button>
                              </form>
                            )}
                            {rolloutHistory.length > 0 && (
                              <div className="text-xs text-slate-400" data-testid={`workload-rollout-history-${w.id}`}>
                                历史：{rolloutHistory.slice(0, 3).map((r) => `${r.id.slice(-6)} ${r.status}${r.auto_promoted ? "(auto)" : r.auto_aborted ? "(auto-abort)" : ""} ${r.candidate_version}@${r.weight_percent}%`).join(" · ")}
                              </div>
                            )}
                            <div className="text-xs text-slate-400">候选健康为 unhealthy/unreachable 或候选 24h SLA 低于目标时自动中止（actor=system）；填写自动晋级秒数后，到期且自动中止条件未触发、候选健康为 healthy、候选调用数达标（声明 SLA 目标时还需可用率达标）会自动提升（actor=system，auto_promoted=true）；灰度期间暂停发布/激活/退役候选版本。</div>
                          </div>
                        </div>
                        <div className="space-y-1.5">
                          <div className="text-xs font-medium">调用方凭据（wxk_... · 绑定此 workload · 可锁定版本）</div>
                          <div className="text-[11px] text-slate-400">「轮换」会签发继承作用域的新凭据并默认吊销旧凭据（新密钥仅显示一次）；在宽限秒数框填 1–86400 时旧凭据不吊销、改为在 min(原有效期, 当前+宽限) 到期（到期后 401 CALLER_KEY_EXPIRED），留空=立即吊销；已吊销凭据不可轮换（KEY_NOT_ROTATABLE），已过期凭据请重新签发。</div>
                          {meta.data?.expiring && (
                            <div data-testid={`workload-keys-expiring-${w.id}`} className={`text-[11px] rounded px-2 py-1 ${expiringKeys.length ? "bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300" : "text-slate-400"}`}>
                              168 小时内到期：<b>{expiringKeys.length}</b> 个
                              {expiringKeys.slice(0, 3).map((k) => ` · ${k.label}（${k.key_id}）剩 ${k.hours_remaining}h`).join("")}
                            </div>
                          )}
                          <div className="overflow-x-auto rounded border border-slate-100 dark:border-slate-900">
                            <table className="w-full text-xs">
                              <thead>
                                <tr className="text-left text-slate-400 border-b border-slate-100 dark:border-slate-900">
                                  <th className="px-2 py-1 font-normal">标签</th>
                                  <th className="px-2 py-1 font-normal">前缀</th>
                                  <th className="px-2 py-1 font-normal">租户</th>
                                  <th className="px-2 py-1 font-normal">锁定版本</th>
                                  <th className="px-2 py-1 font-normal">作用域权限</th>
                                  <th className="px-2 py-1 font-normal">有效期 / 限速</th>
                                  <th className="px-2 py-1 font-normal">状态</th>
                                  <th className="px-2 py-1 font-normal">操作</th>
                                </tr>
                              </thead>
                              <tbody>
                                {keys.length === 0 && (
                                  <tr><td colSpan={8} className="px-2 py-2 text-slate-500">尚无调用方凭据——平台服务凭据仍可调用入口；签发 wxk_ 凭据可绑定调用方/租户/版本/作用域权限/有效期/每分钟限速。</td></tr>
                                )}
                                {keys.map((k) => (
                                  <Fragment key={k.key_id}>
                                  <tr className="border-b last:border-0 border-slate-50 dark:border-slate-900">
                                    <td className="px-2 py-1">{k.label}</td>
                                    <td className="px-2 py-1 font-mono">
                                      {k.key_prefix}…
                                      {k.rotated_from && <div className="text-slate-400 font-sans" data-testid={`workload-key-lineage-${w.id}-${k.key_id}`}>轮换自 {k.rotated_from}</div>}
                                    </td>
                                    <td className="px-2 py-1">{k.tenant}</td>
                                    <td className="px-2 py-1 font-mono">{k.pinned_version || "跟随 active"}</td>
                                    <td className="px-2 py-1 font-mono" data-testid={`workload-key-scope-${w.id}-${k.key_id}`}>{keyScopeLabel(k.permissions)}</td>
                                    <td className="px-2 py-1 text-slate-500" data-testid={`workload-key-limits-${w.id}-${k.key_id}`}>
                                      {k.expires_at ? `${fmtWhen(k.expires_at)} ${k.expired ? "已过期" : "过期"}` : "长期"}
                                      {" · "}{k.rate_limit_per_minute != null ? `${k.rate_limit_per_minute} 次/分` : "不限速"}
                                    </td>
                                    <td className="px-2 py-1">{k.revoked_at != null ? "已吊销" : k.expired ? "已过期" : "有效"}</td>
                                    <td className="px-2 py-1">
                                      {k.active ? (
                                        <span className="flex flex-wrap items-center gap-1">
                                          <input
                                            data-testid={`workload-key-rotate-grace-${w.id}-${k.key_id}`}
                                            className="w-24 px-1 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-xs"
                                            value={keyGraceDrafts[`${w.id}:${k.key_id}`] ?? ""}
                                            placeholder="宽限秒(空=立即)"
                                            title="填写 1–86400：旧凭据保留至宽限期结束（不吊销）；留空：立即吊销旧凭据"
                                            onChange={(e) => {
                                              const kk = `${w.id}:${k.key_id}`;
                                              const val = e.target.value;
                                              setKeyGraceDrafts((prev) => ({ ...prev, [kk]: val }));
                                            }}
                                          />
                                          <button
                                            type="button"
                                            data-testid={`workload-key-rotate-${w.id}-${k.key_id}`}
                                            disabled={Boolean(workloadMetaBusy)}
                                            onClick={() => rotateWorkloadKey(w.id, k.key_id)}
                                            className="px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
                                          >{workloadMetaBusy === `${w.id}:key-rotate:${k.key_id}` ? "轮换中…" : "轮换"}</button>
                                          <button
                                            type="button"
                                            data-testid={`workload-key-edit-open-${w.id}-${k.key_id}`}
                                            disabled={Boolean(workloadMetaBusy)}
                                            onClick={() => (keyEdit?.key === `${w.id}:${k.key_id}` ? closeWorkloadKeyEdit() : openWorkloadKeyEdit(w, k))}
                                            className="px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
                                          >{keyEdit?.key === `${w.id}:${k.key_id}` ? "取消编辑" : "编辑"}</button>
                                          <button
                                            type="button"
                                            data-testid={`workload-key-revoke-${w.id}-${k.key_id}`}
                                            disabled={Boolean(workloadMetaBusy)}
                                            onClick={() => revokeWorkloadKey(w.id, k.key_id)}
                                            className="px-1.5 py-0.5 rounded border border-rose-200 dark:border-rose-800 text-xs text-rose-600 dark:text-rose-400 disabled:opacity-50"
                                          >吊销</button>
                                        </span>
                                      ) : "—"}
                                    </td>
                                  </tr>
                                  {keyEdit?.key === `${w.id}:${k.key_id}` && (
                                    <tr data-testid={`workload-key-edit-row-${w.id}-${k.key_id}`} className="border-b border-slate-50 dark:border-slate-900 bg-slate-50/50 dark:bg-slate-900/30">
                                      <td colSpan={8} className="px-2 py-2">
                                        <div className="flex flex-wrap gap-2 items-end">
                                          <label className="text-xs space-y-1">
                                            <span className="block text-slate-500">标签 *</span>
                                            <input
                                              data-testid={`workload-key-edit-label-${w.id}-${k.key_id}`}
                                              className={wInputCls}
                                              value={keyEdit.draft.label}
                                              onChange={(e) => setKeyEdit((prev) => (prev ? { ...prev, draft: { ...prev.draft, label: e.target.value } } : prev))}
                                            />
                                          </label>
                                          <label className="text-xs space-y-1">
                                            <span className="block text-slate-500">允许方法（空=不限）</span>
                                            <input
                                              data-testid={`workload-key-edit-methods-${w.id}-${k.key_id}`}
                                              className={wInputCls}
                                              value={keyEdit.draft.methods}
                                              placeholder="GET, POST"
                                              onChange={(e) => setKeyEdit((prev) => (prev ? { ...prev, draft: { ...prev.draft, methods: e.target.value } } : prev))}
                                            />
                                          </label>
                                          <label className="text-xs space-y-1">
                                            <span className="block text-slate-500">允许路径前缀（空=不限）</span>
                                            <input
                                              data-testid={`workload-key-edit-prefixes-${w.id}-${k.key_id}`}
                                              className={wInputCls}
                                              value={keyEdit.draft.prefixes}
                                              placeholder="/health, /docs"
                                              onChange={(e) => setKeyEdit((prev) => (prev ? { ...prev, draft: { ...prev.draft, prefixes: e.target.value } } : prev))}
                                            />
                                          </label>
                                          <label className="text-xs space-y-1 w-40">
                                            <span className="block text-slate-500">每分钟调用上限（空=不变；0=不限）</span>
                                            <input
                                              data-testid={`workload-key-edit-rate-${w.id}-${k.key_id}`}
                                              className={wInputCls}
                                              value={keyEdit.draft.rate_limit_per_minute}
                                              placeholder="例如 60；0=不限"
                                              onChange={(e) => setKeyEdit((prev) => (prev ? { ...prev, draft: { ...prev.draft, rate_limit_per_minute: e.target.value } } : prev))}
                                            />
                                          </label>
                                          <label className="text-xs space-y-1 w-40">
                                            <span className="block text-slate-500">有效秒数（空=不变；0=永久）</span>
                                            <input
                                              data-testid={`workload-key-edit-expires-${w.id}-${k.key_id}`}
                                              className={wInputCls}
                                              value={keyEdit.draft.expires_secs}
                                              placeholder="例如 3600；0=永久"
                                              onChange={(e) => setKeyEdit((prev) => (prev ? { ...prev, draft: { ...prev.draft, expires_secs: e.target.value } } : prev))}
                                            />
                                          </label>
                                          <button
                                            type="button"
                                            data-testid={`workload-key-edit-save-${w.id}-${k.key_id}`}
                                            disabled={Boolean(workloadMetaBusy)}
                                            onClick={() => saveWorkloadKeyEdit(w.id, k.key_id)}
                                            className="px-2 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs disabled:opacity-50"
                                          >{workloadMetaBusy === `${w.id}:key-update:${k.key_id}` ? "保存中…" : "保存策略"}</button>
                                          <button
                                            type="button"
                                            data-testid={`workload-key-edit-cancel-${w.id}-${k.key_id}`}
                                            onClick={closeWorkloadKeyEdit}
                                            className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 text-xs"
                                          >取消</button>
                                        </div>
                                        <div className="text-[11px] text-slate-400 mt-1">在线更新标签 / 作用域 / 限速 / 有效期（立即生效并写审计 key_updated）；密钥、租户与锁定版本不可改；已吊销或已过期凭据返回 KEY_NOT_ACTIVE。</div>
                                      </td>
                                    </tr>
                                  )}
                                  </Fragment>
                                ))}
                              </tbody>
                            </table>
                          </div>
                          <form onSubmit={(e) => createWorkloadKey(e, w.id)} className="flex flex-wrap gap-1 items-end">
                            <label className="text-xs space-y-1">
                              <span className="block text-slate-500">调用方标签 *</span>
                              <input
                                data-testid={`workload-key-label-${w.id}`}
                                className={wInputCls}
                                value={kd.label}
                                placeholder="例如 eval-runner"
                                onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [w.id]: { ...kd, label: e.target.value } }))}
                              />
                            </label>
                            <label className="text-xs space-y-1">
                              <span className="block text-slate-500">锁定版本（可空）</span>
                              <input
                                data-testid={`workload-key-pin-${w.id}`}
                                className={wInputCls}
                                value={kd.pinned_version}
                                placeholder="例如 v1"
                                onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [w.id]: { ...kd, pinned_version: e.target.value } }))}
                              />
                            </label>
                            <label className="text-xs space-y-1">
                              <span className="block text-slate-500">租户（可空）</span>
                              <input
                                data-testid={`workload-key-tenant-${w.id}`}
                                className={wInputCls}
                                value={kd.tenant}
                                placeholder={w.tenant}
                                onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [w.id]: { ...kd, tenant: e.target.value } }))}
                              />
                            </label>
                            <label className="text-xs space-y-1">
                              <span className="block text-slate-500">允许方法（可空，逗号分隔）</span>
                              <input
                                data-testid={`workload-key-methods-${w.id}`}
                                className={wInputCls}
                                value={kd.methods ?? ""}
                                placeholder="GET, POST（空=不限）"
                                onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [w.id]: { ...kd, methods: e.target.value } }))}
                              />
                            </label>
                            <label className="text-xs space-y-1">
                              <span className="block text-slate-500">允许路径前缀（可空，逗号分隔）</span>
                              <input
                                data-testid={`workload-key-prefixes-${w.id}`}
                                className={wInputCls}
                                value={kd.path_prefixes ?? ""}
                                placeholder="/health, /docs（空=不限）"
                                onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [w.id]: { ...kd, path_prefixes: e.target.value } }))}
                              />
                            </label>
                            <label className="text-xs space-y-1 w-28">
                              <span className="block text-slate-500">有效秒数（可空）</span>
                              <input
                                data-testid={`workload-key-expires-${w.id}`}
                                className={wInputCls}
                                value={kd.expires_in_secs ?? ""}
                                placeholder="空=长期"
                                onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [w.id]: { ...kd, expires_in_secs: e.target.value } }))}
                              />
                            </label>
                            <label className="text-xs space-y-1 w-28">
                              <span className="block text-slate-500">每分钟调用上限</span>
                              <input
                                data-testid={`workload-key-rate-${w.id}`}
                                className={wInputCls}
                                value={kd.rate_limit_per_minute ?? ""}
                                placeholder="空=不限"
                                onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [w.id]: { ...kd, rate_limit_per_minute: e.target.value } }))}
                              />
                            </label>
                            <button
                              type="submit"
                              data-testid={`workload-key-create-${w.id}`}
                              disabled={Boolean(workloadMetaBusy)}
                              className="px-2 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs disabled:opacity-50"
                            >{workloadMetaBusy === `${w.id}:key-create` ? "签发中…" : "签发凭据"}</button>
                          </form>
                          <form onSubmit={(e) => bulkRevokeWorkloadKeys(e, w.id)} data-testid={`workload-keys-bulk-form-${w.id}`} className="flex flex-wrap gap-1 items-end border-t border-slate-100 dark:border-slate-900 pt-2">
                            <label className="text-xs space-y-1">
                              <span className="block text-slate-500">保留凭据 ID（可空）</span>
                              <input
                                data-testid={`workload-keys-bulk-keep-${w.id}`}
                                className={wInputCls}
                                value={kbd.keep_key_id ?? ""}
                                placeholder="空=全部吊销"
                                onChange={(e) => setKeyBulkDrafts((prev) => ({ ...prev, [w.id]: { ...kbd, keep_key_id: e.target.value } }))}
                              />
                            </label>
                            <label className="text-xs space-y-1">
                              <span className="block text-slate-500">原因（可空）</span>
                              <input
                                data-testid={`workload-keys-bulk-reason-${w.id}`}
                                className={wInputCls}
                                value={kbd.reason ?? ""}
                                placeholder="批量吊销原因"
                                onChange={(e) => setKeyBulkDrafts((prev) => ({ ...prev, [w.id]: { ...kbd, reason: e.target.value } }))}
                              />
                            </label>
                            <button
                              type="submit"
                              data-testid={`workload-keys-bulk-revoke-${w.id}`}
                              disabled={Boolean(workloadMetaBusy)}
                              className="px-2 py-1 rounded-lg border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 text-xs disabled:opacity-50"
                            >{workloadMetaBusy === `${w.id}:keys-bulk-revoke` ? "批量吊销中…" : "批量吊销活跃凭据"}</button>
                            {keyBulkMsg[w.id] && <span data-testid={`workload-keys-bulk-msg-${w.id}`} className="text-xs text-emerald-700 dark:text-emerald-300">{keyBulkMsg[w.id]}</span>}
                            <span className="text-[11px] text-slate-400 w-full">POST /workloads/:id/keys/revoke-all · 吊销此负载全部活跃凭据（保留 keep_key_id 指定的一个），逐个写 key_revoked [bulk] 审计</span>
                          </form>
                          <div className="text-xs text-slate-400">原始密钥只在签发时显示一次；入口用 Authorization: Bearer wxk_... 调用，租户/标签/版本锁定/作用域权限以凭据为准；越权入口调用返回 403 KEY_SCOPE_DENIED，过期凭据返回 401 CALLER_KEY_EXPIRED（不再阻塞旧版本退役），超过每分钟上限返回 429 KEY_RATE_LIMITED（带 Retry-After，只统计已接受调用）；均记入拒绝轨迹（不建租约、不计费）。</div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}
              {workloadBillingId === w.id && (() => {
                const bl = workloadBilling[w.id] || {};
                const settlements = bl.data?.settlements ?? [];
                const detail = bl.detail;
                return (
                  <div className="mt-2 rounded border border-slate-100 dark:border-slate-900 p-2 space-y-2" data-testid={`workload-billing-${w.id}`}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-medium">结算记录与调用争议</span>
                      <span className="text-xs text-slate-400">快照原始调用 · 行项目不可变 · 争议冻结不删除记录</span>
                      <button
                        type="button"
                        data-testid={`workload-settlement-create-${w.id}`}
                        disabled={Boolean(workloadBillingBusy)}
                        onClick={() => createWorkloadSettlement(w.id)}
                        className="px-2 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs disabled:opacity-50"
                      >{workloadBillingBusy === `${w.id}:create` ? "生成中…" : "生成近 24h 结算"}</button>
                      <button
                        type="button"
                        onClick={() => loadWorkloadBilling(w.id)}
                        disabled={Boolean(bl.loading)}
                        className="ml-auto underline text-xs disabled:opacity-50"
                      >{bl.loading ? "刷新中…" : "刷新"}</button>
                    </div>
                    {workloadBillingErr && <div className="text-xs text-rose-600 dark:text-rose-400">操作失败：{workloadBillingErr}</div>}
                    {bl.error && <div className="text-xs text-rose-600 dark:text-rose-400">加载失败：{bl.error}</div>}
                    {bl.loading && !bl.data && <div className="text-xs text-slate-500">加载中…</div>}
                    {bl.data && settlements.length === 0 && (
                      <div className="text-xs text-slate-500">尚无结算记录——生成近 24h 结算后，可点进明细查看构成它的原始调用（需 workload 已定价且周期内有成功/失败调用）。</div>
                    )}
                    {settlements.length > 0 && (
                      <div className="overflow-x-auto rounded border border-slate-100 dark:border-slate-900">
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="text-left text-slate-400 border-b border-slate-100 dark:border-slate-900">
                              <th className="px-2 py-1 font-normal">结算单</th>
                              <th className="px-2 py-1 font-normal">周期</th>
                              <th className="px-2 py-1 font-normal">调用数</th>
                              <th className="px-2 py-1 font-normal">金额</th>
                              <th className="px-2 py-1 font-normal">争议</th>
                              <th className="px-2 py-1 font-normal">应付</th>
                              <th className="px-2 py-1 font-normal">状态</th>
                              <th className="px-2 py-1 font-normal">操作</th>
                            </tr>
                          </thead>
                          <tbody>
                            {settlements.map((s) => (
                              <tr key={s.id} className="border-b last:border-0 border-slate-50 dark:border-slate-900">
                                <td className="px-2 py-1 font-mono">{s.id}</td>
                                <td className="px-2 py-1 whitespace-nowrap">{fmtWhen(s.period_start)} → {fmtWhen(s.period_end)}</td>
                                <td className="px-2 py-1">{s.calls_count}</td>
                                <td className="px-2 py-1">${s.amount_usd}</td>
                                <td className="px-2 py-1">{s.disputed_count > 0 ? `${s.disputed_count} 笔 / $${s.disputed_usd}` : "无"}</td>
                                <td className="px-2 py-1">${s.payable_usd}</td>
                                <td className="px-2 py-1">
                                  <span className={s.frozen ? "text-amber-700 dark:text-amber-300" : "text-emerald-700 dark:text-emerald-300"}>{s.frozen ? "已冻结" : "已结算"}</span>
                                </td>
                                <td className="px-2 py-1">
                                  <button
                                    type="button"
                                    data-testid={`workload-settlement-view-${w.id}-${s.id}`}
                                    disabled={bl.detailLoading}
                                    onClick={() => loadSettlementDetail(w.id, s.id)}
                                    className="px-1.5 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-xs disabled:opacity-50"
                                  >{detail?.settlement?.id === s.id ? "查看中" : "查看明细"}</button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                    {bl.detailError && <div className="text-xs text-rose-600 dark:text-rose-400">明细加载失败：{bl.detailError}</div>}
                    {bl.detailLoading && <div className="text-xs text-slate-500">明细加载中…</div>}
                    {detail && (
                      <div className="rounded border border-slate-100 dark:border-slate-900 p-2 space-y-1.5" data-testid={`workload-settlement-detail-${w.id}`}>
                        <div className="text-xs flex flex-wrap gap-x-3 gap-y-1 items-center">
                          <span className="font-mono">{detail.settlement.id}</span>
                          <span>金额 <b>${detail.settlement.amount_usd}</b></span>
                          <span>争议 <b>{detail.settlement.disputed_count} 笔 / ${detail.settlement.disputed_usd}</b></span>
                          <span>应付 <b>${detail.settlement.payable_usd}</b></span>
                          <span className={detail.settlement.frozen ? "text-amber-700 dark:text-amber-300" : "text-emerald-700 dark:text-emerald-300"}>
                            {detail.settlement.frozen ? "已冻结（争议项保留，不删除记录）" : "已结算"}
                          </span>
                        </div>
                        <div className="text-xs text-slate-500">结算周期：{fmtWhen(detail.settlement.period_start)} → {fmtWhen(detail.settlement.period_end)} · 生成于 {fmtWhen(detail.settlement.created_at)}{detail.settlement.note ? ` · 备注：${detail.settlement.note}` : ""}</div>
                        <div className="overflow-x-auto rounded border border-slate-100 dark:border-slate-900">
                          <table className="w-full text-xs">
                            <thead>
                              <tr className="text-left text-slate-400 border-b border-slate-100 dark:border-slate-900">
                                <th className="px-2 py-1 font-normal">调用（原始调用 id）</th>
                                <th className="px-2 py-1 font-normal">时间</th>
                                <th className="px-2 py-1 font-normal">调用</th>
                                <th className="px-2 py-1 font-normal">结果</th>
                                <th className="px-2 py-1 font-normal">计量值</th>
                                <th className="px-2 py-1 font-normal">争议</th>
                                <th className="px-2 py-1 font-normal">操作</th>
                              </tr>
                            </thead>
                            <tbody>
                              {(detail.invocations ?? []).map((inv) => {
                                const disputed = inv.dispute?.status === "disputed";
                                const billable = inv.outcome === "ok" || inv.outcome === "failed";
                                return (
                                  <tr key={inv.id} className="border-b last:border-0 border-slate-50 dark:border-slate-900">
                                    <td className="px-2 py-1 font-mono">{inv.id}</td>
                                    <td className="px-2 py-1 whitespace-nowrap">{fmtWhen(inv.started_at)}</td>
                                    <td className="px-2 py-1 font-mono">{inv.method} {inv.path}</td>
                                    <td className="px-2 py-1 whitespace-nowrap">{INVOCATION_OUTCOME_LABEL[inv.outcome] ?? inv.outcome}</td>
                                    <td className="px-2 py-1">${inv.cost_usd}</td>
                                    <td className="px-2 py-1 whitespace-nowrap">
                                      {disputed ? <span className="text-amber-700 dark:text-amber-300">争议中{inv.dispute.reason ? ` · ${inv.dispute.reason}` : ""}</span> : "无"}
                                    </td>
                                    <td className="px-2 py-1">
                                      {billable && !disputed ? (
                                        <button
                                          type="button"
                                          data-testid={`workload-dispute-${w.id}-${inv.id}`}
                                          disabled={Boolean(workloadBillingBusy)}
                                          onClick={() => disputeWorkloadInvocation(w.id, inv.id)}
                                          className="px-1.5 py-0.5 rounded border border-amber-200 dark:border-amber-800 text-xs text-amber-700 dark:text-amber-300 disabled:opacity-50"
                                        >{workloadBillingBusy === `${w.id}:dispute:${inv.id}` ? "标记中…" : "标记争议"}</button>
                                      ) : "—"}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            data-testid={`workload-settlement-export-${w.id}-${detail.settlement.id}`}
                            disabled={settlementExportBusy === `${w.id}:${detail.settlement.id}`}
                            onClick={() => exportSettlementCsv(w.id, detail.settlement.id)}
                            className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
                          >{settlementExportBusy === `${w.id}:${detail.settlement.id}` ? "导出中…" : "导出明细 CSV"}</button>
                          <span className="text-[11px] text-slate-400">UTF-8 BOM · 19 列 · 快照成本 + 实时争议状态</span>
                        </div>
                        {settlementExportErr && (
                          <div data-testid={`workload-settlement-export-error-${w.id}`} className="text-xs text-rose-600 dark:text-rose-400">导出失败：{settlementExportErr}</div>
                        )}
                        <div className="text-xs text-slate-500" data-testid={`workload-settlement-reconcile-${w.id}`}>
                          明细对账：明细 {detail.reconciliation.item_count} 条合计 <b>${detail.reconciliation.items_total_usd}</b> {detail.reconciliation.matches_amount ? "=" : "≠"} 结算金额 <b>${detail.reconciliation.amount_usd}</b> {detail.reconciliation.matches_amount ? "✓" : "（不一致）"}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}
              {workloadTraceId === w.id && (() => {
                const tr = workloadTrace[w.id] || {};
                const data = tr.data;
                const st = workloadTraceStats[w.id] || {};
                const stData = st.data;
                const rows = data?.invocations ?? [];
                return (
                  <div className="mt-2 overflow-x-auto rounded border border-slate-100 dark:border-slate-900" data-testid={`workload-trace-${w.id}`}>
                    <div className="px-2 py-1 text-xs text-slate-500 flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span>最近调用轨迹（最多 {data?.summary?.limit ?? 50} 条）</span>
                      {data?.pricing && (
                        <span>单次成本：{data.pricing.priced ? `$${data.pricing.unit_price_usd}` : "未定价（暂无数据）"}</span>
                      )}
                      {data?.summary && (
                        <span>共 {data.summary.total ?? rows.length} 条 · 成功 {data.summary.ok} · 失败 {data.summary.failed} · 进行中 {data.summary.pending} · 已拒绝 {data.summary.rejected ?? 0}</span>
                      )}
                      {data?.reconciliation && (
                        <span data-testid={`workload-trace-reconcile-${w.id}`}>
                          {data.reconciliation.scope === "all"
                            ? `对账：轨迹已受理 ${data.reconciliation.trace_accepted_calls} 次 ${data.reconciliation.matches_usage ? "=" : "≠"} 用量 ${data.reconciliation.usage_calls_total} 次 ${data.reconciliation.matches_usage ? "✓" : "（不一致）"}`
                            : `筛选子集（已受理 ${data.reconciliation.trace_accepted_calls} 次 / 已拒绝 ${data.reconciliation.trace_rejected_calls} 次；对账按全部 ${data.reconciliation.usage_calls_total} 次）`}
                        </span>
                      )}
                      <span className="inline-flex items-center gap-1" data-testid={`workload-trace-window-${w.id}`}>
                        {[["1h", "近1小时"], ["24h", "近24小时"], ["all", "全部"]].map(([k, label]) => (
                          <button
                            key={k}
                            type="button"
                            onClick={() => changeWorkloadTraceWindow(w.id, k)}
                            disabled={Boolean(tr.loading)}
                            className={`px-1.5 py-0.5 rounded border text-xs ${workloadTraceWindow === k ? "border-slate-500 text-slate-900 dark:text-slate-100" : "border-slate-200 dark:border-slate-700 text-slate-500"}`}
                          >{label}</button>
                        ))}
                      </span>
                      <button
                        type="button"
                        onClick={() => loadWorkloadTrace(w.id)}
                        disabled={Boolean(tr.loading)}
                        className="ml-auto underline disabled:opacity-50"
                      >{tr.loading ? "刷新中…" : "刷新"}</button>
                      <button
                        type="button"
                        data-testid={`workload-trace-export-${w.id}`}
                        onClick={() => exportWorkloadTraceCsv(w.id)}
                        disabled={traceExportBusy === w.id}
                        className="underline disabled:opacity-50"
                      >{traceExportBusy === w.id ? "导出中…" : "导出轨迹 CSV"}</button>
                    </div>
                    {traceExportErr && <div data-testid={`workload-trace-export-error-${w.id}`} className="px-2 py-1 text-xs text-rose-600 dark:text-rose-400">导出失败：{traceExportErr}</div>}
                    {st.error && <div data-testid={`workload-trace-stats-error-${w.id}`} className="px-2 py-1 text-xs text-rose-600 dark:text-rose-400">调用方聚合失败：{st.error}</div>}
                    {stData && (
                      <div data-testid={`workload-trace-stats-${w.id}`} className="px-2 py-1 text-xs text-slate-500 flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-slate-100 dark:border-slate-900">
                        <span>调用方聚合（近 {stData.window_hours}h）· 调用方 <b>{stData.by_caller_total ?? 0}</b> · 错误码 <b>{stData.by_error_total ?? 0}</b></span>
                        {(stData.by_caller ?? []).slice(0, 4).map((c) => (
                          <span key={`c-${c.caller ?? ""}-${c.caller_kind ?? ""}-${c.key_id ?? ""}`}>
                            {c.caller ?? "—"}（{c.caller_kind || "—"}）{c.total} 次{c.top_error_code ? ` · 主错 ${c.top_error_code}×${c.top_error_count}` : ""}
                          </span>
                        ))}
                        {(stData.by_error ?? []).slice(0, 4).map((e) => (
                          <span key={`e-${e.error_code}`} className="font-mono">{e.error_code}×{e.count}</span>
                        ))}
                      </div>
                    )}
                    {tr.error && <div className="px-2 py-1 text-xs text-rose-600 dark:text-rose-400">加载失败：{tr.error}</div>}
                    {tr.loading && !data && <div className="px-2 py-2 text-xs text-slate-500">加载中…</div>}
                    {data && rows.length === 0 && (
                      <div className="px-2 py-2 text-xs text-slate-500">暂无调用记录——调用稳定入口后这里会出现轨迹。</div>
                    )}
                    {rows.length > 0 && (
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="text-left text-slate-400 border-b border-slate-100 dark:border-slate-900">
                            <th className="px-2 py-1 font-normal">时间</th>
                            <th className="px-2 py-1 font-normal">调用</th>
                            <th className="px-2 py-1 font-normal">调用方</th>
                            <th className="px-2 py-1 font-normal">版本</th>
                            <th className="px-2 py-1 font-normal">结果</th>
                            <th className="px-2 py-1 font-normal">耗时</th>
                            <th className="px-2 py-1 font-normal">成本</th>
                            <th className="px-2 py-1 font-normal">争议</th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map((inv) => {
                            const disputed = inv.dispute?.status === "disputed";
                            const billable = inv.outcome === "ok" || inv.outcome === "failed";
                            return (
                            <tr key={inv.id} className="border-b last:border-0 border-slate-50 dark:border-slate-900">
                              <td className="px-2 py-1 whitespace-nowrap">{fmtWhen(inv.started_at)}</td>
                              <td className="px-2 py-1 font-mono max-w-56 truncate" title={`${inv.method} ${inv.path}`}>{inv.method} {inv.path}</td>
                              <td className="px-2 py-1">
                                {inv.tenant}{` · ${inv.caller ?? inv.holder ?? "—"}`}
                                {inv.caller_kind === "workload-key" ? "（凭据）" : inv.caller_kind === "platform" ? "（平台）" : ""}
                              </td>
                              <td className="px-2 py-1 font-mono whitespace-nowrap">{inv.version || "—"}</td>
                              <td className="px-2 py-1 whitespace-nowrap">
                                <span className={INVOCATION_OUTCOME_CLS(inv.outcome)}>{INVOCATION_OUTCOME_LABEL[inv.outcome] ?? inv.outcome}</span>
                                {inv.http_status != null ? ` HTTP ${inv.http_status}` : ""}
                                {inv.error_code ? ` · ${inv.error_code}` : ""}
                              </td>
                              <td className="px-2 py-1 whitespace-nowrap">{inv.duration_ms != null ? `${inv.duration_ms} ms` : "—"}</td>
                              <td className="px-2 py-1 whitespace-nowrap">{inv.outcome === "rejected" ? "不计量" : (inv.cost?.usd != null ? `$${inv.cost.usd}` : "暂无数据")}</td>
                              <td className="px-2 py-1 whitespace-nowrap">
                                {disputed ? (
                                  <span className="text-amber-700 dark:text-amber-300" title={inv.dispute.reason || ""}>争议中</span>
                                ) : billable ? (
                                  <button
                                    type="button"
                                    data-testid={`workload-trace-dispute-${w.id}-${inv.id}`}
                                    disabled={Boolean(workloadBillingBusy)}
                                    onClick={() => disputeWorkloadInvocation(w.id, inv.id)}
                                    className="px-1.5 py-0.5 rounded border border-amber-200 dark:border-amber-800 text-xs text-amber-700 dark:text-amber-300 disabled:opacity-50"
                                  >{workloadBillingBusy === `${w.id}:dispute:${inv.id}` ? "标记中…" : "标记争议"}</button>
                                ) : "—"}
                              </td>
                            </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )}
                  </div>
                );
              })()}
            </div>
          );
        })}
      </div>

      <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 text-sm space-y-3" data-testid="alert-webhooks-panel">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-semibold">
            告警通知 Webhook <span className="text-xs font-normal text-slate-400">（预算阈值 / 被管基础设施退化 / 运行健康退化与 SLA 违约 · HMAC-SHA256 签名 · 冷却去重 · 每次投递留痕）</span>
          </div>
          <button
            type="button"
            data-testid="alert-webhooks-dispatch"
            disabled={Boolean(alertBusy)}
            onClick={() => dispatchAlerts()}
            className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
          >{alertBusy === "dispatch" ? "扫描中…" : "立即扫描告警"}</button>
        </div>
        <form onSubmit={createAlertWebhook} data-testid="alert-webhook-form" className="flex flex-wrap gap-2 items-end">
          <label className="text-xs space-y-1">
            <span className="block text-slate-500">名称 *</span>
            <input
              data-testid="alert-webhook-label"
              className={wInputCls}
              value={alertDraft.label}
              placeholder="例如 运营值班群"
              onChange={(e) => setAlertDraft((d) => ({ ...d, label: e.target.value }))}
            />
          </label>
          <label className="text-xs space-y-1">
            <span className="block text-slate-500">URL *</span>
            <input
              data-testid="alert-webhook-url"
              className={wInputCls}
              value={alertDraft.url}
              placeholder="https://hooks.example.com/wanxing"
              onChange={(e) => setAlertDraft((d) => ({ ...d, url: e.target.value }))}
            />
          </label>
          <label className="text-xs space-y-1">
            <span className="block text-slate-500">冷却秒数（0–86400）</span>
            <input
              data-testid="alert-webhook-cooldown"
              className={wInputCls}
              value={alertDraft.cooldown_secs}
              placeholder="300"
              onChange={(e) => setAlertDraft((d) => ({ ...d, cooldown_secs: e.target.value }))}
            />
          </label>
          <label className="text-xs space-y-1">
            <span className="block text-slate-500">重试次数（1–10）</span>
            <input
              data-testid="alert-webhook-max-attempts"
              className={wInputCls}
              value={alertDraft.max_attempts}
              placeholder="4"
              onChange={(e) => setAlertDraft((d) => ({ ...d, max_attempts: e.target.value }))}
            />
          </label>
          <label className="text-xs space-y-1">
            <span className="block text-slate-500">重试基础间隔秒（1–3600）</span>
            <input
              data-testid="alert-webhook-retry-base"
              className={wInputCls}
              value={alertDraft.retry_base_secs}
              placeholder="60"
              onChange={(e) => setAlertDraft((d) => ({ ...d, retry_base_secs: e.target.value }))}
            />
          </label>
          <label className="text-xs space-y-1">
            <span className="block text-slate-500">工作负载过滤（可空=全部，逗号分隔）</span>
            <input
              data-testid="alert-webhook-workloads"
              className={wInputCls}
              value={alertDraft.workload_ids}
              placeholder="例如 facet-runtime, fd-mcp-gateway"
              onChange={(e) => setAlertDraft((d) => ({ ...d, workload_ids: e.target.value }))}
            />
          </label>
          <label className="flex items-center gap-1 text-xs pb-1">
            <input
              type="checkbox"
              data-testid="alert-webhook-event-budget"
              checked={Boolean(alertDraft.events?.budget)}
              onChange={(e) => setAlertDraft((d) => ({ ...d, events: { ...d.events, budget: e.target.checked } }))}
            />
            <span>预算告警</span>
          </label>
          <label className="flex items-center gap-1 text-xs pb-1">
            <input
              type="checkbox"
              data-testid="alert-webhook-event-managed-infra"
              checked={Boolean(alertDraft.events?.managed_infra)}
              onChange={(e) => setAlertDraft((d) => ({ ...d, events: { ...d.events, managed_infra: e.target.checked } }))}
            />
            <span>被管对象退化</span>
          </label>
          <label className="flex items-center gap-1 text-xs pb-1">
            <input
              type="checkbox"
              data-testid="alert-webhook-event-workload-health"
              checked={Boolean(alertDraft.events?.workload_health)}
              onChange={(e) => setAlertDraft((d) => ({ ...d, events: { ...d.events, workload_health: e.target.checked } }))}
            />
            <span>工作负载健康</span>
          </label>
          <label className="flex items-center gap-1 text-xs pb-1">
            <input
              type="checkbox"
              data-testid="alert-webhook-event-sla-breach"
              checked={Boolean(alertDraft.events?.sla_breach)}
              onChange={(e) => setAlertDraft((d) => ({ ...d, events: { ...d.events, sla_breach: e.target.checked } }))}
            />
            <span>SLA 违约</span>
          </label>
          <label className="flex items-center gap-1 text-xs pb-1">
            <input
              type="checkbox"
              data-testid="alert-webhook-event-managed-sla-breach"
              checked={Boolean(alertDraft.events?.managed_sla_breach)}
              onChange={(e) => setAlertDraft((d) => ({ ...d, events: { ...d.events, managed_sla_breach: e.target.checked } }))}
            />
            <span>被管 SLA 阈值</span>
          </label>
          <label className="flex items-center gap-1 text-xs pb-1">
            <input
              type="checkbox"
              data-testid="alert-webhook-event-managed-cost-threshold"
              checked={Boolean(alertDraft.events?.managed_cost_threshold)}
              onChange={(e) => setAlertDraft((d) => ({ ...d, events: { ...d.events, managed_cost_threshold: e.target.checked } }))}
            />
            <span>被管成本阈值</span>
          </label>
          <label className="flex items-center gap-1 text-xs pb-1">
            <input
              type="checkbox"
              data-testid="alert-webhook-event-caller-error-rate"
              checked={Boolean(alertDraft.events?.caller_error_rate)}
              onChange={(e) => setAlertDraft((d) => ({ ...d, events: { ...d.events, caller_error_rate: e.target.checked } }))}
            />
            <span>调用方错误率</span>
          </label>
          <label className="flex items-center gap-1 text-xs pb-1">
            <input
              type="checkbox"
              data-testid="alert-webhook-event-lease-stale"
              checked={Boolean(alertDraft.events?.lease_stale)}
              onChange={(e) => setAlertDraft((d) => ({ ...d, events: { ...d.events, lease_stale: e.target.checked } }))}
            />
            <span>租约心跳停滞</span>
          </label>
          <label className="flex items-center gap-1 text-xs pb-1">
            <input
              type="checkbox"
              data-testid="alert-webhook-event-caller-key-expiring"
              checked={Boolean(alertDraft.events?.caller_key_expiring)}
              onChange={(e) => setAlertDraft((d) => ({ ...d, events: { ...d.events, caller_key_expiring: e.target.checked } }))}
            />
            <span>凭据即将到期</span>
          </label>
          <button
            type="submit"
            data-testid="alert-webhook-submit"
            disabled={Boolean(alertBusy)}
            className="px-2 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs disabled:opacity-50"
          >{alertBusy === "create" ? "创建中…" : "创建 Webhook"}</button>
        </form>
        <div className="text-xs text-slate-400" data-testid="alert-maintenance-silence-hint">
          维护窗口内的工作负载会自动静默其「健康退化 / SLA 违约」告警（不消耗冷却、不落投递，dispatch 记 maintenance_silenced）；其他工作负载、测试发送、重试与重放不受影响。
        </div>
        {alertErr && <div data-testid="alert-webhook-error" className="text-xs text-rose-600 dark:text-rose-400">操作失败：{alertErr}</div>}
        {alertMsg && <div data-testid="alert-webhook-msg" className="text-xs text-slate-600 dark:text-slate-300">{alertMsg}</div>}
        {issuedWebhookSecret && (
          <div data-testid="alert-webhook-secret" className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50/50 dark:bg-amber-900/10 p-2 text-xs space-y-1">
            <div>Webhook <b>{issuedWebhookSecret.label}</b> 的签名密钥{issuedWebhookSecret.rotated ? "（已轮换，旧密钥立即失效）" : ""}（只显示这一次，请立即保存）：</div>
            <code className="font-mono break-all">{issuedWebhookSecret.secret}</code>
            <div className="text-slate-400">校验：对原始请求体算 HMAC-SHA256，比对请求头 <span className="font-mono">x-wanxing-signature: sha256=&lt;hex&gt;</span>；请求还带 <span className="font-mono">x-wanxing-event / x-wanxing-timestamp / x-wanxing-delivery</span></div>
          </div>
        )}
        {alertWebhooks.length === 0 && (
          <div className="text-xs text-slate-400">尚未登记告警 Webhook——创建后 observer 会每 60 秒扫描已配置预算告警、被管对象退化与运行质量（健康/SLA），按冷却去重签名投递。</div>
        )}
        {alertWebhooks.length > 0 && (
          <div className="space-y-1">
            {alertWebhooks.map((w) => (
              <div key={w.id} data-testid={`alert-webhook-row-${w.id}`} className="flex flex-wrap items-center gap-2 text-xs rounded border border-slate-100 dark:border-slate-900 p-1.5">
                <span className="font-medium">{w.label}</span>
                {w.enabled === false && (
                  <span data-testid={`alert-webhook-disabled-${w.id}`} className="px-1.5 rounded bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300">已停用</span>
                )}
                <span className="font-mono text-slate-400 truncate max-w-[20rem]" title={w.url}>{w.url}</span>
                <span className="text-slate-500">{(w.events ?? []).map((ev) => (ALERT_EVENT_LABEL[ev] || ev)).join(" / ")}</span>
                <span className="text-slate-400">冷却 {w.cooldown_secs}s</span>
                <span className="text-slate-400" data-testid={`alert-webhook-retry-policy-${w.id}`}>重试 {w.max_attempts ?? 4} 次 · 间隔 {w.retry_base_secs ?? 60}s</span>
                <span className="text-slate-400" data-testid={`alert-webhook-workloads-summary-${w.id}`}>
                  {(w.workload_ids ?? []).length ? `限定负载 ${w.workload_ids.length} 个：${w.workload_ids.join(", ")}` : "负载范围：全部"}
                </span>
                <span className={`px-1.5 rounded ${w.last_status === "delivered" ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300" : w.last_status === "failed" ? "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300" : "bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400"}`}>
                  {w.last_status === "delivered" ? "最近送达" : w.last_status === "failed" ? "最近失败" : "尚未投递"}
                </span>
                {w.last_attempt_at && <span className="text-slate-400">{fmtWhen(w.last_attempt_at)}</span>}
                {w.last_error && <span className="text-rose-600 dark:text-rose-400 truncate max-w-[16rem]" title={w.last_error}>{w.last_error}</span>}
                {w.secret_rotated_at && (
                  <span className="text-slate-400" data-testid={`alert-webhook-secret-rotated-${w.id}`}>密钥轮换 {fmtWhen(w.secret_rotated_at)}</span>
                )}
                <span className="ml-auto flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    data-testid={`alert-webhook-edit-${w.id}`}
                    disabled={Boolean(alertBusy)}
                    onClick={() => startEditAlertWebhook(w)}
                    className="px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700 disabled:opacity-50"
                  >{alertEditId === w.id ? "收起编辑" : "编辑"}</button>
                  <button
                    type="button"
                    data-testid={`alert-webhook-toggle-${w.id}`}
                    disabled={Boolean(alertBusy)}
                    onClick={() => toggleAlertWebhookEnabled(w)}
                    className="px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700 disabled:opacity-50"
                  >{alertBusy === `toggle:${w.id}` ? "处理中…" : w.enabled === false ? "启用" : "停用"}</button>
                  <button
                    type="button"
                    data-testid={`alert-webhook-rotate-secret-${w.id}`}
                    disabled={Boolean(alertBusy)}
                    onClick={() => rotateAlertWebhookSecret(w.id)}
                    className="px-1.5 py-0.5 rounded border border-amber-300 dark:border-amber-800 text-amber-700 dark:text-amber-300 disabled:opacity-50"
                  >{alertBusy === `rotate:${w.id}` ? "轮换中…" : "轮换密钥"}</button>
                  <button
                    type="button"
                    data-testid={`alert-webhook-replay-dead-${w.id}`}
                    disabled={Boolean(alertBusy)}
                    onClick={() => replayAlertWebhookDeadLetters(w.id)}
                    className="px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700 disabled:opacity-50"
                  >{alertBusy === `replay-dead:${w.id}` ? "批量重放中…" : "重放死信"}</button>
                  <button
                    type="button"
                    data-testid={`alert-webhook-test-${w.id}`}
                    disabled={Boolean(alertBusy)}
                    onClick={() => testAlertWebhook(w.id)}
                    className="px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700 disabled:opacity-50"
                  >{alertBusy === `test:${w.id}` ? "发送中…" : "发送测试"}</button>
                  <button
                    type="button"
                    data-testid={`alert-webhook-delete-${w.id}`}
                    disabled={Boolean(alertBusy)}
                    onClick={() => removeAlertWebhook(w.id)}
                    className="px-1.5 py-0.5 rounded border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 disabled:opacity-50"
                  >{alertBusy === `delete:${w.id}` ? "移除中…" : "移除"}</button>
                </span>
                {alertEditId === w.id && (
                  <form onSubmit={(e) => saveAlertWebhook(e, w.id)} data-testid={`alert-webhook-edit-form-${w.id}`} className="w-full mt-1 rounded border border-slate-100 dark:border-slate-900 p-2 space-y-2">
                    <div className="text-xs font-medium">编辑告警 Webhook（签名密钥保持不变；停用/启用请用行内按钮）</div>
                    <div className="flex flex-wrap gap-2 items-end">
                      <label className="text-xs space-y-1">
                        <span className="block text-slate-500">名称 *</span>
                        <input
                          data-testid={`alert-webhook-edit-label-${w.id}`}
                          className={wInputCls}
                          value={alertEditDraft.label}
                          onChange={(e) => setAlertEditDraft((d) => ({ ...d, label: e.target.value }))}
                        />
                      </label>
                      <label className="text-xs space-y-1 flex-1 min-w-56">
                        <span className="block text-slate-500">URL *</span>
                        <input
                          data-testid={`alert-webhook-edit-url-${w.id}`}
                          className={wInputCls}
                          value={alertEditDraft.url}
                          onChange={(e) => setAlertEditDraft((d) => ({ ...d, url: e.target.value }))}
                        />
                      </label>
                      <label className="text-xs space-y-1 w-28">
                        <span className="block text-slate-500">冷却秒数（0–86400）</span>
                        <input
                          data-testid={`alert-webhook-edit-cooldown-${w.id}`}
                          className={wInputCls}
                          value={alertEditDraft.cooldown_secs}
                          onChange={(e) => setAlertEditDraft((d) => ({ ...d, cooldown_secs: e.target.value }))}
                        />
                      </label>
                      <label className="text-xs space-y-1 w-28">
                        <span className="block text-slate-500">重试次数（1–10）</span>
                        <input
                          data-testid={`alert-webhook-edit-max-attempts-${w.id}`}
                          className={wInputCls}
                          value={alertEditDraft.max_attempts}
                          onChange={(e) => setAlertEditDraft((d) => ({ ...d, max_attempts: e.target.value }))}
                        />
                      </label>
                      <label className="text-xs space-y-1 w-32">
                        <span className="block text-slate-500">重试基础间隔秒（1–3600）</span>
                        <input
                          data-testid={`alert-webhook-edit-retry-base-${w.id}`}
                          className={wInputCls}
                          value={alertEditDraft.retry_base_secs}
                          onChange={(e) => setAlertEditDraft((d) => ({ ...d, retry_base_secs: e.target.value }))}
                        />
                      </label>
                      <label className="text-xs space-y-1 flex-1 min-w-56">
                        <span className="block text-slate-500">工作负载过滤（可空=全部，逗号分隔）</span>
                        <input
                          data-testid={`alert-webhook-edit-workloads-${w.id}`}
                          className={wInputCls}
                          value={alertEditDraft.workload_ids}
                          placeholder="清空=全部工作负载"
                          onChange={(e) => setAlertEditDraft((d) => ({ ...d, workload_ids: e.target.value }))}
                        />
                      </label>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {ALERT_EVENT_FIELDS.map(([ev, label]) => (
                        <label key={ev} className="flex items-center gap-1 text-xs">
                          <input
                            type="checkbox"
                            data-testid={`alert-webhook-edit-event-${w.id}-${ev}`}
                            checked={Boolean(alertEditDraft.events?.[ev])}
                            onChange={(e) => setAlertEditDraft((d) => ({ ...d, events: { ...(d.events ?? {}), [ev]: e.target.checked } }))}
                          />
                          <span>{label}</span>
                        </label>
                      ))}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="submit"
                        data-testid={`alert-webhook-edit-save-${w.id}`}
                        disabled={Boolean(alertBusy)}
                        className="px-2 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs disabled:opacity-50"
                      >{alertBusy === `edit:${w.id}` ? "保存中…" : "保存修改"}</button>
                      <button
                        type="button"
                        data-testid={`alert-webhook-edit-cancel-${w.id}`}
                        disabled={Boolean(alertBusy)}
                        onClick={() => setAlertEditId(null)}
                        className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
                      >取消</button>
                      <span className="text-xs text-slate-400">修改 URL 后后续投递与测试立即发往新地址；已排队的重试也使用新配置</span>
                    </div>
                  </form>
                )}
              </div>
            ))}
          </div>
        )}
        <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2 space-y-2" data-testid="alert-delivery-observability">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-slate-500">投递观测（24h 健康统计与筛选）</span>
              <select
                data-testid="alert-delivery-filter-event"
                className={wInputCls}
                value={alertDeliveryFilter.event}
                onChange={(e) => applyAlertDeliveryFilter({ event: e.target.value })}
              >
                <option value="">全部事件</option>
                {ALERT_EVENT_FIELDS.map(([ev, label]) => <option key={ev} value={ev}>{label}</option>)}
                <option value="test">测试通知</option>
              </select>
              <select
                data-testid="alert-delivery-filter-state"
                className={wInputCls}
                value={alertDeliveryFilter.state}
                onChange={(e) => applyAlertDeliveryFilter({ state: e.target.value })}
              >
                <option value="">全部状态</option>
                <option value="delivered">送达</option>
                <option value="retrying">重试中</option>
                <option value="dead_letter">死信</option>
                <option value="superseded">历史尝试</option>
              </select>
              <select
                data-testid="alert-delivery-filter-webhook"
                className={wInputCls}
                value={alertDeliveryFilter.webhook_id}
                onChange={(e) => applyAlertDeliveryFilter({ webhook_id: e.target.value })}
              >
                <option value="">全部 Webhook</option>
                {alertWebhooks.map((w) => <option key={w.id} value={w.id}>{w.label}</option>)}
              </select>
              <button
                type="button"
                data-testid="alert-delivery-refresh"
                onClick={() => loadAlertWebhooks()}
                className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs"
              >刷新投递</button>
              <button
                type="button"
                data-testid="alert-delivery-export"
                disabled={alertDeliveryExportBusy}
                onClick={() => exportAlertDeliveriesCsv()}
                className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
              >{alertDeliveryExportBusy ? "导出中…" : "导出投递 CSV"}</button>
            </div>
            {alertDeliveryExportErr && (
              <div data-testid="alert-delivery-export-error" className="text-xs text-rose-600 dark:text-rose-400">导出失败：{alertDeliveryExportErr}</div>
            )}
            {alertDeliveryStats && (
              <div data-testid="alert-delivery-stats-summary" className="text-xs text-slate-600 dark:text-slate-300">
                {alertDeliveryStats.window_hours ?? 24}h 投递 {alertDeliveryStats.summary?.total ?? 0} · 送达 {alertDeliveryStats.summary?.delivered ?? 0}
                （{((Number(alertDeliveryStats.summary?.delivery_rate ?? 0)) * 100).toFixed(2)}%） · 重试中 {alertDeliveryStats.summary?.retrying ?? 0}
                {" "}· 死信 {alertDeliveryStats.summary?.dead_letter ?? 0} · 历史尝试 {alertDeliveryStats.summary?.superseded ?? 0}
                {alertDeliveryStats.summary?.total ? ` · 共 ${alertDeliveryStats.summary.total} 条` : ""}
              </div>
            )}
            {alertDeliveryStats?.by_event?.length > 0 && (
              <div data-testid="alert-delivery-stats-events" className="text-[11px] text-slate-500">
                按事件：{alertDeliveryStats.by_event.slice(0, 4).map((e) => `${ALERT_EVENT_LABEL[e.event] || (e.event === "test" ? "测试通知" : e.event)} ${e.total}（送达 ${e.delivered}）`).join(" · ")}
              </div>
            )}
            {alertDeliveryStats?.by_webhook?.length > 0 && (
              <div data-testid="alert-delivery-stats-webhooks" className="text-[11px] text-slate-500">
                按 Webhook：{alertDeliveryStats.by_webhook.slice(0, 3).map((w) => `${w.label || w.webhook_id} ${w.total}（送达 ${w.delivered}）`).join(" · ")}
              </div>
            )}
            <div className="text-[11px] text-slate-400">GET /api/fleet/v1/alert-deliveries?event=&amp;state=&amp;webhook_id= · 统计 /alert-deliveries/stats?window_hours=24 · 导出经控制台 gate</div>
          </div>
        {alertDeliveries.length === 0 && (
          <div data-testid="alert-deliveries-empty" className="text-xs text-slate-400">暂无匹配投递记录（含测试；可清除筛选或点击刷新）。</div>
        )}
        {alertDeliveries.length > 0 && (
          <div className="space-y-1" data-testid="alert-deliveries-list">
            <div className="text-xs font-medium text-slate-500">最近投递（含测试；失败按指数退避自动重试，超限进入死信可单条或按 Webhook 批量重放，已重放死信不会重复发送）</div>
            {alertDeliveries.map((d) => {
              const state = d.state || (d.status === "delivered" ? "delivered" : "dead_letter");
              const stateLabel = state === "delivered" ? "送达" : state === "retrying" ? "重试中" : state === "superseded" ? "历史尝试" : "死信";
              const stateCls = state === "delivered"
                ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300"
                : state === "retrying"
                  ? "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300"
                  : state === "superseded"
                    ? "bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400"
                    : "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300";
              return (
                <div key={d.id} data-testid={`alert-delivery-${d.id}`} className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-slate-400">{fmtWhen(d.attempted_at)}</span>
                  <span data-testid={`alert-delivery-state-${d.id}`} className={`px-1.5 rounded ${stateCls}`}>{stateLabel}</span>
                  <span className="text-slate-500">{d.event} · {d.level}</span>
                  <span className="font-mono text-slate-500 break-all">{d.alert_key}</span>
                  <span className="text-slate-400">第 {d.attempt_number ?? 1}/{d.max_attempts ?? 4} 次</span>
                  {d.http_status != null && <span className="text-slate-400">HTTP {d.http_status}</span>}
                  {state === "retrying" && d.next_attempt_at && <span className="text-amber-600 dark:text-amber-400">下次 {fmtWhen(d.next_attempt_at)}</span>}
                  {d.replay_of && <span className="text-slate-400 font-mono">replay of {d.replay_of}</span>}
                  {d.error && <span className="text-rose-600 dark:text-rose-400">{d.error}</span>}
                  {state === "dead_letter" && (
                    <button
                      type="button"
                      data-testid={`alert-delivery-replay-${d.id}`}
                      disabled={Boolean(alertBusy)}
                      onClick={() => replayAlertDelivery(d.id)}
                      className="px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700 disabled:opacity-50"
                    >{alertBusy === `replay:${d.id}` ? "重放中…" : "手动重放"}</button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 text-sm space-y-3" data-testid="alert-silences-panel">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-semibold">
            告警静默 <span className="text-xs font-normal text-slate-400">（维护窗口 · 有效期内匹配告警跳过投递、不计冷却、不留投递；到期自动失效 · 测试通知不受静默影响 · 记录保留可追溯）</span>
          </div>
          <button
            type="button"
            data-testid="alert-silences-refresh"
            onClick={() => loadAlertWebhooks()}
            className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs"
          >刷新静默</button>
        </div>
        <form onSubmit={createAlertSilence} data-testid="alert-silence-form" className="flex flex-wrap gap-2 items-end">
          <label className="text-xs space-y-1">
            <span className="block text-slate-500">事件</span>
            <select
              data-testid="alert-silence-event"
              className={wInputCls}
              value={alertSilenceDraft.event}
              onChange={(e) => setAlertSilenceDraft((d) => ({ ...d, event: e.target.value }))}
            >
              <option value="">全部事件</option>
              <option value="budget">预算告警</option>
              <option value="managed_infra">被管对象退化</option>
              <option value="workload_health">健康退化</option>
              <option value="sla_breach">SLA 违约</option>
              <option value="managed_sla_breach">被管 SLA 阈值</option>
              <option value="managed_cost_threshold">被管成本阈值</option>
              <option value="caller_error_rate">调用方错误率</option>
              <option value="lease_stale">租约心跳停滞</option>
              <option value="caller_key_expiring">凭据即将到期</option>
            </select>
          </label>
          <label className="text-xs space-y-1">
            <span className="block text-slate-500">目标（可空 = 全部；workload / 被管对象 / 租户）</span>
            <input
              data-testid="alert-silence-target"
              className={wInputCls}
              value={alertSilenceDraft.target}
              placeholder="留空匹配全部目标，或填 wx-demo / 租户名"
              onChange={(e) => setAlertSilenceDraft((d) => ({ ...d, target: e.target.value }))}
            />
          </label>
          <label className="text-xs space-y-1">
            <span className="block text-slate-500">时长秒数（60–604800）</span>
            <input
              data-testid="alert-silence-duration"
              className={wInputCls}
              value={alertSilenceDraft.duration_secs}
              placeholder="3600"
              onChange={(e) => setAlertSilenceDraft((d) => ({ ...d, duration_secs: e.target.value }))}
            />
          </label>
          <label className="text-xs space-y-1">
            <span className="block text-slate-500">原因</span>
            <input
              data-testid="alert-silence-reason"
              className={wInputCls}
              value={alertSilenceDraft.reason}
              placeholder="例如 发布窗口维护"
              onChange={(e) => setAlertSilenceDraft((d) => ({ ...d, reason: e.target.value }))}
            />
          </label>
          <button
            type="submit"
            data-testid="alert-silence-submit"
            disabled={Boolean(alertSilenceBusy)}
            className="px-2 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-xs disabled:opacity-50"
          >{alertSilenceBusy === "create" ? "创建中…" : "创建静默"}</button>
        </form>
        {alertSilenceErr && <div data-testid="alert-silence-error" className="text-xs text-rose-600 dark:text-rose-400">操作失败：{alertSilenceErr}</div>}
        {alertSilenceMsg && <div data-testid="alert-silence-msg" className="text-xs text-slate-600 dark:text-slate-300">{alertSilenceMsg}</div>}
        {alertSilences.length === 0 && (
          <div className="text-xs text-slate-400">当前没有告警静默记录——维护窗口内可创建静默避免误报，到期后自动失效。</div>
        )}
        {alertSilences.length > 0 && (
          <div className="space-y-1">
            {alertSilences.map((s) => (
              <div key={s.id} data-testid={`alert-silence-row-${s.id}`} className="flex flex-wrap items-center gap-2 text-xs rounded border border-slate-100 dark:border-slate-900 p-1.5">
                <span className={`px-1.5 rounded ${s.state === "active" ? "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300" : "bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400"}`}>
                  {s.state === "active" ? "生效中" : s.state === "expired" ? "已过期" : "已取消"}
                </span>
                <span className="font-mono text-slate-500">{s.id}</span>
                <span className="text-slate-500">{s.event ? (ALERT_EVENT_LABEL[s.event] || s.event) : "全部事件"}</span>
                <span className="text-slate-500">目标 <span className="font-mono">{s.target || "全部"}</span></span>
                <span className="text-slate-400">到期 {fmtWhen(s.expires_at)}</span>
                {s.created_by && <span className="text-slate-400">由 {s.created_by} 创建</span>}
                {s.reason && <span className="text-slate-400 truncate max-w-[20rem]" title={s.reason}>{s.reason}</span>}
                {s.state === "active" && (
                  <button
                    type="button"
                    data-testid={`alert-silence-cancel-${s.id}`}
                    disabled={Boolean(alertSilenceBusy)}
                    onClick={() => cancelAlertSilence(s.id)}
                    className="ml-auto px-1.5 py-0.5 rounded border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 disabled:opacity-50"
                  >{alertSilenceBusy === `cancel:${s.id}` ? "取消中…" : "取消静默"}</button>
                )}
              </div>
            ))}
          </div>
        )}
        <div className="text-[11px] text-slate-400">GET /api/fleet/v1/alert-silences · 创建 / 取消经 console gate 归属当前控制台身份</div>
      </div>

      <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 text-sm space-y-2" data-testid="audit-panel">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-semibold">
            运行审计 <span className="text-xs font-normal text-slate-400">（跨 workload 生命周期事件 · 最近 20 条）</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="audit-refresh"
              onClick={() => loadAuditEvents()}
              className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs"
            >刷新审计</button>
            <button
              type="button"
              data-testid="audit-export"
              disabled={auditExportBusy}
              onClick={() => exportAuditCsv()}
              className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
            >{auditExportBusy ? "导出中…" : "导出 CSV"}</button>
          </div>
        </div>
        {auditErr && <div data-testid="audit-error" className="text-xs text-rose-600 dark:text-rose-400">审计加载失败：{auditErr}</div>}
        {auditExportErr && <div data-testid="audit-export-error" className="text-xs text-rose-600 dark:text-rose-400">导出失败：{auditExportErr}</div>}
        {!audit && !auditErr && <div className="text-xs text-slate-400">暂无审计读数（需要控制台只读会话）。</div>}
        {audit && (audit.events ?? []).length === 0 && <div className="text-xs text-slate-400">尚无生命周期审计事件。</div>}
        {audit && (audit.events ?? []).length > 0 && (
          <div className="space-y-1">
            {(audit.events ?? []).map((ev) => (
              <div key={ev.id} data-testid={`audit-event-${ev.id}`} className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-slate-400 whitespace-nowrap">{fmtWhen(ev.at)}</span>
                <span className="px-1.5 rounded bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300 font-mono">{ev.action}</span>
                <span className="font-mono font-medium">{ev.workload_id}</span>
                <span className="text-slate-500">{ev.actor || "—"}</span>
                {ev.reason && <span className="text-slate-400 truncate max-w-[24rem]" title={ev.reason}>{ev.reason}</span>}
              </div>
            ))}
          </div>
        )}
        {audit && <div className="text-[11px] text-slate-400">共 {audit.total ?? 0} 条，显示最近 {audit.shown ?? (audit.events ?? []).length} 条 · GET /api/fleet/v1/audit</div>}
      </div>

      <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 text-sm space-y-2" data-testid="tenant-audit-panel">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-semibold">
            租户配置审计 <span className="text-xs font-normal text-slate-400">（配额 / 租户预算变更 · 最近 20 条）</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="tenant-audit-export"
              disabled={tenantAuditExportBusy}
              onClick={() => exportTenantAuditCsv()}
              className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-50"
            >{tenantAuditExportBusy ? "导出中…" : "导出 CSV"}</button>
            <button
              type="button"
              data-testid="tenant-audit-refresh"
              onClick={() => loadTenantAuditEvents()}
              className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-xs"
            >刷新租户审计</button>
          </div>
        </div>
        {tenantAuditExportErr && <div data-testid="tenant-audit-export-error" className="text-xs text-rose-600 dark:text-rose-400">导出失败：{tenantAuditExportErr}</div>}
        {tenantAuditErr && <div data-testid="tenant-audit-error" className="text-xs text-rose-600 dark:text-rose-400">租户审计加载失败：{tenantAuditErr}</div>}
        {!tenantAudit && !tenantAuditErr && <div className="text-xs text-slate-400">暂无租户审计读数（需要控制台只读会话）。</div>}
        {tenantAudit && (tenantAudit.events ?? []).length === 0 && <div className="text-xs text-slate-400">尚无租户级配置变更审计事件。</div>}
        {tenantAudit && (tenantAudit.events ?? []).length > 0 && (
          <div className="space-y-1">
            {(tenantAudit.events ?? []).map((ev) => (
              <div key={ev.id} data-testid={`tenant-audit-event-${ev.id}`} className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-slate-400 whitespace-nowrap">{fmtWhen(ev.at)}</span>
                <span className="px-1.5 rounded bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300 font-mono">{ev.action}</span>
                <span className="font-mono font-medium">{ev.tenant}</span>
                <span className="text-slate-500">{ev.actor || "—"}</span>
                {ev.reason && <span className="text-slate-400 truncate max-w-[24rem]" title={ev.reason}>{ev.reason}</span>}
              </div>
            ))}
          </div>
        )}
        {tenantAudit && <div className="text-[11px] text-slate-400">共 {tenantAudit.total ?? 0} 条，显示最近 {tenantAudit.shown ?? (tenantAudit.events ?? []).length} 条 · GET /api/fleet/v1/tenant-audit</div>}
      </div>

      <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 text-sm space-y-2" data-testid="cells-panel">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-semibold">短期执行 · cells <span className="text-xs font-normal text-slate-400">（30 分钟水位 · 只读代采）</span></div>
          {st && (
            <div className="text-xs text-slate-500">
              cells <b>{st.cells}</b> · 在跑 <b>{st.running}</b> · 排队 <b>{st.queued}</b> · worker <b>{st.workers_busy}</b>busy/<b>{st.workers_idle}</b>idle/<b>{st.workers_cap}</b>cap
            </div>
          )}
        </div>
        {board?.cells === undefined && <div className="text-slate-500">此段不可用（observer 未升级到携带 cells）——升级 observer 后自动出现，无需前端改动。</div>}
        {board?.cells !== undefined && cells.length === 0 && <div className="text-slate-500">窗口内无 cell 遥测——通常意味着 gateway 未配置 FLEET_INGEST_URL，或窗口内没有 cell 上报。</div>}
        {cells.map(([id, c]) => (
          <div key={id} className="font-mono text-xs flex flex-wrap gap-x-4 gap-y-1 items-baseline">
            <span className="text-slate-400 truncate max-w-64" title={id}>{id}</span>
            <span>在跑 <b>{c.executions?.running ?? 0}</b> · 排队 <b>{c.executions?.queued ?? 0}</b></span>
            <span>worker {c.workers?.busy ?? 0}/{c.workers?.idle ?? 0}/{c.workers?.cap ?? 0}</span>
            <span>jobs {c.jobs ?? 0}{c.agentBusy ? " · 主槽忙" : ""}</span>
            <span className="text-slate-500">1h ✓{c.recent?.done ?? 0} ✗{c.recent?.failed ?? 0} ⏸{c.recent?.interrupted ?? 0}</span>
            <span className="text-slate-400 ml-auto">{fmtAgo(Date.now() - Number(c.seen_at ?? 0))}</span>
          </div>
        ))}
      </div>

      {mirror && Object.keys(mirror).length > 0 && (
        <div
          className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 text-sm space-y-3"
          data-testid="fleet-mirror-section"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-semibold">壹座舰队镜像 <span className="text-xs font-normal text-slate-400">（30s/60s 采样只读 · 动作回壹座驾驶舱）</span></div>
          </div>
          {Object.entries(mirror).map(([cellId, c]) => (
            <div key={cellId} className="rounded-lg border border-slate-100 dark:border-slate-900 p-3 space-y-2">
              <div className="text-xs text-slate-500 flex flex-wrap gap-x-3 items-baseline">
                <span className="font-mono truncate max-w-72" title={cellId}>{cellId.replace(/^cell:/, "")}</span>
                <span>样龄 {fmtAgo(Number(c.ageMs ?? 0))}</span>
                {c.stale && (
                  <span className="px-1.5 rounded bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300" data-testid="fleet-mirror-stale">样龄超限（快照超过 3×tick）</span>
                )}
              </div>
              {(c.fleets ?? []).map((f) => (
                <div key={f.id} className="space-y-1.5 pb-2 border-b border-slate-100 dark:border-slate-900 last:border-b-0" data-testid={`fleet-mirror-fleet-${f.id}`}>
                  <div className="flex flex-wrap items-center gap-2">
                    <a
                      className="font-medium underline decoration-dotted underline-offset-4"
                      href={`https://platform.finddatatech.cloud/fleets/${encodeURIComponent(f.id)}`}
                      target="_blank" rel="noreferrer"
                      data-testid="fleet-mirror-link"
                    >
                      {f.name}
                    </a>
                    <span className="text-xs px-1.5 rounded bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300 font-mono">{f.state}</span>
                    {Object.entries(f.counts ?? {})
                      .filter(([k, v]) => ((k === "onDuty" || k === "missing" || k === "failing" || k === "vacant" || k === "passive" || k === "paused") && Number(v) > 0) || k === "total")
                      .map(([k, v]) => (
                        <span key={k} className={`text-xs px-1.5 rounded-full ${k === "missing" || k === "failing" ? "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300" : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"}`}>
                          {k} {Number(v)}
                        </span>
                      ))}
                    {Number(f.openDecisions?.count ?? 0) > 0 && (
                      <span className="text-xs px-1.5 rounded-full bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300" data-testid="fleet-mirror-decisions">
                        待拍板 {f.openDecisions.count} 件
                      </span>
                    )}
                  </div>
                  {(f.openDecisions?.top ?? []).map((d, i) => (
                    <div key={i} className="text-xs flex flex-wrap gap-x-2 items-baseline text-slate-600 dark:text-slate-300">
                      <span className={`px-1 rounded font-mono ${d.severity === "high" ? "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300" : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"}`}>{d.severity}</span>
                      <span className="truncate">{d.question}</span>
                      {d.memberTitle && <span className="text-slate-400">@{d.memberTitle}</span>}
                      {d.expiresAt && <span className="text-slate-400">{fmtWhen(d.expiresAt)} 过期</span>}
                    </div>
                  ))}
                  {(f.stream ?? []).map((s, i) => (
                    <div key={i} className="text-xs flex flex-wrap gap-x-2 items-baseline text-slate-500">
                      <span className="text-slate-400">{s.title}</span>
                      <span className={`px-1 rounded font-mono ${s.status === "on_duty" ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300" : s.status === "missing" || s.status === "failing" ? "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300" : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"}`}>{s.status}</span>
                      {s.at && <span>{fmtWhen(s.at)}</span>}
                      {s.source && <span className="text-slate-400">[{s.source}]</span>}
                      {s.summarySnip && <span className="truncate">{s.summarySnip}</span>}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ))}
        </div>
      )}

      <div className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-800">
        <h3 className="font-semibold">单 agent 时间线</h3>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setTimeline(null);
          }}
          className="flex gap-2"
        >
          <input aria-label="agent slug"
            value={agent}
            onChange={(e) => setAgent(e.target.value)}
            placeholder="agent slug（见目录页，如 packs-xxxx-agent）"
            className="flex-1 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm font-mono"
          />
          <button className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-sm">查询</button>
        </form>
        {tlErr && <div className="text-sm text-amber-600 dark:text-amber-400">时间线读取失败（{tlErr}）</div>}
        {timeline && (
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-900">
            {(timeline.events ?? []).length === 0 && <div className="p-4 text-sm text-slate-500">无事件</div>}
            {(timeline.events ?? []).map((e) => (
              <div key={e.id} className="px-4 py-2 flex items-center gap-3 text-xs">
                <span className="text-slate-400 w-36 shrink-0 font-mono">{new Date(Number(e.ts)).toLocaleString("zh-CN", { hour12: false })}</span>
                <span className="font-mono px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800">{e.kind}</span>
                <span className="text-slate-500 truncate" data-testid={`timeline-payload-${e.kind}`}>
                  {eventLine(e)}
                </span>
                {e.trace_id && <span className="text-slate-300 font-mono ml-auto">↔ {e.trace_id.slice(0, 10)}</span>}
              </div>
            ))}
          </div>
        )}

        {opsOk !== false && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3" data-testid="plan-requests-queue">
          <h3 className="font-semibold">
            套餐申请 · 待审
            {queue && (
              <span
                className={`ml-2 text-xs font-normal px-2 py-0.5 rounded-full ${queue.pending > 0 ? "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300" : "bg-slate-100 text-slate-500 dark:bg-slate-800"}`}
                data-testid="plan-requests-pending-count"
              >
                {queue.pending} 待审
              </span>
            )}
          </h3>
          {queueErr && <div className="text-xs text-amber-600 dark:text-amber-400" data-testid="plan-requests-queue-error">{queueErr}</div>}
          {!queue && !queueErr && <div className="text-xs text-slate-400">{planErr ? "审批面加载失败。" : <SkeletonLines rows={2} />}</div>}
          {queue && pendingRows.length === 0 && <div className="text-xs text-slate-400">没有待审申请。</div>}
          {pendingRows.map((r) => (
            <div key={r.ref} className="text-xs flex gap-2 items-center flex-wrap border-t border-slate-100 dark:border-slate-800 pt-2" data-testid="plan-request-queue-row" data-ref={r.ref}>
              <span className="w-52 truncate" title={r.email}>{r.email || "—"}</span>
              <span>申请 <b>{r.limitMinutes}</b> 分钟</span>
              {r.note ? <span className="text-slate-400">「{r.note}」</span> : null}
              <span className="text-slate-400">{fmtWhen(r.createdAt)}</span>
              <input aria-label="审批备注（可选）"
                value={qNotes[r.ref] ?? ""}
                onChange={(e) => setQNotes({ ...qNotes, [r.ref]: e.target.value })}
                maxLength={200}
                placeholder="审批备注（可选）"
                className={`w-40 ${qInputCls}`}
                data-testid="plan-request-decide-note"
              />
              <button
                disabled={qBusy === r.ref}
                onClick={() => decideRequest(r.ref, "approved")}
                className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white disabled:opacity-40"
                data-testid="plan-request-approve"
              >
                {qBusy === r.ref ? "处理中…" : "批准"}
              </button>
              <button
                disabled={qBusy === r.ref}
                onClick={() => decideRequest(r.ref, "rejected")}
                className="px-2.5 py-1 rounded-lg border border-rose-300 dark:border-rose-800 text-rose-600 dark:text-rose-400 disabled:opacity-40"
                data-testid="plan-request-reject"
              >
                驳回
              </button>
            </div>
          ))}
          {decidedRows.length > 0 && (
            <details className="text-xs">
              <summary className="cursor-pointer select-none text-slate-500">最近已处理（{decidedRows.length}）</summary>
              <div className="pt-1 space-y-1" data-testid="plan-requests-decided">
                {decidedRows.slice(0, 20).map((r) => (
                  <div key={r.ref} className="flex gap-2 items-center flex-wrap" data-ref={r.ref} data-status={r.status}>
                    {planRequestBadge(r.status)}
                    <span className="w-52 truncate" title={r.email}>{r.email || "—"}</span>
                    <span>{r.limitMinutes} 分钟</span>
                    {r.decidedNote ? <span className="text-slate-400">「{r.decidedNote}」</span> : null}
                    <span className="text-slate-400">{fmtWhen(r.decidedAt)}</span>
                  </div>
                ))}
              </div>
            </details>
          )}
          <div className="text-[11px] text-slate-400">批准=把申请的分钟数追加到申请人现有套餐上限（top-up，用完再申请即续上）；下方手动发放是「设定绝对上限」；驳回只记录备注、不发放。</div>
        </div>
        )}

        {opsOk !== false && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3" data-testid="ops-keys-panel">
          <h3 className="font-semibold">自动铸键 · 生命周期</h3>
          <div className="text-[11px] text-slate-400">按部署者邮箱列出其词元 key；部署流程铸出的键名为 <code className="font-mono">wanxing:&lt;pack&gt;:&lt;agent&gt;</code>。删除不可撤销。</div>
          <div className="flex gap-2 items-center flex-wrap text-xs">
            <input aria-label="部署者邮箱"
              value={keyEmail}
              onChange={(e) => setKeyEmail(e.target.value)}
              placeholder="deployer@example.com"
              className={`w-64 ${qInputCls}`}
              data-testid="ops-keys-email"
            />
            <button
              disabled={keyBusy || !keyEmail.trim()}
              onClick={() => void loadKeys()}
              className="px-2.5 py-1 rounded-lg bg-accent text-white disabled:opacity-40"
              data-testid="ops-keys-load"
            >
              {keyBusy ? "读取中…" : "列出"}
            </button>
            {keyErr && <span className="text-amber-600 dark:text-amber-400" data-testid="ops-keys-error">{keyErr}</span>}
          </div>
          {keys && keys.length === 0 && <div className="text-xs text-slate-400">该账号没有 key。</div>}
          {keys && keys.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-xs" data-testid="ops-keys-table">
                <thead>
                  <tr className="text-left text-slate-500 border-b border-slate-200 dark:border-slate-800">
                    <th className="py-1 pr-3">id</th>
                    <th className="py-1 pr-3">名称</th>
                    <th className="py-1 pr-3">状态</th>
                    <th className="py-1 pr-3">创建</th>
                    <th className="py-1 text-right">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {keys.map((k) => (
                    <tr key={k.id} className="border-b border-slate-100 dark:border-slate-900">
                      <td className="py-1 pr-3 font-mono">{k.id}</td>
                      <td className="py-1 pr-3 font-mono truncate max-w-[22rem]" title={k.name}>{k.name}</td>
                      <td className="py-1 pr-3">
                        {k.autoMinted ? <span className="px-1.5 py-0.5 rounded bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300">自动</span> : "—"}
                        {" "}{k.status || ""}
                      </td>
                      <td className="py-1 pr-3 text-slate-400">{fmtWhen(k.createdAt)}</td>
                      <td className="py-1 text-right">
                        <button
                          disabled={keyBusy}
                          onClick={() => void deleteKey(k)}
                          className="px-2 py-0.5 rounded border border-rose-300 dark:border-rose-800 text-rose-600 dark:text-rose-400 disabled:opacity-40"
                          data-testid={`ops-key-delete-${k.id}`}
                        >
                          删除
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        )}

        {board && Array.isArray(board.agent_health) && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3" data-testid="unhealthy-agents-panel">
          <h3 className="font-semibold">不健康 agent · 机群</h3>
          {(() => {
            // flag-stalled-rhythm-agents 3.2: stalled agents belong on this list
            // too — "declared a rhythm, ran zero turns" is exactly the silent
            // failure this panel exists to surface.
            const bad = board.agent_health.filter((h) => h.health === "failing" || h.health === "degraded" || h.stalled === true);
            if (bad.length === 0) {
              return <div className="text-xs text-slate-500" data-testid="unhealthy-empty">当前没有持续失败、部分失败或该跑没跑的 agent。</div>;
            }
            return (
              <div className="space-y-1.5" data-testid="unhealthy-list">
                {bad.map((h) => (
                  <div key={h.agent} className="flex gap-3 items-center flex-wrap text-xs" data-agent={h.agent} data-health={h.health}>
                    <span className={`px-1.5 py-0.5 rounded text-[11px] ${h.health === "failing" ? "bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300" : h.stalled === true ? "bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300" : "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300"}`}>
                      {h.health === "failing" ? "持续失败" : h.stalled === true ? "该跑没跑" : "部分失败"}
                    </span>
                    <span className="font-mono truncate max-w-[22rem]" title={h.agent}>{h.agent}</span>
                    <span className="text-slate-500">{h.since != null ? `已 ${fmtSpan(Date.now() - h.since)}` : "—"}</span>
                    <span className="text-slate-500">{h.consecutive ? `连续 ${h.consecutive} 回合` : `${h.errors}/${h.turns} 回合失败`}</span>
                    <span className="text-slate-500">{h.lastErrorKind ? healthCauseLabel(h.lastErrorKind) : "—"}</span>
                    <a className="ml-auto underline text-slate-500" href={`#/chat/${encodeURIComponent(h.agent)}`}>看这个 agent →</a>
                  </div>
                ))}
              </div>
            );
          })()}
          <div className="text-[11px] text-slate-400">
            判据：窗口内全失败且连续失败量达到阈值＝持续失败；有成功也有失败且失败率超阈值＝部分失败。
            暂停中的 agent 不计入；零回合的标「无流量」而不是故障。
          </div>
        </div>
        )}

        {opsOk !== false && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3" data-testid="plans-panel">
          <h3 className="font-semibold">套餐管理 · ops</h3>
          {planErr && <div className="text-xs text-amber-600 dark:text-amber-400">{planErr}</div>}
          <form onSubmit={savePlan} className="flex gap-2 items-center flex-wrap">
            <input aria-label="调用者邮箱"
              value={planDraft.email}
              onChange={(e) => setPlanDraft({ ...planDraft, email: e.target.value })}
              placeholder="调用者邮箱（sub2api 账户）"
              className="w-56 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
            />
            <input aria-label="分钟上限"
              value={planDraft.limit}
              onChange={(e) => setPlanDraft({ ...planDraft, limit: e.target.value })}
              inputMode="numeric"
              placeholder="分钟上限"
              className="w-28 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono"
            />
            <input aria-label="备注（可选）"
              value={planDraft.note}
              onChange={(e) => setPlanDraft({ ...planDraft, note: e.target.value })}
              placeholder="备注（可选）"
              className="w-40 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
            />
            <button disabled={planBusy} className="px-3 py-1.5 rounded-lg bg-accent text-white text-xs disabled:opacity-40">
              {planBusy ? "保存中…" : "发放/调整"}
            </button>
          </form>
          {plans && (plans.plans ?? []).length > 0 && (
            <div className="text-xs space-y-1" data-testid="plans-list">
              {(plans.plans ?? []).map((p) => (
                <div key={p.planRef} className="flex gap-3">
                  <span className="font-mono text-slate-400 w-8">{p.userId}</span>
                  <span className="w-56 truncate">{p.email || "—"}</span>
                  <span>上限 {p.limitMinutes} · 已用 {p.usedMinutes} · 剩余 <b>{p.remainingMinutes}</b></span>
                  {p.note ? <span className="text-slate-400">「{p.note}」</span> : null}
                </div>
              ))}
            </div>
          )}
          {plans && (plans.plans ?? []).length === 0 && <div className="text-xs text-slate-400">尚无套餐。</div>}
          <div className="text-[11px] text-slate-400">套餐是调用者侧的预付分钟包：API 回合按分钟实扣套餐余量，扣完下回合拒、调整即恢复；无套餐的调用者仍按调用键余额结算。</div>
        </div>
        )}

        {opsOk !== false && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3" data-testid="line-copilots-panel">
          <h3 className="font-semibold">线副驾绑定 · ops</h3>
          <div className="text-[11px] text-slate-400">
            一条线对外用哪个助手，是这里的治理记录——产品线页面只要挂一个 <span className="font-mono">copilot.js</span> 标签，
            副驾就按这里解析。绑定写的是<b>意图</b>，生效仍看现有的两道闸。
          </div>
          {lineErr && <div className="text-xs text-amber-600 dark:text-amber-400">{lineErr}</div>}

          {lineCopilots && lineCopilots.length > 0 && (
            <div className="space-y-1.5" data-testid="line-copilots-list">
              {lineCopilots.map((b) => (
                <div key={b.line} className="flex gap-3 items-center flex-wrap text-xs" data-line={b.line} data-state={b.state}>
                  <span className="font-mono w-20 truncate" title={b.line}>{b.line}</span>
                  <span className="w-56 truncate" title={b.agentSlug}>{b.agentName || b.agentSlug}</span>
                  {b.accent ? (
                    <span
                      className="inline-block w-3 h-3 rounded-sm border border-slate-300 dark:border-slate-600"
                      style={{ background: b.accent }}
                      title={`线配色 ${b.accent}`}
                    />
                  ) : null}
                  <span className="text-slate-400">意图 {b.anonymousIntent ? "匿名开" : "匿名关"}</span>
                  <span
                    className={
                      b.effective === "open"
                        ? "text-emerald-700 dark:text-emerald-400"
                        : b.effective === "login_required"
                          ? "text-amber-700 dark:text-amber-400"
                          : "text-slate-500"
                    }
                    data-testid={`line-effective-${b.line}`}
                  >
                    生效 {b.effective === "open" ? "匿名可聊" : b.effective === "login_required" ? "需登录" : `不可用${b.reason ? `（${b.reason}）` : ""}`}
                  </span>
                  {b.gap && (
                    <span
                      className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300"
                      data-testid={`line-gap-${b.line}`}
                      title="意图与生效不一致：访客不会得到匿名对话"
                    >
                      缺口 · 匿名未开
                    </span>
                  )}
                  <button
                    onClick={() => unbindLine(b.line)}
                    disabled={lineBusy}
                    className={`ml-auto px-2 py-1 rounded border text-xs disabled:opacity-40 ${
                      unbindArm === b.line
                        ? "border-amber-400 text-amber-700 dark:text-amber-400"
                        : "border-slate-300 dark:border-slate-700"
                    }`}
                    data-testid={`line-unbind-${b.line}`}
                  >
                    {unbindArm === b.line ? "确认解绑？" : "解绑"}
                  </button>
                </div>
              ))}
            </div>
          )}
          {lineCopilots && lineCopilots.length === 0 && (
            <div className="text-xs text-slate-400">尚无绑定——没有线会挂上副驾。</div>
          )}

          <form onSubmit={saveLineBinding} className="flex gap-2 items-center flex-wrap pt-1 border-t border-slate-200 dark:border-slate-800">
            <input aria-label="线 id"
              value={lineDraft.line}
              onChange={(e) => setLineDraft({ ...lineDraft, line: e.target.value })}
              placeholder="线 id（如 lex）"
              className="w-32 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono"
            />
            <input aria-label="部署 slug"
              value={lineDraft.agentSlug}
              onChange={(e) => setLineDraft({ ...lineDraft, agentSlug: e.target.value })}
              placeholder="公开部署 slug"
              className="w-80 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono"
            />
            <input aria-label="线配色"
              value={lineDraft.accent}
              onChange={(e) => setLineDraft({ ...lineDraft, accent: e.target.value })}
              placeholder="#1d4ed8（可选）"
              className="w-32 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono"
            />
            <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
              <input
                type="checkbox"
                checked={lineDraft.anonymous}
                onChange={(e) => setLineDraft({ ...lineDraft, anonymous: e.target.checked })}
                data-testid="line-anon-intent"
              />
              意图允许匿名
            </label>
            <button disabled={lineBusy} className="px-3 py-1.5 rounded-lg bg-accent text-white text-xs disabled:opacity-40">
              {lineBusy ? "保存中…" : "绑定/更新"}
            </button>
          </form>

          <div className="text-[11px] text-slate-400">
            出现「缺口」意味着：这条线想看匿名对话，但该部署的匿名开关（或平台匿名总开关）没开——访客点开助手只会看到「登录后开始对话」。
            去<b>该部署的「嵌入」面板</b>打开「允许匿名访客」即可；两道闸都开之后，这一行会变成「生效 匿名可聊」，缺口消失。
          </div>
        </div>
        )}
      </div>
    </div>
  );
}
