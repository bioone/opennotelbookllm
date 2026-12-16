"""Verify the review package. Does not touch a real workspace. Python 3.10+, jsonschema 4."""
import json,re,csv,hashlib,graphlib,subprocess,sys,copy
from pathlib import Path
from jsonschema import Draft202012Validator as V
root=Path(__file__).resolve().parents[1]
def read(s):return json.loads((root/s).read_text(encoding='utf8'))
def csv_read(s):
 with (root/s).open(encoding='utf-8-sig',newline='') as f:return list(csv.DictReader(f))
def check(ok,why):
 if not ok:raise ValueError(why)
for j in root.rglob('*.json'):json.loads(j.read_text(encoding='utf8'))
for i in range(23):check(len(list(root.glob(f'{i:02d}_*.md')))==1,'chapter '+str(i))
for doc in root.rglob('*.md'):
 for href in re.findall(r'\[[^\]]*\]\(([^)]+)\)',doc.read_text(encoding='utf8')):
  if href.startswith(('http://','https://','#','mailto:')):continue
  dest=(doc.parent/href.split('#')[0]).resolve()
  check(dest.is_relative_to(root) and dest.exists(),(doc,href))
print('JSON, chapter set, relative links OK')
tasks=read('development_backlog.json')['tasks']
nodes={t['task_id'] for t in tasks}
g=read('task_dependency_graph.json')
check(len(tasks)==len(nodes)==22 and nodes==set(g['nodes']),'tasks')
deps={t['task_id']:set(t['depends_on']) for t in tasks}
check({(i,t) for t,ls in deps.items() for i in ls}=={(x['from_task'],x['to_task']) for x in g['edges']},'edges')
check(set(graphlib.TopologicalSorter(deps).static_order())==nodes,'DAG')
checks={q['id'] for q in read('evaluation_plan.json')['checks']}
check(len(checks)==26 and checks==set(i for t in tasks for i in t['evaluation_ids']),'unassigned metrics')
issues=read('issue_register.json')['issues']
check({x['task_id'] for x in issues}==nodes and {x['issue_id'] for x in issues}=={i for t in tasks for i in t['issue_ids']},'issues')
ac=read('acceptance_criteria.json')['items']
check({x['task_id'] for x in ac}==nodes,'acceptance')
z=read('r3_crosswalk.json')
check([len(z[k]) for k in ('tasks','issues','evaluations')]==[35,20,35] and sum(len(t['acceptance_criteria']) for t in z['tasks'])==187,'R3')
check({t['task_id'] for t in z['tasks'] if t['disposition']=='excluded'}=={'R3-T27','R3-T28','R3-T32'},'scope')
orig={t['task_id'] for t in z['tasks'] if t['disposition'] in ('continue_or_gate','regression')}
check({k for c in tasks for k in c['related_r3']}==orig,'orphan R3')
for t in z['tasks']:check(set(t['related_r4'])=={c['task_id'] for c in tasks if t['task_id'] in c['related_r3']},'crosswalk')
inventory={x['path']for x in csv_read('evidence/archive_inventory.csv')}
check(len(inventory)==2505,'inventory')
for t in tasks:
 check(all(t[s] for s in t if s!='depends_on'),t['task_id'])
 check(len(t)>=29 and set(t['existing_files'])<=inventory and (root/t['local_evidence']).exists(),t['task_id'])
 check(next(x for x in ac if x['task_id']==t['task_id'])['criteria']==t['acceptance_criteria'],'acceptance content')
print('R3 35 cards 20 issues 35 evaluations 187 criteria, R4 22 cards',len(g['edges']),'edges 26 metrics OK')
rows=read('feature_matrix.json')['rows'];data=csv_read('feature_matrix.csv')
check(len(rows)==len(data)==len({r['feature_id'] for r in rows})==81,'matrix')
for row,item in zip(rows,data):
 for k,v in row.items():check(item[k]==(' | '.join(v) if isinstance(v,list) else v),(row['feature_id'],k))
print('81 matrix records agree with CSV')
for sc,file in [('memory_schema.json','examples/memory.json'),('user_profile_schema.json','examples/profile.json')]:
 schema=read(sc);V.check_schema(schema);model=V(schema);o=read(file);model.validate(o)
 bad=copy.deepcopy(o);bad['unexpected']=1
 check(not model.is_valid(bad),file)
 bad=copy.deepcopy(o);m=bad['memory'][0] if 'memory' in bad else bad;m['approved_ms']=None
 check(not model.is_valid(bad),'unapproved active')
print('Memory and profile examples plus invalid mutations OK')
for sub in ['test_ddl.py','scenario_contract.py','check_article.py']:subprocess.run([sys.executable,str(root/'verification'/sub)],check=True)
for record in (root/'SHA256SUMS').read_text().splitlines() if (root/'SHA256SUMS').exists() else []:
 h,f=record.split('  ',1);path=(root/f).resolve()
 check(path.is_relative_to(root) and hashlib.sha256(path.read_bytes()).hexdigest()==h,'checksum '+f)
print('Review package checks passed. Product release and human outcomes are separate.')
