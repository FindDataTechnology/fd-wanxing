// Four hash-routed views (intro / catalog / docs / console) — deliberately no
// router dependency: the face is four pages, not an app tree. The intro is
// the default landing (`#/`); the catalog lives at `#/catalog`.
// 页脚分域（add-console-session-continuity，grill Q1=1b）：三个内容视图渲染
// 家族页脚（品牌区 + 联系 + 平台体系阶梯 + 入口 + 使命句 + 两条备案，见
// upgrade-wanxing-footer）；控制台是工具面，只渲染一行合规条（© + 双备案）。
// 导航随登录态切换（Q2=3a/Q11）：未登录 =「登录」直发 PKCE；已登录 =
// 「控制台」+ 邮箱·退出 chip。联系与备案是事实常量，站点无 i18n。
import { lazy, Suspense, useEffect, useState } from "react";
import { IntroView } from "./views/IntroView.jsx";
import { CatalogView } from "./views/CatalogView.jsx";
import { DocsView } from "./views/DocsView.jsx";
import { EmbedView } from "./views/EmbedView.jsx";
import { SiteCopilot } from "./components/SiteCopilot.jsx";
import { LineLadder } from "./components/LineLadder.jsx";
import { SiteMark } from "./components/SiteMark.jsx";
import { StatusStrip } from "./components/StatusStrip.jsx";
import { loginLogto, signOut, useAuth } from "./auth.js";
import { Button } from "./components/ui/button";

// polish-wanxing-console: the authenticated-heavy views code-split — the
// initial bundle (intro landing, catalog, docs, embed) excludes their code.
// The public faces and the embed widget stay static: no extra round-trip on
// first paint or inside a host iframe.
const ConsoleView = lazy(() => import("./views/ConsoleView.jsx").then((m) => ({ default: m.ConsoleView })));
const ChatView = lazy(() => import("./views/ChatView.jsx").then((m) => ({ default: m.ChatView })));
const CollectionsView = lazy(() => import("./views/CollectionsView.jsx").then((m) => ({ default: m.CollectionsView })));
const BundleView = lazy(() => import("./views/BundleView.jsx").then((m) => ({ default: m.BundleView })));
const AgentDetailView = lazy(() => import("./views/AgentDetailView.jsx").then((m) => ({ default: m.AgentDetailView })));

const VIEWS = { "#/": IntroView, "#/catalog": CatalogView, "#/docs": DocsView, "#/console": ConsoleView, "#/chat": ChatView, "#/collections": CollectionsView, "#/bundle": BundleView, "#/embed": EmbedView, "#/agent": AgentDetailView };

// Skeleton matching the main column's rhythm — a lazy chunk's first
// navigation shows this, never a blank flash.
function ViewFallback() {
  return (
    <div className="space-y-4 animate-pulse" aria-hidden="true">
      <div className="h-6 w-40 rounded bg-slate-200 dark:bg-slate-800" />
      <div className="h-24 rounded-xl bg-slate-200 dark:bg-slate-800" />
      <div className="h-24 rounded-xl bg-slate-200 dark:bg-slate-800" />
    </div>
  );
}

const CONTACT_EMAIL = "1253774197@qq.com";
const CONTACT_PHONE = "17753221425";
const CONTACT_PHONE_TEL = "tel:+8617753221425";
const ICP_FILING = { label: "粤ICP备2026118740号-1", href: "https://beian.miit.gov.cn/" };
const MPS_FILING = {
  label: "粤公网安备44030002016558号",
  href: "https://beian.mps.gov.cn/#/query/webSearch?code=44030002016558",
};
const LINE_PAGE = "https://www.finddatatech.cloud/zh/products/constellation/";
const SOLUTIONS_PAGE = "https://www.finddatatech.cloud/zh/domains/";
const ENTRIES = [
  { label: "介绍", href: "#/" },
  { label: "目录", href: "#/catalog" },
  { label: "文档", href: "#/docs" },
  { label: "集合", href: "#/collections" },
  { label: "控制台", href: "#/console" },
];

const linkCls = "text-slate-600 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100";

function ComplianceLine() {
  return (
    <footer data-testid="wanxing-compliance-line" className="border-t border-slate-200 dark:border-slate-800">
      <div className="max-w-5xl mx-auto px-4 py-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-slate-500 dark:text-slate-400">
        <span>© 2026 寻数（FindData）· 万星 Constellation</span>
        <a className="hover:text-slate-900 dark:hover:text-slate-100" href={ICP_FILING.href} target="_blank" rel="noopener noreferrer">
          {ICP_FILING.label}
        </a>
        <a className="hover:text-slate-900 dark:hover:text-slate-100" href={MPS_FILING.href} target="_blank" rel="noopener noreferrer">
          {MPS_FILING.label}
        </a>
      </div>
    </footer>
  );
}

function FamilyFooter() {
  return (
    <footer data-testid="wanxing-footer" className="border-t border-slate-200 dark:border-slate-800">
      <div className="max-w-5xl mx-auto px-4 py-10">
        <div className="grid gap-8 md:grid-cols-3">
          <div>
            <div className="flex items-center gap-2.5">
              <SiteMark chars="万星" size="lg" />
              <span className="text-base font-semibold">万星 Constellation</span>
            </div>
            <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">
              把 Agent 部署到云端、持续运行，并与人和其它 Agent 交互的 Agent 云端平台
            </p>
            <h3 className="mt-6 text-xs font-medium text-slate-500 dark:text-slate-400">联系</h3>
            <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
              <a className="hover:text-slate-900 dark:hover:text-slate-100" href={`mailto:${CONTACT_EMAIL}`}>
                {CONTACT_EMAIL}
              </a>
              <span className="mx-1.5">·</span>
              <a className="hover:text-slate-900 dark:hover:text-slate-100" href={CONTACT_PHONE_TEL}>
                {CONTACT_PHONE}
              </a>
            </p>
          </div>
          <div>
            <h3 className="text-xs font-medium text-slate-500 dark:text-slate-400">寻数平台体系</h3>
            <div className="mt-2.5">
              <LineLadder />
            </div>
          </div>
          <div>
            <h3 className="text-xs font-medium text-slate-500 dark:text-slate-400">入口</h3>
            <ul className="mt-2.5 space-y-1.5 text-sm">
              {ENTRIES.map((e) => (
                <li key={e.href}>
                  <a className={linkCls} href={e.href}>
                    {e.label}
                  </a>
                </li>
              ))}
              <li>
                <a className={linkCls} href={SOLUTIONS_PAGE} target="_blank" rel="noopener noreferrer">
                  官网 · 领域解决方案
                </a>
              </li>
              <li>
                <a className={linkCls} href={LINE_PAGE} target="_blank" rel="noopener noreferrer">
                  官网 · 万星 Constellation
                </a>
              </li>
            </ul>
          </div>
        </div>
        <p className="mt-8 text-sm text-slate-600 dark:text-slate-400">
          让个人和组织从现在开始构建自己的多智能体协同体系。
        </p>
        <StatusStrip />
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-slate-200 pt-4 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
          <span>© 2026 寻数（FindData）· 万星 Constellation</span>
          <a className="hover:text-slate-900 dark:hover:text-slate-100" href={ICP_FILING.href} target="_blank" rel="noopener noreferrer">
            {ICP_FILING.label}
          </a>
          <a className="hover:text-slate-900 dark:hover:text-slate-100" href={MPS_FILING.href} target="_blank" rel="noopener noreferrer">
            {MPS_FILING.label}
          </a>
        </div>
      </div>
    </footer>
  );
}

export function App() {
  const [hash, setHash] = useState(window.location.hash || "#/");
  const auth = useAuth();
  useEffect(() => {
    const on = () => setHash(window.location.hash || "#/");
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  // Deep link (agent-service-config / add-agent-chat-lane): `#/console/<slug>`
  // lands on the console with that deployment's service-config panel open
  // (the 壹座 pack detail's "去配置" points here); `#/chat/<slug>` is the
  // visitor conversation page; `#/embed/<slug>` is the embeddable copilot
  // widget (add-embed-copilot-lane) — its slug may carry a ?query of theme
  // parameters, which the view parses itself.
  const [viewKey, focusSlug] = (() => {
    const m = hash.match(/^(#\/(?:console|catalog|docs|chat|collections|bundle|embed|agent))(\/([^?]+))?/);
    return m ? [m[1], m[3] ? decodeURIComponent(m[3]) : null] : [hash, null];
  })();
  const View = VIEWS[viewKey] ?? IntroView;
  // The embed widget is a bare surface: no site header, nav, or footer — the
  // host page owns the chrome and the iframe owns only the widget.
  if (viewKey === "#/embed") return <EmbedView focusSlug={focusSlug} />;
  const tab = (h, label) => (
    <a
      href={h}
      className={`px-3 py-1.5 rounded-md text-sm transition-colors ${
        (VIEWS[viewKey] ? viewKey === h : h === "#/")
          ? "bg-accent text-white"
          : "hover:bg-slate-200 dark:hover:bg-slate-800"
      }`}
    >
      {label}
    </a>
  );
  const onLogin = () => loginLogto().catch((e) => alert(String(e?.message || e)));
  return (
    <div className="min-h-screen flex flex-col">
      <header className="border-b border-slate-200 dark:border-slate-800">
        <div className="max-w-5xl mx-auto px-4 py-4 flex flex-wrap items-center gap-x-4 gap-y-2">
          <a href="#/" className="flex items-center gap-2.5 text-lg font-semibold tracking-wide">
            <SiteMark chars="萬" size="md" />
            万星
          </a>
          <span className="text-sm text-slate-500">Agent 云端平台 · 部署、运行与交互</span>
          <nav className="ml-auto flex gap-1 items-center">
            {tab("#/", "介绍")}
            {tab("#/catalog", "目录")}
            {tab("#/docs", "文档")}
            {/* 集合入口（sharpen-wanxing-first-impression）：视图自带登录门，所以入口
                不随登录态隐藏——只有点开部署向导才发现的功能等于不存在。 */}
            {tab("#/collections", "集合")}
            {auth.signedIn ? (
              tab("#/console", "控制台")
            ) : (
              <Button variant="bare"
                onClick={onLogin}
                className="px-3 py-1.5 rounded-md text-sm transition-colors hover:bg-slate-200 dark:hover:bg-slate-800"
              >
                登录
              </Button>
            )}
            {auth.signedIn && (
              <span className="ml-2 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                {auth.email && <span className="hidden sm:inline">{auth.email}</span>}
                <Button variant="bare"
                  onClick={() => void signOut()}
                  className="underline hover:text-slate-900 dark:hover:text-slate-100"
                >
                  退出
                </Button>
              </span>
            )}
          </nav>
        </div>
      </header>
      <main className="max-w-5xl mx-auto px-4 py-6 w-full flex-1">
        <Suspense fallback={<ViewFallback />}>
          <View focusSlug={viewKey === "#/console" || viewKey === "#/chat" || viewKey === "#/bundle" || viewKey === "#/agent" ? focusSlug : undefined} />
        </Suspense>
      </main>
      {viewKey === "#/console" ? <ComplianceLine /> : <FamilyFooter />}
      {/* 站点接待副驾（line-reception-teams 2.3）：内容视图挂，控制台/嵌入件不挂。 */}
      {viewKey !== "#/console" && viewKey !== "#/embed" && <SiteCopilot viewKey={viewKey} />}
    </div>
  );
}
