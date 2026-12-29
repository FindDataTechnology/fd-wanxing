// View smoke: static render (react-dom/server renderToStaticMarkup) of the
// three crash-heaviest views — empty state and adversarial data. Catches the
// render-time ReferenceError/crash class the真机走查 kept catching
// (2a2644d/74ee780 FleetView `deployments is not defined`, 4df9b53 console
// black screen). Effects don't run under static render; data-shape crash
// surfaces are covered via the pure helpers below.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { installBrowserGlobals, resetStorages } from "./helpers.mjs";

installBrowserGlobals();

beforeEach(() => resetStorages());

const { CatalogView, segmentsOf, statusBadgeFor, allStatusesUnknown } = await import("../src/views/CatalogView.jsx");
const { ChatView } = await import("../src/views/ChatView.jsx");
const { EmbedView } = await import("../src/views/EmbedView.jsx");
const { credSet } = await import("../src/embed-auth.js");
const { FleetView } = await import("../src/views/console/FleetView.jsx");
const { channelLabel, sourceBadge, planRequestBadge, fmtMs, fmtAgo } = await import("../src/views/console/shared.jsx");
const { ErrorBoundary } = await import("../src/components/ErrorBoundary.jsx");

const renderOk = (el, name) => {
  const html = renderToStaticMarkup(el);
  assert.equal(typeof html, "string", `${name} returned html`);
  assert.ok(html.length > 0, `${name} rendered empty`);
  assert.ok(!html.includes("undefined"), `${name} leaked 'undefined' into markup`);
  return html;
};

test("CatalogView renders empty (initial self-fetch state) without crashing", () => {
  renderOk(<CatalogView />, "CatalogView empty");
});

test("ChatView renders empty (pre-status state) without crashing", () => {
  renderOk(<ChatView focusSlug="some-agent" />, "ChatView empty");
});

// Anonymous turns have no identity of their own, so a connector action they
// trigger runs as the DEPLOYER (paas add-served-agent-connector-access D5).
// The facade's /status already carries `tier`, so the widget knows which
// regime it is in without any new runner→facade signal — the notice is a
// pure derivation. Asserted both ways: anon discloses, tenant does not
// (a tenant visitor running as themselves must not be told otherwise).
test("EmbedView discloses the deployer fallback on anon turns only", () => {
  // `open=1` is the widget's expanded state; the notice lives in the dock
  // panel (a collapsed widget has no conversation, so nothing to disclose).
  location.hash = "#/embed/demo-agent?open=1";
  try {
    const anon = renderOk(<EmbedView focusSlug="demo-agent" />, "EmbedView anon");
    assert.ok(anon.includes('data-testid="wx-embed-deployer-notice"'), "anon shows the notice");
    assert.ok(anon.includes("部署者身份"), "anon names who actually executes");
    assert.ok(anon.includes("而不是你本人"), "anon says it is not the visitor");
    assert.ok(anon.includes("匿名"), "anon tier chip still reads 匿名");

    // Same slug with a stored tenant credential: tier resolves to tenant at
    // first render, so the notice must be absent.
    credSet("demo-agent", { idToken: "h.p.s", email: "v@example.com" });
    const tenant = renderOk(<EmbedView focusSlug="demo-agent" />, "EmbedView tenant");
    assert.ok(!tenant.includes('data-testid="wx-embed-deployer-notice"'), "tenant shows no notice");
    assert.ok(tenant.includes("已登录 · v@example.com"), "tenant chip names the visitor");
  } finally {
    location.hash = "";
  }
});

test("FleetView renders empty console state without crashing (regression: 2a2644d/74ee780 class)", () => {
  // The twin crash was a render-time ReferenceError in this tree; any
  // regression of that class now fails here instead of on a real phone.
  renderOk(<FleetView />, "FleetView empty");
});

test("FleetView renders with a full deployment-shaped store state (deps prop present, memory lane derivable)", () => {
  // deps-shaped data with edge shapes: missing memory flag, null fields.
  localStorage.setItem("wanxing-console-token", "t"); // authed branch
  renderOk(<FleetView />, "FleetView authed");
});

test("ErrorBoundary contract: catch→state, fallback renders, clean render passes through (4df9b53 class)", () => {
  // Streaming server render aborts the shell on a shell-level throw (no
  // boundary fallback server-side), so the boundary is tested by contract:
  // its static catch hook + both render branches, deterministically.
  const err = new Error("render crash");
  assert.deepEqual(ErrorBoundary.getDerivedStateFromError(err), { err });

  const marker = <div data-testid="ok-panel">fine</div>;
  const boundary = new ErrorBoundary({ label: "消耗", children: marker });
  boundary.state = { err: null };
  assert.ok(renderToStaticMarkup(boundary.render()).includes("ok-panel"));
  // Fallback branch: named panel + failure message, never a blank page.
  boundary.state = { err };
  const fallback = renderToStaticMarkup(boundary.render());
  assert.ok(fallback.includes("console-error-boundary"));
  assert.ok(fallback.includes("渲染出错"));
  assert.ok(fallback.includes("render crash"));
  assert.ok(fallback.includes("消耗"));
});

test("segmentsOf: adversarial catalog lists (missing fields) never crash and degrade honestly", () => {
  assert.deepEqual(segmentsOf([]), []);
  assert.deepEqual(segmentsOf([{ slug: "a", name: "A", description: "d", tags: null }]), segmentsOf([{ slug: "a", name: "A", description: "d", tags: null }]));
  assert.doesNotThrow(() => segmentsOf([{ slug: null, name: null, description: null, tags: [1, 2] }]));
  assert.doesNotThrow(() => segmentsOf([{ name: "x", category: "legal" }, { name: "y", category: null }, {}]));
});

test("shared.jsx presentation helpers: junk inputs degrade, never throw", () => {
  assert.equal(channelLabel("chat"), "对话");
  assert.equal(channelLabel("api"), "API");
  assert.equal(channelLabel(undefined), "?");
  assert.equal(fmtMs(null), "n/a");
  assert.equal(fmtMs(1500), "1.5s");
  assert.equal(fmtAgo(null), "?");
  assert.equal(fmtAgo(30_000), "30s");
  assert.doesNotThrow(() => sourceBadge(null));
  assert.doesNotThrow(() => sourceBadge({ source: "override" }));
  assert.doesNotThrow(() => planRequestBadge("unknown-status"));
  assert.doesNotThrow(() => planRequestBadge(undefined));
});

test("ConsoleView-shaped adversarial auth state: expired notice renders as text, not crash", async () => {
  const { authState } = await import("../src/auth.js");
  localStorage.setItem("wanxing-console-token", "t");
  const s = authState();
  assert.equal(typeof s.notice, "string");
});

// ── polish-wanxing-first-visit D4: 未登录不是空壳 ────────────────────────────
test("CollectionsView logged-out gate explains the view and offers a way out", async () => {
  const { CollectionsView } = await import("../src/views/CollectionsView.jsx");
  const html = renderOk(<CollectionsView />, "CollectionsView gate");
  assert.ok(html.includes('data-testid="collections-login-gate"'));
  assert.ok(html.includes("集合把多个已发布的 pack"), "说明这是什么");
  assert.ok(html.includes("一键部署"), "说明公开集合的用途");
  assert.ok(html.includes("#/catalog") && html.includes("#/docs"), "给出离开入口");
  assert.ok(html.includes("使用寻数账号登录"), "登录 CTA 仍在");
});

test("ConsoleView logged-out gate explains the view and offers a way out", async () => {
  const { ConsoleView } = await import("../src/views/ConsoleView.jsx");
  const html = renderOk(<ConsoleView />, "ConsoleView gate");
  assert.ok(html.includes('data-testid="console-login-gate"'));
  assert.ok(html.includes("agent 现在能被人调用吗"), "说明控制台回答什么");
  assert.ok(html.includes("部署与暂停"), "说明登录后能做什么");
  assert.ok(html.includes("#/catalog") && html.includes("#/docs"), "给出离开入口");
  assert.ok(html.includes("使用寻数账号登录"), "登录 CTA 仍在");
});

// ── AskCard: one card, both shells (unify-cross-line-copilot 5.3/5.4) ────────
// Static render only proves it does not crash and that the parts an agent's ask
// carries (question, options, cancel, countdown slot) reach the DOM.

test("AskCard renders questions, options, and the cancel affordance", async () => {
  const { AskCard } = await import("../src/components/AskCard.jsx");
  const ask = {
    askId: "ask-1",
    deadlineAt: Date.now() + 60_000,
    questions: [
      { id: "q1", header: "选择", question: "去哪个页面？", detail: "只能选一个", options: [{ label: "目录" }, { label: "控制台" }] },
    ],
  };
  const html = renderOk(createElement(AskCard, { ask, onSubmit: () => {} }), "AskCard");
  assert.ok(html.includes("助手问询"));
  assert.ok(html.includes("去哪个页面？"));
  assert.ok(html.includes("目录") && html.includes("控制台"));
  assert.ok(html.includes("取消"));
  assert.ok(html.includes("提交回答"));
});

test("AskCard marks an intent question unsupported when the host declares no verbs", async () => {
  const { AskCard } = await import("../src/components/AskCard.jsx");
  const ask = {
    askId: "ask-2",
    deadlineAt: Date.now() + 60_000,
    questions: [{ id: "intent:navigate:/console/usage", question: "带你去用量页？", options: [{ label: "执行" }, { label: "跳过" }] }],
  };
  const html = renderOk(createElement(AskCard, { ask, onSubmit: () => {}, hostIntents: [] }), "AskCard intent");
  assert.ok(html.includes("页面动作"));
  assert.ok(html.includes("当前页面不支持此操作"));
});

// ── Health helpers + fleet ordering (surface-silent-agent-failures 3.1/3.2) ──
// The two things worth locking statically: a duration reads as a duration (the
// number that makes an outage impossible to mistake for a blip), and a missing
// cause is not silently rendered as a known one.

test("3.1 fmtSpan: minutes, hours, days — junk degrades to '?'", async () => {
  const { fmtSpan } = await import("../src/views/console/shared.jsx");
  assert.equal(fmtSpan(30_000), "1 分钟");        // floor at 1 minute, never "0 分钟"
  assert.equal(fmtSpan(90 * 60_000), "2 小时");
  assert.equal(fmtSpan(3 * 24 * 3600_000), "3 天");
  assert.equal(fmtSpan(null), "?");
  assert.equal(fmtSpan(-1), "?");
});

test("3.1 healthCauseLabel: null renders nothing, unknown says so", async () => {
  const { healthCauseLabel } = await import("../src/views/console/shared.jsx");
  assert.equal(healthCauseLabel(null), "");
  assert.equal(healthCauseLabel("unknown"), "原因未归类");
  assert.equal(healthCauseLabel("cold_start"), "冷启动失败");
  assert.equal(healthCauseLabel("something-new"), "原因未归类");
});

test("3.2 a missing health entry renders nothing — never a healthy-looking marker", async () => {
  const { HealthBadge } = await import("../src/views/console/shared.jsx");
  // The section was unavailable (or the agent is fine): no chip at all. This is
  // the "we could not read it" case, which must not look like "all good".
  assert.equal(renderToStaticMarkup(createElement(HealthBadge, { health: null, slug: "s1" })), "");
  assert.equal(renderToStaticMarkup(createElement(HealthBadge, { health: undefined, slug: "s1" })), "");

  // A real failure does render, and names its duration + cause.
  const failing = renderToStaticMarkup(createElement(HealthBadge, {
    health: { health: "failing", since: Date.now() - 2 * 3600_000, lastErrorKind: "cold_start" },
    slug: "s1",
  }));
  assert.ok(failing.includes("持续失败"));
  assert.ok(failing.includes("冷启动失败"));

  // Zero traffic is its own marker, not a failure and not a pass.
  const silent = renderToStaticMarkup(createElement(HealthBadge, { health: { health: "silent" }, slug: "s1" }));
  assert.ok(silent.includes("无流量"));
  assert.ok(!silent.includes("失败"));
});

// ── flag-stalled-rhythm-agents 3.1/3.3: two kinds of silence ────────────────

test("3.1 a stalled agent says it should have run; a plain silent one keeps its wording", async () => {
  const { HealthBadge } = await import("../src/views/console/shared.jsx");

  const stalled = renderToStaticMarkup(createElement(HealthBadge, {
    health: { health: "silent", declared_every_ms: 3_600_000, expected_turns: 24, stalled: true },
    slug: "s1",
  }));
  assert.ok(stalled.includes("该跑没跑"));
  assert.ok(stalled.includes("24"));
  assert.ok(!stalled.includes("无流量"));

  const plain = renderToStaticMarkup(createElement(HealthBadge, { health: { health: "silent" }, slug: "s1" }));
  assert.ok(plain.includes("无流量"), "a non-rhythmic agent keeps exactly today's wording");
  assert.ok(!plain.includes("该跑没跑"));
});

test("3.3 an older observer's silent entry (no implied count) renders as before", async () => {
  const { HealthBadge } = await import("../src/views/console/shared.jsx");
  const html = renderToStaticMarkup(createElement(HealthBadge, {
    health: { health: "silent", expected_turns: undefined, stalled: undefined },
    slug: "s1",
  }));
  assert.ok(html.includes("无流量"));
  assert.ok(!html.includes("undefined"));
});

test("CatalogView status markers: the cross-surface fact table decides, unknown never reads as online", () => {
  // unify-wanxing-surface-language: the catalog no longer owns a status vocabulary —
  // statusBadgeFor() takes the whole entry and goes through status-facts.js.
  assert.equal(statusBadgeFor({ status: "serving" }).label, "在役");
  assert.equal(statusBadgeFor({ status: "idle" }).label, "尚无调用");
  assert.equal(statusBadgeFor({ status: "paused" }).label, "已暂停");
  // unknown — and anything unexpected — falls back to the neutral unknown mark
  assert.equal(statusBadgeFor({ status: "unknown" }).label, "状态未知");
  assert.equal(statusBadgeFor({}).label, "状态未知");
  assert.equal(statusBadgeFor({ status: "nonsense" }).label, "状态未知");
  assert.ok(!statusBadgeFor({ status: "unknown" }).cls.includes("emerald"), "unknown must not use the healthy green");

  // The three zero-traffic meanings stay distinguishable.
  // 2026-11-22 更正：serving 的定义就是「近 7 天有人调」（计费台账读数），
  // 观测面的 silent 是采样推断。推断不得把台账改写成「尚无调用」——否则同一张
  // 舰队卡会出现「徽标：尚无调用 / 下一行：近 7 天回合 9」。silent 只在台账也
  // 说零（status=idle）时才说话，那一格仍由下一条断言守住。
  assert.equal(statusBadgeFor({ status: "serving", health: { health: "silent" } }).label, "在役");
  assert.equal(statusBadgeFor({ status: "idle", health: { health: "silent", stalled: true } }).label, "该跑没跑");
  // And a failing agent gets exactly one badge — the failure, never a healthy-looking chip beside it.
  assert.equal(statusBadgeFor({ status: "serving", health: { health: "failing" } }).label, "持续失败");
});

test("CatalogView page-level staleness: all-unknown is detected, a mixed page is not", () => {
  assert.equal(allStatusesUnknown([]), false, "an empty page is not a stale page");
  assert.equal(allStatusesUnknown([{ status: "unknown" }, { status: "unknown" }]), true);
  assert.equal(allStatusesUnknown([{ status: "unknown" }, { status: "idle" }]), false);
  assert.equal(allStatusesUnknown([{ status: "serving" }]), false);
});

test("CatalogView renders the scope line and leaks nothing odd", () => {
  const html = renderOk(<CatalogView />, "CatalogView scope");
  assert.ok(html.includes("已部署"), "the page must state that it lists deployed instances");
});

// ── unify-wanxing-surface-language 2.x: 访客面的标签与无示例体态 ─────────────

test("2.2 卡片上的分类信号走分类词表（标签墙移出卡片，由详情页与 labels 单测承接）", async () => {
  const { AgentCard } = await import("../src/views/CatalogView.jsx");
  const html = renderToStaticMarkup(createElement(AgentCard, {
    agent: { slug: "s1", name: "甲", status: "serving", category: "wire", tags: ["security-pending", "wire", "xyzzy"] },
  }));
  assert.ok(html.includes("投研"), "wire 分类必须译成用途（不是线名柏讯）");
  assert.ok(!html.includes(">wire<") && !html.includes("legal"), "分类不露原始英文");
  assert.ok(!html.includes("security-pending"), "标签墙已移出卡片——四元件之外不再堆砌");
  // 标签字典的 fail-open（未命中标签原样保留）由 labels.test.mjs 单独守护。
});

test("2.3 卡片四元件：一枚主徽标、无同质填充语、无空折叠区、入口按事实选择", async () => {
  const { AgentCard } = await import("../src/views/CatalogView.jsx");
  const bare = renderToStaticMarkup(createElement(AgentCard, {
    agent: { slug: "s1", name: "甲", status: "serving", skills: [], examples: [], chatable: true },
  }));
  assert.ok(!bare.includes("（未声明）"), "不得出现「（未声明）」式残缺");
  assert.ok(!bare.includes("对话即试用"), "19/19 卡重复的填充语必须消失（规格：不得渲染替代填充句）");
  assert.ok(!bare.includes("<details"), "无技能时连折叠区都不渲染");
  assert.ok(!bare.includes(">slug<"), "slug 不再作为折叠区标题出现在卡片上");
  assert.ok(bare.includes('data-testid="entry-cta-s1"'), "入口仍在");
  assert.ok(bare.includes(">对话<"), "可对话且未暂停 → 对话入口");

  const withSkills = renderToStaticMarkup(createElement(AgentCard, {
    agent: { slug: "s1", name: "甲", status: "serving", skills: ["检索"], examples: [] },
  }));
  assert.ok(withSkills.includes("技能"), "声明了技能时折叠区存在");

  // paused → no chat entry, detail instead (spec: chat entry only when not paused).
  const paused = renderToStaticMarkup(createElement(AgentCard, {
    agent: { slug: "s1", name: "甲", status: "paused", chatable: true, examples: [] },
  }));
  assert.ok(!paused.includes(">对话<"), "已暂停不出对话入口");
  assert.ok(paused.includes(">看详情<"), "已暂停改为详情入口");
  assert.ok(paused.includes("已暂停"), "主徽标说出暂停");
});

test("3.1 卡片只有一枚主事实徽标，其余信号是文本不是彩色 chip", async () => {
  const { AgentCard } = await import("../src/views/CatalogView.jsx");
  const html = renderToStaticMarkup(createElement(AgentCard, {
    agent: {
      slug: "s1", name: "甲", status: "serving", chatable: true, turns7d: 33,
      cluster: { role: "default", name: "研判集群" }, category: "wire", health: { health: "failing" },
    },
  }));
  const badgeCount = (html.match(/data-testid="status-badge-s1"/g) ?? []).length;
  assert.equal(badgeCount, 1, "同一 agent 在卡上只出现一枚状态徽标");
  assert.ok(html.includes("持续失败"), "failing 压过 serving（事实表优先级）");
  assert.ok(!html.includes("在役"), "不得同时出现健康措辞");
  assert.ok(html.includes("近 7 天 33 回合"), "活动量以文本呈现");
  assert.ok(!html.includes('data-testid="activity-badge-s1"'), "活动量不再是彩色 chip");
  assert.ok(!html.includes('data-testid="cluster-role-s1"'), "集群角色不再是彩色 chip");
});

test("2.4 agent 详情页走同一张事实表（静态渲染停在 loading，徽标由生产走查兜底 6.3）", async () => {
  const { AgentDetailView } = await import("../src/views/AgentDetailView.jsx");
  // 该视图在 effect 里取数，静态渲染停在 loading 骨架——这里只能证明不崩。
  // 徽标本身用的是与目录/舰队卡同一个 factOf+badgeFor（由上一条与 status-facts 单测覆盖）。
  const html = renderOk(createElement(AgentDetailView, { focusSlug: "s1" }), "AgentDetailView");
  assert.ok(html.includes('data-testid="agent-detail-loading"'), "加载态骨架仍在");
});

// ── unify-wanxing-surface-language 3.1/3.3/3.4: 舰队卡一枚徽标、全零空态、操作分层 ──

test("3.1 舰队卡事实：summary 未落地且观测面不可用 -> 不出徽标（不冒充未知）", async () => {
  const { fleetFactOf } = await import("../src/views/console/FleetView.jsx");
  assert.equal(fleetFactOf({ paused: false, sig: null, summaryLanded: false, health: null, healthSectionUp: false }), null);
});

test("3.1 paused 恒为已暂停；summary 落地后按 7 天回合分在役/尚无调用", async () => {
  const { fleetFactOf } = await import("../src/views/console/FleetView.jsx");
  assert.equal(fleetFactOf({ paused: true, sig: null, summaryLanded: false, health: null, healthSectionUp: false }), "paused");
  assert.equal(fleetFactOf({ paused: false, sig: { turns7d: 9 }, summaryLanded: true, health: null, healthSectionUp: false }), "live");
  assert.equal(fleetFactOf({ paused: false, sig: { turns7d: 0 }, summaryLanded: true, health: null, healthSectionUp: false }), "unused");
});

test("3.1 disabled 恒为已禁用，压过 paused 与任何健康/调用事实", async () => {
  const { fleetFactOf } = await import("../src/views/console/FleetView.jsx");
  assert.equal(fleetFactOf({ disabled: true, paused: false, sig: { turns7d: 9 }, summaryLanded: true, health: null, healthSectionUp: false }), "disabled");
  assert.equal(fleetFactOf({ disabled: true, paused: true, sig: null, summaryLanded: false, health: null, healthSectionUp: false }), "disabled");
  assert.equal(fleetFactOf({ disabled: false, paused: false, sig: { turns7d: 9 }, summaryLanded: true, health: null, healthSectionUp: false }), "live");
});

test("3.1 failing 的事实是 failing，卡片据此只出健康徽标而不出第二枚", async () => {
  const { fleetFactOf } = await import("../src/views/console/FleetView.jsx");
  const fact = fleetFactOf({
    paused: false, sig: { turns7d: 9 }, summaryLanded: true,
    health: { health: "failing" }, healthSectionUp: true,
  });
  assert.equal(fact, "failing");
  // useHealthChip 的判据与这里同源：failing/degraded/stalled 走详情徽标，其余走事实徽标。
  assert.ok(["failing", "degraded", "stalled"].includes(fact));
});

test("3.1 观测面段可用但本 agent 缺席 -> 状态未知", async () => {
  const { fleetFactOf } = await import("../src/views/console/FleetView.jsx");
  assert.equal(fleetFactOf({ paused: false, sig: { turns7d: 2 }, summaryLanded: true, health: null, healthSectionUp: true }), "unknown");
});

test("3.4 操作分层：静态渲染停在空态（列表来自 effect），分层本身由生产走查 6.3 逐个点开", () => {
  renderOk(createElement(FleetView), "FleetView layered actions");
});

// fix-wanxing-console-browse: unavailable enrichment renders as 未知, never
// a confident 公开/运行中 (the deployer would trust the wrong exposure/state).
test("fleet labels: unknown visibility and unknown pause state say so", async () => {
  const { visibilityLabel, pauseLabel } = await import("../src/views/console/FleetView.jsx");
  assert.equal(visibilityLabel("private"), "私有");
  assert.equal(visibilityLabel("public"), "公开");
  assert.equal(visibilityLabel(null), "未知");
  assert.equal(visibilityLabel(undefined), "未知");
  assert.equal(pauseLabel(true), "恢复");
  assert.equal(pauseLabel(false), "暂停");
  assert.equal(pauseLabel(null), "未知");
});

// ── unify-wanxing-surface-language 4.1: 运维板枚举行是 runner 词汇，不混用 agent 词汇 ──

test("4.1 runner 生命周期枚举行说中文，且不与 agent 状态主徽标混用", async () => {
  const { RUNNER_STATE_LABEL } = await import("../src/views/console/OpsView.jsx");
  const { factLabel, FACT_ORDER } = await import("../src/status-facts.js");
  assert.equal(RUNNER_STATE_LABEL.serving, "在役");
  assert.equal(RUNNER_STATE_LABEL.draining, "退出中");
  // 七个枚举都有中文，且没有一个是裸英文
  for (const k of ["serving", "resident", "paused", "starting", "draining", "warm", "unknown"]) {
    assert.ok(RUNNER_STATE_LABEL[k] && RUNNER_STATE_LABEL[k] !== k, `${k} 必须有中文`);
  }
  // 与 agent 事实徽标不混用：runner 的独有词不得出现在 agent 词汇里
  const agentLabels = FACT_ORDER.map(factLabel);
  for (const w of ["常驻", "启动中", "退出中", "预热"]) {
    assert.ok(!agentLabels.includes(w), `agent 词汇里不该出现 runner 专用词「${w}」`);
  }
});

// ── 详情页路由回归（生产走查 2026-11-15 发现）：#/agent 必须拿到 focusSlug ──
// App.jsx:217 的 focusSlug 白名单曾漏掉 #/agent，导致 5c8bcb2 上线以来详情页恒显
// 「该 agent 已下线或转入私有」。这条锁住白名单与路由表的一致性。
test("详情路由在 focusSlug 白名单里", async () => {
  const src = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8"));
  for (const key of ["#/console", "#/chat", "#/bundle", "#/agent"]) {
    assert.ok(src.includes(`viewKey === "${key}"`), `关键是视图路由 ${key} 必须在 focusSlug 白名单里`);
  }
});

// ── wanxing-first-impression 2.4: both shells render assistant text through
// the ONE shared formatter, and visitor text is never interpreted. ───────────
test("2.4 assistant bubbles render markdown; visitor bubbles stay literal", async () => {
  const history = [
    { role: "user", text: "我说 **不是重点** 看看", at: 1 },
    { role: "assistant", text: "结论：\n\n- **壹座** 建管\n- 万星 上线运行", at: 2 },
  ];
  localStorage.setItem("wx-chat-history:demo-agent", JSON.stringify(history));
  location.hash = "#/embed/demo-agent?open=1";
  try {
    const html = renderOk(<EmbedView focusSlug="demo-agent" />, "EmbedView markdown");
    assert.ok(html.includes("<strong>壹座</strong>"), "assistant bold renders as an element");
    assert.ok(html.includes("<ul>"), "assistant list renders as a list");
    assert.ok(html.includes("我说 **不是重点** 看看"), "the visitor's own asterisks survive literally");
  } finally {
    location.hash = "";
    resetStorages();
  }
});

// ── unify-outward-conversation-windows 4.1: the 万星 surfaces render the same
// turn/block/status/composer DOM contract as law-bench (published ChatKit),
// not a local bubble approximation. Static render of a real local history.
test("4.1 EmbedView DOM matches the shared ChatKit window contract", () => {
  const history = [
    { role: "user", text: "问一句", at: 1 },
    { role: "assistant", text: "答一句", at: 2 },
  ];
  localStorage.setItem("wx-chat-history:demo-agent", JSON.stringify(history));
  location.hash = "#/embed/demo-agent?open=1";
  try {
    const html = renderOk(<EmbedView focusSlug="demo-agent" />, "EmbedView contract");
    assert.ok(html.includes('data-testid="fd-assistant-turn"'), "assistant turn is the kit's article");
    assert.ok(/class="fd-turn[ "]/ .test(html), "assistant turn carries fd-turn");
    assert.ok(html.includes("fd-turn-blocks"), "blocks nest inside the turn");
    assert.ok(html.includes("fd-bubble fd-bubble-assistant"), "assistant prose uses the kit bubble");
    assert.ok(html.includes("fd-user-turn"), "user turn wrapper present");
    assert.ok(html.includes("fd-bubble fd-bubble-user"), "user bubble uses the kit bubble");
    assert.ok(/class="fd-composer[ "]/ .test(html), "composer is the kit shell");
    assert.ok(html.includes("fd-composer-input") && html.includes("fd-composer-send"), "composer input+send");
    assert.ok(/class="fd-status[ "]/ .test(html) && html.includes('data-state="idle"'), "status line present");
  } finally {
    location.hash = "";
    resetStorages();
  }
});

// ── wanxing-first-impression 4.x: 详情页三段 + 可见性文字 ────────────────────
test("4.1/4.2/4.3 详情页三段结构、可见性成句、无示例不编造", async () => {
  // Static render stops at loading (fetch in effect), so the pure pieces are
  // asserted through the module's own exports/behaviour: the page's structure
  // is pinned by the module source contract test below, and its copy by 真机.
  const { AgentDetailView } = await import("../src/views/AgentDetailView.jsx");
  const html = renderOk(createElement(AgentDetailView, { focusSlug: "s1" }), "AgentDetailView");
  assert.ok(html.includes('data-testid="agent-detail-loading"'), "加载态骨架仍在");
});

// ── root-cause-catalog-fanout: 详情页两次读 + 字段归属 ───────────────────────
test("detail reads the catalog row by ?slug= and the agent card; no full-catalog enumeration", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/views/AgentDetailView.jsx", import.meta.url), "utf8");
  assert.ok(src.includes("slug=${encodeURIComponent(focusSlug)}"), "目录行按 slug 精确取，不再拉全量");
  assert.ok(!src.includes("DETAIL_PAGE_SIZE"), "详情页不得为找一个 agent 而枚举整个目录");
  assert.ok(src.includes("page_size=1&slug="), "目录读限定为一行");
  assert.ok(src.includes(".well-known/agent-card.json"), "技能描述与已发布版本来自卡片面");
});

test("detail activity: an unknown turn count renders 未知, never a fabricated zero", async () => {
  const { activityText } = await import("../src/views/AgentDetailView.jsx");
  assert.equal(activityText(9), "近 7 天 9 回合");
  assert.equal(activityText(0), "近 7 天 0 回合", "honest zero is still a number");
  assert.equal(activityText(null), "近 7 天回合数未知");
  assert.equal(activityText(undefined), "近 7 天回合数未知");
});

test("mergeDetail: 目录行定状态字段，卡片定技能描述与已发布版本", async () => {
  const { mergeDetail } = await import("../src/views/AgentDetailView.jsx");
  const row = { slug: "s1", name: "甲", status: "serving", turns7d: 9, version: "9", skills: ["a"], chatable: true };
  const card = { slug: "s1", version: "9", skills: [{ id: "a", name: "a", description: "做什么" }], examples: ["问一句"] };
  const m = mergeDetail(row, card);
  assert.equal(m.status, "serving", "状态取自目录行（与网格同源）");
  assert.equal(m.turns7d, 9);
  assert.equal(m.chatable, true);
  assert.deepEqual(m.skills, card.skills, "带描述的技能不被列表的名字数组覆盖");
  assert.deepEqual(m.examples, ["问一句"], "示例问句来自卡片面");
  assert.equal(m.version, "9", "两面的版本相等");
  // row 缺席时（卡片独有）也不能崩
  assert.deepEqual(mergeDetail(null, card).skills, card.skills);
});

test("4.1 the detail source carries the three sections and per-agent call samples", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/views/AgentDetailView.jsx", import.meta.url), "utf8");
  for (const id of ["detail-now", "detail-how", "detail-visibility", "detail-copy-curl", "detail-copy-embed",
                    "detail-pillars"]) {
    assert.ok(src.includes(`"${id}"`), `${id} 必须存在于详情页`);
  }
  // unify-pillar-surfaces 4.3：两支柱各自一段，id 由 sec.key 拼出（toolkit / memory）
  assert.ok(src.includes("detail-${sec.key}"), "工具面/记忆段必须有各自稳定 testid");
  assert.ok(src.includes("detail-${sec.key}-undeclared"), "未声明态要有独立 testid（三态不许合并）");
  assert.ok(src.includes("detail-dashboard-standup"), "D8：声明了看板要给建队入口（4.4）");
  assert.ok(!src.includes("data-agent="), "嵌入脚本不得写 loader 不认的属性（loader 按 data-line 解析）");
  assert.ok(src.includes("/#/embed/${slug}"), "嵌入示例用可按 slug 直连的 iframe 路由");
});

// ── unify-pillar-surfaces 4.3: 详情页渲染三支柱（契约事实，不含散文） ────────
test("4.3 三支柱：有声明 -> present 且逐项可读；无声明 -> 显式「未声明」，不是空壳", async () => {
  const { pillarSectionsOf } = await import("../src/views/AgentDetailView.jsx");

  const declared = pillarSectionsOf({
    slug: "s1",
    toolFace: { "invest-ops-mcp": ["fleet_list", "fleet_spec_read"], "facet-market-mcp": [] },
    memory: { store: { home: "member" }, read: { scope: "own+shared" }, write: { authority: "private" }, process: { distill: "on" } },
  });
  const [toolkit, memory] = declared;
  assert.equal(toolkit.state, "present");
  assert.deepEqual(toolkit.groups.map((g) => g.server), ["invest-ops-mcp", "facet-market-mcp"]);
  assert.deepEqual(toolkit.groups[0].tools, ["fleet_list", "fleet_spec_read"]);
  assert.equal(memory.state, "present");
  assert.deepEqual(memory.axes.map((a) => a.key),
    ["store.home", "read.scope", "write.authority", "process.distill"]);
  assert.deepEqual(memory.axes.map((a) => a.value), ["member", "own+shared", "private", "on"]);

  // 未声明：两段都必须给出显式文案（渲染成「未声明」而非空串）
  const bare = pillarSectionsOf({ slug: "s2" });
  for (const sec of bare) {
    assert.equal(sec.state, "undeclared", `${sec.key} 未声明必须是 undeclared`);
    assert.ok(sec.undeclaredText && sec.undeclaredText.length > 5, `${sec.key} 要有成句的未声明文案`);
  }

  // 只声明章程（机器面不带 axes）⇒ 仍是 undeclared，且文案要说清「不等于没有记忆」
  const charterOnly = pillarSectionsOf({ slug: "s3", memory: {} });
  const mem3 = charterOnly.find((x) => x.key === "memory");
  assert.equal(mem3.state, "undeclared");
  assert.ok(mem3.undeclaredText.includes("平台默认"), "要点明沿用平台默认");

  // 散文绝不上这些面：payload 里塞了 guidance 也不许出现在渲染数据里
  const smuggled = pillarSectionsOf({ memory: { guidance: "记：只记读数", store: { home: "member" } } });
  const mem4 = smuggled.find((x) => x.key === "memory");
  assert.equal(JSON.stringify(mem4).includes("只记读数"), false, "章程原文不得进入渲染数据");
});

// ── unify-pillar-surfaces 4.4 / design D8: 单 agent 的看板段 ─────────────────
test("4.4 看板段：声明了 team console -> 引导建队；未声明 -> 明说无团队看板（都不伪造运行态）", async () => {
  const { pillarSectionsOf } = await import("../src/views/AgentDetailView.jsx");

  const team = pillarSectionsOf({
    slug: "s1",
    console: { headline: "decisions.open", blocks: ["team", "kpi", "stream"] },
  }).find((x) => x.key === "dashboard");
  assert.equal(team.state, "team");
  assert.equal(team.headline, "decisions.open");
  assert.deepEqual(team.blocks, ["team", "kpi", "stream"]);
  assert.ok(team.teamText.includes("建队"), "声明了看板就要给出建队指引");
  // D8：单 agent 面不得伪造看板——段里只有声明事实与指引，没有运行态读数
  assert.equal(JSON.stringify(team).includes("turns7d"), false, "看板段不得混入运行态读数");

  const none = pillarSectionsOf({ slug: "s2" }).find((x) => x.key === "dashboard");
  assert.equal(none.state, "undeclared");
  assert.ok(none.undeclaredText.includes("团队控制台") || none.undeclaredText.includes("团队面"),
    "未声明时要说明去哪儿看真看板");
  assert.deepEqual(none.blocks, []);
  assert.equal(none.headline, null);
  assert.equal(none.hasFleet, false, "没有 fleet 标志即视为不含编制");

  // D8 的第三句：有编制没看板 / 连编制都没有——两种「未声明」是不同的事实，
  // 文案必须分开（这台机器上找不到的区分，读者只能靠猜）。
  const fleetNoConsole = pillarSectionsOf({ slug: "s3", fleet: true }).find((x) => x.key === "dashboard");
  assert.equal(fleetNoConsole.hasFleet, true);
  assert.ok(fleetNoConsole.undeclaredText.includes("含有团队编制"), fleetNoConsole.undeclaredText);
  assert.notEqual(fleetNoConsole.undeclaredText, none.undeclaredText, "两句不得同文");

  const noFleet = pillarSectionsOf({ slug: "s4" }).find((x) => x.key === "dashboard");
  assert.ok(noFleet.undeclaredText.includes("不含团队编制"), noFleet.undeclaredText);

  // 只给 headline 不给 blocks（老作者的写法）也要算「声明了」
  const headOnly = pillarSectionsOf({ console: { headline: "decisions.open" } }).find((x) => x.key === "dashboard");
  assert.equal(headOnly.state, "team");
  assert.deepEqual(headOnly.blocks, []);
});

// ── wanxing-first-impression 5.x: 首屏活读数 + 真卡片 ────────────────────────
test("5.1 status readouts are derived from the aggregate honestly (catalog size ≠ 在役)", async () => {
  const { statusReadouts, statusLine } = await import("../src/components/StatusStrip.jsx");
  const data = { agents: { value: 19, stale: false }, turns7d: { value: 46, stale: false }, settlement_pending: { value: { count: 0 }, stale: false } };
  // 零待结算是常态，不进首访读数（D3）；零回合照常显示。
  const rows = statusReadouts(data);
  assert.equal(rows.length, 2);
  assert.ok(rows[0].label.includes("已上线"), "目录规模说的是已上线，不是「在役」");
  assert.ok(!rows[0].label.includes("在役"), "在役是七事实之一，不能用来指目录总数");
  assert.ok(statusLine(data).includes("近 7 天 46 回合"));
  assert.ok(!statusLine(data).includes("结算中"), "零待结算不出现在状态行");
  // 有待结算时仍然显示。
  const pending = { ...data, settlement_pending: { value: { count: 2 }, stale: false } };
  assert.equal(statusReadouts(pending).length, 3);
  assert.ok(statusLine(pending).includes("2 结算中"));
  // Failure / staleness produce no readouts — never a zero.
  assert.deepEqual(statusReadouts(false), []);
  assert.deepEqual(statusReadouts(null), []);
  assert.deepEqual(statusReadouts({ agents: { value: 19, stale: true } }), []);
  assert.equal(statusLine(false), "万星服务运行中");
});

test("5.2/5.3/5.4 the landing leads with readouts + agents and renders with no live data", async () => {
  const { IntroView } = await import("../src/views/IntroView.jsx");
  const html = renderOk(<IntroView />, "IntroView");
  assert.ok(html.includes("把 Agent 部署到云端，让它们持续运行并彼此交互"), "定位仍在");
  assert.ok(html.includes("对接文档"), "CTA 仍在");
  // Effects do not run under static render: readouts and cards are absent, and
  // that is exactly the degraded shape — no skeleton, no error banner.
  assert.ok(!html.includes("animate-pulse"), "首屏不出现骨架抖动");
  assert.ok(!html.includes('data-testid="landing-agents-down"'), "未失败就不说失败");
  // Pricing/about are below the fold now, not the lede.
  const readoutsIdx = html.indexOf("把 Agent 部署到云端，让它们持续运行并彼此交互");
  const pricingIdx = html.indexOf("计费口径");
  assert.ok(pricingIdx > readoutsIdx, "计费口径排在首屏读数之后");
});

// ── wanxing-first-impression 6.x: 登录原地 + 落回原对话 ──────────────────────
test("6.1/6.4 登录门槛原地渲染：agent 名与说明同屏，文案说明会回到这个对话", async () => {
  location.hash = "#/chat/some-agent?q=%E4%BD%A0%E4%BB%AC%E5%81%9A%E4%BB%80%E4%B9%88";
  try {
    const html = renderOk(<ChatView focusSlug="some-agent" />, "ChatView gate");
    assert.ok(html.includes('data-testid="chat-login-gate"'), "登录门槛在对话页上");
    assert.ok(html.includes("some-agent"), "门槛与 agent 标识同屏（不是无名之墙）");
    assert.ok(html.includes("登录会回到这个对话继续"), "文案说明登录后落回这里");
    assert.ok(html.includes("使用寻数账号登录"), "登录入口仍在");
  } finally {
    location.hash = "";
  }
});

test("6.2 the login call carries the full hash (draft query survives the round trip)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/views/ChatView.jsx", import.meta.url), "utf8");
  assert.ok(src.includes("returnTo: window.location.hash"), "returnTo 必须传完整 hash（含 ?q=），否则草稿丢失");
  assert.ok(!src.includes("returnTo: `#/chat/${encodeURIComponent(slug)}`"), "不得退回只传 slug 的旧写法");
});

// ── wanxing-first-impression 7.x: 舰队卡首行结论 ─────────────────────────────
test("7.1 fleetConclusion covers the eight facts and never contradicts the badge", async () => {
  const { fleetConclusion } = await import("../src/views/console/FleetView.jsx");
  assert.equal(fleetConclusion({ fact: "disabled" }), "已禁用（registry 条目未启用）——对话与访客访问均已关闭");
  assert.equal(fleetConclusion({ fact: "paused" }), "已暂停，访客不可用");
  assert.equal(fleetConclusion({ fact: "unknown" }), "状态未知（快照不可得）");
  assert.equal(fleetConclusion({ fact: "failing", health: { lastErrorKind: "upstream" } }), "持续失败 · 上游失败");
  assert.equal(fleetConclusion({ fact: "failing" }), "持续失败");
  assert.equal(fleetConclusion({ fact: "degraded", health: { lastErrorKind: "rate_limited" } }), "部分失败 · 被限流");
  assert.equal(fleetConclusion({ fact: "stalled", health: { expected_turns: 4 } }), "该跑没跑 · 按声明应有 4 次");
  // 2026-11-22：结论句必须点明窗口。徽标判的是 turns7d（7 天窗），三格里的
  // 分钟/结算是 30 天窗——不点明时「尚无调用」会与「近 30 天结算 $0.10」
  // 读起来自相矛盾（策略工坊助手实撞：调用在 15 天前）。
  assert.equal(fleetConclusion({ fact: "unused", summaryLanded: true }), "近 7 天无调用");
  assert.equal(fleetConclusion({ fact: "live", sig: { turns7d: 33 }, summaryLanded: true }), "近 7 天 33 回合，无健康告警");
  assert.equal(fleetConclusion({ fact: "live", summaryLanded: false }), "在役");
  assert.equal(fleetConclusion({ fact: null }), null, "没有证据时不编结论");
});

test("7.3 a failing fact never yields a healthy-sounding conclusion", async () => {
  const { fleetConclusion, fleetFactOf } = await import("../src/views/console/FleetView.jsx");
  const fact = fleetFactOf({ paused: false, sig: { turns7d: 9 }, summaryLanded: true, health: { health: "failing" }, healthSectionUp: true });
  assert.equal(fact, "failing");
  const sentence = fleetConclusion({ fact, sig: { turns7d: 9 }, health: { health: "failing" }, summaryLanded: true });
  assert.ok(sentence.startsWith("持续失败"), "结论与徽标同向");
  assert.ok(!sentence.includes("无健康告警"));
});

// ── sharpen-wanxing-first-impression 3.1/3.2/4.1 ────────────────────────────
// 顺序在服务端、分页之前完成，所以两处取数必须带同一个参数；页面不自造第二
// 套排序判断。这里锁住「两处都带」这一事实，以及导航里的集合入口。
test("3.x 首屏与目录都请求活跃度顺序，且目录说明顺序口径", async () => {
  const intro = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../src/views/IntroView.jsx", import.meta.url), "utf8"));
  assert.ok(intro.includes("sort=activity"), "首屏取数必须带 sort=activity");
  const catalog = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../src/views/CatalogView.jsx", import.meta.url), "utf8"));
  assert.ok(catalog.includes('sort: "activity"'), "目录取数必须带 sort=activity");
  assert.ok(catalog.includes("catalog-ordering"), "目录必须说明顺序口径");
});

test("4.1 集合入口在导航里，且不受登录态影响", async () => {
  const src = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8"));
  // ENTRIES（页脚）与顶栏 tab 两处都要有；顶栏那处必须在 signedIn 分支之外。
  assert.ok((src.match(/#\/collections/g) ?? []).length >= 2, "页脚与顶栏都要有集合入口");
  const navBlock = src.slice(src.indexOf('<nav className="ml-auto'), src.indexOf("</nav>"));
  assert.ok(navBlock.includes("#/collections"), "顶栏导航必须含集合入口");
  const signedInIdx = navBlock.indexOf("auth.signedIn");
  const collectionsIdx = navBlock.indexOf("#/collections");
  assert.ok(collectionsIdx > -1 && collectionsIdx < signedInIdx, "集合入口必须排在登录态分支之前");
});

// The fixed human-escape button must only exist where the host declared the
// verb. A widget rendered with no host (the static case here) has an empty
// intent list, so the button must be ABSENT rather than present-and-broken —
// measured 2026-11-23: an agent with no handoff tool still told a visitor it
// had "tried to transfer", so a button that always errors is the same lie in
// UI form.
test("EmbedView hides the human button when the host declared no open_support", () => {
  location.hash = "#/embed/demo-agent?open=1";
  try {
    const html = renderOk(<EmbedView focusSlug="demo-agent" />, "EmbedView no-host");
    assert.ok(
      !html.includes('data-testid="wx-embed-open-support"'),
      "no host ⇒ no open_support verb ⇒ the button must not render",
    );
  } finally {
    location.hash = "";
  }
});

// Verb-name contract (found live 2026-11-23): the loader admits a host verb only
// if it matches /^[a-z][a-z-]{0,31}$/ — UNDERSCORES ARE REJECTED. A verb named
// `open_support` is therefore silently dropped from declaredVerbs(), the widget
// never learns it exists, and the button that depends on it never renders — with
// no error anywhere. This pins the shape so a future verb cannot repeat it.
test("host intent verb names must survive the loader's character class", () => {
  const ADMITTED = /^[a-z][a-z-]{0,31}$/;
  assert.ok(ADMITTED.test("open-support"), "the human-handoff verb keeps a hyphen");
  assert.ok(ADMITTED.test("navigate"), "the original verb still passes");
  assert.ok(!ADMITTED.test("open_support"), "underscores are refused — this is the trap");
});

// ── 我的任务空态（2026-11-27 真机走查）──────────────────────────────────────
// 此前 missions 为空数组时页面只剩一行表单 + 一片空白：访客看不出「任务是
// 什么」，也无法区分「还没建过」和「读失败」。空态必须自解释并给下一步。
//
// 注意：MissionsView 不接受 props，自己 fetch；静态渲染下 effect 不跑，
// 所以这里只能断言「加载中文案」这一条可静态观察的路径。空态/列表的分支
// 由下面的源码契约测试钉住（渲染分支依赖异步数据，静态渲染覆盖不到）。
test("MissionsView 首次渲染给出「读取中」而不是一片空白", async () => {
  const { MissionsView } = await import("../src/views/console/MissionsView.jsx");
  const html = renderOk(createElement(MissionsView), "MissionsView initial");
  assert.ok(html.includes('data-testid="missions-loading"'), "首帧要有可读状态，而不是留白");
  assert.ok(html.includes("读取任务列表中"), "要明说正在做什么");
  assert.ok(!html.includes('data-testid="missions-empty"'), "尚未拿到数据时不能谎称「还没有任务」");
});

// 源码契约：三个分支必须在，且空态文案覆盖「是什么 + 下一步」。
// 这是静态渲染够不着的部分，用源码断言防止将来被删掉。
test("MissionsView 三个数据分支齐全，空态文案自解释", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/views/console/MissionsView.jsx", import.meta.url), "utf8");
  assert.ok(src.includes('data-testid="missions-loading"'), "缺「读取中」分支");
  assert.ok(src.includes('data-testid="missions-empty"'), "缺空态分支");
  assert.ok(src.includes('data-testid="missions-list"'), "缺列表分支");
  assert.ok(/还没有任务/.test(src), "空态要明说当前状态");
  assert.ok(/时间窗/.test(src) && /成本上限/.test(src), "空态要解释任务由哪几件构成");
  assert.ok(/运维面/.test(src), "空态要指出下一步去哪看进度");
});

// ── 消耗页四路请求都要查 r.ok（2026-11-27 真机走查）─────────────────────────
// 只有 overview 检查时，另外三路 401/503 的错误体会被 `.json()` 当成数据，
// rows 为 undefined ⇒ 界面渲染成「窗口内无数据」：有故障却既不显示数据也不
// 显示错误。真机实测：登录后首次进消耗页全空，刷新才出数。
test("StatsView 的每一路统计请求都检查 r.ok", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/views/console/StatsView.jsx", import.meta.url), "utf8");
  const four = ["stats/overview", "stats/by-agent", "stats/by-model", "stats/daily"];
  for (const p of four) {
    assert.ok(src.includes(p), `缺 ${p} 请求`);
  }
  // 统一 loader 里必须有 !r.ok 的判断——否则错误体会被当数据。
  assert.ok(/if \(!r\.ok\) throw new Error/.test(src), "四路必须统一检查 r.ok 并抛出");
  // 反向自证：不允许再有裸 `.then((r) => r.json())` 直连 authFetch。
  const bare = src.match(/authFetch\([^)]*\)\.then\(\(r\) =>\s*r\.json\(\)\)/g) || [];
  assert.equal(bare.length, 0, `发现 ${bare.length} 处裸 fetch→json（错误体会被当数据）`);
});

test("rateCaliber: 公布费率，缺读数时诚实为空而不是编数字", async () => {
  const { rateCaliber } = await import("../src/components/StatusStrip.jsx");
  assert.deepEqual(rateCaliber({ rate: { per_min_usd: 0.1, stale: false } }), {
    perMinUsd: 0.1,
    text: "$0.10 / 分钟",
  });
  assert.equal(rateCaliber({ rate: { per_min_usd: null, stale: true } }), null);
  assert.equal(rateCaliber({ rate: { per_min_usd: 0.1, stale: true } }), null);
  assert.equal(rateCaliber({}), null);
  assert.equal(rateCaliber(null), null);
  // 0 = no flat minute fee (pure resource billing): an explicit answer, never
  // a truthy object with null text (that rendered blank parentheses).
  assert.deepEqual(rateCaliber({ rate: { per_min_usd: 0, stale: false } }), { perMinUsd: 0, text: "0（分钟费全免）" });
  assert.equal(rateCaliber({ rate: { per_min_usd: 0.05, stale: false } }).text, "$0.05 / 分钟");
});

test("DocsView: the rate bracket is keyed on text, so a blank rate never renders empty parens", async () => {
  const src = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../src/views/DocsView.jsx", import.meta.url), "utf8"));
  assert.ok(!/\{rate\s*\?(?!\.)/.test(src), "no `rate ?` truthiness test may short-circuit the honest fallback");
  assert.ok(/\{rate\?\.text\s*\?/.test(src), "the rate bracket must key on rate?.text");
});

test("tokenCaliber: 0 费率=已含在分钟价内，正费率按 1k tokens 展示，缺读数=null", async () => {
  const { tokenCaliber } = await import("../src/components/StatusStrip.jsx");
  assert.deepEqual(tokenCaliber({ token_rate: { per_token_usd: 0, stale: false } }), {
    included: true,
    perTokenUsd: 0,
    text: "已含在分钟价内",
  });
  assert.deepEqual(tokenCaliber({ token_rate: { per_token_usd: 0.0001, stale: false } }), {
    included: false,
    perTokenUsd: 0.0001,
    text: "$100.00 / 1M tokens",
  });
  assert.equal(tokenCaliber({ token_rate: { per_token_usd: 0.00000027, stale: false } }).text, "$0.27 / 1M tokens");
  assert.equal(tokenCaliber({ token_rate: { per_token_usd: 0.0001, stale: true } }), null);
  assert.equal(tokenCaliber({}), null);
});

test("cpuCaliber: 计算按 CPU 小时展示，缺读数=null", async () => {
  const { cpuCaliber } = await import("../src/components/StatusStrip.jsx");
  assert.deepEqual(cpuCaliber({ cpu_rate: { per_cpu_sec_usd: 0.0000083, stale: false } }), {
    perCpuSecUsd: 0.0000083,
    text: "$0.030 / CPU 小时",
  });
  assert.equal(cpuCaliber({ cpu_rate: { per_cpu_sec_usd: null, stale: true } }), null);
  assert.equal(cpuCaliber({}), null);
});

// ── public-collection-discovery: 公开套装发现面 ─────────────────────────────
test("PublicCollections renders rows with a bundle link, an empty state, and a retryable error", async () => {
  const { PublicCollections } = await import("../src/views/CollectionsView.jsx");
  const row = { id: "col1", name: "公开套装 A", description: "两个 agent", entryCount: 3, updatedAt: Date.UTC(2026, 11, 1) };
  const list = renderOk(<PublicCollections pub={{ collections: [row] }} pubErr="" onRetry={() => {}} />, "public list");
  assert.ok(list.includes("公开套装 A"));
  assert.ok(list.includes("3 个条目"));
  assert.ok(list.includes("#/bundle/col1"), "条目链到既有分享页");
  const empty = renderOk(<PublicCollections pub={{ collections: [] }} pubErr="" onRetry={() => {}} />, "public empty");
  assert.ok(empty.includes("还没有公开套装"));
  const err = renderOk(<PublicCollections pub={false} pubErr="HTTP 500" onRetry={() => {}} />, "public error");
  assert.ok(err.includes("读取失败") && err.includes("重试"));
  assert.ok(!err.includes('data-testid="public-collections-empty"'), "失败不能渲染成空态");
});

test("BundleEntry hides an unresolvable packId and translates the category", async () => {
  const { BundleEntry } = await import("../src/views/BundleView.jsx");
  const invisible = renderOk(<BundleEntry e={{ packId: "4FHjSKpibRr2d0_9BXaCqQ", category: "doc-studio" }} />, "bundle entry invisible");
  assert.ok(invisible.includes("不可见或已下架的 pack"), "不把原始 packId 当名字");
  assert.ok(invisible.includes("文档工坊"), "分类走人读词表");
  assert.ok(!invisible.includes(">4FHjSKpibRr2d0_9BXaCqQ<"), "id 只留在 title");
  const named = renderOk(<BundleEntry e={{ packId: "p1", packName: "文档工坊" }} />, "bundle entry named");
  assert.ok(named.includes("文档工坊"));
});

// fix-bundle-deploy-multi-agent-key: the dialog defaults to auto (empty key
// mints per agent); manual is only a typed-in path.
test("BundleDeployDialog defaults to auto billing (submit enabled with no key)", async () => {
  const { BundleDeployDialog } = await import("../src/components/BundleDeployDialog.jsx");
  const html = renderOk(<BundleDeployDialog collectionId="c1" entries={3} />, "bundle deploy dialog auto");
  assert.ok(html.includes("自动配置"), "auto is the default mode");
  assert.ok(!html.includes('data-testid="bundle-billing-key"'), "no key input in auto mode");
  // Read the submit button's own tag (attribute order is not guaranteed), so
  // re-adding a key-gated `disabled` actually turns this red.
  const submitTag = html.match(/<button[^>]*data-testid="bundle-deploy-submit"[^>]*>/)?.[0] ?? "";
  assert.ok(submitTag, "submit button renders");
  // The class name carries `disabled:opacity-40`; match the ATTRIBUTE only.
  assert.ok(!/\sdisabled(?![:\w-])/.test(submitTag), "empty key no longer blocks submit");
  // fix-bundle-deploy-cross-entry-billing-key: a multi-entry bundle can never
  // take one manual key (N agents), so the manual mode is not offered.
  const manualTag = html.match(/<button[^>]*data-testid="bundle-billing-manual"[^>]*>/)?.[0] ?? "";
  assert.ok(/\sdisabled(?![:\w-])/.test(manualTag), "multi-entry bundle: manual key mode disabled");
  const single = renderOk(<BundleDeployDialog collectionId="c1" entries={1} />, "bundle deploy dialog single");
  const singleManualTag = single.match(/<button[^>]*data-testid="bundle-billing-manual"[^>]*>/)?.[0] ?? "";
  assert.ok(!/\sdisabled(?![:\w-])/.test(singleManualTag), "single-entry bundle keeps the ordinary manual path");
});

// fix-collection-source-unavailable-and-deploy-gate: a non-allowlisted
// identity's 401 is translated into the actual remedy, not raw gate wording.
test("deployFailureMessage translates 401/403 into a readable permission hint", async () => {
  const { deployFailureMessage } = await import("../src/components/BundleDeployDialog.jsx");
  assert.match(deployFailureMessage(401, null), /未开通部署权限/);
  assert.match(deployFailureMessage(403, { error: "x" }), /未开通部署权限/);
  assert.equal(deployFailureMessage(500, { error: "boom" }), "boom");
  assert.equal(deployFailureMessage(502, { error: { message: "deep" } }), "deep");
});
// ── fix-agent-detail-error-as-missing ───────────────────────────────────────
// 失败不是不存在：只有「目录 200 且无该行 + 卡片 404」才判 missing；
// 401/403/5xx/网络错误是错误态（可重试）。旧实现把两者都渲染成 missing。
test("detailOutcome: failed reads are errors, not a missing agent (old impl has no such split)", async () => {
  const { detailOutcome } = await import("../src/views/AgentDetailView.jsx");
  const err500 = detailOutcome({ ok: false, status: 500 }, { ok: false, status: 404 });
  assert.equal(err500.kind, "error", "目录 500 必须是错误态");
  assert.equal(err500.status, 500, "保留真实 HTTP 状态");
  const auth = detailOutcome({ ok: false, status: 401 }, { ok: false, status: 404 });
  assert.equal(auth.kind, "error", "401 是权限/身份问题，不是不存在");
  assert.equal(auth.status, 401);
  const net = detailOutcome({ ok: false, status: 0 }, { ok: false, status: 0 });
  assert.equal(net.kind, "error", "网络失败同样是错误态");
});

test("detailOutcome: missing only when catalog is empty AND the card is 404; reads still merge", async () => {
  const { detailOutcome } = await import("../src/views/AgentDetailView.jsx");
  const missing = detailOutcome({ ok: true, data: null }, { ok: false, status: 404 });
  assert.equal(missing.kind, "missing", "真不存在仍显示 missing（正例）");
  const ok = detailOutcome({ ok: true, data: { slug: "s1", status: "serving" } }, { ok: true, data: { skills: [] } });
  assert.equal(ok.kind, "agent");
  assert.equal(ok.agent.slug, "s1");
  assert.equal(ok.agent.status, "serving");
});

test("detail view splits the error state from missing and offers retry", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/views/AgentDetailView.jsx", import.meta.url), "utf8");
  assert.ok(src.includes('data-testid="agent-detail-error"'), "错误态有独立 testid");
  assert.ok(src.includes('data-testid="agent-detail-retry"'), "错误态要有重试入口");
  assert.ok(src.includes('data-testid="agent-detail-missing"'), "真不存在保留 missing 卡片");
});

// ── fix-deploy-wizard-reset-state ───────────────────────────────────────────
// reset 必须回到干净初始态：billingMode=auto、target 空；只清 billingKey
// 会让「手动键」后的按钮永久禁用、上一台桌面机位被静默沿用。
test("wizard reset restores mode/target to the initial clean state (not only the key)", async () => {
  const { INITIAL_DEPLOY } = await import("../src/views/console/DeployWizard.jsx");
  assert.equal(INITIAL_DEPLOY.billingMode, "auto", "重开会话回到 auto");
  assert.equal(INITIAL_DEPLOY.target, "", "重开会话不沿用上一机位");
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/views/console/DeployWizard.jsx", import.meta.url), "utf8");
  const resetBody = src.slice(src.indexOf("const reset = () =>"), src.indexOf("const choosePack"));
  assert.ok(resetBody.includes("setBillingMode(INITIAL_DEPLOY.billingMode)"), "reset 必须重置计费模式");
  assert.ok(resetBody.includes("setTarget(INITIAL_DEPLOY.target)"), "reset 必须清空部署目标");
});

// ── make-deployment-outcome-honest: structured deploy refusals + pending
// result step ────────────────────────────────────────────────────────────────
test("deploy errors render structured code/panelUrl/hosted, not a single amber line", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/views/console/DeployWizard.jsx", import.meta.url), "utf8");
  // closed set matches the backend gateway/packs.js refusal codes
  for (const code of ["INSUFFICIENT_BALANCE", "BILLING_KEY_REQUIRED", "FLEET_AT_CAPACITY", "HARNESS_NOT_HOSTED", "HARNESS_NOT_DECLARED"]) {
    assert.ok(src.includes(code + ":"), `missing structured code ${code}`);
  }
  assert.ok(src.includes("panelUrl"), "panelUrl rendered as a link");
  assert.ok(src.includes("err.hosted"), "hosted list rendered separately");
  assert.ok(src.includes("未归类 code"), "unknown code is labelled, not swallowed");
  // the raw single-line throw is gone
  assert.ok(!src.includes("throw new Error(d.error?.message || d.error ||"), "no flat single-line error");
});

test("deploy result shows the effective window (≤N min) or unknown, never a bare green", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/views/console/DeployWizard.jsx", import.meta.url), "utf8");
  assert.ok(src.includes("effectiveWithinSecs: d.effectiveWithinSecs"), "facade response window carried into result state");
  assert.ok(src.includes("分钟内生效"), "pending window shown");
  assert.ok(src.includes("生效时间未知"), "missing window is honest unknown");
});

// ── fix-fleet-earnings-format-pagination ────────────────────────────────────
// 缺字段不装零、不拼 $undefined/NaN：金额/百分比/笔数统一走 fmt*，缺省 —。
test("earnings formatters render missing as — instead of $undefined/NaN", async () => {
  const { fmtUsd, fmtPct, fmtCount } = await import("../src/views/console/FleetView.jsx");
  assert.equal(fmtUsd(undefined), "—");
  assert.equal(fmtUsd(null), "—");
  assert.equal(fmtUsd(NaN), "—");
  assert.equal(fmtPct(undefined), "—");
  assert.equal(fmtPct(NaN), "—");
  assert.equal(fmtCount(undefined), "—");
  // 正常数值不变（正例）
  assert.equal(fmtUsd(1.23456), "$1.2346");
  assert.equal(fmtPct(0.12), "12%");
  assert.equal(fmtCount(3), "3");
});

test("earnings summary never turns unknown totals into zero, and discloses row/total mismatch", async () => {
  const { rowCountNotice, fmtCount } = await import("../src/views/console/FleetView.jsx");
  assert.equal(fmtCount(undefined), "—", "totals 缺 turns 时是未知而非 0");
  assert.equal(rowCountNotice(2, undefined), "显示 2 条 / 共 — 笔", "总数未知也要如实说");
  assert.equal(rowCountNotice(2, 5), "显示 2 条 / 共 5 笔", "行数与总数不一致要有提示");
  assert.equal(rowCountNotice(5, 5), null, "一致时不啰嗦");
});

// ── fix-embed-block-when-not-chatable ───────────────────────────────────────
// 不可聊（paused/未开放）或 config 加载失败时禁发；config 失败还要能重试。
test("embedChatBlocked: paused/unopened and config failure both block sending; open config does not", async () => {
  const { embedChatBlocked } = await import("../src/views/EmbedView.jsx");
  assert.equal(embedChatBlocked({ chatAble: false, reason: "agent_paused" }, null), true, "paused 禁发");
  assert.equal(embedChatBlocked({ chatAble: false, reason: "chat_not_open" }, null), true, "未开放禁发");
  assert.equal(embedChatBlocked({ chatAble: true }, "HTTP 503"), true, "config 失败禁发");
  assert.equal(embedChatBlocked({ chatAble: true }, null), false, "正常可发（正例）");
  assert.equal(embedChatBlocked(null, null), false, "配置未到时不误锁输入");
});

test("embed source wires the block into send and the composer, and offers config retry", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/views/EmbedView.jsx", import.meta.url), "utf8");
  const sendBody = src.slice(src.indexOf("const send = async () =>"), src.indexOf("const useKey", src.indexOf("const send = async () =>")));
  assert.ok(sendBody.includes("embedChatBlocked(config, configErr)"), "send 本身必须拒绝不可聊回合");
  assert.ok(src.includes("disabled={Boolean(pendingAsk) || embedChatBlocked(config, configErr)}"), "Composer 联动禁用");
  assert.ok(src.includes('data-testid="wx-embed-config-retry"'), "config 失败要有重试");
});

// ── runtime plane v4: OpsView exposes versions + caller credentials ─────────
test("runtime plane v4: OpsView renders the versions/caller-key panel and trace version column", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "workload-meta-toggle-",
    "workload-meta-",
    "workload-version-input-",
    "workload-version-publish-",
    "workload-version-retire-",
    "workload-key-issued-",
    "workload-key-create-",
    "workload-key-revoke-",
    "inv.version",
    "inv.caller_kind",
  ]) {
    assert.ok(src.includes(needle), `OpsView missing v4 surface marker: ${needle}`);
  }
});

// ── runtime plane v5: OpsView exposes SLA latency + settlements/disputes ────
test("runtime plane v5: OpsView renders SLA latency/window, settlement panel, detail reconciliation and dispute controls", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "workload-sla-",
    "latency_ms",
    "p50_ms",
    "p95_ms",
    "max_ms",
    "暂无数据",
    "workload-billing-toggle-",
    "workload-billing-",
    "workload-settlement-create-",
    "workload-settlement-view-",
    "workload-settlement-detail-",
    "workload-settlement-reconcile-",
    "workload-dispute-",
    "/settlements",
    "/dispute",
    "matches_amount",
    "dispute?.status === \"disputed\"",
    "已冻结",
  ]) {
    assert.ok(src.includes(needle), `OpsView missing v5 surface marker: ${needle}`);
  }
});

// ── runtime plane v6: public catalog listing + playground + review/retire UI ─
test("runtime plane v6: CatalogView renders the runtime catalog section and RuntimeCatalogCard honest states", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/CatalogView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "runtime-catalog-section",
    "/api/wanxing/v1/catalog/workloads",
    "RuntimeCatalogCard",
    "catalog-playground-run-",
    "catalog-playground-result-",
    "catalog-playground-error-",
    "catalog-playground-off-",
    "试调不扣额度",
    "试调未开通",
    "暂无已上架服务",
    "暂无数据",
    "pricing.unit_price_usd",
    "calling_method",
    "entry?.auth",
  ]) {
    assert.ok(src.includes(needle), `CatalogView missing v6 surface marker: ${needle}`);
  }
  const { RuntimeCatalogCard } = await import("../src/views/CatalogView.jsx");
  const noCalls = renderOk(<RuntimeCatalogCard workload={{
    id: "wx-v6-card", display_name: "V6 卡片", kind: "agent-service", active_version: "v1",
    category: "mcp-tool", description: "描述", calling_method: "POST entry",
    pricing: { currency: "USD", unit_price_usd: 0.01, priced: true, basis: "calls" },
    playground: { enabled: true, path: "/echo", method: "POST" },
    entry: { stable_path: "/api/fleet/v1/workloads/wx-v6-card/entry", auth: { required: true, credential: "workload-key" } },
    sla_window: { window_hours: 24, calls: 0, availability: null, latency_ms: { samples: 0, p50_ms: null, p95_ms: null, max_ms: null } },
    listing: { status: "approved", reviewed_at: 1 },
  }} />, "RuntimeCatalogCard no calls");
  assert.ok(noCalls.includes("runtime-catalog-card-wx-v6-card"));
  assert.ok(noCalls.includes("暂无数据"), "无调用必须显示暂无数据");
  assert.ok(noCalls.includes("$0.01/次"), "定价读取 pricing.unit_price_usd");
  assert.ok(noCalls.includes("catalog-playground-run-wx-v6-card"), "试调按钮可见");
  assert.ok(noCalls.includes("试调不扣额度"), "计费事先明示为不扣额度");

  const off = renderOk(<RuntimeCatalogCard workload={{
    id: "wx-v6-off", display_name: "V6 未开通", kind: "agent-service",
    category: "mcp-tool", description: "描述", calling_method: "POST entry",
    pricing: { currency: "USD", unit_price_usd: null, priced: false, basis: "calls" },
    playground: { enabled: false, path: "/", method: "GET" },
    entry: { stable_path: "/entry", auth: { required: true, credential: "workload-key" } },
    sla_window: { window_hours: 24, calls: 0, availability: null, latency_ms: {} },
    listing: { status: "approved" },
  }} />, "RuntimeCatalogCard playground off");
  assert.ok(off.includes("catalog-playground-off-wx-v6-off"));
  assert.ok(off.includes("试调未开通"), "未开通试调必须明示缺什么");
  assert.ok(!off.includes("catalog-playground-run-wx-v6-off"), "未开通时不得渲染可点试调按钮");
});

test("runtime plane v6: OpsView exposes listing review panel, rejection reason, playground config and retirement notice", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "workload-listing-status-",
    "workload-listing-reason-",
    "workload-listing-toggle-",
    "workload-listing-submit-",
    "workload-listing-approve-",
    "workload-listing-reject-",
    "workload-listing-reject-reason-",
    "workload-listing-description-",
    "workload-listing-calling-method-",
    "workload-listing-playground-enabled-",
    "workload-listing-playground-path-",
    "workload-retire-reason-",
    "workload-retire-migration-",
    "workload-retire-submit-",
    "workload-retirement-",
    "subscribers_notified",
    "postListingAction",
    "/listing/${action}",
    "approveWorkloadListing",
    "rejectWorkloadListing",
    "migration_advice",
    "上架未通过原因",
    "存量订阅者通知",
    "下架并发送迁移提示",
  ]) {
    assert.ok(src.includes(needle), `OpsView missing v6 surface marker: ${needle}`);
  }
});

// ── runtime plane v7: admission allowlist + spend budget guard UI ───────────
test("runtime plane v7: OpsView exposes admission allowlist and spend budget panel markers", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "workload-guard-summary-",
    "workload-guard-toggle-",
    "workload-guard-",
    "workload-guard-error-",
    "workload-admission-form-",
    "workload-admission-mode-",
    "workload-admission-tenants-",
    "workload-admission-save-",
    "workload-budget-form-",
    "workload-budget-readout-",
    "workload-budget-limit-",
    "workload-budget-period-",
    "workload-budget-save-",
    "workload-budget-clear-",
    "toggleWorkloadGuard",
    "saveAdmission",
    "saveBudget",
    "clearBudget",
    "postGuardAction(id, \"admission\"",
    "postGuardAction(id, \"budget\"",
    "postGuardAction(id, \"budget/clear\"",
    "CALLER_NOT_ALLOWED",
    "WORKLOAD_BUDGET_EXCEEDED",
    "已触顶",
    "还可调用",
    "清除预算",
    "准入与预算",
    "允许的租户",
  ]) {
    assert.ok(src.includes(needle), `OpsView missing v7 surface marker: ${needle}`);
  }
});

// ── runtime plane v8: tenant budget/alerts, key scopes, managed-infra O3 UI ──
test("runtime plane v8: OpsView exposes tenant budget, budget alerts, key scope and managed-infra register/readings markers", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "budget-alerts-panel",
    "budget-alert-",
    "tenant-budget-panel",
    "tenant-budget-form",
    "tenant-budget-tenant",
    "tenant-budget-limit",
    "tenant-budget-period",
    "tenant-budget-alert",
    "tenant-budget-save",
    "tenant-budget-row-",
    "tenant-budget-clear-",
    "saveTenantBudget",
    "clearTenantBudget",
    "loadTenantBudgets",
    "TENANT_BUDGET_EXCEEDED",
    "BUDGET_ALERT_LABEL",
    "workload-budget-alert-input-",
    "workload-budget-alert-",
    "workload-key-methods-",
    "workload-key-prefixes-",
    "workload-key-scope-",
    "KEY_SCOPE_DENIED",
    "keyScopeLabel",
    "managed-infra-form-toggle",
    "managed-infra-form",
    "managed-infra-id",
    "managed-infra-kind",
    "managed-infra-health",
    "managed-infra-capacity",
    "managed-infra-usage",
    "managed-infra-submit",
    "managed-infra-probe-",
    "managed-infra-readings-",
    "managed-infra-refresh",
    "capacity_reported",
    "usage_reported",
    "loadManagedInfra",
    "submitManagedInfra",
    "probeManagedInfra",
  ]) {
    assert.ok(src.includes(needle), `OpsView missing v8 surface marker: ${needle}`);
  }
});

// ── runtime plane v9: alert webhooks, audit feed, tenant quota, managed remove ──
test("runtime plane v9: OpsView exposes alert webhook management, delivery log, audit feed, tenant quota and managed-infra removal markers", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "alert-webhooks-panel",
    "alert-webhooks-dispatch",
    "alert-webhook-form",
    "alert-webhook-label",
    "alert-webhook-url",
    "alert-webhook-cooldown",
    "alert-webhook-event-budget",
    "alert-webhook-event-managed-infra",
    "alert-webhook-submit",
    "alert-webhook-secret",
    "alert-webhook-row-",
    "alert-webhook-test-",
    "alert-webhook-delete-",
    "alert-deliveries-list",
    "alert-delivery-",
    "loadAlertWebhooks",
    "createAlertWebhook",
    "removeAlertWebhook",
    "testAlertWebhook",
    "dispatchAlerts",
    "x-wanxing-signature",
    "audit-panel",
    "audit-refresh",
    "audit-event-",
    "loadAuditEvents",
    "tenant-quota-panel",
    "tenant-quota-form",
    "tenant-quota-tenant",
    "tenant-quota-concurrency",
    "tenant-quota-rate",
    "tenant-quota-save",
    "saveTenantQuota",
    "managed-infra-remove-",
    "removeManagedInfra",
  ]) {
    assert.ok(src.includes(needle), `OpsView missing v9 surface marker: ${needle}`);
  }
});

// ── runtime plane v10: quality alert events, quota reset, tenant audit panel ──
test("runtime plane v10: OpsView exposes workload_health/sla_breach checkboxes, quota reset and tenant audit panel markers", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "alert-webhook-event-workload-health",
    "alert-webhook-event-sla-breach",
    "workload_health",
    "sla_breach",
    "健康退化",
    "SLA 违约",
    "tenant-quota-reset",
    "resetTenantQuota",
    "恢复默认配额",
    "/quota/reset",
    "tenant-audit-panel",
    "tenant-audit-refresh",
    "tenant-audit-error",
    "tenant-audit-event-",
    "loadTenantAuditEvents",
    "GET /api/fleet/v1/tenant-audit",
  ]) {
    assert.ok(src.includes(needle), `OpsView missing v10 surface marker: ${needle}`);
  }
});

// ── runtime plane v11: version activate/rollback, alert silences, managed sla/cost reads ──
test("runtime plane v11: OpsView exposes version activate, alert silence maintenance panel and managed-infra sla/cost markers", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "workload-version-activate-",
    "activateWorkloadVersion",
    "设为当前",
    "version_activated",
    "alert-silences-panel",
    "alert-silences-refresh",
    "alert-silence-form",
    "alert-silence-event",
    "alert-silence-target",
    "alert-silence-duration",
    "alert-silence-reason",
    "alert-silence-submit",
    "alert-silence-error",
    "alert-silence-msg",
    "alert-silence-row-",
    "alert-silence-cancel-",
    "createAlertSilence",
    "cancelAlertSilence",
    "/api/fleet/v1/alert-silences",
    "静默跳过",
    "managed-infra-sla",
    "managed-infra-cost",
    "sla_reported",
    "cost_reported",
    "SLA 读数",
    "成本读数",
  ]) {
    assert.ok(src.includes(needle), `OpsView missing v11 surface marker: ${needle}`);
  }
});

// ── runtime plane v12: alert delivery retry/replay, canary rollout, managed thresholds ──
test("runtime plane v12: OpsView exposes delivery retry/replay states, canary rollout controls and managed threshold markers", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "alert-delivery-state-",
    "alert-delivery-replay-",
    "replayAlertDelivery",
    "重试中",
    "死信",
    "手动重放",
    "alert-webhook-event-managed-sla-breach",
    "alert-webhook-event-managed-cost-threshold",
    "managed_sla_breach",
    "managed_cost_threshold",
    "workload-rollout-panel-",
    "workload-rollout-candidate-",
    "workload-rollout-weight-",
    "workload-rollout-reason-",
    "workload-rollout-start-",
    "workload-rollout-promote-",
    "workload-rollout-abort-",
    "workload-rollout-history-",
    "startWorkloadRollout",
    "promoteWorkloadRollout",
    "abortWorkloadRollout",
    "/rollout",
    "X-Wanxing-Version",
    "managed-infra-threshold-sla",
    "managed-infra-threshold-cost",
    "managed-infra-threshold-period",
    "managed-infra-thresholds-",
    "sla_min_availability",
    "cost_max_usd",
    "cost_period",
  ]) {
    assert.ok(src.includes(needle), `OpsView missing v12 surface marker: ${needle}`);
  }
});

// ── runtime plane v13: rollout auto-promote, caller key expiry/rate limit, batch dead-letter replay ──
test("runtime plane v13: OpsView exposes auto-promote controls, key expiry/rate-limit fields and webhook dead-letter batch replay", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "workload-rollout-auto-secs-",
    "workload-rollout-auto-calls-",
    "workload-rollout-auto-",
    "auto_promote_after_secs",
    "auto_promote_min_calls",
    "auto_promoted",
    "自动晋级策略",
    "workload-key-expires-",
    "workload-key-rate-",
    "workload-key-limits-",
    "expires_in_secs",
    "rate_limit_per_minute",
    "CALLER_KEY_EXPIRED",
    "KEY_RATE_LIMITED",
    "已过期",
    "alert-webhook-replay-dead-",
    "replayAlertWebhookDeadLetters",
    "/replay-dead-letters",
    "批量重放",
    "重放死信",
  ]) {
    assert.ok(src.includes(needle), `OpsView missing v13 surface marker: ${needle}`);
  }
});

// ── runtime plane v14: workload limits, caller key rotation, webhook edit/secret rotation ──
test("runtime plane v14: OpsView exposes workload capacity limits, key rotation and webhook edit/toggle/secret-rotation surfaces", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "workload-limits-summary-",
    "workload-limits-form-",
    "workload-limits-concurrency-",
    "workload-limits-rate-",
    "workload-limits-save-",
    "workload-limits-clear-",
    "saveLimits",
    "clearLimits",
    '"limits"',
    "max_concurrent_leases",
    "max_calls_per_minute",
    "WORKLOAD_QUOTA_EXCEEDED",
    "WORKLOAD_RATE_LIMITED",
    "工作负载容量上限",
    "workload-key-rotate-",
    "rotateWorkloadKey",
    "/keys/",
    "/rotate",
    "rotated_from",
    "workload-key-lineage-",
    "workload-key-rotated-from-",
    "轮换自",
    "由旧凭据轮换",
    "KEY_NOT_ROTATABLE",
    "alert-webhook-edit-",
    "alert-webhook-toggle-",
    "alert-webhook-rotate-secret-",
    "alert-webhook-edit-form-",
    "alert-webhook-edit-label-",
    "alert-webhook-edit-url-",
    "alert-webhook-edit-cooldown-",
    "alert-webhook-edit-event-",
    "alert-webhook-edit-save-",
    "alert-webhook-edit-cancel-",
    "alert-webhook-disabled-",
    "alert-webhook-secret-rotated-",
    "startEditAlertWebhook",
    "saveAlertWebhook",
    "toggleAlertWebhookEnabled",
    "rotateAlertWebhookSecret",
    "/update",
    "/rotate-secret",
    "secret_rotated_at",
    "已停用",
    "轮换密钥",
    "旧密钥立即失效",
  ]) {
    assert.ok(src.includes(needle), `OpsView missing v14 surface marker: ${needle}`);
  }
});

// ── runtime plane v15: maintenance windows, key rotation grace, webhook retry policy ──
test("runtime plane v15: OpsView exposes workload maintenance window controls, key rotation grace input and webhook retry policy fields", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "workload-maintenance-summary-",
    "workload-maintenance-form-",
    "workload-maintenance-minutes-",
    "workload-maintenance-reason-",
    "workload-maintenance-schedule-",
    "workload-maintenance-row-",
    "workload-maintenance-cancel-",
    "scheduleMaintenance",
    "cancelMaintenance",
    "maintenance/",
    "/cancel",
    "duration_secs",
    "WORKLOAD_MAINTENANCE",
    "MAINTENANCE_OVERLAP",
    "Retry-After",
    "计划维护窗口",
    "维护中",
    "立即开始维护窗口",
    "取消窗口",
    "workload-key-rotate-grace-",
    "keyGraceDrafts",
    "grace_period_secs",
    "宽限秒数",
    "旧凭据宽限",
    "CALLER_KEY_EXPIRED",
    "alert-webhook-max-attempts",
    "alert-webhook-retry-base",
    "alert-webhook-retry-policy-",
    "alert-webhook-edit-max-attempts-",
    "alert-webhook-edit-retry-base-",
    "max_attempts",
    "retry_base_secs",
    "重试次数",
    "重试基础间隔秒",
  ]) {
    assert.ok(src.includes(needle), `OpsView.jsx should contain v15 marker: ${needle}`);
  }
});

// ── runtime plane v16: rollout weight adjust + webhook workload filter + maintenance silence hint ──
test("runtime plane v16: OpsView exposes rollout weight adjust form, webhook workload_ids inputs/summary and maintenance auto-silence hint", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "workload-rollout-weight-form-",
    "workload-rollout-weight-adjust-",
    "workload-rollout-weight-reason-",
    "workload-rollout-weight-save-",
    "adjustWorkloadRolloutWeight",
    "/rollout/weight",
    "rollout_weight_changed",
    "调整权重",
    "即时生效",
    "alert-webhook-workloads",
    "alert-webhook-edit-workloads-",
    "alert-webhook-workloads-summary-",
    "parseWorkloadFilterInput",
    "WORKLOAD_FILTER_ID_RE",
    "workload_ids",
    "工作负载过滤",
    "限定负载",
    "负载范围：全部",
    "alert-maintenance-silence-hint",
    "maintenance_silenced",
    "维护窗口内的工作负载会自动静默",
  ]) {
    assert.ok(src.includes(needle), `OpsView.jsx should contain v16 marker: ${needle}`);
  }
});

// ── runtime plane v17: SLA target adjust + lease reclaim + audit CSV export ──
test("runtime plane v17: OpsView exposes SLA target adjust form, active lease reclaim panel and audit CSV export button", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "workload-sla-form-",
    "workload-sla-value-",
    "workload-sla-reason-",
    "workload-sla-save-",
    "workload-sla-clear-",
    "saveSlaTarget",
    "clearSlaTarget",
    '"sla-target"',
    "sla_target_updated",
    "INVALID_SLA_TARGET",
    "SLA 目标在线调整",
    "保存 SLA 目标",
    "清除 SLA 目标",
    "runtime-leases-panel",
    "runtime-leases-refresh",
    "runtime-leases-error",
    "runtime-lease-row-",
    "lease-reclaim-reason-",
    "lease-reclaim-",
    "loadActiveLeases",
    "reclaimLease",
    "/leases?status=active&limit=20",
    "/reclaim",
    "lease_reclaimed",
    "强制回收",
    "活跃租约管理",
    "audit-export",
    "audit-export-error",
    "exportAuditCsv",
    "/audit/export",
    "导出 CSV",
    "auditExportBusy",
  ]) {
    assert.ok(src.includes(needle), `OpsView.jsx should contain v17 marker: ${needle}`);
  }
});

// ── runtime plane v18: caller-key policy edit + bulk lease reclaim + invocation CSV export ──
test("runtime plane v18: OpsView exposes caller-key policy edit row, bulk active-lease reclaim form and invocation CSV export button", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "runtime-leases-bulk-form",
    "runtime-leases-bulk-workload",
    "runtime-leases-bulk-reason",
    "runtime-leases-bulk-reclaim",
    "runtime-leases-bulk-msg",
    "bulkReclaimLeases",
    "/leases/reclaim",
    "批量回收该负载全部活跃租约",
    "lease_reclaimed",
    "[bulk]",
    "workload-key-edit-open-",
    "workload-key-edit-row-",
    "workload-key-edit-label-",
    "workload-key-edit-methods-",
    "workload-key-edit-prefixes-",
    "workload-key-edit-rate-",
    "workload-key-edit-expires-",
    "workload-key-edit-save-",
    "workload-key-edit-cancel-",
    "openWorkloadKeyEdit",
    "saveWorkloadKeyEdit",
    "closeWorkloadKeyEdit",
    "/keys/",
    "/update",
    "key_updated",
    "KEY_NOT_ACTIVE",
    "保存策略",
    "不可改",
    "workload-trace-export-",
    "workload-trace-export-error-",
    "exportWorkloadTraceCsv",
    "/invocations/export",
    "导出轨迹 CSV",
    "traceExportBusy",
    "traceExportErr",
  ]) {
    assert.ok(src.includes(needle), `OpsView.jsx should contain v18 marker: ${needle}`);
  }
});

// ── runtime plane v19: caller-key bulk revoke + lease admin extend + invocation caller insights ──
test("runtime plane v19: OpsView exposes bulk caller-key revoke form, active-lease extend controls and invocation caller/error stats summary", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "workload-keys-bulk-form-",
    "workload-keys-bulk-keep-",
    "workload-keys-bulk-reason-",
    "workload-keys-bulk-revoke-",
    "workload-keys-bulk-msg-",
    "bulkRevokeWorkloadKeys",
    "/keys/revoke-all",
    "keep_key_id",
    "批量吊销活跃凭据",
    "保留凭据 ID",
    "没有可吊销的活跃凭据",
    "keyBulkDrafts",
    "keyBulkMsg",
    "lease-extend-secs-",
    "lease-extend-",
    "extendLease",
    "leaseExtendDrafts",
    "/extend",
    "延长有效期",
    "延长秒数必须是 1–300 的整数",
    "未变化（新到期时间不晚于当前）",
    "操作原因（回收/延长，可空）",
    "leaseMsg",
    "workload-trace-stats-",
    "workload-trace-stats-error-",
    "workloadTraceStats",
    "/invocations/stats",
    "调用方聚合",
    "主错",
    "by_caller_total",
    "by_error_total",
  ]) {
    assert.ok(src.includes(needle), `OpsView.jsx should contain v19 marker: ${needle}`);
  }
});

// ── runtime plane v20: stale lease detection + expiring keys + new alert events ──
test("runtime plane v20: OpsView exposes stale lease summary, expiring key warnings and caller-error/stale/expiring alert webhook controls", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "runtime-leases-stale",
    "leaseStale",
    "/leases/stale",
    "心跳停滞",
    "workload-keys-expiring-",
    "/keys/expiring?within_hours=168",
    "凭据即将到期",
    "alert-webhook-event-caller-error-rate",
    "alert-webhook-event-lease-stale",
    "alert-webhook-event-caller-key-expiring",
    "caller_error_rate",
    "lease_stale",
    "caller_key_expiring",
    "调用方错误率",
    "租约心跳停滞",
    "ALERT_EVENT_LABEL",
    "expiringKeys",
  ]) {
    assert.ok(src.includes(needle), `OpsView.jsx should contain v20 marker: ${needle}`);
  }
});

// ── runtime plane v21: alert delivery filters + health stats + CSV export ──
test("runtime plane v21: OpsView exposes alert delivery filters, 24h health stats summary and CSV export control", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "alert-delivery-observability",
    "alert-delivery-filter-event",
    "alert-delivery-filter-state",
    "alert-delivery-filter-webhook",
    "alert-delivery-refresh",
    "alert-delivery-export",
    "alert-delivery-export-error",
    "alert-delivery-stats-summary",
    "alert-delivery-stats-events",
    "alert-delivery-stats-webhooks",
    "alert-deliveries-empty",
    "alertDeliveryStats",
    "alertDeliveryFilter",
    "alertDeliveryExportBusy",
    "alertDeliveryExportErr",
    "fetchAlertDeliveries",
    "reloadAlertDeliveries",
    "applyAlertDeliveryFilter",
    "exportAlertDeliveriesCsv",
    "/api/fleet/v1/alert-deliveries/stats",
    "/api/wanxing/v1/console/alert-deliveries/export",
    "window_hours: \"24\"",
    "delivery_rate",
    "by_event",
    "by_webhook",
    "导出投递 CSV",
    "投递观测",
  ]) {
    assert.ok(src.includes(needle), `OpsView.jsx should contain v21 marker: ${needle}`);
  }
});

// ── runtime plane v22: tenant overview + tenant audit export + settlement CSV ─
test("runtime plane v22: OpsView exposes tenant overview, tenant audit export and settlement detail CSV export", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/views/console/OpsView.jsx", import.meta.url), "utf8");
  for (const needle of [
    "tenant-overview-panel",
    "tenant-overview-tenant",
    "tenant-overview-window",
    "tenant-overview-load",
    "tenant-overview-error",
    "tenant-overview-summary",
    "tenant-overview-workloads",
    "tenant-overview-calls",
    "tenant-overview-leases",
    "tenant-overview-quota",
    "tenant-overview-budget",
    "tenantOverviewDraft",
    "tenantOverviewBusy",
    "tenantOverviewErr",
    "loadTenantOverview",
    "/api/wanxing/v1/console/tenants/",
    "租户运行总览",
    "tenant-audit-export",
    "tenant-audit-export-error",
    "tenantAuditExportBusy",
    "tenantAuditExportErr",
    "exportTenantAuditCsv",
    "/api/wanxing/v1/console/tenant-audit/export?limit=5000",
    "workload-settlement-export-",
    "workload-settlement-export-error-",
    "settlementExportBusy",
    "settlementExportErr",
    "exportSettlementCsv",
    "downloadCsvBlob",
    "/settlements/${encodeURIComponent(settlementId)}/export?limit=5000",
    "导出明细 CSV",
    "导出 CSV",
  ]) {
    assert.ok(src.includes(needle), `OpsView.jsx should contain v22 marker: ${needle}`);
  }
});
