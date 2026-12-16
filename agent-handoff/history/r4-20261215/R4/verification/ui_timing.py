"""From project root using a disposable source replica. No source edits.
A wait ONLY BEFORE the original failing observation, in a temporary companion test.
Diagnostic, not the original suite. No timeout or assertion inside the original test changes."""
import subprocess,concurrent.futures,tempfile
from pathlib import Path
def run(case):
 name,ln=case
 t=Path('tests')/('ui-'+name+'.mjs')
 src=t.read_text(encoding='utf8').splitlines(True)
 src.insert(ln-1,"  await new Promise(r => setTimeout(r, 2200)); console.log('OBS delayed before "+str(ln)+"')\n")
 with tempfile.NamedTemporaryFile(suffix='.mjs',dir=t.parent,delete=False,mode='w',encoding='utf8') as f:
  f.writelines(src)
 try:
  res=subprocess.run(['node',f.name],capture_output=True,encoding='utf8',timeout=180)
  print(name,ln,res.returncode, [line[:160] for line in res.stdout.splitlines() if line.startswith('OBS')], [z[:180] for z in res.stderr.splitlines() if 'Error' in z or 'at file:' in z][-4:],flush=True)
 except subprocess.TimeoutExpired:print(name,'timeout',flush=True)
 finally:Path(f.name).unlink()
with concurrent.futures.ThreadPoolExecutor(3) as e:
 list(e.map(run,[('outbound-tools',88),('reading-selection',194),('learning-memory',111),('learning-journal',206),('wrong-answers',160)]))
