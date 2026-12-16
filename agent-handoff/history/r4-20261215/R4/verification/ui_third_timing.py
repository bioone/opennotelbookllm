"""From project root using a disposable source replica. No source edits.
A wait at three failed observations, in a temporary companion test.
Diagnostic, not the original suite. No timeout or assertion inside the original test changes."""
import subprocess,concurrent.futures,tempfile
from pathlib import Path
def run(case):
 name,ln=case
 t=Path('tests')/('ui-'+name+'.mjs')
 src=t.read_text(encoding='utf8').splitlines(True)
 for pos in ([287,236,206] if name=='learning-journal' else [194,178,160]):src.insert(pos-1,"  await new Promise(r => setTimeout(r, 2200)); console.log('OBS delayed before "+str(pos)+"')\n")
 with tempfile.NamedTemporaryFile(suffix='.mjs',dir=t.parent,delete=False,mode='w',encoding='utf8') as f:
  f.writelines(src)
 try:
  res=subprocess.run(['node',f.name],capture_output=True,encoding='utf8',timeout=180)
  print(name,ln,res.returncode, [line[:160] for line in res.stdout.splitlines() if line.startswith('OBS')], [z[:180] for z in res.stderr.splitlines() if 'Error' in z or 'at file:' in z][-4:],flush=True)
 except subprocess.TimeoutExpired:print(name,'timeout',flush=True)
 finally:Path(f.name).unlink()
with concurrent.futures.ThreadPoolExecutor(3) as e:
 list(e.map(run,[('learning-journal',236),('wrong-answers',194)]))
