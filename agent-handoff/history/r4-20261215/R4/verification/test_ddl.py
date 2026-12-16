"""Disposable table-only reconstruction. No user workspace or product code is touched."""
import sqlite3,json
from pathlib import Path
p=Path(__file__).resolve().parents[1]
db=sqlite3.connect(':memory:')
tables=json.loads((p/'evidence/schema_v53.json').read_text(encoding='utf-8'))['tables']
for t in tables:db.execute(t['sql'])
db.executescript((p/'contracts/pla_proposal.sql').read_text(encoding='utf-8'))
def neg(sql):
 try:db.execute(sql)
 except sqlite3.IntegrityError:return
 raise AssertionError('expected rejection: '+sql)
for b in ['a','b']:
 db.execute("INSERT INTO notebooks(id,name,description,created_at,updated_at) VALUES(?,?,'','0','0')",(b,b))
 db.execute("INSERT INTO pla_scope(scope_id,notebook_id) VALUES('book:'||?,?)",(b,b))
 db.execute("INSERT INTO pla_signal(id,scope_id,event_key,kind,actor,purpose,features,occurred_ms) VALUES(?,'book:'||?,'evt','declare','self','review','{}',0)",(b,b))
def ins(k,approval='0'):
 return f"""INSERT INTO pla_memory VALUES('{k}','book:a','reading','first','self','review','zh','"why"','declared','active',1,{approval},0,NULL,NULL)"""
neg(ins('no','NULL'))
db.execute(ins('m1'));neg(ins('m2'))
neg("INSERT INTO pla_basis VALUES('book:a','m1','b')")
db.execute("INSERT INTO pla_basis VALUES('book:a','m1','a')")
db.execute("INSERT INTO learning_objectives VALUES('o','a','t','',1,'active','1','1')")
neg("INSERT INTO pla_attempt_observation VALUES('x','a','o',1,'attempt','q',NULL,NULL,'omitted','none','incorrect','v2',0,0)")
db.execute("INSERT INTO pla_revoked VALUES('m1',100,7,'deleted')")
db.execute("DELETE FROM notebooks WHERE id='a'")
assert not db.execute('SELECT 1 FROM pla_basis').fetchall() and not db.execute('SELECT 1 FROM pla_memory').fetchall()
assert db.execute('SELECT id FROM pla_signal').fetchall()==[('b',)]
assert db.execute('SELECT object_uuid FROM pla_revoked').fetchall()==[('m1',)]
assert not db.execute('PRAGMA foreign_key_check').fetchall()
print(sqlite3.sqlite_version,'tables_recreated',len(tables),'proposals',db.execute("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name LIKE 'pla_%'").fetchone()[0],'4 negative checks + delete isolation + tombstone + foreign_key_check OK')
