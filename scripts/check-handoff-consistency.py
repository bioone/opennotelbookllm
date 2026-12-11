#!/usr/bin/env python3
"""Handoff ledger consistency gate (R2-T22).

One machine-checkable answer to three questions about this repository's
handoff:
  1. Is the feature matrix CSV a faithful 67-row projection of the single
     JSON source, with unique ids and one field count per row?
  2. Do the review JSONs reference each other consistently, and is the task
     dependency graph acyclic?
  3. Do the entry documents still send a new agent to the finished T03-A
     ticket, and do they state that a defect-reproduction script exiting 0
     means the defect is present (never that it was fixed)?

Exit code 0 means the ledger is consistent; any violation is printed and the
process exits 1. This script only reads files.
"""
from __future__ import annotations

import csv
import io
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REVIEW = ROOT / "agent-handoff" / "review"
STATE = ROOT / "agent-handoff" / "STATE.json"
START = ROOT / "AGENT_START_HERE.md"
AGENTS = ROOT / "AGENTS.md"

ERRORS: list[str] = []


def fail(message: str) -> None:
    ERRORS.append(message)


def load_json(path: Path):
    if not path.is_file():
        fail(f"缺少文件：{path.relative_to(ROOT)}")
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        fail(f"{path.relative_to(ROOT)} 不是有效 JSON：{error}")
        return None


def cell(value) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (list, dict)):
        return json.dumps(value, ensure_ascii=False, sort_keys=True)
    return str(value)


def ids(field) -> list[str]:
    if field is None:
        return []
    if isinstance(field, list):
        return [str(item) for item in field]
    normalized = str(field).replace(",", " ").replace(";", " ")
    return [token for token in normalized.split() if token]


def check_feature_csv() -> None:
    matrix = load_json(REVIEW / "feature_matrix.json")
    if matrix is None:
        return
    rows = matrix.get("rows")
    if not isinstance(rows, list) or not rows:
        fail("feature_matrix.json 缺少 rows")
        return
    columns = list(rows[0].keys())
    csv_path = REVIEW / "feature_matrix.csv"
    if not csv_path.is_file():
        fail("缺少 feature_matrix.csv")
        return
    text = csv_path.read_text(encoding="utf-8")
    if text.startswith("\ufeff"):
        fail("feature_matrix.csv 带 BOM，不是标准 UTF-8")
    parsed = list(csv.reader(io.StringIO(text)))
    header, data = parsed[0], parsed[1:]
    if header != columns:
        fail(f"CSV 表头与 feature_matrix.json 的字段不一致：{len(header)} 列 vs {len(columns)} 列")
    if len(data) != 67:
        fail(f"CSV 应恰有 67 行数据，实际 {len(data)} 行")
    feature_ids = [row[0] for row in data if row]
    if len(feature_ids) != len(set(feature_ids)):
        fail("CSV 的 feature_id 不唯一")
    widths = {len(row) for row in data}
    if widths != {len(header)}:
        fail(f"CSV 各字段数不一致：{sorted(widths)}，表头 {len(header)}")
    # The CSV must be exactly the projection of the JSON, so it can always be
    # regenerated instead of drifting.
    expected = io.StringIO()
    writer = csv.writer(expected, lineterminator="\r\n")
    writer.writerow(columns)
    for row in rows:
        writer.writerow([cell(row.get(column)) for column in columns])
    if parsed != list(csv.reader(io.StringIO(expected.getvalue()))):
        fail("CSV 与 feature_matrix.json 的投影不一致；请从 JSON 重新生成")
    if not ERRORS:
        print(f"PASS feature_matrix.csv：{len(data)} 行 × {len(header)} 字段，feature_id 唯一，与 JSON 投影一致")


def check_cross_references() -> None:
    matrix = load_json(REVIEW / "feature_matrix.json")
    backlog = load_json(REVIEW / "development_backlog.json")
    issues_doc = load_json(REVIEW / "issue_register.json")
    plan = load_json(REVIEW / "evaluation_plan.json")
    graph = load_json(REVIEW / "task_dependency_graph.json")
    aliases = load_json(REVIEW / "id_aliases.json")
    if not all((matrix, backlog, issues_doc, plan, graph, aliases)):
        return
    rows = matrix["rows"] if isinstance(matrix, dict) else matrix
    tasks = backlog["tasks"] if isinstance(backlog, dict) and "tasks" in backlog else backlog
    tasks = tasks if isinstance(tasks, list) else []
    task_ids = {task.get("task_id") for task in tasks}
    issue_ids = {issue.get("issue_id") for issue in issues_doc.get("issues", [])}
    evaluation_ids = {evaluation.get("evaluation_id") for evaluation in plan.get("evaluations", [])}
    feature_ids = {row.get("feature_id") for row in rows}

    for task in tasks:
        unknown = [dep for dep in ids(task.get("depends_on")) if dep not in task_ids]
        if unknown:
            fail(f"任务 {task.get('task_id')} 依赖不存在的任务：{unknown}")
        status = task.get("status")
        if status not in ("planned", "in_progress", "blocked", "verified"):
            fail(f"任务 {task.get('task_id')} 的状态不在 planned/in_progress/blocked/verified 之内：{status}")
    for issue in issues_doc.get("issues", []):
        unknown = [t for t in ids(issue.get("task_ids")) if t not in task_ids]
        if unknown:
            fail(f"问题 {issue.get('issue_id')} 指向不存在的任务：{unknown}")
        unknown = [f for f in ids(issue.get("feature_ids")) if f not in feature_ids]
        if unknown:
            fail(f"问题 {issue.get('issue_id')} 指向不存在的功能：{unknown}")
        unknown = [e for e in ids(issue.get("evaluation_ids")) if e not in evaluation_ids]
        if unknown:
            fail(f"问题 {issue.get('issue_id')} 指向不存在的评测：{unknown}")
    for evaluation in plan.get("evaluations", []):
        for key, pool in (("task_ids", task_ids), ("issue_ids", issue_ids), ("feature_ids", feature_ids)):
            unknown = [item for item in ids(evaluation.get(key)) if item not in pool]
            if unknown:
                fail(f"评测 {evaluation.get('evaluation_id')} 的 {key} 指向不存在的编号：{unknown}")
    for row in rows:
        for key, pool in (("task_ids", task_ids), ("issue_ids", issue_ids), ("evaluation_ids", evaluation_ids)):
            unknown = [item for item in ids(row.get(key)) if item not in pool]
            if unknown:
                fail(f"功能 {row.get('feature_id')} 的 {key} 指向不存在的编号：{unknown}")

    # The dependency graph must cover the backlog and stay acyclic.
    nodes = set(graph.get("nodes", []))
    if nodes != task_ids:
        fail(f"task_dependency_graph 节点与 backlog 任务不一致：缺 {sorted(task_ids - nodes)}，多 {sorted(nodes - task_ids)}")
    adjacency: dict[str, list[str]] = {node: [] for node in nodes}
    for edge in graph.get("edges", []):
        source, target = edge.get("from"), edge.get("to")
        if source not in adjacency or target not in adjacency:
            fail(f"依赖图含未知节点：{source} -> {target}")
            continue
        adjacency[source].append(target)
    visiting: set[str] = set()
    visited: set[str] = set()

    def walk(node: str) -> None:
        if node in visited:
            return
        if node in visiting:
            fail(f"任务依赖图存在环：{node}")
            return
        visiting.add(node)
        for nxt in adjacency.get(node, []):
            walk(nxt)
        visiting.discard(node)
        visited.add(node)

    for node in sorted(nodes):
        walk(node)

    policy = str(aliases.get("historical_duplicate_ticket_policy", ""))
    if "T04-C" not in policy or "overwrite" not in policy.lower():
        fail("id_aliases.json 未按旧 id+title+index 记录重复 T04-C 的处理政策")
    delta = load_json(REVIEW / "old_task_delta.json")
    if delta:
        rows = delta.get("rows", [])
        if int(delta.get("row_count", -1)) != len(rows):
            fail("old_task_delta.json 的 row_count 与旧任务行数不一致")
        note = str(delta.get("scope_note", ""))
        if "T04-C" not in note or "disambiguation" not in note:
            fail("old_task_delta.json 未按旧 id+title+index 记录重复 T04-C 的消歧政策")
    if not ERRORS:
        print("PASS JSON 互引：任务/问题/功能/评测编号全部存在，依赖图无环，T04-C 政策在册")


def check_entry_documents() -> None:
    start = START.read_text(encoding="utf-8") if START.is_file() else ""
    agents = AGENTS.read_text(encoding="utf-8") if AGENTS.is_file() else ""
    if "从 T03-A 开始" in start:
        fail("AGENT_START_HERE.md 仍要求新 Agent 从已完成的 T03-A 开始")
    if "T03-A" in start and "历史" not in start:
        fail("AGENT_START_HERE.md 未把 T03-A 标为历史参考")
    if "退出码 0" not in start and "exit 0" not in start:
        fail("AGENT_START_HERE.md 未写明反例脚本退出 0 表示缺陷仍存在，不得当作修复通过")
    if "scripts/check-handoff-consistency.py" not in start:
        fail("AGENT_START_HERE.md 未指向本一致性门禁脚本")
    if "R2-T" not in start:
        fail("AGENT_START_HERE.md 未指向 R2 任务台账")
    if "schema v50" not in start or "bundle v22" not in start:
        fail("AGENT_START_HERE.md 未更新到当前 schema v50 / bundle v22")
    if "scripts/check-handoff-consistency.py" not in agents:
        fail("AGENTS.md 未指向本一致性门禁脚本")
    state = load_json(STATE)
    if state and "runs" not in state:
        fail("STATE.json 缺少 runs 证据台账")
    if not ERRORS:
        print("PASS 交接入口：新 Agent 不再从 T03-A 起步，exit 0 判据与当前版本号在册")


def main() -> int:
    check_feature_csv()
    check_cross_references()
    check_entry_documents()
    if ERRORS:
        print("\n门禁失败：")
        for message in ERRORS:
            print(f"  - {message}")
        return 1
    print("\nPASS 交接台账一致：CSV/JSON/入口文档全部符合 R2 基线")
    return 0


if __name__ == "__main__":
    sys.exit(main())
