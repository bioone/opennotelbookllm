import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { extractFile } from '../apps/desktop/electron/extract.mjs'
const require = createRequire(import.meta.url)
const { validateRequest, trustedRenderer } = require('../apps/desktop/electron/policy.cjs')
const { KeyVault } = require('../apps/desktop/electron/key-vault.cjs')

test('renderer bridge accepts only scoped API methods and rejects arbitrary URLs / traversal / oversize', () => {
  assert.equal(validateRequest('GET', '/api/notebooks'), undefined)
  assert.equal(validateRequest('POST', '/api/chat', {message:'中文'}), '{"message":"中文"}')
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

function pdfFixture() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>',
    null,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  for (const [index, text] of [[3,'Antibody binding evidence on page one.'],[5,'Experimental validation on page two.']]) {
    const stream=`BT /F1 12 Tf 72 720 Td (${text}) Tj ET`
    objects[index]=`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`
  }
  let document='%PDF-1.4\n'
  const offsets=[0]
  objects.forEach((object,index)=>{offsets.push(Buffer.byteLength(document));document+=`${index+1} 0 obj\n${object}\nendobj\n`})
  const xref=Buffer.byteLength(document)
  document+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`
  document+=offsets.slice(1).map(offset=>`${String(offset).padStart(10,'0')} 00000 n \n`).join('')
  document+=`trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(document)
}

test('document importer preserves UTF-8 text and actual one-based PDF pages', async () => {
  const dir=await mkdtemp(path.join(tmpdir(),'on-import-'))
  try {
    const filename=path.join(dir,'中文资料.md')
    await writeFile(filename,'# 抗体设计\n\n使用实验数据验证，而非只看预测结构。🧬')
    const markdown=await extractFile(filename)
    assert.equal(markdown.kind,'markdown')
    assert.match(markdown.content,/抗体设计/)
    const pdf=path.join(dir,'evidence.pdf')
    await writeFile(pdf,pdfFixture())
    const document=await extractFile(pdf)
    assert.equal(document.kind,'pdf')
    assert.equal(document.pages.length,2)
    assert.equal(document.pages[0].page,1)
    assert.match(document.pages[0].text,/page one/)
    assert.match(document.pages[1].text,/page two/)
    const invalid=path.join(dir,'bad.txt')
    await writeFile(invalid,Buffer.from([0xff,0xfe,0xfd]))
    await assert.rejects(extractFile(invalid),/UTF-8/)
  } finally {await rm(dir,{recursive:true,force:true})}
})
