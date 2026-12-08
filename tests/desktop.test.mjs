import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rename, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { extractFile } from '../apps/desktop/electron/extract.mjs'
import { pdfFixture } from './pdf-fixture.mjs'
const require = createRequire(import.meta.url)
const policy = require('../apps/desktop/electron/policy.cjs')
const { validateRequest, trustedRenderer } = policy
const { KeyVault } = require('../apps/desktop/electron/key-vault.cjs')
const { installWorkspace, recoverInterruptedRestore, assertBackupIdle } = require('../apps/desktop/electron/workspace-backup.cjs')

test('backup refuses active desktop or core work before pausing the workspace', async () => {
  let checked = 0
  const request = async (method, url) => {
    assert.equal(method, 'GET')
    assert.equal(url, '/api/jobs/activity')
    checked++
    return { active: true }
  }
  await assert.rejects(assertBackupIdle(request, () => true), /后台任务正在进行/)
  assert.equal(checked, 0)
  await assert.rejects(assertBackupIdle(request, () => false), /后台任务正在进行/)
  assert.equal(checked, 1)
  await assertBackupIdle(async () => ({ active: false }), () => false)
})

test('workspace restore rolls back failed activation and repairs an interrupted swap', async () => {
  const area = await mkdtemp(path.join(tmpdir(), 'on-restore-rollback-'))
  const current = path.join(area, 'current')
  const incoming = path.join(area, 'incoming')
  const events = []
  try {
    await Promise.all([mkdir(current), mkdir(incoming)])
    await writeFile(path.join(current, 'notebook.sqlite3'), 'original')
    await writeFile(path.join(incoming, 'notebook.sqlite3'), 'restored')
    await assert.rejects(installWorkspace(current, incoming, {
      reopenRestored: async () => { throw new Error('fixture activation failure') },
      stopRestored: async () => { events.push('stop restored') },
      reopenPrevious: async () => { events.push('reopen previous') },
    }), /fixture activation failure/)
    assert.deepEqual(events, ['stop restored', 'reopen previous'])
    assert.equal(await readFile(path.join(current, 'notebook.sqlite3'), 'utf8'), 'original')
    assert.equal(await readFile(path.join(incoming, 'notebook.sqlite3'), 'utf8'), 'restored')

    await rename(current, `${current}.restore-previous`)
    await recoverInterruptedRestore(current)
    assert.equal(await readFile(path.join(current, 'notebook.sqlite3'), 'utf8'), 'original')

    // The second rename made the new files visible, but activation did not finish.
    await rename(current, `${current}.restore-previous`)
    await rename(incoming, current)
    await writeFile(`${current}.restore-state`, 'pending')
    await recoverInterruptedRestore(current)
    assert.equal(await readFile(path.join(current, 'notebook.sqlite3'), 'utf8'), 'original')
    const interrupted = (await readdir(area)).find(name => name.startsWith('current.interrupted-restore-'))
    assert.equal(await readFile(path.join(area, interrupted, 'workspace', 'notebook.sqlite3'), 'utf8'), 'restored')

    await rename(current, `${current}.restore-previous`)
    await mkdir(current)
    await writeFile(path.join(current, 'notebook.sqlite3'), 'activated workspace')
    await writeFile(`${current}.restore-state`, 'activated')
    await recoverInterruptedRestore(current)
    assert.equal(await readFile(path.join(current, 'notebook.sqlite3'), 'utf8'), 'activated workspace')
    const previous = (await readdir(area)).find(name => name.startsWith('current.before-restore-'))
    assert.equal(await readFile(path.join(area, previous, 'workspace', 'notebook.sqlite3'), 'utf8'), 'original')
  } finally { await rm(area, { recursive: true, force: true }) }
})

test('renderer bridge accepts only scoped API methods and rejects arbitrary URLs / traversal / oversize', () => {
  assert.equal(validateRequest('GET', '/api/notebooks'), undefined)
  assert.equal(validateRequest('POST', '/api/chat', {message:'中文'}), '{"message":"中文"}')
  const insights = '/api/notebooks/notebook-1/sources/source-1/insights'
  assert.equal(validateRequest('GET', insights), undefined)
  assert.equal(validateRequest('POST', insights, { transformation_id: 'template-1' }), '{"transformation_id":"template-1"}')
  assert.equal(validateRequest('GET', `${insights}/insight-1`), undefined)
  assert.equal(validateRequest('DELETE', `${insights}/insight-1`), undefined)
  const libraryInsight = '/api/sources/258668e2-b46a-44e9-861f-eb64309fa964/insights/insight-1'
  assert.equal(validateRequest('GET', '/api/notes/note-1'), undefined)
  assert.equal(validateRequest('GET', libraryInsight), undefined)
  for (const method of ['POST', 'PATCH', 'DELETE']) assert.throws(() => validateRequest(method, libraryInsight))
  assert.throws(() => validateRequest('GET', `${libraryInsight}/../note-1`))
  assert.equal(validateRequest('POST', `${insights}/insight-1/save-as-note`, {}), '{}')
  // T08-A: exactly one route saves a committed answer as a note.
  const saveAnswer = '/api/notebooks/book-1/messages/message-1/save-as-note'
  assert.equal(validateRequest('POST', saveAnswer, { title: 't', request_id: 'r' }), '{"title":"t","request_id":"r"}')
  for (const method of ['GET', 'PATCH', 'DELETE']) assert.throws(() => validateRequest(method, saveAnswer))
  assert.throws(() => validateRequest('POST', '/api/notebooks/book-1/messages/message-1/save'))
  assert.throws(() => validateRequest('POST', '/api/messages/message-1/save-as-note'))
  // T04-A: the anchor lookup is the only other route that may carry a query, and
  // only these three keys.
  assert.equal(validateRequest('GET', '/api/sources/source-1/anchors?page=1&phrase=signal&occurrence=1'), undefined)
  assert.equal(validateRequest('GET', '/api/sources/source-1/cells'), undefined)
  assert.equal(validateRequest('GET', '/api/sources/source-1/anchors?phrase=%E4%B8%AD%E6%96%87'), undefined)
  for (const bad of [
    '/api/sources/source-1/anchors?page=1&evil=1',
    '/api/sources/source-1/anchors?page=1&page=2',
    '/api/sources/source-1/anchors?phrase=a%zz',
    '/api/sources/source-1/anchors?page=1&phrase=a b',
  ]) assert.throws(() => validateRequest('GET', bad), undefined, bad)
  for (const method of ['POST', 'PATCH', 'DELETE']) assert.throws(() => validateRequest(method, '/api/sources/source-1/anchors?page=1'))
  assert.throws(() => validateRequest('GET', '/api/sources/source-1/anchors/../x'))
  assert.throws(() => validateRequest('PATCH', `${insights}/insight-1`, {}))
  assert.throws(() => validateRequest('DELETE', `${insights}/../source-1`))
  for (const [method, target] of [['GET','http://localhost:8000/secrets'], ['GET','/api/notebooks/../providers'], ['GET','/api/sources/%2e%2e'], ['GET','/api/providers?token=x'], ['POST','/api/health'], ['DELETE','/api/sources/all']]) assert.throws(() => validateRequest(method, target))
  assert.throws(() => validateRequest('POST', '/api/chat', []))
  assert.throws(() => validateRequest('POST','/api/sources',{content:'x'.repeat(33 * 1024 * 1024)}))
})

test('IPC verifies both webContents identity and the trusted top-level frame', () => {
  const frame = {url:'notebook://app/index.html'}
  const contents = {mainFrame:frame}
  const window = {isDestroyed:()=>false,webContents:contents}
  assert.equal(trustedRenderer({sender:contents,senderFrame:frame},window),true)
  assert.equal(trustedRenderer({sender:{},senderFrame:frame},window),false)
  assert.equal(trustedRenderer({sender:contents,senderFrame:{url:frame.url}},window),false)
  frame.url='https://attacker.test'
  assert.equal(trustedRenderer({sender:contents,senderFrame:frame},window),false)
})

test('stream IPC uses a separate exact allowlist and does not expose ordinary RPC', () => {
  const chat = '/api/chat/stream'
  const source = '/api/notebooks/one/sources/two/chat/sessions/three/messages/stream'
  const ask = '/api/search/ask/49225a48-3540-4530-a49d-1fee926532f1/events'
  for (const route of [chat, source]) assert.equal(policy.validateStream('POST', route, { message: '中文' }), '{"message":"中文"}')
  assert.equal(policy.validateStream('GET', ask), undefined)
  for (const [method, path, body] of [
    ['GET', chat], ['POST', ask, {}], ['GET', ask, {}], ['POST', '/api/providers', {}], ['GET', '/api/health'],
    ['POST', `http://127.0.0.1${chat}`, {}], ['POST', `${source}?test=1`, {}], ['POST', chat, []],
    ['POST', chat, { message: 'x'.repeat(300 * 1024) }], ['GET', '/api/search/ask/unknown/events'],
  ]) assert.throws(() => policy.validateStream(method, path, body), Error)
  assert.throws(() => validateRequest('POST', chat, {}))
  assert.throws(() => validateRequest('GET', ask))
})

test('template IPC exposes only CRUD and explicit preview/run actions', () => {
  const item = '/api/transformations/builtin-dense-summary'
  assert.equal(validateRequest('GET', item), undefined)
  assert.equal(validateRequest('PATCH', item, { description: 'edited' }), '{"description":"edited"}')
  assert.equal(validateRequest('DELETE', item), undefined)
  assert.equal(validateRequest('POST', `${item}/preview`, { input_text: 'example' }), '{"input_text":"example"}')
  assert.equal(validateRequest('GET', '/api/jobs/center'), undefined)
  assert.equal(validateRequest('GET', '/api/jobs/job-1/steps'), undefined)
  assert.equal(validateRequest('GET', '/api/jobs/job-1/events'), undefined)
  assert.equal(validateRequest('POST', '/api/jobs/job-1/resume', {}), '{}')
  assert.equal(validateRequest('POST', '/api/notebooks/book-1/digest-job', { idempotency_key: 'once' }), '{"idempotency_key":"once"}')
  assert.equal(validateRequest('POST', '/api/notebooks/book-1/research-runs', { query: '传感器' }), '{"query":"传感器"}')
  assert.equal(validateRequest('GET', '/api/research-runs/run-1'), undefined)
  assert.equal(validateRequest('POST', '/api/research-runs/run-1/candidates/cand-1/read', {}), '{}')
  assert.equal(validateRequest('POST', '/api/research-runs/run-1/decide', { approved: ['cand-1'], rejected: ['cand-2'] }), '{"approved":["cand-1"],"rejected":["cand-2"]}')
  assert.equal(validateRequest('POST', '/api/notebooks/book-1/artifacts', { kind: 'report' }), '{"kind":"report"}')
  assert.equal(validateRequest('POST', '/api/notebooks/book-1/artifacts/import-markdown', { markdown: '# 标题' }), '{"markdown":"# 标题"}')
  assert.equal(validateRequest('GET', '/api/artifacts/artifact-1'), undefined)
  assert.equal(validateRequest('GET', '/api/artifacts/artifact-1/export-markdown'), undefined)
  assert.equal(validateRequest('GET', '/api/artifacts/artifact-1/revisions/revision-1'), undefined)
  assert.equal(validateRequest('PATCH', '/api/artifacts/artifact-1/sections/section-1', { base_revision_id: 'revision-1', body: '改后的正文' }), '{"base_revision_id":"revision-1","body":"改后的正文"}')
  assert.equal(validateRequest('POST', '/api/artifacts/artifact-1/restore', { revision_id: 'revision-1' }), '{"revision_id":"revision-1"}')
  assert.equal(validateRequest('DELETE', '/api/artifacts/artifact-1'), undefined)
  for (const [method, target] of [['POST', '/api/jobs/center'], ['GET', '/api/artifacts/artifact-1/sections/section-1'], ['PATCH', '/api/artifacts/../sections/section-1', {}]]) {
    assert.throws(() => validateRequest(method, target))
  }
  assert.throws(() => validateRequest('GET', `${item}/preview`))
  assert.throws(() => validateRequest('PATCH', `${item}/run`, {}))
  assert.throws(() => validateRequest('POST', '/api/transformations/%2e%2e/preview', {}))
})

test('renderer bridge permits only the scoped source chat methods', () => {
  const list = '/api/notebooks/notebook-1/sources/source-1/chat/sessions'
  const one = `${list}/session-1`
  for (const [method, path] of [['GET', list], ['POST', list], ['GET', one], ['PATCH', one], ['DELETE', one], ['POST', `${one}/messages`]]) {
    assert.doesNotThrow(() => validateRequest(method, path))
  }
  for (const [method, path] of [['DELETE', list], ['POST', one], ['GET', `${one}/messages`], ['DELETE', `${one}/messages`], ['GET', `${list}/%2e%2e`], ['GET', '/api/sources/source-1/chat/sessions']]) {
    assert.throws(() => validateRequest(method, path))
  }
})

test('library IPC allows only encoded list filters and UUID-scoped mutations', () => {
  const item = '/api/sources/49225a48-3540-4530-a49d-1fee926532f1'
  assert.doesNotThrow(() => validateRequest('GET', '/api/sources?q=%E7%A0%94%E7%A9%B6+100%25&kind=text'))
  for (const path of ['/api/sources?q=x&q=y','/api/sources?url=x','/api/sources?q=%u0000','/api/sources?q=x#x','/api/sources/../providers?q=x']) {
    assert.throws(() => validateRequest('GET', path))
  }
  for (const [method, route] of [['PATCH', item], ['DELETE', item], ['POST', `${item}/reprocess`], ['POST', `${item}/notebooks`]]) {
    assert.doesNotThrow(() => validateRequest(method, route, method === 'DELETE' ? undefined : {}))
  }
  assert.doesNotThrow(() => validateRequest('GET', `${item}/reprocess`))
  assert.throws(() => validateRequest('GET', '/api/sources/other/reprocess'))
})

test('job IPC permits status, cancel and retry only at their exact native methods', () => {
  const job = '/api/jobs/test-job'
  assert.equal(validateRequest('GET', job), undefined)
  for (const action of ['cancel', 'retry']) {
    assert.equal(validateRequest('POST', `${job}/${action}`, {}), '{}')
    assert.throws(() => validateRequest('GET', `${job}/${action}`))
  }
  assert.throws(() => validateRequest('POST', '/api/jobs/test-job%2fretry/retry', {}))
  assert.throws(() => validateRequest('DELETE', job))
})

test('Ask IPC allows exact research and save methods only', () => {
  const ask = '/api/search/ask'
  const id = '49225a48-3540-4530-a49d-1fee926532f1'
  assert.doesNotThrow(() => validateRequest('GET', ask))
  assert.doesNotThrow(() => validateRequest('POST', ask, { question: 'Where?' }))
  assert.doesNotThrow(() => validateRequest('GET', `${ask}/${id}`))
  assert.doesNotThrow(() => validateRequest('POST', `${ask}/${id}/save`, { notebook_ids: ['book'] }))
  for (const [method, route] of [['POST', `${ask}/simple`], ['GET', `${ask}/${id}/save`], ['GET', `${ask}/%2e%2e`], ['POST', `${ask}/${id}/other`], ['DELETE', `${ask}/${id}`]]) {
    assert.throws(() => validateRequest(method, route))
  }
})

test('renderer can read and start a full index rebuild only on the exact native route', () => {
  const index = '/api/search/index'
  assert.equal(validateRequest('GET', index), undefined)
  assert.equal(validateRequest('POST', index, {}), '{}')
  assert.throws(() => validateRequest('PATCH', index, {}))
  assert.throws(() => validateRequest('DELETE', index))
  assert.throws(() => validateRequest('POST', `${index}/retry`, {}))
  assert.throws(() => validateRequest('GET', `${index}?provider_id=other`))
})

test('renderer can submit web/text batches and settings, but cannot hand off files or see staging keys', () => {
  assert.doesNotThrow(() => validateRequest('GET', '/api/source-imports'))
  assert.doesNotThrow(() => validateRequest('POST', '/api/source-imports', { items: [{ kind: 'web', url: 'https://example.com/' }] }))
  assert.doesNotThrow(() => validateRequest('PATCH', '/api/source-import-settings', { default_embedding_option: 'ask' }))
  assert.throws(() => validateRequest('POST', '/api/source-imports', { items: [{ kind: 'file', asset: 'forged.pdf' }] }))
  assert.throws(() => validateRequest('GET', '/api/source-imports/job-id/file'))
  assert.throws(() => validateRequest('POST', '/api/source-imports/job-id/file', { pages: [] }))
})

test('key vault persists only encrypted bytes, rehydrates, and removes deleted credentials', async () => {
  const dir = await mkdtemp(path.join(tmpdir(),'on-vault-'))
  const file = path.join(dir,'secrets.json')
  // A deterministic fake OS encryptor tests the vault contract, not OS cryptography.
  const storage = {
    isAsyncEncryptionAvailable:async()=>true,
    getSelectedStorageBackend:()=>'gnome_libsecret',
    encryptStringAsync:async text=>Buffer.from(text).map(value=>value ^ 123),
    decryptStringAsync:async bytes=>({result:Buffer.from(bytes).map(value=>value ^ 123).toString(),shouldReEncrypt:false}),
  }
  try {
    const vault = new KeyVault(file,storage)
    await vault.init()
    const first = { id: 'provider-1', kind: 'openai', base_url: 'https://first.example/v1' }
    const second = { id: 'provider-2', kind: 'anthropic', base_url: 'https://second.example/v1' }
    await Promise.all([vault.set(first,'private-test-key'),vault.set(second,'other-test-key')])
    assert.equal((await readFile(file,'utf8')).includes('private-test-key'),false)
    const reopened = new KeyVault(file,storage)
    await reopened.init()
    assert.equal(await reopened.get({...first, base_url: first.base_url + '/'}),'private-test-key')
    assert.equal(await reopened.get(second),'other-test-key')
    assert.equal(await reopened.get({...first, kind:'anthropic'}), undefined)
    const moved = {...first, base_url:'https://new.example/v1'}
    assert.equal(await reopened.get(moved), undefined, 'restart before vault cleanup must not reroute a stored key')
    await reopened.discardOtherEndpoint(moved)
    assert.equal(await reopened.get(first), undefined)
    assert.equal(Object.hasOwn(JSON.parse(await readFile(file,'utf8')).keys,'provider-1'),false)
    await reopened.remove(second.id)
    assert.equal(await reopened.get(second), undefined)

    const oldBytes = (await storage.encryptStringAsync('legacy-key')).toString('base64')
    await writeFile(file, JSON.stringify({version:1, keys:{ [first.id]:oldBytes }}))
    const migrating = new KeyVault(file, storage)
    await migrating.init()
    assert.equal(await migrating.get(first), undefined)
    await migrating.bindLegacy([first])
    assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 3)
    const migrated = new KeyVault(file, storage)
    await migrated.init()
    assert.equal(await migrated.get(first), 'legacy-key')
    assert.equal(await migrated.get(moved), undefined)

    const edited = JSON.parse(await readFile(file, 'utf8'))
    edited.keys[first.id].scope = JSON.stringify([moved.kind, moved.base_url])
    await writeFile(file, JSON.stringify(edited))
    const tampered = new KeyVault(file, storage)
    await tampered.init()
    assert.equal(await tampered.get(moved), undefined, 'the outer scope is not authority to decrypt a credential for a new host')
    // Wrapping sealed bytes in the old format cannot bypass the inner check.
    edited.version = 2
    await writeFile(file, JSON.stringify(edited))
    const downgraded = new KeyVault(file, storage)
    await downgraded.init()
    await downgraded.bindLegacy([moved])
    assert.equal(await downgraded.get(moved), undefined)

    await writeFile(file, JSON.stringify({version:2, keys:{ [first.id]: {
      scope: JSON.stringify([first.kind, first.base_url]), encrypted: oldBytes,
    } }}))
    const deferred = new KeyVault(file, {...storage, isAsyncEncryptionAvailable: async()=>false})
    await deferred.init()
    await deferred.bindLegacy([first])
    assert.equal(await deferred.get(first), undefined)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).deferred[first.id].encrypted, oldBytes)
    const recovered = new KeyVault(file, storage)
    await recovered.init()
    await recovered.bindLegacy([first])
    assert.equal(await recovered.get(first), 'legacy-key')
  } finally {await rm(dir,{recursive:true,force:true})}
})

test('unavailable OS encryption never writes plaintext API keys', async () => {
  const dir=await mkdtemp(path.join(tmpdir(),'on-vault-memory-'))
  try {
    const file=path.join(dir,'secrets.json')
    const vault=new KeyVault(file,{isAsyncEncryptionAvailable:async()=>false,getSelectedStorageBackend:()=>'basic_text'})
    await vault.init()
    const provider = { id:'provider-1', kind:'openai', base_url:'https://provider.example/v1' }
    await vault.set(provider,'session-only-secret')
    assert.equal(await vault.get(provider),'session-only-secret')
    assert.equal(await vault.get({...provider, base_url:provider.base_url + '/custom'}), undefined)
    assert.equal((await readFile(file,'utf8')).includes('session-only-secret'),false)
    assert.equal(vault.available,false)
  } finally {await rm(dir,{recursive:true,force:true})}
})

test('document importer preserves UTF-8 text and actual one-based PDF pages', async () => {
  const dir=await mkdtemp(path.join(tmpdir(),'on-import-'))
  try {
    const filename=path.join(dir,'中文资料.md')
    await writeFile(filename,'# 抗体设计\n\n使用实验数据验证，而非只看预测结构。🧬')
    const markdown=await extractFile(filename)
    assert.equal(markdown.kind,'markdown')
    assert.match(markdown.content,/抗体设计/)
    const pdf=path.join(dir,'双页研究资料.pdf')
    await writeFile(pdf,pdfFixture())
    const document=await extractFile(pdf)
    assert.equal(document.kind,'pdf')
    assert.equal(document.pages.length,2)
    assert.equal(document.pages[0].page,1)
    assert.match(document.pages[0].text,/page one/)
    assert.match(document.pages[1].text,/page two/)
    assert.match(document.pages[1].text,/研究备忘/)
    const invalid=path.join(dir,'bad.txt')
    await writeFile(invalid,Buffer.from([0xff,0xfe,0xfd]))
    await assert.rejects(extractFile(invalid),/UTF-8/)
  } finally {await rm(dir,{recursive:true,force:true})}
})
