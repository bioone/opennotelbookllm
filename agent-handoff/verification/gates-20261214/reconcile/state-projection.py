from pathlib import Path
import json
from collections import Counter
root = Path("agent-handoff")
def load(path):
    return json.loads((root / path).read_bytes())
state = load("STATE.json")
tasks = load("review/development_backlog.json")["tasks"]
by_id = {t["task_id"]: t for t in tasks}
assert len(tasks) == len(by_id) == 35
edges = {(e["from_task"], e["to_task"]) for e in load("review/task_dependency_graph.json")["edges"]}
assert edges == {(d, t["task_id"]) for t in tasks for d in t["depends_on"]}
assert {x["id"]: x["status"] for x in state["tickets"]} == {k: v["status"] for k,v in by_id.items()}
done = {k for k,t in by_id.items() if t["status"] == "verified"}
print("状态", Counter(t["status"] for t in tasks))
print("断点", state["checkpoint"])
print("下一步", state["next_action"])
for t in tasks:
    if t["status"] != "verified":
        need = sorted(set(t["depends_on"]) - done)
        print(t["phase"], t["task_id"], t["title"], "待依赖" if need else "依赖已满足", need)
key = state["checkpoint"].get("next_ticket")
if key:
    ticket = by_id[key]
    assert key not in done
    print(json.dumps(ticket, ensure_ascii=False, indent=2))
    for row in load("review/evaluation_plan.json")["evaluations"]:
        if row["evaluation_id"] in ticket["evaluation_ids"]:
            print(json.dumps(row, ensure_ascii=False, indent=2))
    for row in load("review/issue_register.json")["issues"]:
        if row["issue_id"] in ticket["issue_ids"]:
            print(row["issue_id"], row["title"], row["status"], row["task_ids"])
