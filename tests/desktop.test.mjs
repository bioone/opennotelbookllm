import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { extractFile } from '../apps/desktop/electron/extract.mjs'
import { pdfFixture } from './pdf-fixture.mjs'
const require = createRequire(import.meta.url)
const policy = require('../apps/desktop/electron/policy.cjs')
const { validateRequest, trustedRenderer } = policy
const { KeyVault } = require('../apps/desktop/electron/key-vault.cjs')
const { installWorkspace, recoverInterruptedRestore } = require('../apps/desktop/electron/workspace-backup.cjs')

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
    await Promise.all([vault.set('provider-1','private-test-key'),vault.set('provider-2','other-test-key')])
    assert.equal((await readFile(file,'utf8')).includes('private-test-key'),false)
    const reopened = new KeyVault(file,storage)
    await reopened.init()
    assert.equal(await reopened.get('provider-1'),'private-test-key')
    assert.equal(await reopened.get('provider-2'),'other-test-key')
    await reopened.set('provider-1','')
    assert.equal(Object.hasOwn(JSON.parse(await readFile(file,'utf8')).keys,'provider-1'),false)
  } finally {await rm(dir,{recursive:true,force:true})}
})

test('unavailable OS encryption never writes plaintext API keys', async () => {
  const dir=await mkdtemp(path.join(tmpdir(),'on-vault-memory-'))
  try {
    const file=path.join(dir,'secrets.json')
    const vault=new KeyVault(file,{isAsyncEncryptionAvailable:async()=>false,getSelectedStorageBackend:()=>'basic_text'})
    await vault.init()
    await vault.set('provider-1','session-only-secret')
    assert.equal(await vault.get('provider-1'),'session-only-secret')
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
