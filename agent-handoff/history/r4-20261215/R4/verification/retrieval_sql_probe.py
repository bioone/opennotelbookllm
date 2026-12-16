"""Stdlib-only SQLite microbench. Temporary synthetic tables, NOT the Rust application.
python retrieval_sql_probe.py > retrieval_sql_probe.json
"""
import os,sys,tempfile,platform,sqlite3,time,json,pathlib,statistics,math
def machine():
    cpu=platform.processor()
    if os.path.isfile('/proc/cpuinfo'):
        cpu=next((x.split(':',1)[1].strip() for x in open('/proc/cpuinfo') if x.startswith('model name')),cpu)
    return dict(sql=sqlite3.sqlite_version,cpu=cpu,cpus=os.cpu_count(),os=platform.platform(),python=sys.version.split()[0])
query0="SELECT count(*),coalesce(sum(passages),0),coalesce(sum(tokens),0) FROM lexical_documents WHERE kind=?2 AND "
query1="SELECT coalesce(sum(n),0),coalesce(sum(passages),0),coalesce(sum(tokens),0) FROM r4_owner WHERE kind=?2 AND "
scopes={
  "global":("owner_id IN (SELECT id FROM sources WHERE status='ready')",None),
  "selected":("owner_id IN (SELECT ns.source_id FROM notebook_sources ns JOIN sources s ON s.id=ns.source_id WHERE s.status='ready' AND ns.notebook_id IN (SELECT value FROM json_each(?1)))",'["A","B"]')}
def run(n):
    with tempfile.TemporaryDirectory() as d:
        conn=sqlite3.connect(str(pathlib.Path(d)/'tmp.db'))
        try:
            conn.executescript("""
            PRAGMA journal_mode=WAL;
            PRAGMA synchronous=NORMAL;
            PRAGMA cache_size=-65536;
            CREATE TABLE sources(id TEXT PRIMARY KEY, status TEXT);
            CREATE TABLE notebook_sources(notebook_id TEXT, source_id TEXT, PRIMARY KEY(notebook_id,source_id));
            CREATE TABLE lexical_documents(doc INTEGER PRIMARY KEY AUTOINCREMENT, batch INTEGER NOT NULL,
                  kind TEXT NOT NULL, record_id TEXT NOT NULL, owner_id TEXT NOT NULL, passages INTEGER NOT NULL, tokens INTEGER NOT NULL,
                  UNIQUE(kind,record_id));
            CREATE INDEX lexical_owner ON lexical_documents(kind,owner_id,passages,tokens);
            CREATE INDEX lexical_batch ON lexical_documents(batch);
            CREATE TABLE r4_owner(kind TEXT,owner_id TEXT,n INTEGER,passages INTEGER,tokens INTEGER, PRIMARY KEY(kind,owner_id)) WITHOUT ROWID;
            CREATE TRIGGER r4_inc AFTER INSERT ON lexical_documents BEGIN
              INSERT INTO r4_owner VALUES(NEW.kind,NEW.owner_id,1,NEW.passages,NEW.tokens)
              ON CONFLICT(kind,owner_id) DO UPDATE SET n=n+1,passages=passages+excluded.passages,tokens=tokens+excluded.tokens;
            END;
            CREATE TRIGGER r4_dec AFTER DELETE ON lexical_documents BEGIN
              UPDATE r4_owner SET n=n-1,passages=passages-OLD.passages,tokens=tokens-OLD.tokens
                WHERE kind=OLD.kind AND owner_id=OLD.owner_id;
              DELETE FROM r4_owner WHERE kind=OLD.kind AND owner_id=OLD.owner_id AND n=0;
            END;
            """)
            # Real cache installation would also require UPDATE handling. Seed data uses INSERT; replacement uses DELETE+INSERT.
            num=n//100
            conn.executemany("INSERT INTO sources VALUES(?,'ready')",((str(i),) for i in range(num)))
            conn.executemany("INSERT INTO notebook_sources VALUES(?,?)",((nb,str(i)) for nb in ('A','B') for i in range(num//20)))
            t=time.perf_counter()
            conn.execute("""WITH RECURSIVE ix(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM ix WHERE i+1<?)
              INSERT INTO lexical_documents(batch,kind,record_id,owner_id,passages,tokens)
              SELECT i/128,'source',printf('%032x',i),cast(i/100 as text),1,20+i%9 FROM ix""",(n,))
            conn.commit()
            setup=round(1000*(time.perf_counter()-t),3)
            def timings(q,args):
                return conn.execute(q,args).fetchone()
            data={}
            for name,(where,sel) in scopes.items():
                q=(query0+where,query1+where)
                args=(sel,"source")
                expected=timings(q[0],args)
                assert expected==timings(q[1],args) and expected[0]==(n if sel is None else n//20)
                buckets=[[],[]]
                for i in range(12):
                    for j in [i%2,1-i%2]:
                        start=time.perf_counter_ns()
                        v=timings(q[j],args)
                        buckets[j].append(round((time.perf_counter_ns()-start)/1e6,5))
                        assert expected==v
                data[name]={'value':expected}
                for j,key in enumerate(('per_document','per_owner')):
                    ticks=[0]
                    def tick():
                        ticks[0]+=1
                        return 0
                    conn.set_progress_handler(tick,100)
                    timings(q[j],args)
                    conn.set_progress_handler(None,0)
                    data[name][key]={'median_ms':round(statistics.median(buckets[j]),5),'max_ms':max(buckets[j]),
                       'times_ms':buckets[j],'vm_steps_approx':ticks[0]*100,'plan':[r[3] for r in conn.execute("EXPLAIN QUERY PLAN "+q[j],args)]}
            checks=[]
            def check(k):
                for where,sel in scopes.values():
                    args=(sel,"source")
                    assert timings(query0+where,args)==timings(query1+where,args)
                checks.append(k)
            for sql,k in [("UPDATE sources SET status='archived' WHERE id='0'",'hide'),
                          ("DELETE FROM notebook_sources WHERE source_id='1'",'unlink'),
                          ("DELETE FROM lexical_documents WHERE owner_id='2'",'remove_owner'),
                          ("INSERT INTO lexical_documents VALUES(NULL,1,'source','new','2',1,501)",'insert'),
                          ("UPDATE sources SET status='ready' WHERE id='0'",'restore')]:
                conn.execute(sql); check(k)
            conn.rollback()
            check('rollback')
            return dict(n=n,owners=num,setup_ms=setup,timing=data,parity=checks)
        finally:
            conn.close()
print(json.dumps(dict(machine=machine(),scope='SQLite scalar aggregation only, 100 rows per owner. No Rust, BM25, payloads, UI, cache eviction, or concurrent writers.',runs=[run(n) for n in (10000,100000,1000000)]),indent=2))
