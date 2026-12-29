// FleetRunnersView (Wanxing fleet runner): read-only ops view over
// `wanxing-fleet-runner` processes registered in WANXING_FLEET_RUNNERS. The
// scheduler itself stays in FACET Fleet; this panel only shows process state,
// per-role health, restarts and the last FACET tick time.
import { useCallback, useEffect, useState } from "react";
import { authFetch } from "../../auth.js";
import { Button } from "../../components/ui/button";

function ago(ms) {
  if (!ms) return "—";
  const sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s 前`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m 前`;
  const hours = Math.round(min / 60);
  return `${hours}h 前`;
}

function roleTone(state) {
  if (state === "running") return "text-emerald-600 dark:text-emerald-400";
  if (state === "starting" || state === "doctor") return "text-amber-600 dark:text-amber-400";
  if (state === "failed" || state === "backoff") return "text-red-600 dark:text-red-400";
  return "text-slate-400";
}

function stateTone(state, reachable) {
  if (!reachable) return "text-red-600 dark:text-red-400";
  if (state === "running") return "text-emerald-600 dark:text-emerald-400";
  if (state === "degraded" || state === "starting" || state === "stopping") return "text-amber-600 dark:text-amber-400";
  return "text-slate-400";
}

export function FleetRunnersView() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await authFetch("/api/wanxing/v1/console/fleet-runners");
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
      setData(body);
      setError("");
    } catch (e) {
      setError(String(e?.message || e));
    }
  }, []);

  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), 30_000);
    return () => clearInterval(id);
  }, [load]);

  const refresh = async () => {
    setBusy(true);
    try { await load(); } finally { setBusy(false); }
  };

  const runners = data?.runners ?? [];
  const configErrors = data?.configErrors ?? [];

  return (
    <div className="space-y-4" data-testid="fleet-runners-panel">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h2 className="text-sm font-semibold">调度器（FACET Fleet Runner）</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            万星托管部署的 FACET Fleet 控制面/工作节点；调度状态机与 Goal/Work 账本由 FACET 单一内核承载。
          </p>
        </div>
        <Button variant="bare"
          onClick={() => void refresh()}
          disabled={busy}
          className="text-xs px-3 py-1.5 rounded-full border border-slate-300 dark:border-slate-700"
          data-testid="fleet-runners-refresh"
        >
          刷新
        </Button>
      </div>

      {error && (
        <div className="rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950 text-red-700 dark:text-red-300 px-4 py-2 text-sm" data-testid="fleet-runners-error">
          {error}
        </div>
      )}

      {configErrors.length > 0 && (
        <div className="rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 text-amber-800 dark:text-amber-200 px-4 py-2 text-xs space-y-1" data-testid="fleet-runners-config-errors">
          {configErrors.map((err, i) => (
            <div key={i}>{err.code}: {err.message}</div>
          ))}
        </div>
      )}

      {data === null && !error ? (
        <div className="text-sm text-slate-400 py-8 text-center">读取中…</div>
      ) : runners.length === 0 ? (
        <div className="text-sm text-slate-400 py-8 px-4 text-center rounded-lg border border-dashed border-slate-300 dark:border-slate-700 space-y-2" data-testid="fleet-runners-empty">
          <div>尚未登记 Fleet Runner。</div>
          <div className="text-xs">
            部署 <code>services/fleet-runner</code> 后，在 facade 环境变量 <code>WANXING_FLEET_RUNNERS</code> 中登记其
            <code> statusUrl</code>（示例见 docs/wanxing-fleet-runner.md）。
          </div>
        </div>
      ) : (
        <div className="space-y-3" data-testid="fleet-runners-list">
          {runners.map((runner) => {
            const status = runner.status || {};
            const roles = status.roles && typeof status.roles === "object" ? status.roles : {};
            const state = runner.reachable ? (status.state || "unknown") : "unreachable";
            return (
              <div key={runner.id} className="rounded-lg border border-slate-200 dark:border-slate-800 px-4 py-3 space-y-3" data-testid="fleet-runner-row">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-medium">{runner.label}</span>
                  <span className="text-[11px] font-mono text-slate-400">{runner.id}</span>
                  <span className="text-[11px] px-2 py-0.5 rounded-full border border-slate-300 dark:border-slate-700 text-slate-500">
                    {runner.role || "all"}
                  </span>
                  {runner.node && (
                    <span className="text-[11px] font-mono text-slate-400">node={runner.node}</span>
                  )}
                  <span className={`text-xs font-medium ml-auto ${stateTone(state, runner.reachable)}`} data-testid="fleet-runner-state">
                    {state}
                  </span>
                </div>

                {!runner.reachable ? (
                  <div className="text-xs text-red-600 dark:text-red-400">
                    无法访问状态端点：{runner.error || `HTTP ${runner.httpStatus ?? "?"}`}
                  </div>
                ) : (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {Object.values(roles).map((rs) => (
                      <div key={rs.role} className="rounded-md border border-slate-200 dark:border-slate-800 px-3 py-2 text-xs space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="font-mono">{rs.role}</span>
                          <span className={`font-medium ${roleTone(rs.state)}`}>{rs.state}</span>
                        </div>
                        <div className="text-slate-500 flex flex-wrap gap-x-3 gap-y-0.5">
                          <span>pid {rs.pid ?? "—"}</span>
                          <span>重启 {rs.restarts ?? 0}</span>
                          <span>最近 tick {rs.lastTickAt ? ago(rs.lastTickAt) : "—"}</span>
                        </div>
                        {rs.lastTick && (
                          <div className="text-slate-400 truncate">
                            {rs.lastTick.kind === "controller"
                              ? `cycle ${rs.lastTick.cycle ?? "—"} · activeGoals ${rs.lastTick.activeGoals ?? "—"} · errors ${rs.lastTick.errors ?? 0}`
                              : `tick ok=${String(rs.lastTick.ok)} · ${rs.lastTick.trigger || rs.lastTick.event || ""}`}
                          </div>
                        )}
                        {rs.lastError && (
                          <div className="text-red-600 dark:text-red-400 truncate" title={rs.lastError}>{rs.lastError}</div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                <div className="text-[11px] text-slate-400 flex flex-wrap gap-x-4">
                  <span>检查于 {ago(runner.checkedAt)}</span>
                  <span className="font-mono">{runner.statusUrl}</span>
                  {status.space && <span>space={status.space}</span>}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}