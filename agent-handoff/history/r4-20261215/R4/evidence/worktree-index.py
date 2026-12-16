"""运行 python /path/to/worktree-index.py /path/to/project > worktree-index.csv。
计数为快速导航线索，不能推出方法数、实际覆盖率或功能完备性。"""
from pathlib import Path
import csv,sys,hashlib,re
root=Path(sys.argv[1]).resolve()
out=csv.writer(sys.stdout,lineterminator='\n')
out.writerow(['path','sha256','lf_lines','bytes','fn_tokens','api_literal_tokens','db_write_tokens','tests_markers'])
for base in ['crates/notebook-core/src','apps/desktop/electron','apps/desktop/src','tests','docs','agent-handoff/contracts','agent-handoff/review']:
 for p in sorted((root/base).rglob('*')):
  if not p.is_file():continue
  b=p.read_bytes()
  try: s=b.decode('utf8')
  except UnicodeDecodeError: s=''
  out.writerow([p.relative_to(root).as_posix(),hashlib.sha256(b).hexdigest(),b.count(b'\n'),len(b),len(re.findall(r'\b(?:function|fn)\s+\w+',s)),s.count('/api/'),len(re.findall(r'\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b',s,re.I)),len(re.findall(r'#\[(?:tokio::)?test\]|\btest\s*\(',s))])
