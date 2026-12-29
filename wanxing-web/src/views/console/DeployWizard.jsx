// ── Deployment wizard (add-deploy-wizard M4①; directory source M4②) ────────
// Moved verbatim from ConsoleView in the IA refactor (M4④ 前置) — the deploy
// panel's stepped flow. Draft state lives across steps; a refusal on the
// billing step keeps everything entered.
import { useEffect, useState } from "react";
import { SkeletonLines } from "../../components/Skeleton.jsx";
import { Textarea } from "../../components/ui/textarea"
import { Input } from "../../components/ui/input";;
import { Select } from "../../components/ui/select";
import { Checkbox } from "../../components/ui/checkbox";
import { Button } from "../../components/ui/button";

// ── Deployment wizard (add-deploy-wizard, M4①) ──────────────────────────────
//
// The deploy panel's stepped flow: pack → agents → per-agent config → billing
// & notification → result with the visibility close-out (host allowance +
// allowlist caller) brought forward from the management area. Every knob
// rides existing endpoints — this component is orchestration, not a new
// engine. Draft state lives across steps; a refusal on the billing step
// keeps everything entered (spec scenario).
// Reopening the wizard must return to a clean first deployment: the mode back
// to auto and the target unset, not just the key cleared.
export const INITIAL_DEPLOY = { billingMode: "auto", target: "" };
const RHYTHM_PRESETS = [
  { key: "none", label: "不设节奏（按需唤醒）" },
  { key: "15m", label: "每 15 分钟", entries: [{ every: "15m" }] },
  { key: "1h", label: "每小时", entries: [{ every: "1h" }] },
  { key: "daily", label: "每天 09:30", entries: [{ daily: "09:30" }] },
  { key: "custom", label: "自定义（JSON 数组）" },
];
const STEP_LABELS = ["选包", "勾选 agent", "配置", "计费与通知"];
const BILLING_PANEL_URL = "https://token.finddatatech.cloud";
// Structured deploy-refusal codes (paas gateway/packs.js). A closed set shared
// with the backend; an unknown code falls back to the raw message + the code,
// never a guessed label.
const DEPLOY_ERROR_CODES = {
  INSUFFICIENT_BALANCE: { msg: "余额不足——补齐后重试", panelUrl: BILLING_PANEL_URL },
  BILLING_KEY_REQUIRED: { msg: "缺少计费键", panelUrl: BILLING_PANEL_URL },
  BILLING_KEY_INVALID: { msg: "计费键无效", panelUrl: BILLING_PANEL_URL },
  FLEET_AT_CAPACITY: { msg: "运行位已满——补一台机器后再试" },
  HARNESS_NOT_HOSTED: { msg: "所选 harness 未被该运行位托管" },
  HARNESS_NOT_DECLARED: { msg: "所选 harness 未在 pack 中声明" },
  HARNESS_NOT_EXECUTABLE: { msg: "所选 harness 当前不可执行" },
  MODEL_LANE_REJECTED: { msg: "模型车道拒绝了该部署" },
  MODEL_NOT_IN_ROSTER: { msg: "模型不在允许清单中" },
  SECRET_INVALID: { msg: "凭据无效" },
};
const DeployError = ({ err }) => {
  if (!err) return null;
  const code = err.code;
  const known = code && DEPLOY_ERROR_CODES[code];
  const msg = known ? known.msg : String(err.message || err);
  return (
    <div className="text-xs text-amber-600 dark:text-amber-400 space-y-1" data-testid="wizard-error" data-code={code ?? ""}>
      <div>{msg}</div>
      {known?.panelUrl ? (
        <a href={known.panelUrl} target="_blank" rel="noreferrer" className="text-xs underline hover:text-amber-700 dark:hover:text-amber-300" data-testid="wizard-error-panel">{known.panelUrl}</a>
      ) : null}
      {err.hosted ? (
        <div className="text-[11px] text-slate-400">已托管：{err.hosted.join("、")}</div>
      ) : null}
      {(!code || !known) && code ? (
        <div className="text-[11px] text-amber-700 dark:text-amber-300">未归类 code：{code}</div>
      ) : null}
    </div>
  );
};
// One billing key binds exactly one agent (back-end refusal rule): shown at
// the selection step the moment a second agent is picked, and again at the
// billing step as the backstop — one source of truth for both.
const ONE_KEY_ONE_AGENT_NOTE = "勾选了多个 agent：平台要求一个计费键只绑一个 agent——若被拒收，请在面板为每个 agent 各建一键后分批部署。";

export function DeployWizard({ packs, loadMyPacks, authFetch }) {
  // M4②: the pack step's two sources — the author's own packs and the
  // deployable directory (console catalog pack list with in-service state).
  const [source, setSource] = useState("mine");
  const [dirPacks, setDirPacks] = useState(null);
  const [dirErr, setDirErr] = useState("");
  const [step, setStep] = useState(1);
  const [packId, setPackId] = useState(null);
  const [version, setVersion] = useState("");
  const [picked, setPicked] = useState(new Set());
  const [cfg, setCfg] = useState({}); // agentId → { model, budget, rhythmKey, rhythmJson }
  const [billingKey, setBillingKey] = useState("");
  // auto = the platform mints one key per agent via 词元; manual = BYOK paste.
  const [billingMode, setBillingMode] = useState(INITIAL_DEPLOY.billingMode);
  const [notifyChannel, setNotifyChannel] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [result, setResult] = useState(null); // { version, rows: [{agentId, slug, share}] }
  const [alwDraft, setAlwDraft] = useState({});
  const [alwNote, setAlwNote] = useState({});
  const [callerEmail, setCallerEmail] = useState({});
  const [callerNote, setCallerNote] = useState({});
  // Deploy target (add-desktop-fleet-runner ③): cloud auto-placement, or one
  // of the deployer's paired desktop seats (ownership is re-verified
  // server-side; the seat grant rides the forward).
  const [seats, setSeats] = useState(null);
  const [target, setTarget] = useState(INITIAL_DEPLOY.target);
  useEffect(() => {
    (async () => {
      try {
        const r = await authFetch("/api/wanxing/v1/console/devices");
        if (r.ok) setSeats((await r.json()).devices ?? []);
        else setSeats([]);
      } catch { setSeats([]); }
    })();
  }, []);

  const sourcePacks = source === "mine" ? packs : (dirPacks?.packs ?? []);
  const pack = (source === "mine" ? packs : (dirPacks?.packs ?? []))?.find((p) => p.id === packId) ?? null;
  const agents = pack?.deployableAgents ?? [];
  const detailUnavailable = packs?.filter((p) => p.detailUnavailable) ?? [];
  const deployable = packs?.filter((p) => p.deployable) ?? [];
  const undeployable = packs?.filter((p) => !p.deployable && !p.detailUnavailable) ?? [];

  const reset = () => {
    setStep(1);
    setSource("mine");
    setPackId(null);
    setVersion("");
    setPicked(new Set());
    setCfg({});
    setBillingKey("");
    setBillingMode(INITIAL_DEPLOY.billingMode);
    setTarget(INITIAL_DEPLOY.target);
    setNotifyChannel("");
    setErr("");
    setResult(null);
    setAlwDraft({});
    setAlwNote({});
    setCallerEmail({});
    setCallerNote({});
  };

  const choosePack = (p) => {
    setPackId(p.id);
    setVersion("");
    // A cluster declaration pre-checks its default members only; optional
    // members stay available (add-cluster-catalog-grouping). No declaration
    // keeps the full pre-check.
    const deployable = p.deployableAgents ?? [];
    const defaults = p.cluster?.defaultAgents ?? null;
    setPicked(new Set(deployable.filter((a) => !defaults || defaults.includes(a.id)).map((a) => a.id)));
    setCfg(Object.fromEntries(deployable.map((a) => [a.id, { model: "", budget: "", rhythmKey: "none", rhythmJson: "", harness: "" }])));
    setErr("");
    setStep(2);
  };

  const toggleAgent = (id) => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // The share card follows the backend verdict. A refused read (403/404 —
  // someone else's or an unknown slug) shows as an error state, never a
  // clickable chat URL (fix-share-card-deployment-state).
  const loadShare = async (slug) => {
    const r = await authFetch(`/api/wanxing/v1/console/my/deployments/${encodeURIComponent(slug)}/share`).catch(() => null);
    if (!r) return null;
    if (r.ok) return r.json().catch(() => null);
    return { error: r.status === 404 ? "部署未找到" : r.status === 403 ? "无权查看该部署" : `分享卡不可用（HTTP ${r.status}）` };
  };

  const submit = async () => {
    setErr("");
    setBusy(true);
    try {
      // Empty field = the dimension rides absent (declaration default); an
      // explicit clear (null) is NOT sent — a deploy's initial config never
      // carries clear semantics.
      const models = {};
      const budgets = {};
      const rhythms = {};
      const harnesses = {};
      for (const id of picked) {
        const c = cfg[id] ?? {};
        if (c.model?.trim()) models[id] = c.model.trim();
        if (c.budget?.trim()) budgets[id] = Number(c.budget);
        // Empty = follow the pack's declaration (same absent-means-default rule).
        if (c.harness?.trim()) harnesses[id] = c.harness.trim();
        if (c.rhythmKey === "custom") {
          const text = (c.rhythmJson ?? "").trim();
          if (text) {
            try {
              rhythms[id] = JSON.parse(text);
            } catch {
              throw new Error(`「${agents.find((a) => a.id === id)?.name ?? id}」的节奏 JSON 解析失败——需是数组，如 [{"every":"1h"}]`);
            }
          }
        } else if (c.rhythmKey && c.rhythmKey !== "none") {
          const preset = RHYTHM_PRESETS.find((p) => p.key === c.rhythmKey);
          if (preset?.entries) rhythms[id] = preset.entries;
        }
      }
      const body = {
        ...(version ? { version: Number(version) } : {}),
        ...(target ? { runnerId: target } : {}),
        ...(billingMode === "manual" && billingKey ? { billingKey } : {}),
        ...(notifyChannel ? { notifyChannel } : {}),
        agents: [...picked],
        ...(Object.keys(models).length ? { models } : {}),
        ...(Object.keys(budgets).length ? { budgets } : {}),
        ...(Object.keys(rhythms).length ? { rhythms } : {}),
        ...(Object.keys(harnesses).length ? { harnesses } : {}),
      };
      const r = await authFetch(`/api/wanxing/v1/console/my/packs/${encodeURIComponent(packId)}/deploy`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(new Error(d.error?.message || d.error || `HTTP ${r.status}`), { code: d.error?.code, panelUrl: d.error?.panelUrl, hosted: d.error?.hosted, status: r.status });
      // Share cards for every deployed slug (typically one).
      const rows = await Promise.all((d.deployed ?? []).map(async (x) => ({
        agentId: x.agentId,
        slug: x.slug,
        share: await loadShare(x.slug),
      })));
      setResult({ version: d.version, rows, effectiveWithinSecs: d.effectiveWithinSecs ?? null });
      setStep(5);
      loadMyPacks();
    } catch (e) {
      setErr(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };

  const saveAllowance = async (slug) => {
    const limit = (alwDraft[slug] ?? "").trim() === "" ? 0 : Number(alwDraft[slug]);
    if (!Number.isInteger(limit) || limit < 0) return setAlwNote((p) => ({ ...p, [slug]: "额度必须是 ≥0 的整数（分钟）" }));
    const r = await authFetch(`/api/wanxing/v1/console/deployments/${encodeURIComponent(slug)}/host-allowance`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limitMinutes: limit }),
    });
    const d = await r.json().catch(() => ({}));
    setAlwNote((p) => ({ ...p, [slug]: r.ok ? "已保存——下一回合起生效" : String(d?.error || `HTTP ${r.status}`) }));
    if (r.ok && result) {
      const share = await loadShare(slug);
      setResult({ ...result, rows: result.rows.map((x) => (x.slug === slug ? { ...x, share: share ?? x.share } : x)) });
    }
  };

  const addCaller = async (slug) => {
    const email = (callerEmail[slug] ?? "").trim();
    if (!email) return;
    const r = await authFetch(`/api/wanxing/v1/console/deployments/${encodeURIComponent(slug)}/callers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    const d = await r.json().catch(() => ({}));
    if (r.ok) {
      setCallerEmail((p) => ({ ...p, [slug]: "" }));
      setCallerNote((p) => ({ ...p, [slug]: "已添加" }));
    } else {
      setCallerNote((p) => ({ ...p, [slug]: String(d?.error || `HTTP ${r.status}`) }));
    }
  };

  const loadDirectory = () => {
    setDirErr("");
    authFetch("/api/wanxing/v1/console/catalog/packs")
      .then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
        setDirPacks(d);
      })
      .catch((e) => setDirErr(String(e?.message || e)));
  };

  const switchSource = (next) => {
    setSource(next);
    setPackId(null);
    setPicked(new Set());
    setCfg({});
    setErr("");
    if (next === "dir" && !dirPacks && !dirErr) loadDirectory();
  };

  const inputCls = "px-2 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono";

  // Result step: share cards + the visibility close-out per deployed slug.
  if (step === 5 && result) {
    return (
      <div className="space-y-3" data-testid="wizard-result">
        <div className="flex items-center gap-2">
          <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300 font-mono text-xs">已部署 v{result.version}</span>
          <span className="text-xs text-slate-500" data-testid="wizard-effective">
            {result.effectiveWithinSecs != null ? `≤${Math.ceil(Number(result.effectiveWithinSecs) / 60)} 分钟内生效` : "生效时间未知"}
          </span>
          <Button variant="bare" onClick={reset} className="ml-auto px-2 py-1 rounded border border-slate-300 dark:border-slate-700 text-xs">再部署一个</Button>
        </div>
        {(result.rows ?? []).map(({ agentId, slug, share }) => {
          const denied = Boolean(share?.error);
          const chatUrl = denied ? null : (share?.chatUrl ?? `#/chat/${slug}`);
          return (
          <div key={slug} className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 space-y-2">
            <div className="text-xs space-y-1" data-testid="share-card">
              <div className="flex gap-2 items-center">
                <span className={`px-1.5 py-0.5 rounded font-mono ${share?.chatable ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300" : "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300"}`}>{denied ? "不可查看" : share?.chatable == null ? "未知" : share.chatable ? "可对话" : "未开放"}</span>
                {chatUrl && (
                  <>
                    <code className="truncate flex-1">{chatUrl}</code>
                    <Button variant="bare" onClick={() => navigator.clipboard?.writeText(chatUrl)} className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700">复制</Button>
                    <a href={chatUrl} target="_blank" rel="noreferrer" className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700">打开</a>
                  </>
                )}
              </div>
              <div className="text-slate-500">{share?.error ?? share?.chatableReason ?? `agent：${agentId}`}</div>
              {share?.allowance && <div className="text-slate-500">部署者额度：余 {share.allowance.remainingMinutes}/{share.allowance.limitMinutes} 分钟</div>}
            </div>
            <div className="border-t border-slate-100 dark:border-slate-900 pt-2 space-y-1.5">
              <div className="text-[11px] text-slate-400">开放对话：设置一次性额度（访客对话按分钟实扣你的计费键，扣完即止）。</div>
              <div className="flex gap-2 items-center">
                <Input unstyled aria-label="一次性额度（分钟，0=关闭）"
                  value={alwDraft[slug] ?? ""}
                  onChange={(e) => setAlwDraft((p) => ({ ...p, [slug]: e.target.value }))}
                  inputMode="numeric"
                  placeholder="分钟（0=关闭）"
                  className={`${inputCls} w-32`}
                  data-testid={`wizard-allowance-${slug}`}
                />
                <Button variant="bare" onClick={() => saveAllowance(slug)} className="px-2 py-1 rounded bg-accent text-white text-xs">设置额度</Button>
                {alwNote[slug] && <span className="text-xs text-amber-600 dark:text-amber-400">{alwNote[slug]}</span>}
              </div>
              <div className="text-[11px] text-slate-400">API 调用者：把 email 加进允许清单（私有 agent 的调用门）。</div>
              <div className="flex gap-2 items-center">
                <Input unstyled aria-label="API 调用者邮箱"
                  value={callerEmail[slug] ?? ""}
                  onChange={(e) => setCallerEmail((p) => ({ ...p, [slug]: e.target.value }))}
                  placeholder="调用者邮箱"
                  className={`${inputCls} flex-1`}
                  data-testid={`wizard-caller-${slug}`}
                />
                <Button variant="bare" onClick={() => addCaller(slug)} className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 text-xs">添加调用者</Button>
                {callerNote[slug] && <span className="text-xs text-amber-600 dark:text-amber-400">{callerNote[slug]}</span>}
              </div>
            </div>
          </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="space-y-3" data-testid={`wizard-step-${step}`}>
      <div className="text-[11px] text-slate-500" data-testid="wizard-prep-note">
        准备：无需手动创建计费键——部署时经词元自动为每个 agent 铸一把（第 4 步可切「使用自有键」）。
        首次使用需在 <a href={BILLING_PANEL_URL} target="_blank" rel="noreferrer" className="underline">计费面板</a> 用寻数账号登录一次以自动开户，之后无需再操作。
      </div>
      <div className="flex items-center gap-1 text-xs">
        {STEP_LABELS.map((label, i) => (
          <span key={label} className={`px-2 py-0.5 rounded-full ${step === i + 1 ? "bg-accent text-white" : "bg-slate-100 dark:bg-slate-800 text-slate-500"}`}>
            {i + 1}. {label}
          </span>
        ))}
        {packId && (
          <Button variant="bare" onClick={reset} className="ml-auto text-slate-400 hover:underline">关闭向导</Button>
        )}
      </div>

      {step === 1 && (
        <div className="space-y-2">
          <div className="flex gap-2 items-center">
            {[
              ["mine", "我的 pack"],
              ["dir", "目录可部署"],
            ].map(([key, label]) => (
              <Button variant="bare"
                key={key}
                onClick={() => switchSource(key)}
                className={`text-xs px-2.5 py-1 rounded-full border ${source === key ? "bg-accent text-white border-transparent" : "border-slate-300 dark:border-slate-700 text-slate-500"}`}
                data-testid={`wizard-source-${key}`}
              >
                {label}
              </Button>
            ))}
          </div>
          {source === "mine" && (
            <div className="space-y-1">
              {deployable.map((p) => (
                <div key={p.id} className="flex gap-2 items-center flex-wrap">
                  <span className="px-1.5 py-0.5 rounded font-mono bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">可部署</span>
                  <Button variant="bare" onClick={() => choosePack(p)} className="text-left hover:underline" data-testid={`wizard-pack-row-${p.id}`}>
                    {p.name}（v{p.version}{p.visibility === "private" ? " · 私有" : ""}）
                  </Button>
                  <span className="text-slate-400">{(p.deployableAgents ?? []).map((a) => a.name ?? a.id).join("、") || "—"}</span>
                </div>
              ))}
              {undeployable.map((p) => (
                <div key={p.id} className="flex gap-2 items-center opacity-60">
                  <span className="px-1.5 py-0.5 rounded font-mono bg-slate-100 text-slate-500 dark:bg-slate-800">无契约</span>
                  <span className="text-left">{p.name}（v{p.version}）——pack 内没有带 serving 契约的 agent，不可部署为服务</span>
                </div>
              ))}
              {/* A failed detail read is not "no contract": keep the pack visible
                  with an error + retry instead of silently marking it undeployable. */}
              {detailUnavailable.map((p) => (
                <div key={p.id} className="flex gap-2 items-center flex-wrap">
                  <span className="px-1.5 py-0.5 rounded font-mono bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">读取失败</span>
                  <span className="text-left">{p.name}（v{p.version}）——pack 详情暂不可读，无法判定可部署性</span>
                  <Button variant="bare" onClick={() => loadMyPacks?.()} className="underline ml-1">重试</Button>
                </div>
              ))}
            </div>
          )}
          {source === "dir" && (
            <div className="space-y-1">
              {dirErr && <div className="text-xs text-amber-600 dark:text-amber-400">目录读取失败（{dirErr}）<Button variant="bare" onClick={loadDirectory} className="underline ml-1">重试</Button></div>}
              {!dirErr && !dirPacks && <SkeletonLines rows={2} />}
              {dirPacks && (dirPacks.packs ?? []).filter((p) => p.deployable || p.detailUnavailable).length === 0 && (
                <div className="text-xs text-slate-500">目录里暂无可部署的 pack（公开且含 serving 契约）。</div>
              )}
              {(dirPacks?.packs ?? []).filter((p) => p.deployable).map((p) => (
                <div key={p.id} className="flex gap-2 items-center flex-wrap">
                  {p.featured && <span className="text-amber-500" title="千面策展精选">★</span>}
                  {p.category && <span className="px-1.5 py-0.5 rounded font-mono bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300">{p.category}</span>}
                  {p.deployed ? (
                    <span className="text-left text-slate-500" title="已在役——升级/重部署走作者侧（「我的 pack」），本面不接管在役部署">
                      <span className="px-1.5 py-0.5 rounded font-mono bg-slate-100 text-slate-400 dark:bg-slate-800" data-testid={`wizard-dir-inservice-${p.id}`}>在役</span>{" "}
                      {p.name}（v{p.version}）
                    </span>
                  ) : (
                    <Button variant="bare" onClick={() => choosePack(p)} className="text-left hover:underline" data-testid={`wizard-dir-row-${p.id}`}>
                      {p.name}（v{p.version}）
                    </Button>
                  )}
                  <span className="text-slate-400">{(p.deployableAgents ?? []).map((a) => a.name ?? a.id).join("、") || "—"}</span>
                </div>
              ))}
              {(dirPacks?.packs ?? []).filter((p) => p.detailUnavailable).map((p) => (
                <div key={p.id} className="flex gap-2 items-center flex-wrap">
                  <span className="px-1.5 py-0.5 rounded font-mono bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">读取失败</span>
                  <span className="text-left text-slate-500">{p.name}（v{p.version}）——pack 详情暂不可读，无法判定可部署性</span>
                  <Button variant="bare" onClick={loadDirectory} className="underline ml-1">重试</Button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {step === 2 && pack && (
        <div className="space-y-2">
          <div className="text-xs text-slate-500">{pack.name} —— 勾选要部署为服务的 agent（至少一个）：</div>
          {pack.cluster && (
            <div className="rounded-lg border border-violet-200 dark:border-violet-900 bg-violet-50/40 dark:bg-violet-950/20 px-3 py-2 text-xs" data-testid="wizard-cluster-note">
              <span className="px-1.5 py-0.5 rounded bg-violet-600 text-white mr-2">集群</span>
              <span className="font-medium">{pack.cluster.name}</span>
              {pack.cluster.description && <span className="text-slate-500"> —— {pack.cluster.description}</span>}
              <div className="text-slate-500 mt-1">已预勾默认成员；可选成员按需勾上。部署后成员各自成为独立服务，目录按集群分组展示。</div>
            </div>
          )}
          <div className="space-y-1">
            {agents.map((a) => (
              <label key={a.id} className="flex gap-2 items-center text-xs">
                <Checkbox unstyled
                  checked={picked.has(a.id)}
                  onChange={() => toggleAgent(a.id)}
                  data-testid={`wizard-agent-${a.id}`}
                />
                <span className="font-medium">{a.name ?? a.id}</span>
                <span className="text-slate-400 font-mono">{a.id}</span>
                {pack.cluster && !(pack.cluster.defaultAgents ?? []).includes(a.id) && (
                  <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500" data-testid={`wizard-optional-${a.id}`}>可选</span>
                )}
                {a.modelWhitelist && <span className="text-slate-400">模型域：{a.modelWhitelist.join(" · ")}</span>}
              </label>
            ))}
          </div>
          {picked.size > 1 && (
            <div className="text-xs text-amber-600 dark:text-amber-400" data-testid="wizard-multi-agent-note">{ONE_KEY_ONE_AGENT_NOTE}</div>
          )}
          <div className="flex gap-2 items-center">
            <Input unstyled aria-label="部署版本（空=最新）"
              value={version}
              onChange={(e) => setVersion(e.target.value)}
              inputMode="numeric"
              placeholder={`版本（空=最新 v${pack.version}）`}
              className={`${inputCls} w-40`}
            />
            <Button variant="bare"
              onClick={() => picked.size > 0 ? setStep(3) : setErr("至少勾选一个 agent 才能继续")}
              className="px-3 py-1.5 rounded-lg bg-accent text-white text-xs"
            >
              下一步：配置
            </Button>
            {picked.size === 0 && <span className="text-xs text-amber-600 dark:text-amber-400">至少勾选一个 agent</span>}
            <Button variant="bare" onClick={() => setStep(1)} className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs">上一步</Button>
          </div>
        </div>
      )}

      {step === 3 && pack && (
        <div className="space-y-3">
          {[...picked].map((id) => {
            const a = agents.find((x) => x.id === id) ?? { id };
            const c = cfg[id] ?? { model: "", budget: "", rhythmKey: "none", rhythmJson: "", harness: "" };
            const set = (patch) => setCfg((p) => ({ ...p, [id]: { ...c, ...patch } }));
            return (
              <div key={id} className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 space-y-2">
                <div className="text-xs font-medium">{a.name ?? id} <span className="text-slate-400 font-mono">{id}</span></div>
                <div className="grid gap-2 sm:grid-cols-3 text-xs">
                  <label className="space-y-1">
                    <span className="text-slate-500">模型（留空=声明默认）</span>
                    <Input unstyled
                      value={c.model}
                      onChange={(e) => set({ model: e.target.value })}
                      list={`wizard-lanes-${id}`}
                      placeholder={a.modelWhitelist?.[0] ?? "如 deepseek-v4-flash"}
                      className={`${inputCls} w-full`}
                      data-testid={`wizard-model-${id}`}
                    />
                    {a.modelWhitelist && (
                      <datalist id={`wizard-lanes-${id}`}>
                        {a.modelWhitelist.map((m) => <option key={m} value={m} />)}
                      </datalist>
                    )}
                    <span className="block text-[11px] text-slate-400">{a.modelWhitelist ? `合法模型：${a.modelWhitelist.join(" · ")}` : "未声明白名单——按计费键车道校验"}</span>
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-500">回合预算（分钟，留空=声明默认）</span>
                    <Input unstyled
                      value={c.budget}
                      onChange={(e) => set({ budget: e.target.value })}
                      inputMode="numeric"
                      placeholder="如 20"
                      className={`${inputCls} w-full`}
                      data-testid={`wizard-budget-${id}`}
                    />
                    <span className="block text-[11px] text-slate-400">C1 硬停：每个回合的分钟上限</span>
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-500">工作节奏</span>
                    <Select unstyled
                      value={c.rhythmKey}
                      onChange={(e) => set({ rhythmKey: e.target.value })}
                      className={`${inputCls} w-full`}
                      data-testid={`wizard-rhythm-${id}`}
                    >
                      {RHYTHM_PRESETS.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
                    </Select>
                    <span className="block text-[11px] text-slate-400">驻留 agent 的自主唤醒计划</span>
                  </label>
                </div>
                {a.harnesses?.length ? (
                  <label className="block space-y-1 text-xs">
                    <span className="text-slate-500">运行底座（harness）</span>
                    <Select unstyled
                      value={c.harness ?? ""}
                      onChange={(e) => set({ harness: e.target.value })}
                      className={`${inputCls} w-full sm:w-72`}
                      data-testid={`wizard-harness-${id}`}
                    >
                      <option value="">跟随包声明（{a.servingHarness ?? a.harnesses[0]}）</option>
                      {a.harnesses.map((h) => <option key={h} value={h}>{h}</option>)}
                    </Select>
                    <span className="block text-[11px] text-slate-400">
                      可选：{a.harnesses.join(" · ")}；切换需重新部署，非默认底座在首个成功回合前标「尚未验证」
                    </span>
                  </label>
                ) : null}
                {c.rhythmKey === "custom" && (
                  <Textarea unstyled
                    value={c.rhythmJson}
                    onChange={(e) => set({ rhythmJson: e.target.value })}
                    rows={2}
                    placeholder='[{"every":"30m","do":"巡检"}]'
                    className={`${inputCls} w-full`}
                    data-testid={`wizard-rhythm-json-${id}`}
                  />
                )}
              </div>
            );
          })}
          <div className="flex gap-2 items-center">
            <Button variant="bare" onClick={() => setStep(4)} className="px-3 py-1.5 rounded-lg bg-accent text-white text-xs">下一步：计费与通知</Button>
            <Button variant="bare" onClick={() => setStep(2)} className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs">上一步</Button>
          </div>
        </div>
      )}

      {step === 4 && pack && (
        <div className="space-y-2">
          <div className="text-xs text-slate-500">
            即将部署 <b>{pack.name}{version ? ` v${version}` : `（最新 v${pack.version}）`}</b> 的 {picked.size} 个 agent：
            <span className="font-mono">{[...picked].join("、")}</span>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 text-xs">
            <label className="space-y-1">
              <span className="text-slate-500">计费键</span>
              <div className="flex gap-1" data-testid="wizard-billing-mode">
                <Button variant="bare"
                  type="button"
                  onClick={() => setBillingMode("auto")}
                  className={`px-2 py-1 rounded-md border text-xs ${billingMode === "auto" ? "bg-accent text-white border-transparent" : "border-slate-300 dark:border-slate-700 text-slate-500"}`}
                  data-testid="wizard-billing-auto"
                >
                  自动配置（推荐）
                </Button>
                <Button variant="bare"
                  type="button"
                  onClick={() => setBillingMode("manual")}
                  className={`px-2 py-1 rounded-md border text-xs ${billingMode === "manual" ? "bg-accent text-white border-transparent" : "border-slate-300 dark:border-slate-700 text-slate-500"}`}
                  data-testid="wizard-billing-manual"
                >
                  使用自有键
                </Button>
              </div>
              {billingMode === "manual" ? (
                <Input unstyled
                  type="password"
                  value={billingKey}
                  onChange={(e) => setBillingKey(e.target.value)}
                  placeholder="sk-…"
                  className={`${inputCls} w-full`}
                  data-testid="wizard-billing-key"
                />
              ) : null}
              <span className="block text-[11px] text-slate-400">
                {billingMode === "auto"
                  ? "部署时经词元自动为每个 agent 铸一把调用键（一 agent 一键，成本可归因），无需粘贴。"
                  : <>在 <a href={BILLING_PANEL_URL} target="_blank" rel="noreferrer" className="underline">计费面板</a> 自铸 sk-…；该键的模型消耗由你承担（BYOK）。</>}
              </span>
            </label>
            <label className="space-y-1">
              <span className="text-slate-500">通知通道（可空）</span>
              <Input unstyled
                value={notifyChannel}
                onChange={(e) => setNotifyChannel(e.target.value)}
                placeholder="如 fd-ops"
                className={`${inputCls} w-full`}
                data-testid="wizard-notify"
              />
              <span className="block text-[11px] text-slate-400">agent 的报告经此通道送达（运维配置的通道名）</span>
            </label>
          </div>
          {picked.size > 1 && billingMode === "manual" && (
            <div className="text-xs text-amber-600 dark:text-amber-400">{ONE_KEY_ONE_AGENT_NOTE}</div>
          )}
          <DeployError err={err} />
          <div className="mb-3">
          <label className="block text-xs font-medium text-slate-500 mb-1">部署目标</label>
          <Select unstyled
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            data-testid="deploy-target"
            className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm"
          >
            <option value="">云端运行位（自动选址）</option>
            {(seats ?? []).map((d) => (
              <option key={d.runnerId} value={d.runnerId}>
                桌面机位：{d.name || d.runnerId}（{d.runnerId}）
              </option>
            ))}
          </Select>
          {target ? (
            <p className="text-[11px] text-slate-400 mt-1">
              桌面目标：agents 在该机位本地运行与计费；对外 A2A 服务待信箱协议（后续切片）开放。
            </p>
          ) : null}
        </div>
        <div className="flex gap-2 items-center">
            <Button variant="bare"
              disabled={busy || (billingMode === "manual" && !billingKey)}
              onClick={submit}
              className="px-3 py-1.5 rounded-lg bg-accent text-white text-xs disabled:opacity-40"
              data-testid="wizard-submit"
            >
              {busy ? "部署中…" : "部署为服务"}
            </Button>
            <Button variant="bare" disabled={busy} onClick={() => setStep(3)} className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs disabled:opacity-40">上一步</Button>
          </div>
        </div>
      )}

      {step <= 2 && <DeployError err={err} />}
    </div>
  );
}
