#!/usr/bin/env python3
"""万星证据覆盖审计（内部治理用，不产出对外口径）。

拆三件事，全部从仓里可核对的东西算出来：
  1) 声明：产品蓝图 story 的 status（人工声明值）
  2) 承载：story.links.changes 是否能在仓里解析到真实 change 目录
  3) 证据：该 change 的 acceptance.yaml 是否绑定可执行探针（command-succeeds + --scenario），
     以及（可选）是否有未过期的探针收据（--evidence-receipts）

派生状态（computed）取值：
  no_criteria   验收判据为空
  no_change     没有登记承接的 change
  dangling      登记的 change 在仓里全都找不到
  declared      有 change、但没有任何可执行探针
  probe_bound   有可执行探针、但还没有未过期收据
  verified      有探针，且有 TTL 内 PASS 收据

用法：
  python3 scripts/audit-wanxing-evidence.py \
    --blueprint ../paas-tide/product-blueprints/wanxing.yaml \
    --repo . --repo ../paas-tide \
    --chain-probes ../fd-infra-deploy/tools/chain-probes.json \
    --out-dir docs/audit
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from datetime import date, datetime, timedelta

try:
    import yaml
except ImportError:  # pragma: no cover
    sys.exit("需要 PyYAML（python3 -m pip install pyyaml）")


def load_yaml(path: str):
    with open(path, "r", encoding="utf-8") as fh:
        return yaml.safe_load(fh)


def resolve_change(name: str, repos: list[str]) -> dict | None:
    """在给定仓的 openspec/changes（活跃优先，其次 archive）里找 change 目录。"""
    for repo in repos:
        active = os.path.join(repo, "openspec", "changes", name)
        if os.path.isdir(active):
            return {"dir": active, "repo": repo, "archived": False}
        archive = os.path.join(repo, "openspec", "changes", "archive")
        if os.path.isdir(archive):
            for entry in os.listdir(archive):
                if entry == name or entry.endswith("-" + name):
                    return {"dir": os.path.join(archive, entry), "repo": repo, "archived": True}
    return None


def probe_profile(change_dir: str) -> dict:
    """读 acceptance.yaml，数可执行探针（command-succeeds 且命令里带 --scenario）。"""
    acc_path = os.path.join(change_dir, "acceptance.yaml")
    if not os.path.isfile(acc_path):
        return {"scenarios": 0, "probes": 0, "probe_ids": [], "parse_error": False}
    try:
        doc = load_yaml(acc_path) or {}
    except Exception:
        return {"scenarios": 0, "probes": 0, "probe_ids": [], "parse_error": True}
    scenarios = doc.get("scenarios") or []
    probes = [
        s
        for s in scenarios
        if str(s.get("kind")) == "command-succeeds" and "--scenario" in str(s.get("command", ""))
    ]
    return {
        "scenarios": len(scenarios),
        "probes": len(probes),
        "probe_ids": [str(s.get("id") or s.get("scenario") or "") for s in probes],
        "parse_error": False,
    }


def git_date(repo: str, path: str) -> str | None:
    try:
        out = subprocess.run(
            ["git", "-C", repo, "log", "-1", "--format=%cs", "--", os.path.relpath(path, repo)],
            capture_output=True,
            text=True,
            timeout=20,
        )
        return out.stdout.strip() or None
    except Exception:
        return None


def chain_probe_index(path: str | None) -> dict:
    """把 chain-probes 里属于万星这条线的探针拉成索引（按 line 归类）。"""
    if not path or not os.path.isfile(path):
        return {}
    doc = load_yaml(path) or {}
    probes = doc.get("probes") or []
    index = {}
    for p in probes:
        line = str(p.get("line") or "")
        if "wanxing" in line.lower() or "萬星" in line or "万星" in line:
            index[line] = {
                "probe": p.get("probe"),
                "state": p.get("state"),
                "schedule": (p.get("reader") or {}).get("schedule"),
            }
    return index


def receipt_index(dir_path: str | None, ttl_days: int) -> dict:
    """可选的探针收据目录：<scenario>.json 里至少要有 result/ran_at 两个字段。"""
    if not dir_path or not os.path.isdir(dir_path):
        return {}
    cutoff = date.today() - timedelta(days=ttl_days)
    index = {}
    for entry in os.listdir(dir_path):
        if not entry.endswith(".json"):
            continue
        try:
            with open(os.path.join(dir_path, entry), "r", encoding="utf-8") as fh:
                doc = json.load(fh)
        except Exception:
            continue
        ran_at = doc.get("ran_at")
        try:
            ran = datetime.fromisoformat(str(ran_at)).date()
        except Exception:
            continue
        index[entry[: -len(".json")]] = {
            "result": doc.get("result"),
            "ran_at": ran_at,
            "fresh": ran >= cutoff,
        }
    return index


def compute_state(row: dict, receipts: dict) -> str:
    if row["criteria"] == 0:
        return "no_criteria"
    if row["changes"] == 0:
        return "no_change"
    if row["resolved"] == 0:
        return "dangling"
    if row["probes"] == 0:
        return "declared"
    if any(
        receipts.get(scenario, {}).get("result") == "pass" and receipts.get(scenario, {}).get("fresh")
        for scenario in row["probe_ids"]
    ):
        return "verified"
    return "probe_bound"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--blueprint", default="../paas-tide/product-blueprints/wanxing.yaml")
    ap.add_argument("--repo", action="append", default=None, help="可重复；change 目录搜索范围")
    ap.add_argument("--chain-probes", default="../fd-infra-deploy/tools/chain-probes.json")
    ap.add_argument("--evidence-receipts", default=None)
    ap.add_argument("--ttl-days", type=int, default=7)
    ap.add_argument("--out-dir", default=None)
    ap.add_argument("--json", action="store_true", help="只输出 JSON")
    args = ap.parse_args()

    repos = args.repo or [".", "../paas-tide"]
    blueprint = load_yaml(args.blueprint) or {}
    stories = blueprint.get("user_stories") or []
    receipts = receipt_index(args.evidence_receipts, args.ttl_days)
    chains = chain_probe_index(args.chain_probes)

    rows = []
    for s in stories:
        links = ((s.get("links") or {}).get("changes")) or []
        criteria = len(s.get("acceptance") or [])
        probes = 0
        probe_ids: list[str] = []
        resolved = 0
        dangling: list[str] = []
        dates: list[str] = []
        archived = 0
        for name in links:
            hit = resolve_change(str(name), repos)
            if not hit:
                dangling.append(str(name))
                continue
            resolved += 1
            archived += 1 if hit["archived"] else 0
            prof = probe_profile(hit["dir"])
            probes += prof["probes"]
            probe_ids.extend(prof["probe_ids"])
            d = git_date(hit["repo"], hit["dir"])
            if d:
                dates.append(d)
        row = {
            "id": s.get("id"),
            "title": s.get("title"),
            "declared": s.get("status"),
            "criteria": criteria,
            "changes": len(links),
            "resolved": resolved,
            "archived": archived,
            "dangling": dangling,
            "probes": probes,
            "probe_ids": probe_ids,
            "last_change_date": max(dates) if dates else None,
        }
        row["computed"] = compute_state(row, receipts)
        rows.append(row)

    def dist(key: str) -> dict:
        out: dict[str, int] = {}
        for r in rows:
            out[str(r[key])] = out.get(str(r[key]), 0) + 1
        return dict(sorted(out.items(), key=lambda kv: -kv[1]))

    summary = {
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "blueprint": (
            os.path.relpath(args.blueprint)
            if os.path.abspath(args.blueprint).startswith(os.getcwd() + os.sep)
            else os.path.abspath(args.blueprint)
        ),
        "ttl_days": args.ttl_days,
        "stories": len(rows),
        "declared_dist": dist("declared"),
        "computed_dist": dist("computed"),
        "probe_bound_stories": sum(1 for r in rows if r["probes"] > 0),
        "verified_stories": sum(1 for r in rows if r["computed"] == "verified"),
        "dangling_change_refs": sum(len(r["dangling"]) for r in rows),
        "chain_probes": chains,
    }
    payload = {"summary": summary, "stories": rows}

    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=1))
        return 0

    print(f"story 总数 {summary['stories']}｜声明 {summary['declared_dist']}｜派生 {summary['computed_dist']}")
    print(f"接了探针的 story {summary['probe_bound_stories']}｜verified {summary['verified_stories']}"
          f"｜悬空 change 引用 {summary['dangling_change_refs']}")
    for line, info in chains.items():
        print(f"chain probe[{line}] state={info['state']} schedule={info['schedule']}")

    if args.out_dir:
        os.makedirs(args.out_dir, exist_ok=True)
        today = date.today().isoformat()
        json_path = os.path.join(args.out_dir, f"wanxing-evidence-coverage-{today}.json")
        md_path = os.path.join(args.out_dir, f"wanxing-evidence-coverage-{today}.md")
        with open(json_path, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=1)
        with open(md_path, "w", encoding="utf-8") as fh:
            fh.write(render_markdown(payload))
        print(f"已写 {json_path}\n已写 {md_path}")
    return 0


def render_markdown(payload: dict) -> str:
    s = payload["summary"]
    rows = payload["stories"]
    lines = [
        "# 万星证据覆盖审计（自动生成）",
        "",
        f"- 生成时间：{s['generated_at']}",
        f"- 蓝图：`{s['blueprint']}`",
        f"- 声明状态分布：`{json.dumps(s['declared_dist'], ensure_ascii=False)}`",
        f"- 派生状态分布：`{json.dumps(s['computed_dist'], ensure_ascii=False)}`",
        f"- 接了可执行探针的 story：**{s['probe_bound_stories']} / {s['stories']}**",
        f"- 有 TTL 内 PASS 收据（verified）：**{s['verified_stories']}**",
        f"- 悬空 change 引用：**{s['dangling_change_refs']}**",
        "",
        "## 派生口径",
        "",
        "| 状态 | 含义 |",
        "|---|---|",
        "| verified | 有判据、有可执行探针、有 TTL 内 PASS 收据 |",
        "| probe_bound | 有判据、有可执行探针，但还没有未过期收据 |",
        "| declared | 有判据、有 change，但没有任何可执行探针 |",
        "| dangling | 登记的 change 在仓里找不到 |",
        "| no_change | 没有登记承接的 change |",
        "| no_criteria | 验收判据为空 |",
        "",
        "## 明细",
        "",
        "| story | 声明 | 派生 | 判据 | change（解析/登记） | 探针 | 最近 change 日期 |",
        "|---|---|---|---|---|---|---|",
    ]
    for r in rows:
        lines.append(
            f"| `{r['id']}` | {r['declared']} | {r['computed']} | {r['criteria']} | "
            f"{r['resolved']}/{r['changes']} | {r['probes']} | {r['last_change_date'] or '-'} |"
        )
    dangling = [d for r in rows for d in r["dangling"]]
    if dangling:
        uniq = sorted(set(dangling))
        lines += ["", "## 悬空 change 引用（去重）", ""]
        lines += [f"- `{d}`" for d in uniq]
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    raise SystemExit(main())
