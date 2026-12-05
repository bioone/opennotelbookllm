import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { mockProvider, startCore } from './fixtures.mjs'

async function connect(request, provider, model = 'default-transform-model', isDefault = true) {
  return request('POST', '/api/providers', { name: model, kind: 'openai', base_url: provider.base_url, chat_model: model, is_default: isDefault })
}

const templates = '/api/transformations'

test('studio notes also use the template model unless the caller overrides it', { timeout: 15_000 }, async () => {
  const provider = await mockProvider({ reply: () => 'Studio analysis [1]' })
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const standard = await connect(request, provider)
    const override = await connect(request, provider, 'studio-model', false)
    const book = await request('POST', '/api/notebooks', { name: 'Studio fixture' })
    const source = await request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: 'Studio evidence', content: 'STUDIO_ONLY_EVIDENCE' })
    const template = await request('POST', templates, { name: 'fixture-studio', title: 'Studio display title', prompt: 'Review.', provider_id: override.id })
    const url = `${templates}/${template.id}/run`
    for (const [options, model] of [[{}, override], [{ provider_id: standard.id }, standard]]) {
      const note = await request('POST', url, { notebook_id: book.id, source_ids: [source.id], ...options })
      assert.equal(note.title, template.title)
      assert.equal(note.kind, 'transformation')
      assert.equal(provider.calls.at(-1).body.model, model.chat_model)
      assert.match(provider.calls.at(-1).body.messages.at(-1).content, /STUDIO_ONLY_EVIDENCE/)
    }
  } finally {
    await app.cleanup()
    await provider.close()
  }
})

async function waitForJob(request, initial) {
  let job = initial
  for (let attempt = 0; attempt < 100 && ['queued', 'running'].includes(job.status); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 30))
    job = await request('GET', `/api/jobs/${job.id}`)
  }
  return job
}

test('playground sends only pasted text and literal template instructions, without writing workspace state', { timeout: 15_000 }, async () => {
  const provider = await mockProvider({ reply: () => '## Preview only\nThe result is transient.' })
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const model = await connect(request, provider)
    const book = await request('POST', '/api/notebooks', { name: 'Playground isolation' })
    await request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: 'Private source', content: 'PRIVATE_NOT_IN_PLAYGROUND' })
    await request('POST', '/api/notes', { notebook_id: book.id, title: 'Private note', content: 'PRIVATE_NOTE_NOT_IN_PLAYGROUND' })
    const template = await request('POST', templates, { name: 'Trial', prompt: 'Keep {{ words }} literal.' })
    const workspace = `/api/notebooks/${book.id}/workspace`
    const before = await request('GET', workspace)
    const pasted = '  Pasted analysis text.\n第二行。  '
    const result = await request('POST', `${templates}/${template.id}/preview`, { input_text: pasted })
    assert.deepEqual(result, { output: '## Preview only\nThe result is transient.', transformation_id: template.id, provider_id: model.id })
    assert.equal(provider.calls.length, 1)
    const body = provider.calls[0].body
    assert.equal(body.model, model.chat_model)
    assert.deepEqual(body.messages.map(message => message.role), ['system', 'user'])
    assert(body.messages[0].content.includes('Keep {{ words }} literal.'))
    assert.equal(body.messages[1].content, pasted)
    assert(!JSON.stringify(body).includes('PRIVATE_'))
    assert.deepEqual(await request('GET', workspace), before)
    assert.deepEqual(await request('GET', `/api/notebooks/${book.id}/sources/${before.sources[0].id}/insights`), [])
  } finally {
    await app.cleanup()
    await provider.close()
  }
})

test('template changes persist and deleted templates cannot run', { timeout: 15_000 }, async () => {
  const provider = await mockProvider({ reply: () => 'Selected model output' })
  const app = await startCore()
  let reopened
  try {
    const request = app.core.request.bind(app.core)
    const def = await connect(request, provider)
    const override = await connect(request, provider, 'stored-model', false)
    const temp = await request('POST', '/api/providers', { name: 'Preview override', kind: 'openai', base_url: provider.base_url, chat_model: 'one-shot-model', api_key: 'fixture-template-key-never-persist' })
    const template = await request('POST', templates, { name: 'analysis-key', prompt: 'Original prompt' })
    assert.deepEqual([template.title, template.description, template.provider_id, template.apply_default], ['analysis-key', '', null, false])
    const url = `${templates}/${template.id}`
    const update = { name: 'new-key', title: 'Display title', description: 'Helpful description', prompt: 'Updated instructions', apply_default: true, provider_id: override.id }
    const updated = await request('PATCH', url, update)
    assert.deepEqual(updated, { ...template, ...update })
    assert.deepEqual(await request('GET', url), updated)
    await assert.rejects(request('PATCH', url, { name: '摘要' }), /同名/)
    await assert.rejects(request('PATCH', url, { description: 'Do not save', provider_id: 'missing-model' }), /不存在/)
    await assert.rejects(request('PATCH', url, { apply_default: 'true' }), /布尔值/)
    assert.deepEqual(await request('GET', url), updated)
    for (const [options, model] of [[{}, override], [{ provider_id: temp.id }, temp]]) {
      const preview = await request('POST', `${url}/preview`, { input_text: 'Test input', ...options })
      assert.equal(preview.provider_id, model.id)
      assert.equal(provider.calls.at(-1).body.model, model.chat_model)
      assert(provider.calls.at(-1).body.messages[0].content.includes(update.prompt))
    }
    assert.deepEqual(await request('GET', url), updated, 'one-shot model does not change the template')
    await request('DELETE', `/api/providers/${override.id}`)
    await assert.rejects(request('POST', `${url}/preview`, { input_text: 'Do not fall back silently' }), /不存在/)
    assert.equal(provider.calls.length, 2)
    await app.core.stop()
    reopened = await startCore(app.dataDir)
    const next = reopened.core.request.bind(reopened.core)
    assert.deepEqual(await next('GET', url), updated)
    const cleared = await next('PATCH', url, { description: null, provider_id: null, apply_default: false })
    assert.deepEqual(cleared, { ...updated, description: '', provider_id: null, apply_default: false })
    assert.equal((await next('POST', `${url}/preview`, { input_text: 'Fallback explicitly enabled' })).provider_id, def.id)
    assert.deepEqual(await next('DELETE', url), { ok: true })
    await assert.rejects(next('POST', `${url}/preview`, { input_text: 'Not sent' }), /不存在/)
    assert.equal(provider.calls.length, 3)
    for (const filename of (await readdir(app.dataDir)).filter(file => file.includes('sqlite'))) {
      assert(!(await readFile(path.join(app.dataDir, filename))).includes(Buffer.from('fixture-template-key-never-persist')))
    }
  } finally {
    await reopened?.cleanup()
    await app.cleanup()
    await provider.close()
  }
})

test('playground validates pasted input and rejects incomplete model output', { timeout: 15_000 }, async () => {
  const fixture = await mockProvider({ reply: () => 'Partial not usable', finishReason: 'length' })
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    await connect(request, fixture)
    const template = await request('POST', templates, { name: 'Limits', prompt: 'Review the input.' })
    const preview = `${templates}/${template.id}/preview`
    for (const input_text of ['  \n ', '汉'.repeat(50_001), 'Invalid\0text']) {
      await assert.rejects(request('POST', preview, { input_text }), /50000/)
    }
    assert.equal(fixture.calls.length, 0)
    const input_text = '汉'.repeat(50_000)
    await assert.rejects(request('POST', preview, { input_text }), /输出上限/)
    assert.equal(fixture.calls.length, 1)
    assert(fixture.calls[0].body.messages.at(-1).content === input_text, 'the full Unicode boundary reaches the provider unchanged')
    assert.deepEqual(await request('GET', `${templates}/${template.id}`), template)
    for (const filename of (await readdir(app.dataDir)).filter(file => file.includes('sqlite'))) {
      const file = await readFile(path.join(app.dataDir, filename))
      assert(!file.includes(Buffer.from('汉'.repeat(100))))
      assert(!file.includes(Buffer.from('Partial not usable')))
    }
  } finally {
    await app.cleanup()
    await fixture.close()
  }
})

test('six built-ins seed once, with only Dense Summary preselected', { timeout: 15_000 }, async () => {
  const app = await startCore()
  let reopened
  try {
    const request = app.core.request.bind(app.core)
    const list = await request('GET', templates)
    const builtIns = list.filter(item => item.id.startsWith('builtin-'))
    assert.deepEqual(builtIns.map(item => item.title), ['Paper Analysis', 'Key Insights', 'Dense Summary', 'Reflection Questions', 'Table of Contents', 'Simple Summary'])
    assert.deepEqual(list.filter(item => item.apply_default).map(item => item.title), ['Dense Summary'])
    assert(builtIns.every(item => item.description && item.prompt && item.provider_id === null))
    const renamed = await request('PATCH', `${templates}/${builtIns[0].id}`, { name: 'my-edited-paper', title: 'My paper template' })
    await request('DELETE', `${templates}/${builtIns[2].id}`)
    await app.core.stop()
    reopened = await startCore(app.dataDir)
    assert.deepEqual(await reopened.core.request('GET', templates), list.filter(item => item.id !== builtIns[2].id).map(item => item.id === renamed.id ? renamed : item))
  } finally {
    await reopened?.cleanup()
    await app.cleanup()
  }
})

test('selected templates run as one source job with their own models and display titles', { timeout: 15_000 }, async () => {
  const provider = await mockProvider({ reply: body => body.messages[0].content.includes('Forced failure') ? ' ' : `Output from ${body.model}` })
  const app = await startCore()
  try {
    const request = app.core.request.bind(app.core)
    const standard = await connect(request, provider)
    const override = await connect(request, provider, 'insight-model', false)
    const book = await request('POST', '/api/notebooks', { name: 'Selected templates' })
    const other = await request('POST', '/api/notebooks', { name: 'Unrelated' })
    const source = await request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: 'Single source', content: 'ONLY_THIS_SOURCE' })
    await request('POST', '/api/sources', { notebook_id: book.id, kind: 'text', title: 'Sibling', content: 'NEVER_SEND_THIS_SIBLING' })
    const a = await request('POST', templates, { name: 'alpha', title: 'Alpha title', prompt: 'Alpha prompt', provider_id: override.id })
    const b = await request('POST', templates, { name: 'beta', title: 'Beta title', prompt: 'Beta prompt' })
    const bad = await request('POST', templates, { name: 'bad', prompt: 'Forced failure' })
    const url = `/api/notebooks/${book.id}/sources/${source.id}/insights`
    await assert.rejects(request('POST', `/api/notebooks/${other.id}/sources/${source.id}/insights`, { transformation_ids: [a.id, b.id] }), /资料不存在/)
    await assert.rejects(request('POST', url, { transformation_ids: [a.id, 'missing-template'] }), /模板不存在/)
    await assert.rejects(request('POST', url, { transformation_ids: [a.id, a.id] }), /重复/)
    assert.equal(provider.calls.length, 0)
    const first = await waitForJob(request, await request('POST', url, { transformation_ids: [a.id, b.id] }))
    assert.equal(first.status, 'completed', JSON.stringify(first))
    assert.deepEqual(provider.calls.map(call => call.body.model), [override.chat_model, standard.chat_model])
    for (const { body } of provider.calls) {
      assert(body.messages.at(-1).content.includes('ONLY_THIS_SOURCE'))
      assert(!JSON.stringify(body).includes('NEVER_SEND_THIS_SIBLING'))
    }
    const generated = await request('GET', url)
    assert.deepEqual(generated.map(item => item.title).sort(), ['Alpha title', 'Beta title'])
    const failed = await waitForJob(request, await request('POST', url, { transformation_ids: [a.id, bad.id] }))
    assert.equal(failed.status, 'failed')
    assert.deepEqual(await request('GET', url), generated, 'a failed selection does not leave partial insights')
    await request('DELETE', `${templates}/${a.id}`)
    assert.deepEqual(await request('GET', url), generated, 'deleting a template is not cascading')
    assert.deepEqual((await request('GET', `/api/notebooks/${book.id}/workspace`)).notes, [])
  } finally {
    await app.cleanup()
    await provider.close()
  }
})
