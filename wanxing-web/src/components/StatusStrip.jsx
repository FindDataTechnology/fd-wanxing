// Live status readout (wanxing-first-visitor 3.2, wanxing-first-impression 5.1):
// fed by the facade's curated public status endpoint — catalog size, 7-day
// turns, pending settlements. Two consumers: the landing's readout row and the
// footer strip. Each fetches independently and degrades independently: a
// landing that cannot read status must not blank out, and a footer outage must
// not take the landing with it. (Two same-URL requests; a shared cache is worth
// adding only if a real measurement says the first paint suffers.)
import { useEffect, useState } from "react";

const STATUS_URL = "/api/wanxing/v1/status";

/** null = not loaded yet; false = failed; object = payload. */
export function usePublicStatus() {
  const [data, setData] = useState(null);
  useEffect(() => {
    let alive = true;
    fetch(STATUS_URL)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d) => { if (alive) setData(d && typeof d === "object" ? d : false); })
      .catch(() => { if (alive) setData(false); });
    return () => { alive = false; };
  }, []);
  return data;
}

const fmt = (agg, render) => (agg?.stale || agg?.value == null ? null : render(agg.value));

/**
 * The readouts, each already rendered. An entry is null when its aggregate is
 * stale or absent — callers drop the nulls rather than printing a zero.
 *
 * "N 个 agent 在役" was a lie: the aggregate is the CATALOG SIZE, and 在役 is
 * one of七 status facts (19 listed vs 4 actually in service). It now says
 * what the number is.
 */
export function statusReadouts(data) {
  if (!data || typeof data !== "object") return [];
  return [
    fmt(data.agents, (v) => ({ value: v, label: "个 agent 已上线" })),
    fmt(data.turns7d, (v) => ({ value: v, label: "近 7 天回合" })),
    // 待结算「越少越好」：0 是常态而非新闻，不进入首访读数（D3）。未知/stale
    // 仍走 fmt 的降级路径，绝不把不可得当零。
    fmt(data.settlement_pending, (v) => (v.count > 0 ? { value: v.count, label: "结算中" } : null)),
  ].filter(Boolean);
}

/** One line of readouts, for the footer strip. */
export function statusLine(data) {
  const rows = statusReadouts(data);
  if (!rows.length) return "萬星服务运行中";
  return rows.map((r) => (r.label === "近 7 天回合" ? `近 7 天 ${r.value} 回合` : `${r.value} ${r.label}`)).join(" · ");
}

/**
 * The published API-lane settlement rate, already formatted. Returns null when
 * the payload has no finite rate (not loaded / failed / stale) — callers show an
 * honest "unreadable" line rather than a fabricated number or "unpublished"
 * (wanxing-vision-program P0). The backend sources it from the same rate the
 * settlement path bills with, so the page cannot drift from the ledger.
 */
export function rateCaliber(data) {
  const r = data?.rate;
  if (!r || r.stale || !Number.isFinite(r.per_min_usd)) return null;
  // 0 = no flat per-minute fee (pure resource billing) — a real answer, shown
  // as an explicit "free" line rather than an empty string. A null text here
  // used to be truthy to `rate ?` callers and rendered blank parentheses.
  return r.per_min_usd > 0
    ? { perMinUsd: r.per_min_usd, text: `$${r.per_min_usd.toFixed(2)} / 分钟` }
    : { perMinUsd: 0, text: "0（分钟费全免）" };
}

/**
 * The model pass-through component (wanxing resource billing). A 0 rate means
 * model cost is already inside the minute price — that is a real answer, not
 * missing data, so it returns `{ included: true }` rather than null.
 */
export function tokenCaliber(data) {
  const r = data?.token_rate;
  if (!r || r.stale || !Number.isFinite(r.per_token_usd)) return null;
  return r.per_token_usd > 0
    ? { included: false, perTokenUsd: r.per_token_usd, text: `$${(r.per_token_usd * 1_000_000).toFixed(2)} / 1M tokens` }
    : { included: true, perTokenUsd: 0, text: "已含在分钟价内" };
}

/** Compute price (cloud-style), per CPU-hour for readability. */
export function cpuCaliber(data) {
  const r = data?.cpu_rate;
  if (!r || r.stale || !Number.isFinite(r.per_cpu_sec_usd)) return null;
  return { perCpuSecUsd: r.per_cpu_sec_usd, text: `$${(r.per_cpu_sec_usd * 3600).toFixed(3)} / CPU 小时` };
}

export function StatusStrip() {
  const data = usePublicStatus();
  const live = statusReadouts(data).length > 0;
  return (
    <div data-testid="wanxing-status-strip" className="mt-8 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
      <span className={`inline-block h-1.5 w-1.5 rounded-full ${live ? "bg-emerald-500" : "bg-slate-400"}`} />
      <span>{statusLine(data)}</span>
    </div>
  );
}
