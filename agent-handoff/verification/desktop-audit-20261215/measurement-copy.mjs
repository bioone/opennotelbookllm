// Current desktop release profile. No real providers. Use two independent temporary cores.
import { startCore } from '../../../tests/fixtures.mjs'
import assert from 'node:assert/strict'
if (process.env.ON_CORE_BIN) throw Error('Use the default, freshness-checked core')
const app=await startCore()
let target
try {
  const req=app.core.request.bind(app.core)
  const book=await req('POST','/api/notebooks',{name:'边界样本'})
  const base='/api/notebooks/'+book.id
  async function reading(title,content,value=42,locator) {
    const src=await req('POST','/api/sources',{notebook_id:book.id,title,kind:'text',content})
    const {source}=await req('GET','/api/sources/'+src.id)
    assert.ok(source.version_id)
    return {metric:'延时',condition:'常温',unit:'ms',value,locator,
      source_id:src.id,source_version_id:source.version_id}
  }
  const ref=await reading('基准','常温延时 42 ms')
  const signed=await reading('负值','-42 ms',-42)
  async function compare(first) {
    try {
      const {comparisons:[row]}=await req('POST',base+'/comparisons',{items:[first,ref]})
      const {value,unit,locator}=row.items[0]
      return {verdict:row.verdict,value,unit,locator}
    } catch(e) {
      if(!e.status) throw e
      return {status:e.status,code:e.code}
    }
  }
  const readings={
    negative_complete:await compare(signed),
    positive:await compare(await reading('合法换算','常温延时 0.042 s')),
    unicode_le:await compare(await reading('小于等于','常温延时 ≤42 ms')),
    ascii_le:await compare(await reading('等价写法','常温延时 <=42 ms')),
    sign_omitted:await compare({...signed,value:42,locator:{start:1,end:6}}),
    rate:await compare(await reading('变化率','变化速率 42 ms/s')),
    second_measurement:await compare(await reading('两项指标','常温延时 96 ms，冷却时间 42 ms。')),
  }
  const safe=x=>[400,409,422].includes(x.status)||['unknown','not_comparable'].includes(x.verdict)
  const checks={
    point_control: readings.positive.verdict==='comparable' && readings.negative_complete.verdict==='conflict',
    inequality_control:safe(readings.unicode_le),
    inequality_forms_agree:safe(readings.ascii_le),
    no_lost_sign:safe(readings.sign_omitted),
    no_truncated_unit:safe(readings.rate),
  }

  const cards=['读数一','读数二','读数三'].map(prompt=>({
    prompt,answer:'42 ms',citation:'常温延时 42 ms',source_id:ref.source_id,
  }))
  const deck=await req('POST',base+'/learning-decks',{title:'自测卡',cards})
  await req('PATCH','/api/learning-decks/'+deck.id,{position:3})
  await req('POST','/api/learning-cards/'+deck.cards[0].id+'/review-events',{
    grade:'known',request_id:'audit-review-01',card_revision:1,
  })
  target=await startCore()
  const restore=target.core.request.bind(target.core)
  const copies={}
  for(const mode of ['share','migration']) {
    const copy=await req('POST',base+'/portable-copy',{mode})
    const {notebook}=await restore('POST','/api/portable-copy/import',copy)
    const {decks}=await restore('GET','/api/notebooks/'+notebook.id+'/workspace')
    assert.equal(decks.length,1)
    const restored=await restore('GET','/api/learning-decks/'+decks[0].id)
    copies[mode]={personal_included:copy.manifest.personal.included,
      position_in_bundle:copy.bundle.learning_decks[0].position,
      position_restored:restored.position,first_rating:restored.cards[0].mastery,
      visible_card_count:restored.cards.length}
  }
  checks.migration_control=copies.migration.position_restored===3 && copies.migration.first_rating==='known'
  checks.share_rating_control=copies.share.first_rating==='new' && !copies.share.personal_included
  checks.share_resets_study_cursor=copies.share.position_restored===1 && copies.share.position_in_bundle===1
  console.log(JSON.stringify({readings,copies,checks},null,2))
  if(process.argv.includes('--check')&&!Object.values(checks).every(Boolean)) process.exitCode=1
} finally {
  try { await target?.cleanup() } finally { await app.cleanup() }
}
