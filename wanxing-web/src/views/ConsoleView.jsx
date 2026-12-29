// Deployer console shell (refactor-console-ia, M4④ 前置): the auth gate and
// a three-tab skeleton — 我的舰队 / 我的任务 / 运维面. Every panel's behavior
// moved verbatim into views/console/*; this shell only routes. The deep-link
// contract keeps `#/console/<slug>` opening that deployment's config panel
// (fleet tab), and reserves `#/console/missions` / `#/console/ops` as tab
// routes (deployment slugs carry the packs- prefix — no collision).
import { useEffect, useState } from "react";
import { loginLogto, setOpsToken, useAuth } from "../auth.js";
import { ErrorBoundary } from "../components/ErrorBoundary.jsx";
import { ToastProvider } from "../components/Toast.jsx";
import { FleetView } from "./console/FleetView.jsx";
import { MissionsView } from "./console/MissionsView.jsx";
import { OpsView } from "./console/OpsView.jsx";
import { DevicesView } from "./console/DevicesView.jsx";
import { FleetRunnersView } from "./console/FleetRunnersView.jsx";
import { StatsView } from "./console/StatsView.jsx";
import { Input } from "../components/ui/input";
import { Button } from "../components/ui/button";

const TABS = [
  ["fleet", "我的舰队"],
  ["missions", "我的任务"],
  ["devices", "桌面机位"],
  ["runners", "调度器"],
  ["stats", "消耗"],
  ["ops", "运维面"],
];

export function ConsoleView({ focusSlug } = {}) {
  const auth = useAuth();
  const token = auth.token;
  const [draft, setDraft] = useState("");
  const [tab, setTab] = useState("fleet");

  // Reserved sub-routes switch tabs; anything else is a deployment slug deep
  // link — the fleet tab opens with that slug's config panel.
  useEffect(() => {
    if (focusSlug === "missions" || focusSlug === "ops" || focusSlug === "devices" || focusSlug === "runners" || focusSlug === "stats") setTab(focusSlug);
    else if (focusSlug) setTab("fleet");
  }, [focusSlug]);

  if (!token) {
    // 未登录不是空壳（polish-wanxing-first-visit D4）：说明控制台回答什么、
    // 登录后能做什么，并留一个离开入口；不发起任何需凭据的请求。
    return (
      <div className="max-w-md mx-auto mt-16 space-y-4" data-testid="console-login-gate">
        <h1 className="text-xl font-semibold">部署者控制台</h1>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          控制台回答四个问题：agent 现在能被人调用吗、谁在调、收了多少、它坏了吗。
        </p>
        <ul className="text-sm text-slate-600 dark:text-slate-400 space-y-1">
          <li>· 部署与暂停 agent，配置节奏、预算与模型</li>
          <li>· 查看调用记录、账单与收益</li>
          <li>· 管理允许清单、主人池与嵌入设置</li>
        </ul>
        {auth.notice && (
          <div className="rounded-lg border border-amber-400 bg-amber-50 dark:bg-amber-950 text-amber-800 dark:text-amber-200 px-4 py-3 text-sm">
            {auth.notice}
          </div>
        )}
        <Button variant="bare"
          onClick={() => loginLogto().catch((e) => alert(String(e?.message || e)))}
          className="w-full px-3 py-2.5 rounded-lg bg-accent text-white text-sm"
        >
          使用寻数账号登录（Logto）
        </Button>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          只是来用 agent？去<a className="underline" href="#/catalog">目录</a>挑一个对话，或读<a className="underline" href="#/docs">对接文档</a>。
        </p>
        <details className="text-xs text-slate-500">
          <summary className="cursor-pointer select-none">运维通道：服务凭据</summary>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setOpsToken(draft);
              setDraft("");
            }}
            className="space-y-3 pt-2"
          >
            <Input unstyled
              type="password"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="service token"
              className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm"
            />
            <Button variant="bare" className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-sm">进入</Button>
          </form>
        </details>
      </div>
    );
  }

  const fleetSlug = tab === "fleet" && focusSlug && focusSlug !== "missions" && focusSlug !== "ops" && focusSlug !== "devices" && focusSlug !== "runners" && focusSlug !== "stats" ? focusSlug : null;

  return (
    <div className="space-y-5" data-testid="console-shell">
      <div className="flex items-center gap-2 flex-wrap">
        <h1 className="text-xl font-semibold">部署者控制台</h1>
        <div className="flex gap-1 ml-2" data-testid="console-tabs">
          {TABS.map(([key, label]) => (
            <Button variant="bare"
              key={key}
              onClick={() => setTab(key)}
              className={`text-xs px-3 py-1.5 rounded-full border transition-colors ${
                tab === key
                  ? "bg-accent text-white border-transparent"
                  : "border-slate-300 dark:border-slate-700 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
              }`}
              data-testid={`console-tab-${key}`}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>
      {/* fix-wanxing-console-ux: one panel's render error must not blank the
          whole console — the boundary keeps the shell and the other tabs up.
          resetKey re-arms it when the tab or focus slug changes. */}
      <ErrorBoundary label="控制台" resetKey={`${tab}|${focusSlug ?? ""}`}>
        <ToastProvider>
          {tab === "fleet" && <FleetView focusSlug={fleetSlug} />}
          {tab === "missions" && <MissionsView />}
          {tab === "stats" && <StatsView />}
          {tab === "devices" && <DevicesView />}
          {tab === "runners" && <FleetRunnersView />}
          {tab === "ops" && <OpsView />}
        </ToastProvider>
      </ErrorBoundary>
    </div>
  );
}
