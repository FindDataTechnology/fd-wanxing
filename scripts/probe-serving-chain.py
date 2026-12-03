#!/usr/bin/env python3
"""萬星服务链探针：部署 → 调用 → 计量 → 结算。

一条命令走完主通路，判据全部取上游账本的原生事实：

  部署   GET  /api/wanxing/v1/agents              目录里有探针 agent 且状态可服务
  调用   POST /api/wanxing/v1/a2a/<slug>          真发一次 message/send（每次新幂等键）
  计量   GET  /api/wanxing/v1/ops/usage           该 caller / agent 的 turns 各 +≥1
  结算   GET  /api/wanxing/v1/ops/usage           该 caller 的 pending 回到 0

为什么 usd 不作证据：`usageBoard.usd = minutes_billed * rate_usd`，而
`WANXING_RATE_PER_MIN=0`（2026-11-29 起按 token/CPU 计费）⇒ usd 恒 0。
「结算有没有卡住」看 pending 计数，这个语义与计价口径无关。

四态退出码（与 chain-electrification 对齐）：
  0 ok              四环全通
  1 violation       链上真实断点（部署项缺失/暂停、调用报错、账本不增、结算卡住）
  2 cannot-judge    鉴权失败、余额不足、并发占用、facade 不可达、ops 读不到
  3 not-electrified 部署账本与公开目录都为空（从未有任何部署）

判据（degrade-wanxing-catalog-honestly 2.1）：部署账本非空、但公开目录为空或
不可达，是 violation（registry 不可读被冒充成「没有可部署的包」），不是
not-electrified，也不是 cannot-judge。账本本身读不到时才退回 cannot-judge。

用法：
  WANXING_PROBE_KEY=sk-... WANXING_OPS_TOKEN=... python3 probe-serving-chain.py
  python3 probe-serving-chain.py --self-test
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

FACADE = os.environ.get("WANXING_FACADE_URL", "http://wanxing-facade.fd-prod:3080").rstrip("/")
KEY = os.environ.get("WANXING_PROBE_KEY", "").strip()
OPS_TOKEN = os.environ.get("WANXING_OPS_TOKEN", "").strip()
AGENT = os.environ.get("WANXING_PROBE_AGENT", "").strip()
# 部署账本（平台内部 /api/packs/internal/deployments）：用来把「目录为空」拆成
# 「真没部署」与「有部署但源不可读」。读不到就返回 None，不猜。
PACKS_BASE = (os.environ.get("PACKS_INTERNAL_BASE_URL", "") or "").rstrip("/")
PACKS_TOKEN = (os.environ.get("PACKS_INTERNAL_TOKEN", "") or OPS_TOKEN).strip()
CALLER_ID = int(os.environ.get("WANXING_PROBE_CALLER_ID", "78") or 78)
TEXT = os.environ.get("WANXING_PROBE_TEXT", "ping")
TIMEOUT = float(os.environ.get("WANXING_PROBE_TIMEOUT", "30") or 30)
SETTLE_TIMEOUT = float(os.environ.get("WANXING_PROBE_SETTLE_TIMEOUT", "90") or 90)
POLL_EVERY = float(os.environ.get("WANXING_PROBE_POLL_SECONDS", "3") or 3)
SERVABLE = {"serving", "idle"}

OK, VIOLATION, CANNOT_JUDGE, NOT_ELECTRIFIED = 0, 1, 2, 3
DEPLOY, CALL, METER, SETTLE, AUTH, UNREACHABLE, DONE = (
    "deploy", "call", "meter", "settle", "auth", "unreachable", "ok")


def _ledger_nonempty(f: dict) -> int | None:
    """部署账本行数；None = 读不到（不据此下判）。"""
    n = f.get("deployments")
    return n if isinstance(n, int) and n > 0 else None


def _empty_catalog(f: dict) -> tuple[int, str, str]:
    n = _ledger_nonempty(f)
    if n is not None:
        return VIOLATION, DEPLOY, f"部署账本 {n} 行但公开目录为空（源不可读/全 unknown）"
    return NOT_ELECTRIFIED, DEPLOY, "目录为空：从未有任何部署"


def deploy_verdict(f: dict) -> tuple[int, str, str] | None:
    """只判部署环；None = 可继续花一次调用。"""
    if not f.get("catalog"):
        n = _ledger_nonempty(f)
        if n is not None:
            return VIOLATION, DEPLOY, f"公开目录不可达但部署账本 {n} 行（源不可读）"
        return CANNOT_JUDGE, UNREACHABLE, "目录不可达"
    if f.get("agents", 0) == 0:
        return _empty_catalog(f)
    if not f.get("agent_found"):
        return VIOLATION, DEPLOY, f"探针 agent 不在目录：{f.get('agent')}"
    if f.get("agent_status") not in SERVABLE:
        return VIOLATION, DEPLOY, f"agent 状态不可服务：{f.get('agent_status')}"
    return None


def judge(f: dict) -> tuple[int, str, str]:
    """纯函数：facts -> (exit, attribution, detail)。self-test 直接喂它。"""
    if not f.get("catalog"):
        n = _ledger_nonempty(f)
        if n is not None:
            return VIOLATION, DEPLOY, f"公开目录不可达但部署账本 {n} 行（源不可读）"
        return CANNOT_JUDGE, UNREACHABLE, "目录不可达"
    if f.get("agents", 0) == 0:
        return _empty_catalog(f)
    if not f.get("agent_found"):
        return VIOLATION, DEPLOY, f"探针 agent 不在目录：{f.get('agent')}"
    if f.get("agent_status") not in SERVABLE:
        return VIOLATION, DEPLOY, f"agent 状态不可服务：{f.get('agent_status')}"
    if f.get("ops") != "ok":
        return CANNOT_JUDGE, AUTH, f"ops/usage 不可读：{f.get('ops')}"
    call = f.get("call")
    if call in ("auth", "quota"):
        return CANNOT_JUDGE, AUTH, f"调用被拒：{call}"
    if call == "busy":
        return CANNOT_JUDGE, CALL, "调用被并发占用（409 TURN_IN_FLIGHT）"
    if call == "unreachable":
        return CANNOT_JUDGE, UNREACHABLE, "A2A 端点不可达"
    if call != "ok":
        return VIOLATION, CALL, f"调用失败：{call}"
    if not f.get("tokens"):
        return VIOLATION, CALL, "调用 200 但上游未返回 usage（计量不可证）"
    if f.get("caller_turns_delta", 0) < 1 or f.get("agent_turns_delta", 0) < 1:
        return VIOLATION, METER, (f"账本未增：caller+{f.get('caller_turns_delta')} "
                                  f"agent+{f.get('agent_turns_delta')}")
    if f.get("pending", 0) > 0:
        return VIOLATION, SETTLE, f"结算卡住：pending={f.get('pending')}"
    return OK, DONE, (f"tokens={f['tokens']} cpu_ms={f.get('cpu_ms')} "
                      f"caller+{f.get('caller_turns_delta')} agent+{f.get('agent_turns_delta')} pending=0")


# ─── 传输层 ────────────────────────────────────────────────────────────────

def _req(url, *, data=None, headers=None, method=None) -> tuple[int, bytes]:
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()
    except Exception as e:  # noqa: BLE001 - 归为不可达，不猜
        raise ConnectionError(f"{type(e).__name__}: {e}") from e


def _say(msg: str) -> None:
    print(f"[probe] {msg}", flush=True)


def catalog() -> tuple[bool, list, dict | None]:
    status, raw = _req(f"{FACADE}/api/wanxing/v1/agents")
    if status != 200:
        return False, [], None
    agents = (json.loads(raw or b"{}") or {}).get("agents") or []
    hit = next((a for a in agents if a.get("slug") == AGENT), None)
    return True, agents, hit


def deployments_count() -> int | None:
    """平台内部部署账本行数；未配置/不可读 → None（不猜成 0）。"""
    if not PACKS_BASE:
        return None
    try:
        status, raw = _req(f"{PACKS_BASE}/api/packs/internal/deployments",
                           headers={"Authorization": f"Bearer {PACKS_TOKEN}"})
    except ConnectionError:
        return None
    if status != 200:
        return None
    try:
        doc = json.loads(raw or b"{}")
    except json.JSONDecodeError:
        return None
    rows = doc.get("deployments") if isinstance(doc, dict) else None
    return len(rows) if isinstance(rows, list) else None


def usage_snapshot() -> dict | None:
    status, raw = _req(f"{FACADE}/api/wanxing/v1/ops/usage",
                       headers={"Authorization": f"Bearer {OPS_TOKEN}"})
    if status != 200:
        return {"__status": status}
    doc = json.loads(raw or b"{}") or {}
    c = next((x for x in (doc.get("byCaller") or []) if x.get("callerId") == CALLER_ID),
             {"turns": 0, "pending": 0})
    a = next((x for x in (doc.get("byAgent") or []) if x.get("agent") == AGENT),
             {"turns": 0, "pending": 0})
    return {"caller": c, "agent": a, "__status": 200}


def call_agent() -> dict:
    """返回 {call: ok|auth|quota|busy|error|unreachable, tokens, cpu_ms, task_id}"""
    idem = f"probe-{int(time.time())}-{os.getpid()}"
    body = {"jsonrpc": "2.0", "id": 1, "method": "message/send",
            "params": {"message": {"role": "user",
                                   "parts": [{"kind": "text", "text": TEXT}]}}}
    try:
        status, raw = _req(f"{FACADE}/api/wanxing/v1/a2a/{urllib.parse.quote(AGENT)}",
                           data=json.dumps(body).encode(),
                           headers={"Authorization": f"Bearer {KEY}",
                                    "Content-Type": "application/json",
                                    "Idempotency-Key": idem},
                           method="POST")
    except ConnectionError:
        return {"call": "unreachable"}
    doc = {}
    try:
        doc = json.loads(raw or b"{}")
    except json.JSONDecodeError:
        pass
    err = (doc.get("error") or {}) if isinstance(doc, dict) else {}
    code = err.get("code") if isinstance(err, dict) else None
    if status == 401 or code in ("INVALID_KEY", "UNRESOLVED_KEY"):
        return {"call": "auth"}
    if status in (402, 423) or code in ("INSUFFICIENT_BALANCE", "CALLER_SUSPENDED"):
        return {"call": "quota"}
    if status == 409 or code == "TURN_IN_FLIGHT":
        return {"call": "busy"}
    if status != 200:
        return {"call": "error", "http": status}
    res = (doc.get("result") or {}) if isinstance(doc, dict) else {}
    usage = ((res.get("metadata") or {}).get("usage") or {}) if isinstance(res, dict) else {}
    return {"call": "ok", "task_id": res.get("task_id"),
            "tokens": int(usage.get("total_tokens") or 0),
            "cpu_ms": usage.get("cpu_ms")}


def run() -> tuple[int, str, str]:
    facts: dict = {"agent": AGENT}
    facts["deployments"] = deployments_count()
    _say(f"deployments={facts['deployments']}")
    try:
        ok, agents, hit = catalog()
    except ConnectionError as e:
        _say(f"目录不可达：{e}")
        return judge({**facts, "catalog": False})
    facts["catalog"] = ok
    facts["agents"] = len(agents)
    facts["agent_found"] = hit is not None
    facts["agent_status"] = (hit or {}).get("status")
    _say(f"catalog agents={len(agents)} probe_agent={AGENT} status={facts['agent_status']}")
    # 只做部署环预判：链不可调用就不花一次计费回合
    pre = deploy_verdict(facts)
    if pre:
        return pre

    before = usage_snapshot()
    facts["ops"] = "ok" if before and before.get("__status") == 200 else "denied"
    if facts["ops"] != "ok":
        _say(f"ops/usage 不可读：HTTP {(before or {}).get('__status')}")
        return judge(facts)
    _say(f"before caller.turns={before['caller'].get('turns')} "
         f"agent.turns={before['agent'].get('turns')}")

    got = call_agent()
    facts.update({k: got.get(k) for k in ("call", "tokens", "cpu_ms")})
    _say(f"call={got['call']} task_id={got.get('task_id')} tokens={got.get('tokens')} "
         f"cpu_ms={got.get('cpu_ms')}")
    if got["call"] != "ok":
        return judge(facts)

    deadline = time.time() + SETTLE_TIMEOUT
    now = None
    while time.time() < deadline:
        time.sleep(POLL_EVERY)
        now = usage_snapshot()
        if not now or now.get("__status") != 200:
            continue
        dc = int(now["caller"].get("turns") or 0) - int(before["caller"].get("turns") or 0)
        da = int(now["agent"].get("turns") or 0) - int(before["agent"].get("turns") or 0)
        facts.update({"caller_turns_delta": dc, "agent_turns_delta": da,
                      "pending": int(now["caller"].get("pending") or 0)})
        if dc >= 1 and da >= 1 and facts["pending"] == 0:
            break
    _say(f"meter caller+{facts.get('caller_turns_delta')} "
         f"agent+{facts.get('agent_turns_delta')} pending={facts.get('pending')}")
    return judge(facts)


# ─── 负例自证 ──────────────────────────────────────────────────────────────

BASE = {"catalog": True, "agents": 5, "agent": "packs-x-intro", "agent_found": True,
        "agent_status": "idle", "deployments": 0, "ops": "ok", "call": "ok", "tokens": 2142,
        "cpu_ms": 1340, "caller_turns_delta": 1, "agent_turns_delta": 1, "pending": 0}

ARMS = [
    ("all green", {}, (OK, DONE)),
    ("catalog unreachable", {"catalog": False}, (CANNOT_JUDGE, UNREACHABLE)),
    ("catalog unreachable but deployments exist", {"catalog": False, "deployments": 5}, (VIOLATION, DEPLOY)),
    ("no deployments", {"agents": 0, "agent_found": False, "deployments": 0}, (NOT_ELECTRIFIED, DEPLOY)),
    ("deployments exist but catalog empty", {"agents": 0, "agent_found": False, "deployments": 5}, (VIOLATION, DEPLOY)),
    ("agent missing", {"agent_found": False}, (VIOLATION, DEPLOY)),
    ("agent paused", {"agent_status": "paused"}, (VIOLATION, DEPLOY)),
    ("all unknown but deployments exist", {"agent_status": "unknown", "deployments": 5}, (VIOLATION, DEPLOY)),
    ("ops unreadable", {"ops": "denied"}, (CANNOT_JUDGE, AUTH)),
    ("call auth", {"call": "auth"}, (CANNOT_JUDGE, AUTH)),
    ("call quota", {"call": "quota"}, (CANNOT_JUDGE, AUTH)),
    ("call busy", {"call": "busy"}, (CANNOT_JUDGE, CALL)),
    ("call unreachable", {"call": "unreachable"}, (CANNOT_JUDGE, UNREACHABLE)),
    ("call error", {"call": "error"}, (VIOLATION, CALL)),
    ("no usage metadata", {"tokens": 0}, (VIOLATION, CALL)),
    ("caller not counted", {"caller_turns_delta": 0}, (VIOLATION, METER)),
    ("agent not counted", {"agent_turns_delta": 0}, (VIOLATION, METER)),
    ("settlement stuck", {"pending": 1}, (VIOLATION, SETTLE)),
]


def self_test() -> int:
    failures = []
    for name, over, want in ARMS:
        got = judge({**BASE, **over})
        ok = (got[0], got[1]) == want
        print(f"[{'ok' if ok else 'FAIL'}] {name}: exit {got[0]} {got[1]}")
        if not ok:
            failures.append((name, want, got))
    print(f"\n{len(ARMS) - len(failures)}/{len(ARMS)} arms ok")
    return 0 if not failures else 1


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        sys.exit(self_test())
    code, attr, detail = run()
    print(f"[probe] verdict={attr} detail={detail}")
    sys.exit(code)
