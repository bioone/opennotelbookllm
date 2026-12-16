"""Proposed ArticleSpec tests, independent of the desktop app. Needs jsonschema."""
from pathlib import Path
import json,copy
from jsonschema import Draft202012Validator as V
root=Path(__file__).resolve().parents[1]
def read(s):return json.loads((root/s).read_text(encoding='utf-8'))
schema=read('contracts/article_schema.json')
V.check_schema(schema)
validator=V(schema)
def check(a):
    if not validator.is_valid(a):return False
    for kind in ('blocks','claims','evidence'):
        if len(a[kind])!=len(set(r['id'] for r in a[kind])):return False
    evs={e['id'] for e in a['evidence']}
    claims={c['id']:c for c in a['claims']}
    for c in claims.values():
        ids=c['evidenceIds']
        if not set(ids)<=evs:return False
        if c['type'] in ['reported','author'] and not ids:return False
        if c['type']=='demonstration' and ids:return False
    for b in a['blocks']:
        if not set(b['claimIds'])<=claims.keys():return False
        p=b['props']
        if b['kind']=='selfCheck' and p['correctIndex']>=len(p['options']):return False
        if b['kind']=='foldDemo':
            if p['devices']!=p['folds']*2 or p['folds']!=p['recordsPerDevice']:return False
            if any(claims[c]['type']!='demonstration' for c in b['claimIds']):return False
    return all(any(l in b['levels'] for b in a['blocks']) for l in ['brief','core','deep'])
good=read('examples/article.json')
assert check(good)
for name,path,value in [
 ('unknown component',['blocks',0,'kind'],'freeHtml'),
 ('unknown prop',['blocks',0,'props','url'],'external'),
 ('invalid groups',['blocks',0,'props','devices'],9),
 ('wrong data type',['blocks',0,'claimIds'],['c1']),
 ('missing claim',['blocks',0,'claimIds'],['notFound']),
 ('missing evidence',['claims',1,'evidenceIds'],['missing']),
 ('claim without evidence',['claims',1,'evidenceIds'],[]),
 ('duplicate id',['claims',2,'id'],'d1'),
 ('no fallback',['blocks',0,'fallback'],''),
 ('invalid answer',['blocks',2,'props','correctIndex'],4)]:
    test=copy.deepcopy(good)
    cur=test
    for key in path[:-1]:cur=cur[key]
    cur[path[-1]]=value
    assert not check(test),name
print('PASS 1 valid example and 10 negative cases')
