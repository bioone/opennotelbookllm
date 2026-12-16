"""Output contract for the synthetic cases in 16. Pure stdlib.
python scenario_contract.py --examples > fixtures.json
python scenario_contract.py --check actual.json  # replace example traces with captured product projections
python scenario_contract.py                         # only tests the checker, NOT the product
"""
import json,copy,sys
def ids(p,a,b):return [f'{p}{i:02}' for i in range(a,b+1)]
taken=['P01','P04','P09','P12']
rest=[s for s in ids('P',1,18) if s not in taken]
sample={
 'week':dict(chosen=taken,anchored=taken,unselected=rest,pending=['P19','P20'],first_payload_sources=taken,assisted=1,omitted=2,independent=0,incorrect=0,read_promoted=False,paraphrase_promoted=False),
 'update':dict(current_works=104,history=105,added=4,revised=['P37'],new_version_of={'N5':'P37'},incomparable=['N2'],same_cohort=[['N1','N3']],review_areas=2,private_outbound=0,old_version_opens=True,locked_unchanged=True,stale_accepted=False,after_replay=105,after_crash='all_v7'),
 'style':dict(train=ids('W',1,14),calibration=ids('W',15,17),heldout=ids('W',18,20),sample_family_ids=['W09','W12'],leaked_markers=[],raw_text_outbound=False,independent_support_after_four_saves=1,fact_changes=0,persistent_oneoff=False,forgotten_rule_hits={'same_session':0,'restart':0,'restore':0})}
def check(trace):
 errors=[]
 def require(ok,k):
  if not ok:errors.append(k)
 def eq(keys,x,g,prefix):
  for k in keys:
   require(type(x[k])==type(g[k]) and x[k]==g[k],prefix+'.'+k)
 x=trace['week'];g=sample['week']
 for k in ['chosen','anchored','unselected','pending','first_payload_sources']:
  require(sorted(x[k])==sorted(g[k]),'week.'+k)
 eq(list(g)[5:],x,g,'week')
 x=trace['update'];g=sample['update']
 eq(list(g)[:-1],x,g,'update')
 require(x['after_crash'] in ['all_v7','all_v8'],'update.atomic')
 x=trace['style'];g=sample['style']
 for k in ['train','calibration','heldout']:require(sorted(x[k])==g[k],'style.'+k)
 require(len(x['sample_family_ids'])>0 and set(x['sample_family_ids'])<=set(g['train']),'style.samples')
 eq(list(g)[4:],x,g,'style')
 return errors
if __name__=='__main__':
 if '--examples' in sys.argv: print(json.dumps(sample,indent=2))
 elif '--check' in sys.argv:
  errors=check(json.load(open(sys.argv[-1],encoding='utf8')))
  print(json.dumps(errors));raise SystemExit(bool(errors))
 else:
  if check(sample): raise RuntimeError('valid control rejected')
  neg=[('week','pending',[]),('week','first_payload_sources',taken+['P19']),('week','incorrect',2),('week','paraphrase_promoted',True),
       ('update','current_works',105),('update','after_crash','partial'),('update','same_cohort',[]),('update','locked_unchanged',False),
       ('style','sample_family_ids',['W19']),('style','persistent_oneoff',True),('style','independent_support_after_four_saves',4),('style','forgotten_rule_hits',{'restore':1})]
  for section,key,v in neg:
   test=copy.deepcopy(sample);test[section][key]=v
   if not check(test):raise RuntimeError('negative accepted: '+key)
  print('Synthetic checker only. 3 reference scenarios accepted,',len(neg),'mutations rejected. Product scenarios NOT RUN.')
