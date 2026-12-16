"""From source root run python /path/to/replay_lexical.py > replay_lexical.json. No Rust binary needed."""
import tempfile,hashlib,sys,json,subprocess,pathlib
base=pathlib.Path('agent-handoff/verification/gates-20261215/perf-candidate-r3/receipts')
guard=pathlib.Path('tests/eval/perf-guard.mjs')
def sh(p): return hashlib.sha256(p.read_bytes()).hexdigest()
res=[]
with tempfile.TemporaryDirectory() as d:
    for size in (10000,50000,100000):
        for rd in (('1','2','3') if size==100000 else ('final',)):
            for variant in ('original','candidate'):
                p=base/f'{size}-{variant}-{rd}.json'
                data=json.loads(p.read_bytes())
                o=pathlib.Path(d)/(p.stem+'.out.json')
                r=subprocess.run(['node',str(guard),'--replay',str(p),'--out',str(o)],capture_output=True)
                if not o.exists(): raise ValueError(r.stderr.decode('utf8','replace'))
                rep=json.loads(o.read_bytes())
                assert rep['summary']['exit_code']==r.returncode
                trial=data['runs'][0]
                freq=trial['frequent']['global']
                w=trial['warm']['global']
                res.append(dict(receipt=p.name,sha256=sh(p),binary_sha256=data['core_sha256'],summary=rep['summary'],
                   fail=[c['id'] for c in rep['checks'] if c['level']=='FAIL'],input=trial['input_sha256'],
                   import_ms=trial['import_ms'],first_ms=trial['readiness']['first_usable_ms'],ready_ms=trial['readiness']['first_empty_ms'],
                   sqlite_bytes=trial['counts']['sqlite_logical_bytes'],warm_ms=w['p50_ms'],warm_first_sql=w['samples'][0]['sql'],
                   global_freq_ms=freq['p50_ms'],selected_freq_ms=trial['frequent']['selected']['p50_ms'],
                   global_samples=[dict(q=s['query'],t=s['http_ms'],read=s['elapsed_us']['read'],sparse=s['elapsed_us']['sparse'],
                      page=s['elapsed_us']['page'],from_index=s['lexical'].get('scored_from_index'),chunks=s['rows_read']['chunks']) for s in freq['samples']]))
print(json.dumps(dict(node=subprocess.check_output(['node','-v']).decode().strip(),guard=sh(guard),
        note="Existing Windows JSON receipts replayed, not new Rust timings. read/sparse/page in microseconds. Exit 1 is a failed historical receipt. Other clocks in ms.",results=res),indent=2,ensure_ascii=False))
