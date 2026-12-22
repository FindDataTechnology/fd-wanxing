// ── Deploy credential preflight (deploy-credential-preflight) ───────────────
//
// A bounded, read-only gate in front of the facet deploy forward. It answers
// three questions BEFORE any deployment record, key mint or provision exists:
//
//   1. is the chosen harness inside the pack's declared set?
//   2. can the chosen model be resolved by the lane's provider catalog?
//   3. does the credential lane allow the protocol that harness needs?
//      (ACP needs POST /v1/messages — a lane with
//       allow_messages_dispatch=false answers 403 there, which used to surface
//       only AFTER a deployment was recorded and a key minted.)
//
// Every check is bounded by one overall deadline (default 10s). The module
// never receives or returns key material: it only reports lane/group metadata
// (ids, names, booleans), so an event or log line can never leak a credential.
//
// Structured refusal policy:
//   • a definite "not allowed" is a rejection (lane mismatch / undeclared /
//     model absent);
//   • an unknowable upstream is also a rejection (fail closed) with the
//     code PREFLIGHT_UPSTREAM_UNREACHABLE;
//   • unknown is never rendered as success. Callers may turn the whole gate
//     off with WANXING_DEPLOY_PREFLIGHT=0 (the escape hatch the ops runbook
//     documents), in which case the old behavior is reproduced verbatim.

const DEFAULT_TIMEOUT_MS = 10_000;
const PROTOCOL_MESSAGES = "/v1/messages";
const PROTOCOL_CHAT = "/chat/completions";

export const PREFLIGHT_CODES = {
  HARNESS_UNDECLARED: "PREFLIGHT_HARNESS_UNDECLARED",
  MODEL_UNRESOLVED: "PREFLIGHT_MODEL_UNRESOLVED",
  LANE_MISMATCH: "PREFLIGHT_LANE_MISMATCH",
  UPSTREAM_UNREACHABLE: "PREFLIGHT_UPSTREAM_UNREACHABLE",
};

// ACP-family harnesses speak the Anthropic Messages protocol. Everything else
// the runner hosts today (dsh / openai-compatible) speaks chat completions.
// Exported so the facade and the test harness share one mapping.
export function protocolForHarness(harness) {
  const h = String(harness ?? "").trim().toLowerCase();
  if (!h) return null;
  if (h.startsWith("acp") || h === "claude-code") return PROTOCOL_MESSAGES;
  return PROTOCOL_CHAT;
}

export function preflightEnabled(env = process.env) {
  const raw = String(env.WANXING_DEPLOY_PREFLIGHT ?? "1").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "no" && raw !== "off";
}

// One overall deadline for the whole preflight (all checks share the budget).
// Resolves `work(signal)` or rejects with `code: "TIMEOUT"`; never leaves a
// dangling timer.
async function withDeadline(work, timeoutMs) {
  const controller = new AbortController();
  let timer = null;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error(`preflight exceeded ${timeoutMs}ms`), { code: "TIMEOUT" }));
    }, Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
    // 不能 unref：测试/runner 工作线程在被挂起的上游 Promise 上等待时，
    // 唯一存活的句柄就是这个 deadline 定时器；unref 会让线程在定时器
    // 触发前退出，挂起的检查永远收不到超时拒绝。
  });
  try {
    return await Promise.race([work(controller.signal), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// `null` is the only honest value for "not reported"/"wrong type". A 0 here
// would claim a measured instant; the read faces render null as unknown.
const finiteOrNull = (v) => (Number.isFinite(Number(v)) && v !== "" && v !== null ? Number(v) : null);

function normalizeCheck(name, ok, code = null, detail = null) {
  return { name, ok: Boolean(ok), ...(code ? { code } : {}), ...(detail ? { detail } : {}) };
}

export function createDeployPreflight({
  sub2api = null,
  env = process.env,
  fetchImpl = fetch,
  log = () => {},
  now = Date.now,
} = {}) {
  const timeoutMs = Number(env.WANXING_DEPLOY_PREFLIGHT_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const probeKey = String(env.WANXING_PREFLIGHT_PROBE_KEY ?? "").trim();
  const defaultModel = String(env.WANXING_PREFLIGHT_DEFAULT_MODEL ?? "").trim() || null;
  // The service key's probe talks to the same billing gateway the sub2api
  // client uses. Take the client's resolved base (no second env spelling).
  const probeBase = String(typeof sub2api?.baseUrl === "function" ? sub2api.baseUrl() : "http://127.0.0.1:32080").replace(/\/+$/, "");

  const laneGroupFor = async ({ billingKey }) => {
    if (!sub2api || typeof sub2api !== "object") return { groupId: null, source: "no-billing-plane" };
    // BYOK: the key's own group is the lane. No key value is ever logged; the
    // client hashes it and matches against the admin list.
    if (billingKey) {
      if (typeof sub2api.resolveKeyGroup !== "function") return { groupId: null, source: "no-key-resolver" };
      try {
        const meta = await sub2api.resolveKeyGroup(billingKey);
        return { groupId: meta?.groupId ?? null, source: "billing-key" };
      } catch (e) {
        return { groupId: null, source: "billing-key-error", error: e?.message || String(e) };
      }
    }
    // Auto-mint: the facet mints into SUB2API_MINT_GROUP_ID_ACP (the same env
    // contract the packs surface reads). Absent = unknowable, not "any lane".
    const raw = env.SUB2API_MINT_GROUP_ID_ACP;
    const groupId = Number(raw);
    return Number.isInteger(groupId) && groupId > 0
      ? { groupId, source: "mint-group-env" }
      : { groupId: null, source: "mint-group-unset" };
  };

  const readGroup = async (groupId) => {
    if (groupId == null) return { ok: false, reason: "lane group unknown" };
    if (!sub2api || typeof sub2api.getGroup !== "function") return { ok: false, reason: "group reader unavailable" };
    try {
      const group = await sub2api.getGroup(groupId);
      if (!group) return { ok: false, reason: `group ${groupId} not found` };
      return { ok: true, group };
    } catch (e) {
      return { ok: false, reason: e?.message || String(e) };
    }
  };

  // Model catalog: the lane's provider directory plus its configured
  // allowlist catalog. The allowlist list is used for RESOLUTION even when
  // `enabled=false` (disabled means "no restriction", not "no names"); the
  // facet's model-lane gate remains the authority on whether the choice is
  // permitted. A dedicated service key reads /v1/models (never the caller's
  // key); without it the group catalog alone still resolves names.
  const readModels = async (group) => {
    const listed = [];
    let source = null;
    let probeError = null;
    if (probeKey && sub2api && typeof sub2api.listModelsForKey === "function") {
      try {
        const models = await sub2api.listModelsForKey(probeKey);
        if (Array.isArray(models)) {
          listed.push(...models.map(String));
          source = "provider-catalog";
        }
      } catch (e) {
        probeError = e?.message || String(e);
      }
    }
    const allow = group?.model_allowlist;
    const allowModels = allow && Array.isArray(allow.models) ? allow.models.map(String) : [];
    if (allowModels.length) {
      listed.push(...allowModels);
      source = source ? `${source}+group-catalog` : "group-catalog";
    }
    if (!source) {
      return { ok: false, reason: probeError ? `provider catalog unreadable: ${probeError}` : "no model catalog source (set WANXING_PREFLIGHT_PROBE_KEY or declare a group catalog)" };
    }
    return { ok: true, models: [...new Set(listed)], source };
  };

  // Lane truth: metadata when present; otherwise a bounded dispatch probe with
  // the service key. A 2xx proves the protocol is accepted; a 403 naming the
  // messages gate proves the mismatch; anything else is unknowable.
  const checkLaneProtocol = async (group, protocol, signal) => {
    if (protocol === PROTOCOL_MESSAGES && typeof group?.allow_messages_dispatch === "boolean") {
      return {
        ok: group.allow_messages_dispatch,
        source: "group-metadata",
        detail: group.allow_messages_dispatch
          ? "group allows /v1/messages"
          : "group does not allow /v1/messages",
      };
    }
    if (!probeKey) return { ok: false, source: "no-probe-key", detail: "lane allowance is not declared and no probe key is configured" };
    try {
      if (protocol === PROTOCOL_MESSAGES) {
        const res = await fetchImpl(`${probeBase}/v1/messages`, {
          method: "POST",
          headers: { Authorization: `Bearer ${probeKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: defaultModel || "claude-sonnet-4-5", max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
          signal,
        });
        if (res.ok) return { ok: true, source: "dispatch-probe", detail: "probe accepted /v1/messages" };
        const doc = await res.json().catch(() => null);
        const text = `${doc?.code ?? ""} ${doc?.message ?? ""}`.toLowerCase();
        if (res.status === 403 && (text.includes("messages") || text.includes("dispatch") || text.includes("group"))) {
          return { ok: false, source: "dispatch-probe", detail: `probe refused /v1/messages (${res.status})` };
        }
        return { ok: false, source: "dispatch-probe", detail: `probe could not prove the lane (${res.status})` };
      }
      // Chat lane: a 2xx on /v1/models proves the key/group is usable; the
      // deploy itself will exercise chat. Metadata has no chat flag today.
      const res = await fetchImpl(`${probeBase}/v1/models`, { headers: { Authorization: `Bearer ${probeKey}` }, signal });
      return res.ok
        ? { ok: true, source: "probe", detail: "probe accepted the lane" }
        : { ok: false, source: "probe", detail: `probe refused the lane (${res.status})` };
    } catch (e) {
      return { ok: false, source: "probe-error", detail: `probe unreachable: ${e?.message || e}` };
    }
  };

  async function run({ harness, declaredHarnesses = [], model = null, billingKey = "", agentId = null, opsProbe = false } = {}) {
    const startedAt = now();
    const protocol = protocolForHarness(harness);
    const result = {
      verdict: "reject",
      code: null,
      detail: null,
      harness: harness ?? null,
      protocol,
      model,
      agent_id: agentId ?? null,
      lane: null,
      checks: [],
      latency_ms: null,
      timeout_ms: timeoutMs,
    };

    try {
      return await withDeadline(async (signal) => {
        // 1. declared set. The ops probe is the one path explicitly allowed to
        //    pick outside the set; record it as a skip, not a pass.
        const declared = Array.isArray(declaredHarnesses) ? declaredHarnesses.map(String) : [];
        if (opsProbe) {
          result.checks.push(normalizeCheck("harness_declared", true, null, "ops probe: declared-set check skipped by design"));
        } else {
          const ok = declared.includes(String(harness));
          result.checks.push(normalizeCheck("harness_declared", ok, ok ? null : PREFLIGHT_CODES.HARNESS_UNDECLARED,
            ok ? `declared: ${declared.join(", ")}` : `'${harness}' is not in the pack's declared harnesses (${declared.join(", ") || "none"})`));
          if (!ok) {
            result.code = PREFLIGHT_CODES.HARNESS_UNDECLARED;
            result.detail = result.checks.at(-1).detail;
            return finalize(result, startedAt, now);
          }
        }

        // 2. lane group resolution (metadata only).
        const lane = await laneGroupFor({ billingKey });
        result.lane = { group_id: lane.groupId, source: lane.source };
        if (lane.groupId == null) {
          result.checks.push(normalizeCheck("credential_lane", false, PREFLIGHT_CODES.UPSTREAM_UNREACHABLE,
            `credential lane cannot be resolved (${lane.source}${lane.error ? `: ${lane.error}` : ""})`));
          result.code = PREFLIGHT_CODES.UPSTREAM_UNREACHABLE;
          result.detail = result.checks.at(-1).detail;
          return finalize(result, startedAt, now);
        }

        const groupRead = await readGroup(lane.groupId);
        if (!groupRead.ok) {
          result.checks.push(normalizeCheck("credential_lane", false, PREFLIGHT_CODES.UPSTREAM_UNREACHABLE,
            `group ${lane.groupId} metadata unreadable: ${groupRead.reason}`));
          result.code = PREFLIGHT_CODES.UPSTREAM_UNREACHABLE;
          result.detail = result.checks.at(-1).detail;
          return finalize(result, startedAt, now);
        }
        const group = groupRead.group;
        result.lane = {
          group_id: lane.groupId,
          source: lane.source,
          name: group.name ?? null,
          platform: group.platform ?? null,
          allow_messages_dispatch: typeof group.allow_messages_dispatch === "boolean" ? group.allow_messages_dispatch : null,
        };

        // 3. lane allows the harness protocol. Checked BEFORE model because a
        //    lane that cannot speak /v1/messages makes model resolution
        //    moot — and that is the failure this gate exists to catch.
        const laneCheck = await checkLaneProtocol(group, protocol, signal);
        result.checks.push(normalizeCheck("credential_lane_protocol", laneCheck.ok, laneCheck.ok ? null : PREFLIGHT_CODES.LANE_MISMATCH,
          laneCheck.detail));
        if (!laneCheck.ok) {
          // A probe that could not answer is an upstream failure, not a
          // definite mismatch — the operator must see which it was.
          result.code = laneCheck.source === "group-metadata" || laneCheck.source === "dispatch-probe"
            ? PREFLIGHT_CODES.LANE_MISMATCH
            : PREFLIGHT_CODES.UPSTREAM_UNREACHABLE;
          result.detail = laneCheck.detail;
          return finalize(result, startedAt, now);
        }

        // 4. model resolvable by the lane's provider route.
        const effectiveModel = String(model ?? "").trim() || defaultModel;
        result.model = effectiveModel;
        if (!effectiveModel) {
          result.checks.push(normalizeCheck("model_resolvable", false, PREFLIGHT_CODES.MODEL_UNRESOLVED,
            "no model chosen for this agent (set models.<agentId> or WANXING_PREFLIGHT_DEFAULT_MODEL)"));
          result.code = PREFLIGHT_CODES.MODEL_UNRESOLVED;
          result.detail = result.checks.at(-1).detail;
          return finalize(result, startedAt, now);
        }
        const catalog = await readModels(group);
        if (!catalog.ok) {
          result.checks.push(normalizeCheck("model_resolvable", false, PREFLIGHT_CODES.UPSTREAM_UNREACHABLE,
            `model catalog unreadable: ${catalog.reason}`));
          result.code = PREFLIGHT_CODES.UPSTREAM_UNREACHABLE;
          result.detail = result.checks.at(-1).detail;
          return finalize(result, startedAt, now);
        }
        const modelOk = catalog.models.some((m) => String(m).trim() === effectiveModel);
        result.checks.push(normalizeCheck("model_resolvable", modelOk, modelOk ? null : PREFLIGHT_CODES.MODEL_UNRESOLVED,
          modelOk ? `resolved via ${catalog.source}` : `'${effectiveModel}' is not in the lane's catalog (${catalog.source})`));
        if (!modelOk) {
          result.code = PREFLIGHT_CODES.MODEL_UNRESOLVED;
          result.detail = result.checks.at(-1).detail;
          return finalize(result, startedAt, now);
        }

        result.verdict = "pass";
        return finalize(result, startedAt, now);
      }, timeoutMs);
    } catch (e) {
      result.verdict = "reject";
      result.code = e?.code === "TIMEOUT" ? PREFLIGHT_CODES.UPSTREAM_UNREACHABLE : PREFLIGHT_CODES.UPSTREAM_UNREACHABLE;
      result.detail = e?.code === "TIMEOUT" ? `preflight timed out after ${timeoutMs}ms` : `preflight failed: ${e?.message || e}`;
      result.checks.push(normalizeCheck("preflight_completed", false, result.code, result.detail));
      return finalize(result, startedAt, now);
    }
  }

  return { run, timeoutMs, protocolForHarness };
}

function finalize(result, startedAt, nowFn) {
  result.latency_ms = Math.max(0, nowFn() - startedAt);
  return result;
}

// ── Facade-side helper: which selected agents need the gate? ────────────────
// Only non-default harnesses are gated (dsh is the runner default and needs
// neither an ACP lane nor an override). `effective` mirrors the facet's
// `overridden ?? declared` rule; a selected agent with neither is dsh.
export function nonDefaultHarnessSelection({ serving, selected, harnesses, models, opsProbe = false }) {
  const list = [];
  for (const id of selected ?? []) {
    const agent = (serving ?? []).find((a) => a?.id === id);
    const overridden = harnesses && Object.prototype.hasOwnProperty.call(harnesses, id) ? harnesses[id] : null;
    const declared = typeof agent?.serving?.harness === "string" && agent.serving.harness ? agent.serving.harness : null;
    const harness = overridden ?? declared;
    if (!harness || String(harness).trim() === "dsh") continue;
    list.push({
      agentId: id,
      harness: String(harness).trim(),
      declaredHarnesses: Array.isArray(agent?.serving?.harnesses) ? agent.serving.harnesses : [],
      model: (models && typeof models === "object" && Object.prototype.hasOwnProperty.call(models, id)) ? models[id] : (agent?.serving?.model ?? null),
      opsProbe: Boolean(opsProbe),
    });
  }
  return list;
}
