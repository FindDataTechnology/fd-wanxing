// 消耗视图 (add-stats-plane-v1 4.x): three calibers side by side — fleet
// (estimated), sub2api (billed), local (estimated). The server never merges
// calibers and neither does this view; every figure block carries its label.
// The caller-side statement card (API 调用对账) sits above the calibers
// (add-plan-requests-and-move-statement): caller economics live where
// consumption is read, and the plan-request form rides inside that card.

import { useEffect, useState } from "react";
import { authFetch } from "../../auth.js";
import { DailyChart } from "../../components/DailyChart.jsx";
import { planRequestBadge } from "./shared.jsx";
import { Input } from "../../components/ui/input";
import { Button } from "../../components/ui/button";
import { Table } from "../../components/ui/table";

const DAY_CHOICES = [1, 7, 30, 90];
const PAGE_SIZE = 10;
// Plan-request range mirrors the facade gate (console.js PLAN_REQUEST_*);
// the three tiers are suggestions only — any integer in range is accepted.
const PLAN_REQUEST_MIN = 60;
const PLAN_REQUEST_MAX = 1_000_000;
const PLAN_SUGGESTIONS = [500, 2000, 10000];
const fmtWhen = (ms) => (ms ? new Date(Number(ms)).toLocaleString("zh-CN", { hour12: false }) : "");

// Agent ids are `packs-<packId>` slugs, so the raw string spends its first six
// characters repeating the same prefix on every row — truncating at a fixed
// width then leaves every row looking identical ("packs-i262i0tuwtf9…"), which
// is the "can't tell them apart" problem this table had. Stripping the known
// prefix is what makes the distinguishing part land inside the column.
const agentLabel = (agent) => String(agent ?? "").replace(/^packs-/, "");

const fmtTok = (n) => {
  const v = Number(n) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(2) + "B";
  if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
  if (v >= 1e3) return (v / 1e3).toFixed(1) + "k";
  return String(v);
};

// token-less turns land with tokens_known=0 and 0 counts (ACP usage gap).
// A bare 0 would read as "this turn burned nothing"; the server returns
// tokens_unknown (count of such turns), so the cell can say so explicitly.
function TokCell({ row }) {
  const unknown = Number(row.tokens_unknown) || 0;
  const allUnknown = unknown > 0 && unknown >= Number(row.turns);
  return (
    <td className="text-right whitespace-nowrap">
      {allUnknown ? <span title="该组回合未上报 token 用量">—</span> : fmtTok(row.tokens_in + row.tokens_out)}
      {unknown > 0 && (
        <span
          className="ml-1 text-[10px] text-amber-600 dark:text-amber-400"
          title={`${unknown} 个回合未上报 token 用量（按 0 计，不是真实消耗）`}
          data-testid="tokens-unknown"
        >
          {allUnknown ? "token 未知" : `+${unknown} 未知`}
        </span>
      )}
    </td>
  );
}

// Paged table footer: the view used to render `rows.slice(0, 20)` and silently
// drop the rest, so a busy fleet looked complete while data was missing.
function Pager({ page, setPage, total, testid }) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (total <= PAGE_SIZE) {
    return <div className="mt-1 text-[11px] text-slate-400" data-testid={`${testid}-count`}>共 {total} 项</div>;
  }
  return (
    <div className="mt-1 flex items-center gap-2 text-[11px] text-slate-500" data-testid={`${testid}-pager`}>
      <span data-testid={`${testid}-count`}>共 {total} 项 · 第 {page + 1}/{pages} 页</span>
      <Button variant="bare"
        onClick={() => setPage(Math.max(0, page - 1))}
        disabled={page === 0}
        className="px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700 disabled:opacity-40"
        data-testid={`${testid}-prev`}
      >
        上一页
      </Button>
      <Button variant="bare"
        onClick={() => setPage(Math.min(pages - 1, page + 1))}
        disabled={page >= pages - 1}
        className="px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700 disabled:opacity-40"
        data-testid={`${testid}-next`}
      >
        下一页
      </Button>
    </div>
  );
}

function CaliberCard({ label, tone, children }) {
  const toneCls = tone === "billed"
    ? "border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950"
    : "border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-900";
  return (
    <div className={`rounded-lg border px-4 py-3 ${toneCls}`} data-testid={`stats-caliber-${label}`}>
      <div className="text-[11px] uppercase tracking-wide text-slate-500">
        {label}
      </div>
      {children}
    </div>
  );
}

// API 调用对账 (add-serving-plans 4.1, moved here by
// add-plan-requests-and-move-statement): the signed-in caller's own
// statement — identity-scoped on the server, this fetch can only ever read
// the caller's own rows — plus the plan-request form and the caller's own
// request list. The request face only opens once the statement resolved an
// identity: the ops token (403 here) has nobody to request for, and a
// billing-plane outage would fail the POST the same way it failed the read.
function StatementCard() {
  const [stmt, setStmt] = useState(null);
  const [stmtErr, setStmtErr] = useState("");
  const [reqs, setReqs] = useState(null);
  const [reqErr, setReqErr] = useState("");
  const [draft, setDraft] = useState({ limit: "", note: "" });
  const [reqBusy, setReqBusy] = useState(false);
  const [reqNote, setReqNote] = useState("");

  const loadRequests = () =>
    authFetch("/api/wanxing/v1/console/plan-requests")
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => (setReqs(d.requests ?? []), setReqErr("")))
      .catch((e) => setReqErr(String(e?.message || e)));

  const loadStatement = () =>
    authFetch("/api/wanxing/v1/console/my/statement")
      .then(async (r) => {
        if (r.status === 403) throw new Error("ops 令牌没有身份——套餐对账请用登录身份查看");
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          throw new Error(d?.error || `HTTP ${r.status}`);
        }
        return r.json();
      })
      .then((d) => {
        setStmt(d);
        setStmtErr("");
        loadRequests();
      })
      .catch((e) => setStmtErr(String(e?.message || e)));

  useEffect(() => { loadStatement(); }, []);

  const submitRequest = async (e) => {
    e.preventDefault();
    const limit = Number(draft.limit);
    if (!Number.isInteger(limit) || limit < PLAN_REQUEST_MIN || limit > PLAN_REQUEST_MAX) {
      setReqNote(`分钟上限须为 ${PLAN_REQUEST_MIN}–${PLAN_REQUEST_MAX} 的整数`);
      return;
    }
    setReqBusy(true);
    setReqNote("");
    try {
      const r = await authFetch("/api/wanxing/v1/console/plan-requests", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ limitMinutes: limit, note: draft.note }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      setDraft({ limit: "", note: "" });
      setReqNote("已提交——运维批准后申请的分钟数会追加到你的套餐上限，进度见下方「我的申请」。");
      await loadRequests();
    } catch (err) {
      setReqNote(String(err?.message || err));
    } finally {
      setReqBusy(false);
    }
  };

  const inputCls = "px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs";
  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3" data-testid="my-statement-panel">
      <h3 className="font-semibold">API 调用对账</h3>
      <div className="text-[11px] text-slate-400">即原「我的套餐」——你作为 API 调用方的对账单：套餐是平台发放的预付分钟包（找运维开通，用完可再申请补足），无套餐时按调用键余额逐分钟实扣。</div>
      {stmtErr && <div className="text-xs text-amber-600 dark:text-amber-400">对账读取失败：{stmtErr} <Button variant="bare" onClick={loadStatement} className="underline ml-1">重试</Button></div>}
      {stmt && (
        <div className="text-xs text-slate-500 space-y-1" data-testid="my-statement-body">
          {stmt.plan ? (
            <div>
              套餐上限 <b>{stmt.plan.limitMinutes}</b> 分钟 · 已用 <b>{stmt.plan.usedMinutes}</b> · 剩余 <b className="text-slate-900 dark:text-slate-100">{stmt.plan.remainingMinutes}</b>
            </div>
          ) : (
            <div>暂无套餐——API 调用按调用键余额计费。</div>
          )}
          <div>
            套餐结算 <b>{stmt.usage?.planMinutes ?? 0}</b> 分钟（{stmt.usage?.planTurns ?? 0} 回合） · 余额路径 <b>{stmt.usage?.legacyMinutes ?? 0}</b> 分钟（{stmt.usage?.legacyTurns ?? 0} 回合）
          </div>
          <div data-testid="my-statement-resources">
            {(() => {
              const inTok = stmt.usage?.apiTokensIn ?? 0;
              const outTok = stmt.usage?.apiTokensOut ?? 0;
              const tokMeasured = (stmt.usage?.apiMeasuredTurns ?? 0) > 0;
              const cpuMs = stmt.usage?.cpuMs ?? 0;
              const cpuMeasured = (stmt.usage?.cpuMeasuredTurns ?? 0) > 0;
              if (!tokMeasured && !cpuMeasured) return <>资源读数：尚无 token / CPU 回传（上游未提供）——不计为零。</>;
              const min = (stmt.usage.planMinutes ?? 0) + (stmt.usage.legacyMinutes ?? 0);
              return (
                <>
                  {tokMeasured && <>tokens <b>{fmtTok(inTok + outTok)}</b>（入 {fmtTok(inTok)} · 出 {fmtTok(outTok)}）</>}
                  {tokMeasured && cpuMeasured && " · "}
                  {cpuMeasured && <>CPU <b>{(cpuMs / 1000).toFixed(1)}s</b></>}
                  {tokMeasured && min > 0 && <> · 每计费分钟 <b>{fmtTok((inTok + outTok) / min)}</b> tokens</>}
                </>
              );
            })()}
            <div className="text-[11px] text-slate-400 mt-0.5">Token 是该回合的真实资源消耗；当前账单按 token 与 CPU 秒结算，不再按分钟。</div>
          </div>
        </div>
      )}
      {stmt && (
        <div className="border-t border-slate-200 dark:border-slate-800 pt-2 space-y-2 text-xs" data-testid="plan-request-section">
          <details data-testid="plan-request-toggle">
            <summary className="cursor-pointer select-none font-semibold">{stmt.plan ? "申请追加套餐额度" : "申请套餐"}</summary>
            <form onSubmit={submitRequest} className="pt-2 space-y-2">
              <div className="flex gap-1 flex-wrap items-center">
                <span className="text-slate-500">建议档：</span>
                {PLAN_SUGGESTIONS.map((n) => (
                  <Button variant="bare"
                    type="button"
                    key={n}
                    onClick={() => setDraft({ ...draft, limit: String(n) })}
                    className={`px-2 py-0.5 rounded-full border ${String(n) === draft.limit ? "bg-accent text-white border-transparent" : "border-slate-300 dark:border-slate-700 text-slate-500"}`}
                    data-testid={`plan-request-suggest-${n}`}
                  >
                    {n} 分钟
                  </Button>
                ))}
              </div>
              <div className="flex gap-2 flex-wrap items-center">
                <Input unstyled aria-label="自定义分钟上限"
                  value={draft.limit}
                  onChange={(e) => setDraft({ ...draft, limit: e.target.value })}
                  inputMode="numeric"
                  placeholder="或自定义分钟上限"
                  className={`w-36 font-mono ${inputCls}`}
                  data-testid="plan-request-limit"
                />
                <Input unstyled aria-label="申请备注（可选）"
                  value={draft.note}
                  onChange={(e) => setDraft({ ...draft, note: e.target.value })}
                  maxLength={200}
                  placeholder="备注：用途/预期（可选）"
                  className={`w-64 ${inputCls}`}
                  data-testid="plan-request-note"
                />
                <Button variant="bare"
                  disabled={reqBusy}
                  className="px-3 py-1.5 rounded-lg bg-accent text-white text-xs disabled:opacity-40"
                  data-testid="plan-request-submit"
                >
                  {reqBusy ? "提交中…" : "提交申请"}
                </Button>
              </div>
              {reqNote && <div className="text-amber-600 dark:text-amber-400" data-testid="plan-request-feedback">{reqNote}</div>}
              <div className="text-[11px] text-slate-400">申请只是把「找运维开通」搬进控制台：由运维审批、批准即经发放路径生效，不从调用键余额扣款；范围 {PLAN_REQUEST_MIN}–{PLAN_REQUEST_MAX} 分钟，有未决申请时也可再提。</div>
            </form>
          </details>
          <div className="space-y-1" data-testid="plan-requests-mine">
            <div className="font-semibold">我的申请</div>
            {reqErr && <div className="text-amber-600 dark:text-amber-400">申请列表读取失败（{reqErr}）</div>}
            {reqs && reqs.length === 0 && <div className="text-slate-400">暂无申请。</div>}
            {(reqs ?? []).map((r) => (
              <div key={r.ref} className="flex gap-2 items-center flex-wrap" data-testid="plan-request-row" data-status={r.status} data-ref={r.ref}>
                {planRequestBadge(r.status)}
                <span><b>{r.limitMinutes}</b> 分钟</span>
                {r.note ? <span className="text-slate-400">「{r.note}」</span> : null}
                <span className="text-slate-400">{fmtWhen(r.createdAt)}</span>
                {r.status !== "pending" && r.decidedNote ? <span className="text-slate-500">审批备注：{r.decidedNote}</span> : null}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// 常驻资源账单（add-residency-resource-billing）：内存 GB·小时 + 存储 GB·月，
// 读的是 observer 的小时/日聚合，不是逐事件。默认只展示、不扣款。
function ResourceBillCard() {
  const [bill, setBill] = useState(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let alive = true;
    authFetch("/api/wanxing/v1/console/resource-bill")
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then((d) => { if (alive) setBill(d); })
      .catch((e) => { if (alive) setErr(String(e?.message || e)); });
    return () => { alive = false; };
  }, []);
  if (err) return <div className="text-xs text-amber-600 dark:text-amber-400" data-testid="resource-bill-error">资源账单读取失败：{err}</div>;
  if (!bill) return <div className="text-xs text-slate-400" data-testid="resource-bill-loading">资源账单读取中…</div>;
  const rows = bill.agents ?? [];
  const coverage = bill.coverage ?? null;
  const have = coverage ? Object.values(coverage).reduce((s, c) => s + (c.have ?? 0), 0) : 0;
  const total = coverage ? Object.values(coverage).reduce((s, c) => s + (c.total ?? 0), 0) : 0;
  const coveragePct = total > 0 ? Math.round((have / total) * 100) : 100;
  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-2" data-testid="resource-bill">
      <div className="flex items-baseline justify-between">
        <h3 className="font-semibold">常驻资源账单（近 30 天）</h3>
        <span className="font-mono text-sm font-semibold tabular-nums">${Number(bill.totalUsd ?? 0).toFixed(4)}</span>
      </div>
      <div className="text-[11px] text-slate-400">
        内存 ${bill.memRate}/GB·小时 · 常驻 CPU ${bill.cpuRate}/CPU·小时 · 存储 ${bill.storageRate}/GB·月 · {bill.collectEnabled ? "已开扣款" : "仅展示，未扣款"}
      </div>
      <div className="text-[11px] text-slate-400" data-testid="resource-bill-coverage">
        覆盖率 {coveragePct}%，总额仅含已采样{bill.pending && bill.pending.count > 0 ? ` · 待结算 ${bill.pending.count} 笔 $${Number(bill.pending.usd ?? 0).toFixed(4)}（未结算）` : ""}
      </div>
      {rows.length === 0 ? (
        <div className="text-xs text-slate-400">尚无资源读数。</div>
      ) : (
        <div className="overflow-x-auto">
          <Table unstyled className="w-full text-xs" data-testid="resource-bill-table">
            <thead>
              <tr className="text-left text-slate-500 border-b border-slate-200 dark:border-slate-800">
                <th className="py-1 pr-3">agent</th>
                <th className="py-1 pr-3 text-right">内存 GB·h</th>
                <th className="py-1 pr-3 text-right">内存 $</th>
                <th className="py-1 pr-3 text-right">CPU 小时</th>
                <th className="py-1 pr-3 text-right">CPU $</th>
                <th className="py-1 pr-3 text-right">存储 GB·月</th>
                <th className="py-1 text-right">存储 $</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, PAGE_SIZE).map((a) => (
                <tr key={a.agent} className="border-b border-slate-100 dark:border-slate-900">
                  <td className="py-1 pr-3 font-mono">{agentLabel(a.agent)}</td>
                  <td className="py-1 pr-3 text-right font-mono tabular-nums">{a.memGbHours == null ? "未测" : a.memGbHours.toFixed(2)}</td>
                  <td className="py-1 pr-3 text-right font-mono tabular-nums">{a.memUsd == null ? "—" : `$${a.memUsd.toFixed(4)}`}</td>
                  <td className="py-1 pr-3 text-right font-mono tabular-nums">{a.cpuHours == null ? "未测" : a.cpuHours.toFixed(4)}</td>
                  <td className="py-1 pr-3 text-right font-mono tabular-nums">{a.cpuUsd == null ? "—" : `$${a.cpuUsd.toFixed(4)}`}</td>
                  <td className="py-1 pr-3 text-right font-mono tabular-nums">{a.storageGbMonth == null ? "未测" : a.storageGbMonth.toFixed(2)}</td>
                  <td className="py-1 text-right font-mono tabular-nums">{a.storageUsd == null ? "—" : `$${a.storageUsd.toFixed(4)}`}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </div>
  );
}

export function StatsView() {
  const [days, setDays] = useState(7);
  const [overview, setOverview] = useState(null);
  const [byAgent, setByAgent] = useState(null);
  const [byModel, setByModel] = useState(null);
  const [byHarness, setByHarness] = useState(null);
  const [daily, setDaily] = useState(null);
  const [err, setErr] = useState(null);
  const [agentPage, setAgentPage] = useState(0);
  const [modelPage, setModelPage] = useState(0);

  // A new window is a new dataset: stale page offsets would land past the end.
  useEffect(() => { setAgentPage(0); setModelPage(0); }, [days]);

  useEffect(() => {
    let alive = true;
    setErr(null);
    const q = `?days=${days}`;
    // 每个请求都要检查 r.ok。只对 overview 检查时，另外三路 401/503 的错误体会被
    // 当成数据：`.json()` 成功、`rows` 为 undefined，界面渲染成「窗口内无数据」——
    // 有故障却既不显示数据也不显示错误（2026-11-27 真机走查：登录后首次进消耗页
    // 全空，刷新才出数）。统一 reject，让下面的 catch 把 err 显示出来。
    const load = (path, label) =>
      authFetch(path).then((r) => {
        if (!r.ok) throw new Error(`${label} HTTP ${r.status}`);
        return r.json();
      });
    Promise.all([
      load(`/api/fleet/v1/stats/overview${q}`, "overview"),
      load(`/api/fleet/v1/stats/by-agent${q}`, "by-agent"),
      load(`/api/fleet/v1/stats/by-model${q}`, "by-model"),
      load(`/api/fleet/v1/stats/by-harness${q}`, "by-harness"),
      load(`/api/fleet/v1/stats/daily${q}`, "daily"),
    ])
      .then(([ov, ba, bm, bh, dl]) => {
        if (!alive) return;
        setOverview(ov);
        setByAgent(ba);
        setByModel(bm);
        setByHarness(bh);
        setDaily(dl);
      })
      .catch((e) => alive && setErr(String(e?.message || e)));
    return () => { alive = false; };
  }, [days]);

  const fleetRows = overview?.fleet ?? [];
  const sub2api = overview?.sub2api ?? null;
  const stale = overview?.sub2api_stale_since ?? null;
  const agentRows = byAgent?.rows ?? [];
  const modelRows = byModel?.rows ?? [];
  const agentSlice = agentRows.slice(agentPage * PAGE_SIZE, (agentPage + 1) * PAGE_SIZE);
  const modelSlice = modelRows.slice(modelPage * PAGE_SIZE, (modelPage + 1) * PAGE_SIZE);

  return (
    <section className="space-y-4" data-testid="stats-view">
      <ResourceBillCard />
      <div className="flex items-center gap-2 flex-wrap">
        <h2 className="text-base font-semibold">消耗</h2>
        <div className="flex gap-1">
          {DAY_CHOICES.map((d) => (
            <Button variant="bare"
              key={d}
              onClick={() => setDays(d)}
              className={`text-xs px-2.5 py-1 rounded-full border ${days === d ? "bg-accent text-white border-transparent" : "border-slate-300 dark:border-slate-700 text-slate-500"}`}
              data-testid={`stats-days-${d}`}
            >
              {d === 1 ? "24h" : `${d}天`}
            </Button>
          ))}
        </div>
      </div>

      <StatementCard />

      {err && (
        <div className="rounded-lg border border-amber-400 bg-amber-50 dark:bg-amber-950 text-amber-800 dark:text-amber-200 px-4 py-3 text-sm">
          统计面不可用：{err}
        </div>
      )}

      <div className="grid md:grid-cols-3 gap-3">
        <CaliberCard label="fleet · 估算（回合口径）" tone="estimated">
          {fleetRows.length === 0 && <div className="text-sm text-slate-400 py-2">窗口内无数据</div>}
          {fleetRows.map((f) => (
            <div key={`${f.source}:${f.basis}`} className="py-1">
              <div className="text-lg font-semibold tabular-nums">
                {fmtTok(f.tokens_in + f.tokens_out)} tok
              </div>
              <div className="text-xs text-slate-500">
                {f.turns} 回合 · {f.agents} agent · in {fmtTok(f.tokens_in)} / out {fmtTok(f.tokens_out)} · {f.basis}
                {Number(f.tokens_unknown) > 0 && (
                  <span className="ml-1 text-amber-600 dark:text-amber-400" title="这些回合未上报 token 用量（按 0 计，不是真实消耗）">
                    · {f.tokens_unknown} 回合 token 未知
                  </span>
                )}
              </div>
            </div>
          ))}
        </CaliberCard>
        <CaliberCard label="sub2api · 计费（钱面真源）" tone="billed">
          {!sub2api && <div className="text-sm text-slate-400 py-2">未配置或窗口内无聚合</div>}
          {sub2api && (
            <div className="py-1">
              <div className="text-lg font-semibold tabular-nums">{fmtTok(sub2api.tokens_in + sub2api.tokens_out)} tok</div>
              <div className="text-xs text-slate-500">{sub2api.requests} 请求 · {sub2api.rows} 行/天聚合 · billed</div>
              {stale && (
                <div className="text-xs text-amber-600">
                  最近成功拉取：{new Date(stale).toLocaleString()}（可能滞后）
                </div>
              )}
            </div>
          )}
        </CaliberCard>
        <CaliberCard label="local · 估算（开发机 harness）" tone="estimated">
          {(() => {
            const loc = fleetRows.find((f) => f.source === "local");
            if (!loc) return <div className="text-sm text-slate-400 py-2">无本地采集数据（collector 未跑或无新回合）</div>;
            return (
              <div className="py-1">
                <div className="text-lg font-semibold tabular-nums">{fmtTok(loc.tokens_in + loc.tokens_out)} tok</div>
                <div className="text-xs text-slate-500">{loc.turns} 回合 · estimated</div>
              </div>
            );
          })()}
        </CaliberCard>
      </div>

      {/* Stacked full-width, not a two-up grid: agent ids and model ids are
          long slugs, and half a card was what forced them into unreadable
          prefixes. These two tables are the ones people read row by row. */}
      <div className="space-y-3">
        <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
          <div className="text-xs font-semibold text-slate-500 mb-2">按 agent（fleet/local 口径）</div>
          {/* full-width scroll: the agent id is the one field that cannot be
              shortened without losing meaning, so the table is allowed to be
              wider than the half-column card and scroll horizontally instead
              of squeezing that column to an unreadable prefix. */}
          <div className="overflow-x-auto">
          {/* table-fixed + colgroup: column widths must be a property of the
              layout. Under auto layout they track content even when every cell
              truncates (measured: 口径 came out 195px vs 188px for two value
              lengths), which leaves headers and rows misaligned. */}
          <Table unstyled className="w-full min-w-[34rem] table-fixed text-sm tabular-nums" data-testid="stats-by-agent">
            <colgroup>
              <col className="w-[38%]" /><col className="w-[22%]" /><col className="w-[6rem]" /><col className="w-[4.5rem]" /><col className="w-[5.5rem]" />
            </colgroup>
            <thead>
              <tr className="text-left text-xs text-slate-400">
                <th className="py-1">agent</th><th>pack</th><th>口径</th><th className="text-right">回合</th><th className="text-right">tokens</th>
              </tr>
            </thead>
            <tbody>
              {agentSlice.map((r) => (
                <tr key={`${r.agent}|${r.pack}|${r.source}|${r.basis}`} className="border-t border-slate-100 dark:border-slate-800 align-top">
                  {/* break-all: a long slug wraps inside the column so the
                      distinguishing tail stays visible; truncate would hide it
                      behind the shared `packs-` prefix. */}
                  <td className="py-1 pr-2 font-mono text-xs break-all" title={r.agent}>{agentLabel(r.agent)}</td>
                  <td className="pr-2 text-slate-500 font-mono text-xs break-all" title={r.pack || ""}>{r.pack || "—"}</td>
                  {/* 口径 keeps its full value: short, fixed vocabulary, and
                      truncating it reintroduces the unreadable-column problem. */}
                  <td className="pr-2 text-xs whitespace-nowrap" title={`${r.source}/${r.basis}`}>{r.source}/{r.basis}</td>
                  <td className="text-right whitespace-nowrap">{r.turns}</td>
                  <TokCell row={r} />
                </tr>
              ))}
              {agentRows.length === 0 && (
                <tr><td colSpan={5} className="py-2 text-slate-400">窗口内无数据</td></tr>
              )}
            </tbody>
          </Table>
          </div>
          <Pager page={agentPage} setPage={setAgentPage} total={agentRows.length} testid="stats-by-agent" />
        </div>
        <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
          <div className="text-xs font-semibold text-slate-500 mb-2">按模型</div>
          <div className="overflow-x-auto">
          <Table unstyled className="w-full min-w-[26rem] table-fixed text-sm tabular-nums" data-testid="stats-by-model">
            <colgroup>
              <col className="w-[44%]" /><col className="w-[6.5rem]" /><col className="w-[4.5rem]" /><col className="w-[5.5rem]" />
            </colgroup>
            <thead>
              <tr className="text-left text-xs text-slate-400">
                <th className="py-1">model</th><th>口径</th><th className="text-right">回合</th><th className="text-right">tokens</th>
              </tr>
            </thead>
            <tbody>
              {modelSlice.map((r) => (
                <tr key={`${r.model}|${r.source}|${r.basis}`} className="border-t border-slate-100 dark:border-slate-800 align-top">
                  <td className="py-1 pr-2 font-mono text-xs break-all" title={r.model || ""}>{r.model || "（fleet 事件未带模型）"}</td>
                  <td className="pr-2 text-xs whitespace-nowrap" title={`${r.source}/${r.basis}`}>{r.source}/{r.basis}</td>
                  <td className="text-right whitespace-nowrap">{r.turns}</td>
                  <TokCell row={r} />
                </tr>
              ))}
              {modelRows.length === 0 && (
                <tr><td colSpan={4} className="py-2 text-slate-400">窗口内无数据</td></tr>
              )}
            </tbody>
          </Table>
          </div>
          <Pager page={modelPage} setPage={setModelPage} total={modelRows.length} testid="stats-by-model" />
        </div>
        <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
          <div className="text-xs font-semibold text-slate-500 mb-2">按 harness（声明/实际一致性见舰队卡）</div>
          <div className="overflow-x-auto">
          <Table unstyled className="w-full min-w-[30rem] table-fixed text-sm tabular-nums" data-testid="stats-by-harness">
            <colgroup>
              <col className="w-[40%]" /><col className="w-[4.5rem]" /><col className="w-[4.5rem]" /><col className="w-[7rem]" />
            </colgroup>
            <thead>
              <tr className="text-left text-xs text-slate-400">
                <th className="py-1">harness</th><th className="text-right">回合</th><th className="text-right">tokens</th><th className="text-right">成功/失败</th>
              </tr>
            </thead>
            <tbody>
              {(byHarness?.rows ?? []).map((r) => (
                <tr key={r.harness} className="border-t border-slate-100 dark:border-slate-800 align-top">
                  <td className="py-1 pr-2 font-mono text-xs break-all">{r.harness || "（未知）"}</td>
                  <td className="text-right whitespace-nowrap">{r.turns}</td>
                  <td className="text-right whitespace-nowrap">{fmtTok(r.tokens_in + r.tokens_out)}</td>
                  <td className="text-right whitespace-nowrap">{r.ok_turns}/{r.error_turns}</td>
                </tr>
              ))}
              {(byHarness?.rows ?? []).length === 0 && (
                <tr><td colSpan={4} className="py-2 text-slate-400">窗口内无数据</td></tr>
              )}
            </tbody>
          </Table>
          </div>
        </div>
      </div>

      <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
        {/* polish-wanxing-console: one series per caliber (source/basis) —
            the calibers stay separate, never merged into a single bar. */}
        <div className="text-xs font-semibold text-slate-500 mb-2">每日序列（口径分列）</div>
        {(daily?.fleet ?? []).length === 0 ? (
          <div className="text-sm text-slate-400 py-2" data-testid="stats-daily">窗口内无数据</div>
        ) : (
          <DailyChart rows={daily.fleet} />
        )}
      </div>
    </section>
  );
}
