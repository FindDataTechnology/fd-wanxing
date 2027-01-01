#!/usr/bin/env python3
"""Pack 货架盘点：注册表 / 云端在役 / 本地在册 三方对齐，给"每域保留多少、哪些该退役"一张可核对表。

数据源（全部只读）：
  - FACET 注册表      https://facet.finddatatech.cloud/api/packs
  - 万星公开目录      https://wanxing.finddatatech.cloud/api/wanxing/v1/agents
  - 本地 pack 记录    ~/.facet/packs（用户级安装）

判定：
  deployed   云端目录里存在该 pack 的 agent（按 slug 里的 pack 段匹配）
  idle       已上线但 7 日 0 回合
  shelf_only 只在注册表里，云端没上线
  高风险退役候选 = shelf_only 且本地也没装

用法：
  python3 scripts/audit-pack-inventory.py --out-dir docs/audit
"""

from __future__ import annotations

import argparse
import json
import os
import re
import urllib.request
import concurrent.futures
from collections import defaultdict
from datetime import datetime, timezone

FACET = "https://facet.finddatatech.cloud"
WANXING = "https://wanxing.finddatatech.cloud"

DOMAIN_RULES = [
    ("万星/运行面", ["萬星", "万星", "云端运行"]),
    ("金融/投研", ["柏讯", "投研", "交易", "舆情", "策略", "商业分析", "政策传导", "ERP", "账本", "订单到收款", "模型训练"]),
    ("法律", ["识律", "法律", "政心"]),
    ("内容/视频", ["内容", "视频", "官网", "文本引擎", "宣传"]),
    ("平台/壹座", ["壹座", "团队", "主理人", "架构师", "分身工坊", "分身", "Builder", "工程实践", "AI 公司"]),
    ("数据/评测", ["数据", "本体", "知验台", "基准"]),
    ("教育", ["启材", "学习"]),
    ("营销/社交", ["营销", "智语", "承诺市场", "客服", "晨报"]),
]


def fetch(url: str):
    req = urllib.request.Request(url, headers={"user-agent": "fd-wanxing-pack-audit/1"})
    with urllib.request.urlopen(req, timeout=25) as resp:
        return json.load(resp)


def domain_of(name: str) -> str:
    for domain, keys in DOMAIN_RULES:
        if any(k in name for k in keys):
            return domain
    return "其他"


def classify(badge, team_state, skills):
    """三分类，和 docs/program/pack-to-ability-layering.md 的判据一致。"""
    if team_state == "present":
        return "solution"
    if badge == "blueprint":
        return "solution"
    if badge == "toolkit" and skills <= 2:
        return "ability"
    return "bundle"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out-dir", default=None)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    packs = fetch(f"{FACET}/api/packs?pageSize=200").get("packs", [])

    def detail(pack):
        try:
            return fetch(f"{FACET}/api/packs/{pack['id']}")
        except Exception:
            return {**pack, "_detail_failed": True}

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        details = list(pool.map(detail, packs))
    catalog_note = "live"
    try:
        agents = fetch(f"{WANXING}/api/wanxing/v1/agents").get("agents", [])
        os.makedirs("docs/audit/sources", exist_ok=True)
        with open("docs/audit/sources/wanxing-catalog-snapshot.json", "w", encoding="utf-8") as fh:
            json.dump({"fetched_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"), "agents": agents}, fh, ensure_ascii=False, indent=1)
    except Exception as err:  # 公开面 502/超时时不冒充实时数据，退到快照并标注
        snap = "docs/audit/sources/wanxing-catalog-snapshot.json"
        if not os.path.isfile(snap):
            raise SystemExit(f"云端目录不可用（{err}）且无快照，无法盘点")
        with open(snap, "r", encoding="utf-8") as fh:
            doc = json.load(fh)
        agents = doc.get("agents", [])
        catalog_note = f"snapshot@{doc.get('fetched_at')}（当时公开面不可用：{err}）"
    local_dir = os.path.expanduser("~/.facet/packs")
    local = sorted(os.listdir(local_dir)) if os.path.isdir(local_dir) else []

    deployed = defaultdict(lambda: {"agents": 0, "turns7d": 0})
    for a in agents:
        m = re.match(r"packs-([^-]+)-", str(a.get("slug") or ""))
        if m:
            key = m.group(1).lower()
            deployed[key]["agents"] += 1
            deployed[key]["turns7d"] += int(a.get("turns7d") or 0)

    rows = []
    skill_names: list[str] = []
    mcp_names: list[str] = []
    for p in details:
        pid = str(p.get("id"))
        hit = deployed.get(pid.lower())
        is_local = any(pid.lower() in l.lower() for l in local)
        if hit and hit["turns7d"] > 0:
            state = "deployed_active"
        elif hit:
            state = "deployed_idle"
        else:
            state = "shelf_only"
        manifest = p.get("manifest") or {}
        skills = [
            s if isinstance(s, str) else str(s.get("name") or s.get("id") or "")
            for s in (manifest.get("skills") or [])
        ]
        mcps = [
            m if isinstance(m, str) else str(m.get("registryName") or m.get("name") or m.get("url") or m.get("id") or "")
            for m in (manifest.get("mcpServers") or [])
        ]
        skill_names.extend([s for s in skills if s])
        mcp_names.extend([m for m in mcps if m])
        team_state = (p.get("team") or {}).get("state")
        rows.append({
            "id": pid,
            "name": p.get("name"),
            "version": p.get("version"),
            "badge": p.get("badge"),
            "line": p.get("lineLabel"),
            "skills": len(skills),
            "mcp": len(mcps),
            "klass": classify(p.get("badge"), team_state, len(skills)),
            "domain": domain_of(str(p.get("name") or "")),
            "agents": hit["agents"] if hit else 0,
            "turns7d": hit["turns7d"] if hit else 0,
            "local": is_local,
            "state": state,
            "retire_candidate": state == "shelf_only" and not is_local,
        })

    by_domain = defaultdict(list)
    for r in rows:
        by_domain[r["domain"]].append(r)

    summary = {
        "generated_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "catalog_source": catalog_note,
        "registry_packs": len(rows),
        "cloud_agents": len(agents),
        "cloud_packs": len(deployed),
        "state_dist": {s: sum(1 for r in rows if r["state"] == s) for s in ("deployed_active", "deployed_idle", "shelf_only")},
        "retire_candidates": sum(1 for r in rows if r["retire_candidate"]),
        "domains": {d: len(v) for d, v in sorted(by_domain.items(), key=lambda kv: -len(kv[1]))},
        "class_dist": {k: sum(1 for r in rows if r["klass"] == k) for k in ("solution", "ability", "bundle")},
        "skill_entries": len(skill_names),
        "skill_distinct": len(set(skill_names)),
        "mcp_entries": len(mcp_names),
        "mcp_distinct": len(set(mcp_names)),
    }
    payload = {"summary": summary, "rows": rows}

    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=1))
    else:
        print(f"云端目录取值：{summary['catalog_source']}")
        print(f"注册表 {summary['registry_packs']} 个 pack｜云端在役 {summary['cloud_packs']} 个 pack / {summary['cloud_agents']} 个 agent")
        print(f"状态分布 {summary['state_dist']}｜退役候选 {summary['retire_candidates']}")
        print(f"三分类 {summary['class_dist']}｜skill 条目 {summary['skill_entries']}（去重 {summary['skill_distinct']}）"
              f"｜mcp 引用 {summary['mcp_entries']}（去重 {summary['mcp_distinct']}）")
        print("域分布：" + "，".join(f"{d} {n}" for d, n in summary["domains"].items()))

    if args.out_dir:
        os.makedirs(args.out_dir, exist_ok=True)
        today = datetime.now().date().isoformat()
        with open(os.path.join(args.out_dir, f"pack-inventory-{today}.json"), "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=1)
        with open(os.path.join(args.out_dir, f"pack-inventory-{today}.md"), "w", encoding="utf-8") as fh:
            fh.write(render(payload, by_domain))
        print(f"已写 docs/audit/pack-inventory-{today}.md")
    return 0


def render(payload: dict, by_domain) -> str:
    s = payload["summary"]
    lines = [
        "# Pack 货架盘点（注册表 / 云端在役 / 本地在册）",
        "",
        f"- 生成时间：{s['generated_at']}",
        f"- 云端目录取值：{s['catalog_source']}",
        f"- FACET 注册表：**{s['registry_packs']}** 个 pack",
        f"- 云端在役：**{s['cloud_packs']}** 个 pack / **{s['cloud_agents']}** 个 agent",
        f"- 只在货架上（shelf_only）：**{s['state_dist']['shelf_only']}**；已上线但 7 日 0 回合（deployed_idle）：**{s['state_dist']['deployed_idle']}**",
        f"- 退役候选（只上架、本地也没装）：**{s['retire_candidates']}**",
        f"- 三分类（solution / ability / bundle）：**{s['class_dist']}**",
        f"- 包内 skill 条目 **{s['skill_entries']}**（去重 **{s['skill_distinct']}**）；mcp 引用 **{s['mcp_entries']}**（去重 **{s['mcp_distinct']}**）",
        "",
        "## 域分布",
        "",
        "| 域 | pack 数 | 在役 | 只在货架 |",
        "|---|---|---|---|",
    ]
    for d, items in sorted(by_domain.items(), key=lambda kv: -len(kv[1])):
        live = sum(1 for r in items if r["state"].startswith("deployed"))
        shelf = sum(1 for r in items if r["state"] == "shelf_only")
        lines.append(f"| {d} | {len(items)} | {live} | {shelf} |")
    lines += ["", "## 明细", "", "| pack | 分类 | v | 域 | skill | agent | 7日回合 | 状态 |", "|---|---|---|---|---|---|---|---|"]
    for r in sorted(payload["rows"], key=lambda r: (r["klass"], r["state"], str(r["name"]))):
        lines.append(f"| {r['name']} | {r['klass']} | {r['version']} | {r['domain']} | {r['skills']} | {r['agents']} | {r['turns7d']} | {r['state']} |")
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    raise SystemExit(main())
