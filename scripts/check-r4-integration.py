"""Read-only R4 reference lookup for the single active R3 queue. Python 3.10+."""
import argparse
from collections import Counter
from copy import deepcopy
from graphlib import TopologicalSorter
import hashlib
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
HANDOFF = ROOT / "agent-handoff"
REVIEW = HANDOFF / "review"
ARCHIVE = HANDOFF / "history/r4-20261215/R4"
MANIFEST_HASH = "7c886b999e7c111f3ee88b85fee5af3018fae7b7180c1da60f9d09c0ecba1e15"


def read(path):
    return json.loads(path.read_bytes())


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def indexed(rows, field):
    mapping = {row[field]: row for row in rows}
    require(len(mapping) == len(rows), f"重复标识 {field}")
    return mapping


def check_archive():
    manifest = ARCHIVE / "SHA256SUMS"
    require(hashlib.sha256(manifest.read_bytes()).hexdigest() == MANIFEST_HASH, "R4 原始清单摘要不符")
    entries = manifest.read_text(encoding="utf-8").splitlines()
    require(len(entries) == 95, "原始交付包文件数变动")
    for entry in entries:
        expected, name = entry.split("  ", 1)
        path = (ARCHIVE / name).resolve()
        require(path.is_relative_to(ARCHIVE.resolve()) and path.is_file(), f"归档文件缺失 {name}")
        require(hashlib.sha256(path.read_bytes()).hexdigest() == expected, f"归档内容变化 {name}")


def load_data():
    targets = read(ARCHIVE / "development_backlog.json")
    require(targets["review_only"] is True, "R4 只能作为参考")
    return {
        "state": read(HANDOFF / "STATE.json"),
        "live": indexed(read(REVIEW / "development_backlog.json")["tasks"], "task_id"),
        "cross": indexed(read(ARCHIVE / "r3_crosswalk.json")["tasks"], "task_id"),
        "cards": indexed(targets["tasks"], "task_id"),
        "graph": read(ARCHIVE / "task_dependency_graph.json"),
        "evaluation": indexed(read(ARCHIVE / "evaluation_plan.json")["checks"], "id"),
        "acceptance": indexed(read(ARCHIVE / "acceptance_criteria.json")["items"], "task_id"),
    }


def validate(data):
    state, live, mirror = data["state"], data["live"], data["cross"]
    cards, graph, evaluation = data["cards"], data["graph"], data["evaluation"]
    require(state["r4_reference"]["archive"] == ARCHIVE.relative_to(ROOT).as_posix(), "R4 目录指针错误")
    require((ROOT / state["r4_reference"]["guide"]).is_file(), "缺少集成指引")
    require(set(live) == set(mirror) and len(live) == 35, "R3 原票 ID 变化")
    excluded = set(state["release_scope"]["excluded_task_ids"])
    require(excluded == {k for k,v in mirror.items() if v["disposition"] == "excluded"}, "桌面范围变化")
    require(set(cards) == set(graph["nodes"]) == set(data["acceptance"]) and len(cards) == 22, "R4 卡号不一致")
    require({q for t in cards.values() for q in t["evaluation_ids"]} == set(evaluation) and len(evaluation) == 26,
            "R4 评估指标缺失")
    edges = {(e["from_task"],e["to_task"]) for e in graph["edges"]}
    expected = {(parent,k) for k,t in cards.items() for parent in t["depends_on"]}
    require(edges == expected and len(edges) == 31, "R4 依赖投影不一致")
    order = set(TopologicalSorter({k:v["depends_on"] for k,v in cards.items()}).static_order())
    require(order == set(cards), "R4 依赖存在未知节点")
    for key, card in cards.items():
        refs = set(card["related_r3"])
        require(refs and refs <= set(live) - excluded, f"{key} 引用了未知或范围外原票")
        require(card["acceptance_criteria"] == data["acceptance"][key]["criteria"], f"{key} 验收项不一致")
    for key, snapshot in mirror.items():
        actual = {k for k,t in cards.items() if key in t["related_r3"]}
        require(set(snapshot["related_r4"]) == actual, f"{key} 双向映射不一致")
    active = state["checkpoint"]["next_ticket"]
    require(active is None or (active in live and active not in excluded), "下一票不在桌面范围")
    return excluded


def self_test(data):
    mutations = [
        ("范围外关联", lambda d: d["cards"]["R4-T01"]["related_r3"].append("R3-T27")),
        ("遗漏反向关联", lambda d: d["cross"]["R3-T17"]["related_r4"].clear()),
        ("依赖边丢失", lambda d: d["graph"]["edges"].pop()),
        ("验收投影变化", lambda d: d["acceptance"]["R4-T01"]["criteria"].pop()),
        ("移动端进入断点", lambda d: d["state"]["checkpoint"].update(next_ticket="R3-T32")),
    ]
    for name, change in mutations:
        copy = deepcopy(data)
        change(copy)
        try:
            validate(copy)
        except ValueError:
            continue
        raise ValueError(f"未拒绝测试样本 {name}")
    print(f"PASS 自测 {len(mutations)} 个冲突样本均被拒绝")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ticket", help="R3-T17 或 R4-T01，显示完整原票及关联提案")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    check_archive()
    data = load_data()
    excluded = validate(data)
    live, cards = data["live"], data["cards"]
    active = data["state"]["checkpoint"]["next_ticket"]
    print("PASS 95 份原件摘要、35 张原票、22 张提案、31 条依赖、26 个指标及桌面范围")
    print("当前下一票", active, "桌面原票", dict(Counter(v["status"] for k,v in live.items() if k not in excluded)))
    if args.self_test:
        self_test(data)
    key = args.ticket or active
    if key is None:
        return
    require(key in live or key in cards, f"未知编号 {key}")
    if key in excluded:
        print(key, "范围外，不排期")
        return
    related = [key] if key in cards else data["cross"][key]["related_r4"]
    if not args.ticket:
        print("关联提案", ", ".join(related) or "无")
        return
    live_ids = [key] if key in live else cards[key]["related_r3"]
    original = {k:live[k] for k in live_ids}
    print(json.dumps({
        "scope": "R3 是唯一活动队列。R4 为设计与新增验收建议，不能据原票状态自动判定完成。",
        "r3_current": original,
        "r3_dependencies_not_verified": {k:[i for i in t["depends_on"] if live[i]["status"] != "verified"]
                                         for k,t in original.items()},
        "r4_proposals": [cards[x] for x in related],
        "r4_metrics": [v for k,v in data["evaluation"].items() if any(k in cards[x]["evaluation_ids"] for x in related)],
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, TypeError) as error:
        print("FAIL", error, file=sys.stderr)
        raise SystemExit(1)
