"""按章17创建单人配对试读安排并在解盲后计分。仅用 Python 3 标准库。"""
import csv, sys, random, json, statistics, pathlib
from datetime import date,timedelta

fields = "pair packet study_day due_day lag actual_day status transfer_0_4 explanation_0_4 confidence_pct help pre_familiarity_0_2 reread_outside voluntary_continue stopped_reason blind_answer_id".split()
def read(path):
    with path.open(encoding="utf-8-sig",newline="") as f: return list(csv.DictReader(f))
def write(path, headers, rows):
    with path.open("x",encoding="utf-8-sig",newline="") as f:
        w=csv.writer(f)
        w.writerow(headers)
        w.writerows(rows)
def design(dest,day,seed):
    dest.mkdir(parents=True,exist_ok=True)
    rng=random.Random(seed)
    order=["B","C"]*4
    rng.shuffle(order)
    key=[]
    test=[]
    for k,start in enumerate(order):
        items=["a","b"]
        rng.shuffle(items)
        for t,item in enumerate(items):
            packet=f"P{k+1:02d}{item}"
            variant=start if not t else ("B" if start=="C" else "C")
            key.append([packet,variant,t+1])
            study=day+timedelta(days=2*k+t)
            for lag in (0,1,7,30):
                test.append([k+1,packet,study,study+timedelta(days=lag),lag]+[""]*(len(fields)-5))
    write(dest/"key.csv",["packet","variant","order"],key)
    write(dest/"observations.csv",fields,sorted(test,key=lambda r:(r[3],-r[4])))
    (dest/"seed.txt").open("x").write(str(seed)+"\n")
def score(dest):
    krows=read(dest/"key.csv")
    key={r["packet"]:r["variant"] for r in krows}
    obs=read(dest/"observations.csv")
    def check(ok,problem):
        if not ok: raise ValueError(problem)
    check(len(krows)==len(key)==16 and len(obs)==64, "应有16份材料、64个预定观测")
    check(sum(r["order"]=="1" and r["variant"]=="B" for r in krows)==4,"顺序未配平")
    seconds={r["packet"]:int(r["order"]) for r in krows}
    expected={(f'P{k:02d}{v}',lag) for k in range(1,9) for v in 'ab' for lag in (0,1,7,30)}
    check(set(key)=={x for x,_ in expected},"分配表与材料不符")
    check({(r["packet"],int(r["lag"])) for r in obs}==expected,"观测重复或缺少预定行")
    starts=set()
    kept={}
    counts={}
    for r in obs:
        pkt,lag=r["packet"],int(r["lag"])
        k=int(pkt[1:3])
        check(str(k)==r["pair"],"配对编号改变")
        study=date.fromisoformat(r["study_day"])
        starts.add(study-timedelta(days=2*(k-1)+seconds[pkt]-1))
        due=date.fromisoformat(r["due_day"])
        check(due==study+timedelta(days=lag),"计划日期改变")
        status=r["status"] or 'pending'
        check(status in ('done','missed','pending','aborted'),"未知观测状态")
        if status=='done':
            check(r["help"] in ("0","1") and r["reread_outside"] in ("0","1"),"请标记帮助及额外阅读")
            check(bool(r['blind_answer_id']), "完成需匿名答卷编号")
            x=int(r['transfer_0_4'])
            y=int(r['explanation_0_4'])
            check(0<=x<=4 and 0<=y<=4,"分数范围是0–4整数")
            if r['confidence_pct']: check(0<=float(r['confidence_pct'])<=100,"信心越界")
            if abs((date.fromisoformat(r['actual_day'])-due).days) > {0:0,1:0,7:1,30:2}[lag]:
                status="late"
            elif r["help"]=="1": status="aided"
            elif r["reread_outside"]=="1": status="extra_reading"
            else: kept[(k,key[pkt],lag)]=(x,y)
        g=counts.setdefault((key[pkt],lag),{})
        g[status]=g.get(status,0)+1
    check(len(starts)==1, "学习日配对不完整")
    for k in range(1,9):
        check({key[f"P{k:02d}{v}"] for v in "ab"}=={"B","C"} and {seconds[f"P{k:02d}{v}"] for v in "ab"}=={1,2},"配对缺一臂或顺序异常")
    out={}
    for lag in (0,1,7,30):
        pairs=[k for k in range(1,9) if (k,'B',lag) in kept and (k,'C',lag) in kept]
        delta=[kept[(k,'C',lag)][0]-kept[(k,'B',lag)][0] for k in pairs]
        bound=[sum((kept.get((k,'C',lag),(x,))[0]-kept.get((k,'B',lag),(4-x,))[0]) for k in range(1,9))/8 for x in (0,4)]
        out[lag]={"scheduled_per_arm":8,"statuses":{v:counts[(v,lag)] for v in "BC"},
            "complete_pairs":pairs, "transfer_C_minus_B":delta,
            "mean_delta":statistics.mean(delta) if pairs else None,
            "mean_explanation_delta":statistics.mean([kept[k,'C',lag][1]-kept[k,'B',lag][1] for k in pairs]) if pairs else None,
            "wins_ties_losses":[sum(d>0 for d in delta),delta.count(0),sum(d<0 for d in delta)],
            "all8_missing_bounds":bound}
    return out

if __name__=="__main__":
    if len(sys.argv)==5 and sys.argv[1]=="init": design(pathlib.Path(sys.argv[2]),date.fromisoformat(sys.argv[3]),int(sys.argv[4]))
    elif len(sys.argv)==3 and sys.argv[1]=="score": print(json.dumps(score(pathlib.Path(sys.argv[2])),indent=2))
    else: raise SystemExit("init <新目录> YYYY-MM-DD <整数种子> 或 score <目录>")
