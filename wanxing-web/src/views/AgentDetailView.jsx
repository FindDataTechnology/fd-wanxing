// Agent detail view (wanxing-first-visitor 4.1): the catalog card's click-through.
// Two reads, one per source of truth (root-cause-catalog-fanout):
//   · the catalog row, narrowed by `?slug=` — status, turns7d, curation, the
//     pillar facts (toolFace / memory) and chatability, i.e. everything the
//     grid also shows, so the two faces cannot disagree;
//   · the agent card — skills WITH their descriptions, the published version
//     and the declared example prompts, none of which the catalog list carries
//     faithfully (it reduces skills to names).
// The view used to enumerate the whole catalog (one paged request) to locate
// a single agent.
//
// wanxing-first-impression 4.x: the page is organized as three parts — what it
// is / how it is doing now / how to reach it — and the reason a visitor cannot
// chat is stated in words rather than implied by a grayed control.
import { useEffect, useState } from "react";
import { factOf, badgeFor } from "../status-facts.js";
import { label, isTranslated, categoryLabel } from "../labels.js";
import { WANXING_BASE } from "../components/A2aSample.jsx";
import { Button } from "../components/ui/button";


// One copy-pasteable call for THIS agent: the shared sample writes
// <agentSlug>, which leaves the reader editing before it runs. Here the slug is
// already in the route (wanxing-first-impression 4.1).
// ── 三支柱（openspec unify-pillar-surfaces 4.3） ────────────────────────────
// The machine face already carries the contract facts: the catalog entry grew
// `toolFace` (per-role narrowed tool names) and `memory` (declared axes) in the
// same change, and both ride `entry.metadata` server-side. This page renders
// them — and nothing else. Two rules that are not cosmetic:
//
//   · Absent key reads as an explicit 「未声明」, never as a silently empty box.
//     The spec pins three states (有值 / 未声明 / 已声明未实例化); collapsing
//     "not declared" into "declared but empty" is the drift this change exists
//     to stop.
//   · No prose here. The charter text (`memory.guidance`) is deliberately not
//     part of the catalog payload, so there is nothing to render even if we
//     wanted to — keep it that way (anonymous face).
const AXIS_TITLES = { store: "存放", read: "读取", write: "写入", process: "加工" };

// The catalog row owns the STATE fields (the grid renders those, so the detail
// must not disagree with the card clicked to get here); the agent card owns the
// fields the list cannot carry faithfully — skills WITH descriptions, the
// published version, the declared examples. A plain `{...card, ...row}` would
// let the list's name-only `skills` overwrite the card's described ones.
export const DETAIL_STATE_FIELDS = [
  "status", "status_as_of", "turns7d", "category", "featured", "cluster",
  "chatable", "toolFace", "memory", "external_systems",
];

export function mergeDetail(row, card) {
  const merged = { ...(row ?? {}), ...(card ?? {}) };
  if (row) {
    for (const k of DETAIL_STATE_FIELDS) {
      if (row[k] !== undefined) merged[k] = row[k];
    }
  }
  return merged;
}

// A failed read is not a missing agent. Only "catalog answered 200 with no
// row AND the card is 404" means the agent is really gone; every other
// outcome (401/403/5xx/network) is an error the visitor can retry.
export function detailOutcome(rowRes, cardRes) {
  const row = rowRes?.ok ? rowRes.data : null;
  const card = cardRes?.ok ? cardRes.data : null;
  if (row || card) return { kind: "agent", agent: mergeDetail(row, card) };
  if (rowRes?.ok === true && cardRes?.status === 404) return { kind: "missing" };
  const status = rowRes && rowRes.ok === false ? rowRes.status : cardRes?.status ?? 0;
  return { kind: "error", status };
}

/**
 * The deployment's external-system requirements (surface-connector-requirements
 * -in-wanxing). Three facts, three different sentences, and none may impersonate
 * another:
 *
 *   absent facts      → 未声明（the pack declares no connector bindings AT ALL）
 *   all wired         → 需求 N · 已接通 N, no gap rows
 *   gaps              → the rows, with 必需/可选 spelled out
 *
 * The flagship trap is `optional`: paas never mints an optional binding by
 * design, so an all-optional gap can never be closed. Reporting it in the same
 * voice as a required gap would send a deployer to fix something that cannot
 * change.
 */
export function ExternalSystemsSection({ facts, fixUrl = null }) {
  const declared = facts && typeof facts === "object" && Number.isFinite(Number(facts.declared));
  const missing = declared && Array.isArray(facts.missing) ? facts.missing : [];
  const requiredGaps = missing.filter((row) => !row?.optional).length;

  return (
    <section className="space-y-1.5" data-testid="detail-external-systems">
      <h2 className="text-xs font-medium text-slate-500 dark:text-slate-400">外部系统</h2>
      {!declared ? (
        <p className="text-xs text-slate-400" data-testid="detail-external-systems-undeclared">
          未声明：这个包没有声明连接器绑定。
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="text-xs text-slate-600 dark:text-slate-400" data-testid="detail-external-systems-count">
              需求 {facts.required} · 已接通 {facts.wired}
            </span>
            {missing.length > 0 && (
              <span
                className={`text-xs px-1.5 py-0.5 rounded ${
                  requiredGaps > 0
                    ? "bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300"
                    : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400"
                }`}
                data-testid="detail-external-systems-gaps"
                data-required-gaps={requiredGaps}
              >
                {requiredGaps > 0 ? `缺 ${requiredGaps} 条必需` : "只缺可选项"}
              </span>
            )}
          </div>
          {missing.length > 0 && (
            <ul className="space-y-1" data-testid="detail-external-systems-missing">
              {missing.map((row) => (
                <li
                  key={row?.key}
                  className="flex items-center gap-2 text-xs"
                  data-testid="detail-external-systems-gap"
                  data-key={row?.key}
                  data-optional={row?.optional ? "1" : "0"}
                >
                  <code className="font-mono text-slate-600 dark:text-slate-300">{row?.key}</code>
                  <span className="text-slate-400">{row?.optional ? "可选" : "必需"}</span>
                </li>
              ))}
            </ul>
          )}
          {missing.length > 0 && fixUrl && (
            <a className="text-xs underline text-accent" href={fixUrl} data-testid="detail-external-systems-fix">
              去凭据修复面 →
            </a>
          )}
          {missing.some((row) => row?.optional) && (
            <p className="text-xs text-slate-400" data-testid="detail-external-systems-optional-hint">
              可选绑定不会在部署时铸造，修不修都不影响部署能否跑。
            </p>
          )}
        </>
      )}
    </section>
  );
}

export function pillarSectionsOf(agent) {
  const face = agent?.toolFace && typeof agent.toolFace === "object" ? agent.toolFace : null;
  const mem = agent?.memory && typeof agent.memory === "object" ? agent.memory : null;

  const groups = face
    ? Object.entries(face).map(([server, tools]) => ({
        server,
        tools: Array.isArray(tools) ? tools.map(String) : [],
      }))
    : [];

  // 四轴白名单，不是「遍历所有键」：机器面已经剥过一次 guidance，但这一层
  // 不该依赖上游剥得对——任何未知键（章程原文、未来新增的散文字段）一律不渲染。
  const axes = [];
  for (const axis of ["store", "read", "write", "process"]) {
    const value = mem?.[axis];
    if (value === undefined) continue;
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) axes.push({ axis, key: `${axis}.${k}`, value: String(v) });
    } else {
      axes.push({ axis, key: axis, value: String(value) });
    }
  }

  // Dashboard (design D8). A single-agent deployment has no team runtime, so
  // this section NEVER renders runtime values — it states whether the pack
  // declares a team console and what to do about it:
  //   · declared            -> the console belongs to the team face; stand the
  //                            pack up as a fleet to use it (link to the
  //                            template instantiation path)
  //   · absent + has a fleet -> the pack carries team formation but declares no
  //                            console: build the team and the board can be
  //                            declared on a later version
  //   · absent + no fleet    -> the pack carries no team formation at all, so
  //                            there is no team board to point at. This is the
  //                            SHARP wording, and it needs the `fleet` flag
  //                            (pillar-surfaces D8): a hedge that is true in
  //                            both cases teaches the reader nothing.
  const consoleDecl = agent?.console && typeof agent.console === "object" ? agent.console : null;
  const consoleBlocks = Array.isArray(consoleDecl?.blocks) ? consoleDecl.blocks.map(String) : [];
  const hasFleet = agent?.fleet === true;
  const dashboard = {
    key: "dashboard",
    title: "看板",
    state: consoleDecl ? "team" : "undeclared",
    hasFleet,
    headline: typeof consoleDecl?.headline === "string" ? consoleDecl.headline : null,
    blocks: consoleBlocks,
    teamText: "该看板属团队面：以这个包建队后，在团队控制台按声明的块查看。",
    undeclaredText: hasFleet
      ? "本包含有团队编制，但未声明团队看板。单 agent 部署不伪造看板——建队后可在此查看团队自己的控制台。"
      : "本包不含团队编制，也没有团队看板——它只交付这一个 agent。看板属团队面，单 agent 部署不伪造。",
  };

  return [
    {
      key: "toolkit",
      title: "工具面",
      state: groups.length > 0 ? "present" : "undeclared",
      groups,
      undeclaredText: "本包未声明岗位级工具收窄——工具面按包级 allowTools 生效。",
    },
    {
      key: "memory",
      title: "记忆",
      state: axes.length > 0 ? "present" : "undeclared",
      axes,
      // 只声明了章程、四轴全跟平台默认的包，机器面刻意不带 axes（无散文、
      // 不发空壳）——这里必须说清「未声明轴」不等于「没有记忆」。
      undeclaredText: "本包未声明记忆四轴——沿用平台默认（章程原文只在需要身份的面可见）。",
    },
    dashboard,
  ];
}

function curlFor(slug) {
  return `curl -X POST "${WANXING_BASE}/api/wanxing/v1/a2a/${slug}" \\
  -H "Authorization: Bearer sk-xxxx" \\
  -H "Idempotency-Key: my-ticket-001" \\
  -H "Content-Type: application/json" \\
  -d '{
    "jsonrpc": "2.0", "id": 1,
    "method": "message/send",
    "params": { "message": {
      "role": "user",
      "parts": [{ "kind": "text", "text": "你好" }]
    }}
  }'`;
}

// The embed surface for THIS agent. `copilot.js` resolves an agent by its LINE
// binding (data-line), not by slug — so a slug-addressed snippet would be a
// lie. The direct iframe route is the one契约 that is per-agent today (see
// docs: "直连 …/#/embed/<agentSlug> 仍然可用"), so that is what we print.
const embedFor = (slug) => `<iframe src="${WANXING_BASE}/#/embed/${slug}"\n        style="width:380px;height:560px;border:0" title="万星助手"></iframe>`;

// turns7d is null when the usage ledger could not be read — an unknown count,
// not a zero. Never let `?? 0` fabricate an honest-looking number.
export function activityText(turns7d) {
  return turns7d == null ? "近 7 天回合数未知" : `近 7 天 ${turns7d} 回合`;
}

export function AgentDetailView({ focusSlug }) {
  const [agent, setAgent] = useState(null); // entry object once found
  const [err, setErr] = useState(null); // { status } when the read failed
  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);
  const [copied, setCopied] = useState("");

  useEffect(() => {
    let live = true;
    setLoading(true);
    setErr(null);
    setAgent(null);
    const rowReq = fetch(`/api/wanxing/v1/agents?page_size=1&slug=${encodeURIComponent(focusSlug)}`)
      .then(async (r) => (r.ok ? { ok: true, status: r.status, data: ((await r.json()).agents ?? [])[0] ?? null } : { ok: false, status: r.status }))
      .catch(() => ({ ok: false, status: 0 })); // network failure, not "missing"
    const cardReq = fetch(`/api/wanxing/v1/a2a/${encodeURIComponent(focusSlug)}/.well-known/agent-card.json`)
      .then(async (r) => (r.ok ? { ok: true, status: r.status, data: await r.json() } : { ok: false, status: r.status }))
      .catch(() => ({ ok: false, status: 0 }));
    Promise.all([rowReq, cardReq])
      .then(([rowRes, cardRes]) => {
        if (!live) return;
        const outcome = detailOutcome(rowRes, cardRes);
        if (outcome.kind === "agent") setAgent({ slug: focusSlug, ...outcome.agent });
        else if (outcome.kind === "error") setErr({ status: outcome.status });
      })
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [focusSlug, reloadKey]);

  const copy = (what, text) => {
    navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(what);
        setTimeout(() => setCopied(""), 1500);
      },
      () => {},
    );
  };

  if (loading) {
    return (
      <div className="space-y-3" data-testid="agent-detail-loading">
        <div className="h-6 w-40 rounded bg-slate-100 dark:bg-slate-800 animate-pulse" />
        <div className="h-4 w-full rounded bg-slate-100 dark:bg-slate-800 animate-pulse" />
        <div className="h-4 w-2/3 rounded bg-slate-100 dark:bg-slate-800 animate-pulse" />
      </div>
    );
  }
  if (err) {
    return (
      <div className="rounded-xl border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 px-4 py-3 text-sm" data-testid="agent-detail-error">
        {err.status === 401 || err.status === 403
          ? `无权查看这个 agent（HTTP ${err.status}）——请先登录，或确认你有访问权限。`
          : err.status
            ? `加载这个 agent 失败（HTTP ${err.status}）——这不是「不存在」，可以重试。`
            : "加载这个 agent 失败（网络错误）——这不是「不存在」，可以重试。"}
        <Button variant="bare" type="button" onClick={() => setReloadKey((k) => k + 1)} data-testid="agent-detail-retry" className="ml-2 underline">重试</Button>
        <a className="ml-2 underline text-slate-500" href="#/catalog">回目录</a>
      </div>
    );
  }
  if (!agent) {
    return (
      <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-4 py-3 text-sm" data-testid="agent-detail-missing">
        没有找到这个 agent——它可能已下线或转入私有。
        <a className="ml-2 underline" href="#/catalog">回目录看看</a>
      </div>
    );
  }

  const fact = badgeFor(factOf({ status: agent.status, health: agent.health }));
  const pillars = pillarSectionsOf(agent);
  const paused = fact.fact === "paused";
  const chatEntry = agent.chatable === true && !paused;
  const examples = agent.examples ?? [];
  const skills = agent.skills ?? [];
  // Visibility in words (4.2): the visitor should never have to infer WHY the
  // chat entry is missing from a grayed-out button.
  const visibility = paused
    ? "已暂停：部署者停了这个 agent，恢复后访客才能对话。"
    : !agent.chatable
      ? "未对访客开放对话：部署者未开访客额度或平台补贴未开启。API 调用不受影响。"
      : "公开：可经 A2A 用你的调用键直接调用；访客对话需登录。";

  return (
    <div className="space-y-8 text-sm leading-relaxed" data-testid={`agent-detail-${agent.slug}`}>
      <p className="text-xs"><a className="underline text-slate-500" href="#/catalog">← 目录</a></p>

      {/* ── 1. 它是什么 ─────────────────────────────────────────────── */}
      <section className="space-y-2">
        <div className="flex items-baseline gap-2 flex-wrap">
          <h1 className="text-xl font-semibold">{agent.name ?? agent.slug}</h1>
          <span className="text-xs text-slate-400">v{agent.version ?? "?"}</span>
          {agent.category && (
            <span className="text-xs px-1.5 py-0.5 rounded bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300">{categoryLabel(agent.category)}</span>
          )}
        </div>
        <p className="text-slate-600 dark:text-slate-400">{agent.description ?? "—"}</p>
        {(agent.tags ?? []).length > 0 && (
          <div className="flex flex-wrap gap-1">
            {agent.tags.map((t) => (
              <span
                key={t}
                className="text-xs px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400"
                title={isTranslated(t) ? `标签：${t}` : undefined}
              >
                {label(t)}
              </span>
            ))}
          </div>
        )}
        {skills.length > 0 && (
          <div>
            <h2 className="text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">技能</h2>
            <ul className="list-disc pl-5 text-slate-600 dark:text-slate-400">
              {skills.map((sk, i) => (
                <li key={i}>
                  {typeof sk === "string" ? sk : sk?.name ?? sk?.id}
                  {typeof sk === "object" && sk?.description ? <span className="text-slate-400"> — {sk.description}</span> : null}
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {/* ── 1.5 三支柱（unify-pillar-surfaces 4.3） ─────────────────── */}
      <section className="space-y-3" data-testid="detail-pillars">
        <h2 className="text-xs font-medium text-slate-500 dark:text-slate-400">团队能力面</h2>
        {pillars.map((sec) => (
          <div key={sec.key} className="space-y-1.5" data-testid={`detail-${sec.key}`}>
            <h3 className="text-xs font-medium text-slate-500 dark:text-slate-400">{sec.title}</h3>
            {sec.state === "undeclared" ? (
              <p className="text-xs text-slate-400" data-testid={`detail-${sec.key}-undeclared`}>{sec.undeclaredText}</p>
            ) : sec.key === "toolkit" ? (
              <div className="space-y-1">
                {sec.groups.map((g) => (
                  <div key={g.server} className="flex flex-wrap items-baseline gap-2">
                    <code className="text-xs font-mono text-slate-600 dark:text-slate-300">{g.server}</code>
                    <span className="text-xs text-slate-400">{g.tools.length} 个工具</span>
                    <span className="flex flex-wrap gap-1">
                      {g.tools.map((t) => (
                        <span key={t} className="text-xs px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 font-mono">{t}</span>
                      ))}
                    </span>
                  </div>
                ))}
              </div>
            ) : sec.key === "memory" ? (
              <dl className="flex flex-wrap gap-x-4 gap-y-1">
                {sec.axes.map((a) => (
                  <div key={a.key} className="flex items-baseline gap-1">
                    <dt className="text-xs text-slate-400">{AXIS_TITLES[a.axis] ?? a.axis}</dt>
                    <dd className="text-xs text-slate-600 dark:text-slate-300 font-mono">{a.value}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <div className="space-y-1">
                <p className="text-xs text-slate-600 dark:text-slate-400" data-testid="detail-dashboard-team">{sec.teamText}</p>
                {sec.headline && (
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    标题块 <code className="font-mono">{sec.headline}</code>
                  </p>
                )}
                {sec.blocks.length > 0 && (
                  <div className="flex flex-wrap gap-1" data-testid="detail-dashboard-blocks">
                    {sec.blocks.map((b) => (
                      <span key={b} className="text-xs px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 font-mono">{b}</span>
                    ))}
                  </div>
                )}
                <a className="text-xs underline text-accent" href={`#/catalog?fromPack=${encodeURIComponent(agent.slug)}`} data-testid="detail-dashboard-standup">
                  以这个包建队 →
                </a>
              </div>
            )}
          </div>
        ))}
      </section>

      {/* ── 1.6 外部系统（surface-connector-requirements-in-wanxing） ─────
          这不是运行健康，是部署配置：agent 要碰的外部系统接通了没有。故意
          不并进上面的状态徽标——健康态由回合结果派生，接不通外部系统会让
          回合失败、从而已经落进 failing/degraded，两个完全不同的根因不该撞
          成同一个红点。 */}
      <ExternalSystemsSection
        facts={agent.external_systems}
        fixUrl="https://platform.finddatatech.cloud/settings/connections?panel=connector"
      />

      {/* ── 2. 现在怎样 ─────────────────────────────────────────────── */}
      <section className="space-y-1.5" data-testid="detail-now">
        <h2 className="text-xs font-medium text-slate-500 dark:text-slate-400">现在</h2>
        <div className="flex items-baseline gap-x-4 gap-y-1 flex-wrap">
          <span
            className={`text-xs px-1.5 py-0.5 rounded ${fact.cls}`}
            data-testid="agent-detail-status"
            title={agent.status_as_of ? `状态取自 ${agent.status_as_of}` : undefined}
          >
            {fact.label}
          </span>
          <span className="text-slate-600 dark:text-slate-400" data-testid="detail-activity">{activityText(agent.turns7d)}</span>
          {agent.cluster && (
            <span className="text-slate-500 dark:text-slate-400">
              {agent.cluster.role === "default" ? "集群默认成员" : "集群可选成员"}{agent.cluster.name ? ` · ${agent.cluster.name}` : ""}
            </span>
          )}
        </div>
        {agent.status_as_of && (
          <p className="text-xs text-slate-400">状态快照：{new Date(agent.status_as_of).toLocaleString("zh-CN", { hour12: false })}</p>
        )}
      </section>

      {/* ── 3. 怎么接 ───────────────────────────────────────────────── */}
      <section className="space-y-3" data-testid="detail-how">
        <h2 className="text-xs font-medium text-slate-500 dark:text-slate-400">怎么接</h2>

        <div className="flex flex-wrap items-center gap-2">
          {chatEntry ? (
            <a
              href={`#/chat/${encodeURIComponent(agent.slug)}`}
              data-testid="detail-chat-cta"
              className="px-4 py-2 rounded-lg bg-accent text-white text-sm"
            >
              开始对话
            </a>
          ) : (
            <span className="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-800 text-slate-400 text-sm" data-testid="detail-chat-closed">
              对话入口未开放
            </span>
          )}
          <Button variant="bare"
            onClick={() => copy("slug", agent.slug)}
            data-testid="detail-copy-slug"
            className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs"
            title="复制 agent slug（对接时的路由标识）"
          >
            {copied === "slug" ? "已复制" : "复制 slug"}
          </Button>
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400" data-testid="detail-visibility">{visibility}</p>

        {examples.length > 0 && (
          <div>
            <h3 className="text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">试问示例</h3>
            <div className="flex flex-col gap-1.5" data-testid="detail-examples">
              {examples.map((ex, i) => (
                <a
                  key={i}
                  href={chatEntry ? `#/chat/${encodeURIComponent(agent.slug)}?q=${encodeURIComponent(ex)}` : undefined}
                  className={`text-left text-xs px-3 py-1.5 rounded-lg border w-fit ${chatEntry ? "border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800" : "border-slate-200 dark:border-slate-800 text-slate-400 cursor-default"}`}
                  title={chatEntry ? "点击开始这段对话" : "该 agent 暂未开放访客对话——示例仅作能力展示"}
                >
                  试问 · {ex}
                </a>
              ))}
            </div>
          </div>
        )}
        {/* No examples declared → no invented examples, no apology copy (4.3). */}

        <div>
          <div className="flex items-center gap-2 mb-1">
            <h3 className="text-xs font-medium text-slate-500 dark:text-slate-400">A2A 调用</h3>
            <Button variant="bare"
              onClick={() => copy("curl", curlFor(agent.slug))}
              data-testid="detail-copy-curl"
              className="text-[11px] px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700"
            >
              {copied === "curl" ? "已复制" : "复制"}
            </Button>
          </div>
          <pre className="overflow-x-auto rounded-lg bg-slate-900 text-slate-100 p-3 text-[11px] leading-relaxed">{curlFor(agent.slug)}</pre>
        </div>

        <div>
          <div className="flex items-center gap-2 mb-1">
            <h3 className="text-xs font-medium text-slate-500 dark:text-slate-400">嵌入一行</h3>
            <Button variant="bare"
              onClick={() => copy("embed", embedFor(agent.slug))}
              data-testid="detail-copy-embed"
              className="text-[11px] px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700"
            >
              {copied === "embed" ? "已复制" : "复制"}
            </Button>
          </div>
          <pre className="overflow-x-auto rounded-lg bg-slate-100 dark:bg-slate-800 p-3 text-[11px] leading-relaxed">{embedFor(agent.slug)}</pre>
        </div>
      </section>
    </div>
  );
}
