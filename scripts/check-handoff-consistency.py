#!/usr/bin/env python3
"""Handoff ledger consistency gate (R3-T01).

One machine-checkable answer to whether this repository's handoff is
internally consistent:

  1. Exactly one active queue: agent-handoff/review/development_backlog.json
     (R3). Archived R1/R2 material under agent-handoff/history/ is ignored.
  2. Task / issue / evaluation / feature ids are complete, unique and
     cross-referenced; the dependency graph is acyclic and starts at the
     declared entry task.
  3. feature_matrix.csv is the declared-column projection of
     feature_matrix.json.
  4. STATE.json is a faithful projection of the R3 backlog (same task ids and
     statuses), declares the code's actual schema/bundle versions, and never
     sends a new agent to a stale queue.
  5. The entry documents state the current versions and do not repeat known
     stale claims; defect diagnostics keep their exit-0-means-defect rule.

Exit code 0 means consistent; every violation is printed and the process
exits 1. This script only reads files. `--self-test` proves the gate rejects
injected conflicts without touching the real tree.
"""
from __future__ import annotations

import argparse
import contextlib
import csv
import io
import json
import re
import shutil
import sys
import tempfile
from pathlib import Path

R3_TASKS = {f"R3-T{i:02}" for i in range(1, 36)}
R3_ISSUES = {f"R3-I{i:02}" for i in range(1, 21)}
R3_EVALUATIONS = {f"R3-E{i:02}" for i in range(1, 36)}
BASELINE_FEATURES = {f"G{i:02}" for i in range(1, 68)}
TASK_STATUSES = {"planned", "in_progress", "blocked", "verified"}
ISSUE_STATUSES = {"open", "closed"}

# Claims that were true for an earlier revision and must not appear in the
# active entry documents again. Keep this list explicit: it is the residue of
# the 2026-12-11 documentation drift audit.
STALE_CLAIMS = [
    "SQLite v26",
    "更新至主线",
    "升级到 v40",
    "SQLite v40",
    "v1–v18",
    "schema v48",
    "原生 JSON 备份保持 v21",
    "T21-A 与 T22-A 经决定暂缓",
    "从 T03-A 开始",
]


class Gate:
    def __init__(self, root: Path) -> None:
        self.root = root
        self.errors: list[str] = []

    def fail(self, message: str) -> None:
        self.errors.append(message)

    def load(self, relative: str):
        path = self.root / relative
        if not path.is_file():
            self.fail(f"缺少文件：{relative}")
            return None
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as error:
            self.fail(f"{relative} 不是有效 JSON：{error}")
            return None

    def text(self, relative: str) -> str:
        path = self.root / relative
        if not path.is_file():
            self.fail(f"缺少文件：{relative}")
            return ""
        return path.read_text(encoding="utf-8")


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


def code_versions(root: Path) -> tuple[int, int]:
    """The current SQLite schema and bundle versions, read from the code.

    Schema: the highest `UPDATE schema_meta SET version=N` in the crates.
    Bundle: the highest `version = version.max(N)` in the notebook exchange.
    """
    schema = 0
    for path in (root / "crates").rglob("*.rs"):
        match = re.search(
            r"UPDATE\s+schema_meta\s+SET\s+version\s*=\s*(\d+)",
            path.read_text(encoding="utf-8", errors="ignore"),
        )
        if match:
            schema = max(schema, int(match.group(1)))
    bundle = 0
    transfer = root / "crates" / "notebook-core" / "src" / "transfer.rs"
    if transfer.is_file():
        for match in re.finditer(r"version\s*=\s*version\.max\((\d+)\)", transfer.read_text(encoding="utf-8")):
            bundle = max(bundle, int(match.group(1)))
    return schema, bundle


def check_queue(gate: Gate):
    handoff = gate.root / "agent-handoff"
    active = [
        path
        for path in handoff.rglob("development_backlog.json")
        if "history" not in path.parts
    ]
    expected = handoff / "review" / "development_backlog.json"
    if len(active) != 1 or active[0] != expected:
        gate.fail(
            "活动队列必须唯一且为 agent-handoff/review/development_backlog.json；"
            f"实际 {[str(p.relative_to(gate.root)) for p in active]}"
        )
    backlog = gate.load("agent-handoff/review/development_backlog.json")
    if not backlog:
        return None
    if backlog.get("entry_cleanup_task") != "R3-T01":
        gate.fail(f"development_backlog.entry_cleanup_task 应为 R3-T01：{backlog.get('entry_cleanup_task')}")
    if backlog.get("first_code_task") != "R3-T02":
        gate.fail(f"development_backlog.first_code_task 应为 R3-T02：{backlog.get('first_code_task')}")
    for number in range(0, 23):
        matches = sorted((handoff / "review").glob(f"{number:02}_*.md"))
        if not matches:
            gate.fail(f"review 缺少第 {number:02} 章")
    return backlog


def check_ids(gate: Gate, backlog, issues_doc, plan, matrix, extensions):
    tasks = backlog.get("tasks", [])
    task_ids = [task.get("task_id") for task in tasks]
    if set(task_ids) != R3_TASKS or len(task_ids) != len(set(task_ids)):
        gate.fail(f"R3 任务必须恰好为 R3-T01–R3-T35 且唯一：实际 {len(task_ids)} 张")
    for task in tasks:
        task_id = task.get("task_id")
        if task.get("status") not in TASK_STATUSES:
            gate.fail(f"任务 {task_id} 状态非法：{task.get('status')}")
        if not ids(task.get("acceptance_criteria")):
            gate.fail(f"任务 {task_id} 缺少 acceptance_criteria")
        if not task.get("rollback"):
            gate.fail(f"任务 {task_id} 缺少 rollback")
        if not task.get("contract_or_schema_change"):
            gate.fail(f"任务 {task_id} 缺少 contract_or_schema_change")

    issues = issues_doc.get("issues", [])
    issue_ids = [issue.get("issue_id") for issue in issues]
    if set(issue_ids) != R3_ISSUES or len(issue_ids) != len(set(issue_ids)):
        gate.fail(f"R3 问题必须恰好为 R3-I01–R3-I20 且唯一：实际 {len(issue_ids)} 条")
    for issue in issues:
        if issue.get("status") not in ISSUE_STATUSES:
            gate.fail(f"问题 {issue.get('issue_id')} 状态非法：{issue.get('status')}")
        if not ids(issue.get("task_ids")):
            gate.fail(f"问题 {issue.get('issue_id')} 未绑定任务")

    evaluations = plan.get("evaluations", [])
    evaluation_ids = [evaluation.get("evaluation_id") for evaluation in evaluations]
    if set(evaluation_ids) != R3_EVALUATIONS or len(evaluation_ids) != len(set(evaluation_ids)):
        gate.fail(f"R3 评测必须恰好为 R3-E01–R3-E35 且唯一：实际 {len(evaluation_ids)} 条")

    rows = matrix.get("rows", [])
    feature_ids = [row.get("feature_id") for row in rows]
    if set(feature_ids) != BASELINE_FEATURES or len(feature_ids) != len(set(feature_ids)):
        gate.fail(f"67 项基线必须保持 G01–G67 且唯一：实际 {len(feature_ids)} 行")
    extension_rows = extensions.get("extensions", [])
    extension_ids = [row.get("feature_id") for row in extension_rows]
    if len(extension_ids) != len(set(extension_ids)):
        gate.fail("feature_extensions 的 feature_id 不唯一")
    for row in rows:
        if row.get("reviewed_on") != "2026-12-11":
            gate.fail(f"功能 {row.get('feature_id')} 的 reviewed_on 不是本轮日期：{row.get('reviewed_on')}")

    state = gate.load("agent-handoff/STATE.json")
    if state:
        ticket_ids = [ticket.get("id") for ticket in state.get("tickets", [])]
        if len(ticket_ids) != len(set(ticket_ids)):
            duplicates = sorted({item for item in ticket_ids if ticket_ids.count(item) > 1})
            gate.fail(f"STATE.json 的任务 ID 重复：{duplicates}")
    return tasks, issues, evaluations, rows, extension_rows


def check_cross_references(gate: Gate, tasks, issues, evaluations, rows, extension_rows, graph):
    task_ids = {task.get("task_id") for task in tasks}
    issue_ids = {issue.get("issue_id") for issue in issues}
    evaluation_ids = {evaluation.get("evaluation_id") for evaluation in evaluations}
    feature_ids = {row.get("feature_id") for row in rows} | {row.get("feature_id") for row in extension_rows}

    for task in tasks:
        unknown = [dep for dep in ids(task.get("depends_on")) if dep not in task_ids]
        if unknown:
            gate.fail(f"任务 {task.get('task_id')} 依赖不存在的任务：{unknown}")
        for key, pool in (
            ("feature_ids", feature_ids),
            ("issue_ids", issue_ids),
            ("evaluation_ids", evaluation_ids),
        ):
            unknown = [item for item in ids(task.get(key)) if item not in pool]
            if unknown:
                gate.fail(f"任务 {task.get('task_id')} 的 {key} 指向不存在的编号：{unknown}")
    for issue in issues:
        unknown = [item for item in ids(issue.get("task_ids")) if item not in task_ids]
        if unknown:
            gate.fail(f"问题 {issue.get('issue_id')} 指向不存在的任务：{unknown}")
        for key, pool in (("feature_ids", feature_ids), ("evaluation_ids", evaluation_ids)):
            unknown = [item for item in ids(issue.get(key)) if item not in pool]
            if unknown:
                gate.fail(f"问题 {issue.get('issue_id')} 的 {key} 指向不存在的编号：{unknown}")

    # Issue status closure: an open issue must still own unfinished work, and a
    # closed issue must have every referenced task verified. No silent closing.
    by_task = {task.get("task_id"): task for task in tasks}
    for issue in issues:
        owner_tasks = [by_task[item] for item in ids(issue.get("task_ids")) if item in by_task]
        if not owner_tasks:
            continue
        unfinished = [task.get("task_id") for task in owner_tasks if task.get("status") != "verified"]
        if issue.get("status") == "closed" and unfinished:
            gate.fail(f"问题 {issue.get('issue_id')} 已标 closed，但仍引用未验证任务：{unfinished}")
        if issue.get("status") == "open" and not unfinished:
            gate.fail(f"问题 {issue.get('issue_id')} 标 open，但其全部任务已 verified：应闭合或说明残留")
    for issue in issues:
        if not any(issue.get("issue_id") in ids(task.get("issue_ids")) for task in tasks):
            gate.fail(f"问题 {issue.get('issue_id')} 没有被任何任务反向引用")
    for task in tasks:
        for issue_id in ids(task.get("issue_ids")):
            issue = next((item for item in issues if item.get("issue_id") == issue_id), None)
            if issue and task.get("task_id") not in ids(issue.get("task_ids")):
                gate.fail(f"任务 {task.get('task_id')} 声称修复 {issue_id}，但该问题未反向列出此任务")

    for evaluation in evaluations:
        for key, pool in (("task_ids", task_ids), ("issue_ids", issue_ids), ("feature_ids", feature_ids)):
            unknown = [item for item in ids(evaluation.get(key)) if item not in pool]
            if unknown:
                gate.fail(f"评测 {evaluation.get('evaluation_id')} 的 {key} 指向不存在的编号：{unknown}")
    for row in rows + extension_rows:
        for key, pool in (("task_ids", task_ids), ("issue_ids", issue_ids), ("evaluation_ids", evaluation_ids)):
            unknown = [item for item in ids(row.get(key)) if item not in pool]
            if unknown:
                gate.fail(f"功能 {row.get('feature_id')} 的 {key} 指向不存在的编号：{unknown}")

    nodes = set(graph.get("nodes", []))
    if nodes != task_ids:
        gate.fail(f"task_dependency_graph 节点与 backlog 任务不一致：缺 {sorted(task_ids - nodes)}，多 {sorted(nodes - task_ids)}")
    adjacency = {node: [] for node in nodes}
    for edge in graph.get("edges", []):
        source, target = edge.get("from_task"), edge.get("to_task")
        if source not in adjacency or target not in adjacency:
            gate.fail(f"依赖图含未知节点：{source} -> {target}")
            continue
        adjacency[source].append(target)
    visiting: set[str] = set()
    visited: set[str] = set()

    def walk(node: str) -> None:
        if node in visited:
            return
        if node in visiting:
            gate.fail(f"任务依赖图存在环：{node}")
            return
        visiting.add(node)
        for item in adjacency.get(node, []):
            walk(item)
        visiting.discard(node)
        visited.add(node)

    for node in sorted(nodes):
        walk(node)
    entry = graph.get("entry")
    if entry != "R3-T01":
        gate.fail(f"task_dependency_graph.entry 应为 R3-T01：{entry}")


def check_feature_csv(gate: Gate, matrix):
    rows = matrix.get("rows", [])
    csv_path = gate.root / "agent-handoff" / "review" / "feature_matrix.csv"
    if not csv_path.is_file():
        gate.fail("缺少 feature_matrix.csv")
        return
    parsed = list(csv.reader(io.StringIO(csv_path.read_text(encoding="utf-8-sig"))))
    header, data = parsed[0], parsed[1:]
    missing = [column for column in header if column not in rows[0]]
    if missing:
        gate.fail(f"feature_matrix.csv 含 JSON 不存在的字段：{missing}")
        return
    if len(data) != 67:
        gate.fail(f"CSV 应恰有 67 行数据，实际 {len(data)} 行")
    ids_in_csv = [row[0] for row in data if row]
    if len(ids_in_csv) != len(set(ids_in_csv)):
        gate.fail("CSV 的 feature_id 不唯一")
    widths = {len(row) for row in data}
    if widths != {len(header)}:
        gate.fail(f"CSV 各字段数不一致：{sorted(widths)}，表头 {len(header)}")
    expected = [[cell(row.get(column)) for column in header] for row in rows]
    if data != expected:
        gate.fail("CSV 与 feature_matrix.json 的声明列投影不一致；请从 JSON 重新生成")


def check_state(gate: Gate, backlog, schema: int, bundle: int):
    state = gate.load("agent-handoff/STATE.json")
    if not state:
        return
    required = [
        "schema_version",
        "current_ticket",
        "next_action",
        "database_schema",
        "bundle_version",
        "first_product_task",
        "task_authority",
        "tickets",
        "runs",
        "checkpoint",
    ]
    for key in required:
        if key not in state:
            gate.fail(f"STATE.json 缺少字段：{key}")
    if state.get("first_product_task") != "R3-T02":
        gate.fail(f"STATE.json.first_product_task 应为 R3-T02：{state.get('first_product_task')}")
    if state.get("database_schema") != schema:
        gate.fail(f"STATE.json.database_schema={state.get('database_schema')} 与代码 schema v{schema} 不一致")
    if state.get("bundle_version") != bundle:
        gate.fail(f"STATE.json.bundle_version={state.get('bundle_version')} 与代码 bundle v{bundle} 不一致")
    for key in ("current_ticket", "next_action"):
        text = str(state.get(key, ""))
        for claim in ("v48", "T03-A", "E01–E24"):
            if claim in text:
                gate.fail(f"STATE.json.{key} 仍引用过期队列标记：{claim}")
        if "R3" not in text:
            gate.fail(f"STATE.json.{key} 未指向 R3 队列")
    authorities = state.get("task_authority")
    if isinstance(authorities, str):
        authorities = [authorities]
    if not isinstance(authorities, list) or not authorities:
        gate.fail("STATE.json.task_authority 必须是非空路径列表")
    else:
        for relative in authorities:
            if not (gate.root / str(relative)).exists():
                gate.fail(f"STATE.json.task_authority 指向不存在的路径：{relative}")

    tasks = {task.get("task_id"): task.get("status") for task in backlog.get("tasks", [])}
    tickets = state.get("tickets", [])
    ticket_map = {ticket.get("id"): ticket.get("status") for ticket in tickets}
    if set(ticket_map) != set(tasks):
        gate.fail("STATE.json.tickets 与 R3 backlog 的任务集合不一致；STATE 必须是当前队列的投影")
        return
    for task_id, status in tasks.items():
        if ticket_map[task_id] != status:
            gate.fail(f"STATE.json 中 {task_id} 的状态 {ticket_map[task_id]} 与 backlog 的 {status} 不一致")
    checkpoint = state.get("checkpoint") or {}
    current, resume = checkpoint.get("ticket"), checkpoint.get("next_ticket")
    if current not in ticket_map or current not in str(state.get("current_ticket", "")):
        gate.fail("STATE.json 的 current_ticket 与 checkpoint.ticket 不一致")
    elif checkpoint.get("receipt") != next(row.get("receipt") for row in tickets if row["id"] == current):
        gate.fail("STATE.json 的 checkpoint.receipt 没有指向当前任务回执")
    if resume is not None:
        if resume not in ticket_map or ticket_map[resume] == "verified":
            gate.fail("STATE.json 的 next_ticket 已关闭或不存在")
        if resume not in str(state.get("next_action", "")):
            gate.fail("STATE.json 的 next_action 未指向 checkpoint.next_ticket")


def check_entry_documents(gate: Gate, schema: int, bundle: int):
    start = gate.text("AGENT_START_HERE.md")
    for required in (
        "R3-T02",
        "首个产品代码任务",
        "scripts/check-handoff-consistency.py",
        "退出码 0",
        "agent-handoff/review/development_backlog.json",
        "agent-handoff/history",
        f"schema v{schema}",
        f"bundle v{bundle}",
    ):
        if required not in start:
            gate.fail(f"AGENT_START_HERE.md 缺少必需内容：{required}")
    agents = gate.text("AGENTS.md")
    for required in ("scripts/check-handoff-consistency.py", "R3"):
        if required not in agents:
            gate.fail(f"AGENTS.md 缺少必需内容：{required}")

    doc_markers = {
        "README.md": (f"v{schema}", ["SQLite v40", "升级到 v40", "v1–v18"]),
        "CHANGELOG.md": (f"v{schema}", ["schema v48", "原生 JSON 备份保持 v21"]),
        "docs/validation.md": (f"v{schema}", ["SQLite v26", "更新至主线"]),
        "docs/feature-parity.md": (f"v{schema}", ["SQLite v40", "v1–v18", "经决定暂缓"]),
        "docs/architecture-and-migration.md": (f"v{schema}", ["当前 schema 为 **v48**"]),
        "docs/contract.md": ("", ["agent-handoff/QUEUE.md", "agent-handoff/tasks/"]),
        "docs/build-windows.md": ("", ["agent-handoff/QUEUE.md", "agent-handoff/tasks/"]),
    }
    for relative, (marker, stale) in doc_markers.items():
        text = gate.text(relative)
        if text and marker not in text:
            gate.fail(f"{relative} 未声明当前版本标记 {marker}")
        for claim in stale:
            if claim in text:
                gate.fail(f"{relative} 仍含过期声明：{claim}")
    if f"bundle v{bundle}" not in gate.text("CHANGELOG.md"):
        gate.fail(f"CHANGELOG.md 未声明当前 bundle v{bundle}")


def run_checks(root: Path) -> list[str]:
    gate = Gate(root)
    schema, bundle = code_versions(root)
    if schema == 0 or bundle == 0:
        gate.fail("无法从代码解析 schema/bundle 版本（crates 缺失或常量改名）")
    backlog = check_queue(gate)
    if backlog is None:
        return gate.errors
    issues_doc = gate.load("agent-handoff/review/issue_register.json")
    plan = gate.load("agent-handoff/review/evaluation_plan.json")
    matrix = gate.load("agent-handoff/review/feature_matrix.json")
    extensions = gate.load("agent-handoff/review/feature_extensions.json")
    graph = gate.load("agent-handoff/review/task_dependency_graph.json")
    if not all((issues_doc, plan, matrix, extensions, graph)):
        return gate.errors
    tasks, issues, evaluations, rows, extension_rows = check_ids(gate, backlog, issues_doc, plan, matrix, extensions)
    check_cross_references(gate, tasks, issues, evaluations, rows, extension_rows, graph)
    check_feature_csv(gate, matrix)
    check_state(gate, backlog, schema, bundle)
    check_entry_documents(gate, schema, bundle)
    return gate.errors


def build_fixture(root: Path, dest: Path) -> None:
    """A minimal copy of the real tree, enough for every check to run."""
    (dest / "agent-handoff").mkdir(parents=True)
    shutil.copytree(root / "agent-handoff" / "review", dest / "agent-handoff" / "review")
    shutil.copytree(root / "agent-handoff" / "contracts", dest / "agent-handoff" / "contracts")
    shutil.copy2(root / "agent-handoff" / "STATE.json", dest / "agent-handoff" / "STATE.json")
    for name in ("AGENT_START_HERE.md", "AGENTS.md", "README.md", "CHANGELOG.md"):
        shutil.copy2(root / name, dest / name)
    (dest / "docs").mkdir()
    for name in ("validation.md", "feature-parity.md", "architecture-and-migration.md", "contract.md", "build-windows.md"):
        shutil.copy2(root / "docs" / name, dest / "docs" / name)
    source = root / "crates" / "notebook-core" / "src"
    target = dest / "crates" / "notebook-core" / "src"
    target.mkdir(parents=True)
    (target / "store").mkdir()
    for name in ("schema_v51.rs", "schema_v52.rs", "schema_v53.rs"):
        shutil.copy2(source / "store" / name, target / "store" / name)
    for name in ("store.rs", "research_candidates.rs", "research_reports.rs", "transfer.rs"):
        shutil.copy2(source / name, target / name)


def self_test(root: Path) -> int:
    failures: list[str] = []
    with tempfile.TemporaryDirectory(prefix="on-handoff-selftest-") as tmp:
        workspace = Path(tmp)
        base = workspace / "base"
        build_fixture(root, base)

        def fixture(name: str) -> Path:
            target = workspace / name
            shutil.copytree(base, target)
            return target

        def errors_of(target: Path) -> list[str]:
            with contextlib.redirect_stdout(io.StringIO()):
                return run_checks(target)

        def expect_reject(name: str, mutate) -> None:
            target = fixture(name)
            mutate(target)
            found = errors_of(target)
            if not found:
                failures.append(f"{name}: 注入的冲突没有被拒绝")
            else:
                print(f"PASS self-test {name}：被拒绝（{found[0]}）")

        baseline = errors_of(base)
        if baseline:
            failures.append(f"baseline: 干净副本被误报：{baseline[:3]}")
        else:
            print("PASS self-test baseline：干净副本通过")

        def inject_queue(target: Path) -> None:
            second = target / "agent-handoff" / "review2"
            second.mkdir()
            shutil.copy2(
                target / "agent-handoff" / "review" / "development_backlog.json",
                second / "development_backlog.json",
            )

        def inject_first_task(target: Path) -> None:
            path = target / "agent-handoff" / "review" / "development_backlog.json"
            data = json.loads(path.read_text(encoding="utf-8"))
            data["first_code_task"] = "R3-T99"
            path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")

        def inject_duplicate_task(target: Path) -> None:
            path = target / "agent-handoff" / "review" / "development_backlog.json"
            data = json.loads(path.read_text(encoding="utf-8"))
            data["tasks"][1]["task_id"] = data["tasks"][0]["task_id"]
            path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")

        def inject_state_conflict(target: Path) -> None:
            path = target / "agent-handoff" / "STATE.json"
            data = json.loads(path.read_text(encoding="utf-8"))
            data["first_product_task"] = "R3-T99"
            path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")

        def inject_version_drift(target: Path) -> None:
            path = target / "agent-handoff" / "STATE.json"
            data = json.loads(path.read_text(encoding="utf-8"))
            data["database_schema"] = int(data["database_schema"]) - 1
            path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")

        def inject_stale_doc(target: Path) -> None:
            path = target / "README.md"
            path.write_text(path.read_text(encoding="utf-8") + "\nSQLite v40\n", encoding="utf-8")

        def inject_false_closure(target: Path) -> None:
            path = target / "agent-handoff" / "review" / "issue_register.json"
            data = json.loads(path.read_text(encoding="utf-8"))
            # The first issue may already be closed. Toggle an owned issue so
            # that the negative control remains meaningful as work advances.
            issue = next(row for row in data["issues"] if row.get("task_ids"))
            issue["status"] = "open" if issue["status"] == "closed" else "closed"
            path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")

        def inject_checkpoint_conflict(target: Path) -> None:
            path = target / "agent-handoff" / "STATE.json"
            data = json.loads(path.read_text(encoding="utf-8"))
            data["checkpoint"]["receipt"] = "wrong-ticket.json"
            path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        expect_reject("checkpoint-conflict", inject_checkpoint_conflict)
        expect_reject("conflicting-queue", inject_queue)
        expect_reject("first-task-conflict", inject_first_task)
        expect_reject("duplicate-task-id", inject_duplicate_task)
        expect_reject("state-conflict", inject_state_conflict)
        expect_reject("version-drift", inject_version_drift)
        expect_reject("stale-doc", inject_stale_doc)
        expect_reject("false-issue-closure", inject_false_closure)

    if failures:
        print("\nself-test 失败：")
        for message in failures:
            print(f"  - {message}")
        return 1
    print("\nPASS self-test：注入的 8 类冲突全部被拒绝，干净副本通过")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=str(Path(__file__).resolve().parents[1]))
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    root = Path(args.root).resolve()
    if args.self_test:
        return self_test(root)
    errors = run_checks(root)
    if errors:
        print("\n门禁失败：")
        for message in errors:
            print(f"  - {message}")
        return 1
    print("PASS 交接台账一致：唯一 R3 队列、编号互引、CSV 投影、STATE 投影、入口文档与版本标记全部符合")
    return 0


if __name__ == "__main__":
    sys.exit(main())
