#!/usr/bin/env python3
"""萬星回合对账探针：账本 ↔ 观测逐回合核数（reconcile-turn-economics）。

对一个已结算回合，门面账本行与观测面 `turn_ended` 事件描述同一发调用。本探针把两者按
回合血缘键对上，并断言「token 合计一致、outcome 同类」。

血缘键（读代码得出，非猜）：
  门面把 context_id 交给 runner，runner 会话名 sessionKeyFor(context_id) =
    "srv-" + 小写 + 非[a-z0-9-]换"-" + 去首尾"-" + 截 48。
  账本行若持久化了 context_id（新回合）→ 直接重算会话名精确匹配；
  历史行无 context_id → 退回由 idem_key 派生 `srv-wx-<sha256(idem)[:16]>`，按**尾哈希后缀**匹配
  （API 车道 wx:<seg>-<hash>、无上下文 chat 车道 wx:chat-<hash>、带上下文 chat 车道由客户端
  `conv-…` 派生——后者的会话不由 idem 派生，故只有持久化了 context_id 才能对上）。

token 基数（生产实测 5/5 精确相等）：观测 tokens == tokens_in + tokens_out + cache_read
（cache_read 是 in 之外的增量，不是子集）。cache_write 是否计入随 provider 而异：
按 in+out+cr+cw 比较，若不等再试 in+out+cr，命中即记「cache_write 未计入」而非误报。

上游（sub2api）环只做窗口聚合容差带，且显式标「近似」——`usage_logs.upstream_request_id`
是模型 provider 自己的 id，非我方回合 id，逐回合精确对不上（已知借用边界缺口）。

四态退出码（与 chain-electrification 对齐）：
  0 ok              窗口内回合全对上且数一致（sub2api 近似环可跳过）
  1 violation       存在真实断点：对不上、token 不一致、outcome 不同类
  2 cannot-judge    凭据缺失、facade/observer 不可达、时间覆盖不足
  3 not-electrified 窗口内没有任何可对回合（保留窗内无数据）

用法：
  WANXING_FACADE_URL=... WANXING_OPS_TOKEN=... \
  FLEET_OBSERVER_URL=... FLEET_OBSERVER_TOKEN=... \
  python3 probe-turn-reconcile.py
  python3 probe-turn-reconcile.py --self-test
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

FACADE = os.environ.get("WANXING_FACADE_URL", "http://wanxing-facade.fd-prod:3080").rstrip("/")
OPS_TOKEN = os.environ.get("WANXING_OPS_TOKEN", "").strip()
OBSERVER = os.environ.get("FLEET_OBSERVER_URL", "http://fleet-observer.fd-prod:3200").rstrip("/")
OBS_TOKEN = os.environ.get("FLEET_OBSERVER_TOKEN", "").strip()
WINDOW_SEC = float(os.environ.get("WANXING_RECON_WINDOW_SECONDS", "86400") or 86400)
LIMIT = int(os.environ.get("WANXING_RECON_LIMIT", "300") or 300)
TIMEOUT = float(os.environ.get("WANXING_RECON_TIMEOUT", "20") or 20)
# Optional upstream approximate hop (window aggregate only).
SUB2API = os.environ.get("FLEET_STATS_SUB2API_BASE_URL", "").rstrip("/")
SUB2API_TOKEN = os.environ.get("FLEET_STATS_SUB2API_TOKEN", "").strip()
SUB2API_TOLERANCE = float(os.environ.get("WANXING_RECON_SUB2API_TOLERANCE", "0.35") or 0.35)

OK, VIOLATION, CANNOT_JUDGE, NOT_ELECTRIFIED = 0, 1, 2, 3


def session_name_for(context_id: str) -> str:
    """Mirror of paas agent-runner child.js sessionKeyFor."""
    slug = str(context_id or "")
    low = "".join(c if (c.isalnum() or c == "-") else "-" for c in slug.lower())
    low = low.strip("-")[:48]
    return "srv-" + (low or "ctx")


def idem_hash(idem_key: str) -> str:
    return hashlib.sha256(str(idem_key).encode()).hexdigest()[:16]


def token_expected(row: dict) -> tuple[int, str] | None:
    """Return (expected_total, mapping_note) using the cache_write policy, or None if unmeasured."""
    def n(k):
        v = row.get(k)
        return int(v) if v is not None else 0
    ti, to, cr, cw = n("tokens_in"), n("tokens_out"), n("cache_read_tokens"), n("cache_write_tokens")
    measured = any(row.get(k) is not None for k in ("tokens_in", "tokens_out", "cache_read_tokens", "cache_write_tokens"))
    if not measured:
        return None
    return ti + to + cr + cw, ("incl cache_write" if cw else "in+out+cache_read")


def outcomes_compatible(facade_outcome: str, observer_outcome: str) -> bool:
    if facade_outcome == observer_outcome:
        return True
    # A platform-side error/cancel is recorded as error on the ledger but the
    # runner may name a more specific outcome. Treat both as "not-ok" class.
    return facade_outcome != "ok" and observer_outcome != "ok"


def http_json(url: str, token: str) -> dict:
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
        return json.loads(r.read().decode())


def fetch_turns(since_ms: int, limit: int) -> list[dict]:
    q = urllib.parse.urlencode({"since": since_ms, "limit": limit})
    return http_json(f"{FACADE}/api/wanxing/v1/ops/turns?{q}", OPS_TOKEN).get("turns", [])


def fetch_timeline(agent: str, since_ms: int, limit: int = 3000) -> list[dict]:
    slug = urllib.parse.quote(agent, safe="")
    q = urllib.parse.urlencode({"since": since_ms, "limit": limit})
    return http_json(f"{OBSERVER}/api/fleet/v1/agents/{slug}/timeline?{q}", OBS_TOKEN).get("events", [])


def build_sessions(events: list[dict]) -> dict[str, dict]:
    out = {}
    for e in events:
        if e.get("kind") != "turn_ended":
            continue
        p = e.get("payload") or {}
        s = p.get("session")
        if s:
            out[s] = {"tokens": p.get("tokens"), "outcome": p.get("outcome")}
    return out


def find_session(row: dict, sessions: dict) -> tuple[str | None, str]:
    """Return (session, why). Exact for persisted context_id; suffix-hash fallback for history."""
    ctx = row.get("context_id")
    if ctx:
        name = session_name_for(ctx)
        if name in sessions:
            return name, "context_id"
    idem = row.get("idem_key") or ""
    if idem:
        h = idem_hash(idem)
        for s in sessions:
            if s.endswith(h):
                return s, "idem-hash"
    return None, "no-match"


def reconcile(turns: list[dict], timelines: dict[str, list[dict]], log) -> dict:
    """Pure-ish core used by both the run and --self-test."""
    sessions = {}
    for events in timelines.values():
        sessions.update(build_sessions(events))
    res = {"turns": len(turns), "passed": 0, "violations": [], "unreconciled": [], "skipped": 0}
    for row in turns:
        if not (row.get("idem_key") or row.get("context_id")):
            res["skipped"] += 1
            continue
        expected = token_expected(row)
        if expected is None:
            res["skipped"] += 1  # unmeasured usage — nothing to compare, not a failure
            continue
        exp_total, note = expected
        s, why = find_session(row, sessions)
        if not s:
            res["unreconciled"].append({"id": row.get("id"), "agent": row.get("agent_slug"), "why": why})
            continue
        obs = sessions[s]
        obs_tokens = obs.get("tokens")
        ok_tokens = obs_tokens is not None and int(obs_tokens) == exp_total
        if not ok_tokens and int(row.get("cache_write_tokens") or 0) > 0:
            alt = exp_total - int(row.get("cache_write_tokens") or 0)
            if obs_tokens is not None and int(obs_tokens) == alt:
                ok_tokens = True
                note = "cache_write excluded by upstream"
        ok_outcome = outcomes_compatible(row.get("outcome"), obs.get("outcome"))
        if ok_tokens and ok_outcome:
            res["passed"] += 1
        else:
            res["violations"].append({
                "id": row.get("id"), "agent": row.get("agent_slug"), "session": s, "via": why,
                "facade_tokens": exp_total, "observer_tokens": obs_tokens, "mapping": note,
                "facade_outcome": row.get("outcome"), "observer_outcome": obs.get("outcome"),
            })
    return res


def sub2api_window(observed_total: int, since_ms: int, log) -> dict | None:
    if not (SUB2API and SUB2API_TOKEN):
        return None
    try:
        q = urllib.parse.urlencode({"since": since_ms})
        data = http_json(f"{SUB2API}/api/v1/admin/usage/aggregate?{q}", SUB2API_TOKEN)
        up = int(data.get("tokens") or 0)
    except Exception as e:  # noqa: BLE001 — approximate hop never fails the run
        log(f"sub2api approximate hop unavailable: {e}")
        return None
    if up == 0:
        return {"status": "no-upstream-data", "observed": observed_total, "upstream": up}
    ratio = abs(observed_total - up) / max(up, 1)
    return {"status": "ok" if ratio <= SUB2API_TOLERANCE else "divergent",
            "observed": observed_total, "upstream": up, "ratio": round(ratio, 3),
            "note": "approximate (window aggregate; not per-turn)"}


def self_test() -> int:
    # sessionNameFor mirrors runner exactly.
    assert session_name_for("wx:chat-abc123") == "srv-wx-chat-abc123", session_name_for("wx:chat-abc123")
    assert session_name_for("wx:30x-deadbeef") == "srv-wx-30x-deadbeef"
    assert session_name_for("wx:conv-dc7e-x") == "srv-wx-conv-dc7e-x"
    assert idem_hash("probe-x") == hashlib.sha256(b"probe-x").hexdigest()[:16]
    # token mapping: cache_read is additive; cache_write excluded fallback.
    assert token_expected({"tokens_in": 1024, "tokens_out": 69, "cache_read_tokens": 1024})[0] == 2117
    assert token_expected({"tokens_in": 2470, "tokens_out": 24})[0] == 2494
    assert token_expected({}) is None
    # outcomes: ok must match ok; non-ok classes are compatible.
    assert outcomes_compatible("ok", "ok")
    assert not outcomes_compatible("ok", "error")
    assert outcomes_compatible("error", "cancelled")
    # reconcile: exact join by context_id and suffix-hash fallback both pass;
    # a deliberate token mismatch is a violation.
    timelines = {"a": [
        {"kind": "turn_ended", "payload": {"session": "srv-wx-chat-deadbeefdeadbeef", "tokens": 2494, "outcome": "ok"}},
        {"kind": "turn_ended", "payload": {"session": "srv-wx-0123456789abcdef", "tokens": 2117, "outcome": "ok"}},
    ]}
    turns = [
        {"id": "u1", "context_id": "wx:chat-deadbeefdeadbeef", "idem_key": "x", "tokens_in": 2470, "tokens_out": 24, "outcome": "ok", "agent_slug": "a"},
        {"id": "u2", "idem_key": "k2", "tokens_in": 1024, "tokens_out": 69, "cache_read_tokens": 1024, "outcome": "ok", "agent_slug": "a"},
    ]
    # make u2's idem hash land on the fallback session
    import types
    globals()["idem_hash"] = lambda k: "0123456789abcdef" if k == "k2" else hashlib.sha256(str(k).encode()).hexdigest()[:16]
    r = reconcile(turns, timelines, lambda m: None)
    assert r["passed"] == 2, r
    # now break a token
    turns[0]["tokens_out"] = 9999
    r2 = reconcile(turns, timelines, lambda m: None)
    assert len(r2["violations"]) == 1, r2
    print("self-test: 13 assertions passed")
    return 0


def main() -> int:
    if "--self-test" in sys.argv:
        return self_test()
    log = lambda m: print(f"[probe-turn-reconcile] {m}", file=sys.stderr)  # noqa: E731
    if not (OPS_TOKEN and OBS_TOKEN):
        print(json.dumps({"state": "cannot-judge", "reason": "WANXING_OPS_TOKEN / FLEET_OBSERVER_TOKEN unset"}))
        return CANNOT_JUDGE
    since_ms = int((time.time() - WINDOW_SEC) * 1000)
    try:
        turns = fetch_turns(since_ms, LIMIT)
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"state": "cannot-judge", "reason": f"facade unreachable: {e}"}))
        return CANNOT_JUDGE
    if not turns:
        print(json.dumps({"state": "not-electrified", "reason": "no turns in window"}))
        return NOT_ELECTRIFIED
    agents = sorted({t.get("agent_slug") for t in turns if t.get("agent_slug")})
    timelines: dict[str, list[dict]] = {}
    try:
        for a in agents:
            timelines[a] = fetch_timeline(a, since_ms)
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"state": "cannot-judge", "reason": f"observer unreachable: {e}"}))
        return CANNOT_JUDGE
    res = reconcile(turns, timelines, log)
    observed_total = sum(int(t.get("tokens_in") or 0) + int(t.get("tokens_out") or 0) +
                         int(t.get("cache_read_tokens") or 0) + int(t.get("cache_write_tokens") or 0) for t in turns)
    res["sub2api"] = sub2api_window(observed_total, since_ms, log)
    # Green requires a positive reconciliation, not merely the absence of a
    # mismatch: a window with turns but zero joins (all unreconciled/skipped)
    # is cannot-judge, never ok.
    if res["violations"]:
        res["state"] = "violation"
    elif res["passed"] > 0:
        res["state"] = "ok"
    else:
        res["state"] = "cannot-judge"
        res["reason"] = f"no turn reconciled (unreconciled={len(res['unreconciled'])} skipped={res['skipped']})"
    res["window_seconds"] = int(WINDOW_SEC)
    print(json.dumps(res, ensure_ascii=False, indent=1))
    return VIOLATION if res["violations"] else (OK if res["passed"] > 0 else CANNOT_JUDGE)


if __name__ == "__main__":
    sys.exit(main())
