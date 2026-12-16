"""固定提交的三个独立探针。仅使用 Python 标准库，禁止访问正在使用的用户数据库。"""
from pathlib import Path
import hashlib, json, math, platform, re, sys
from collections import Counter


def checked(root, name, digest):
    data = (root / name).read_bytes().replace(b'\r\n', b'\n')
    actual = hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest()
    if actual != digest:
        raise ValueError(f"{name} 与评审时的 Git blob 不同，请检查所用提交")
    return data.decode().splitlines(keepends=True)


def run(root):
    mastery = checked(root, "deeptutor/learning/mastery.py", "95d1e87b549a78138af735b21f66c74e455711a6")
    practice = checked(root, "deeptutor/services/practice/scheduler.py", "97b4c6701ab12bfa940294e9d2413f7ebf66a154")
    evaluation = checked(root, "deeptutor/services/memory/evaluation.py", "b90d13824a55943419d4a367db6253a739c7982b")
    a, b, c = {}, {}, {"Counter": Counter, "re": re}
    exec("".join(mastery), a)
    exec("".join(practice), b)
    # 只装载纯函数，跳过模块级依赖。这里没有运行完整的记忆评测工具。
    exec("".join(evaluation[176:180] + evaluation[226:243]), c)
    result = {"commit":"1961fbe95a16f03c9e0b79834c4b9344454e42a0", "python":platform.python_version(),
              "scope":"two isolated modules and two extracted functions; synthetic inputs; no application or provider"}
    histories = [[1],[1,1],[1,1,1],[1,1,1,0],[0,1,1,1,1,1]]
    result["compute_mastery"] = [{"history":h, "score":a["compute_mastery"](h)} for h in histories]
    assert [r["score"] for r in result["compute_mastery"][:3]] == [.5,.8,1]
    assert result["compute_mastery"][-1]["score"] == 1
    result["delay_seconds"] = {r: b["schedule"]({}, r, 0)["due_at"] for r in ["again","hard","good","easy"]}
    assert math.isclose(result["delay_seconds"]["again"],604.8)
    assert result["delay_seconds"]["good"] == 3*86400
    result["score_answer"] = []
    for answer, gold in [("the effect is not significant","the effect is significant"),("−2","2"),("算法的成本降低","算法成本降低")]:
        exact, f1 = c["score_answer"](answer,(gold,))
        result["score_answer"].append(dict(answer=answer,gold=gold,exact=exact,token_f1=f1))
    assert not any(r["exact"] for r in result["score_answer"])
    assert result["score_answer"][0]["token_f1"] > .88
    assert result["score_answer"][-1]["token_f1"] == 0
    return result


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("需要一个参数，指向固定提交的 DeepTutor 源码根目录")
    print(json.dumps(run(Path(sys.argv[1])),ensure_ascii=False,indent=2))
