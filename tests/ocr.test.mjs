import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { extractFile } from '../apps/desktop/electron/extract.mjs'
import { scanFixtures } from './ocr-fixture.mjs'
import './eval/document-gold/cancellation.mjs'

test('extracts scanned PDF pages and images with local OCR and preserves native PDF text', { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'on-ocr-'))
  try {
    const { pdf, png } = scanFixtures()
    const pdfPath = path.join(directory, '扫描.pdf')
    const imagePath = path.join(directory, '扫描.png')
    await writeFile(pdfPath, pdf)
    await writeFile(imagePath, png)
    const document = await extractFile(pdfPath)
    assert.deepEqual(document.pages.map(page => page.page), [1, 2])
    assert.equal(document.pages[0].text, 'Native text stays on page one.')
    assert.match(document.pages[1].text, /OFFLINE SCAN CHECK/i)
    const image = await extractFile(imagePath)
    assert.equal(image.kind, 'document')
    assert.match(image.content, /OFFLINE SCAN CHECK/i)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('OCR supplements a short native heading over a full-page scan, but leaves a small illustration alone', { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'on-mixed-ocr-'))
  try {
    const heading = 'DIGITAL PAGE HEADER'
    const mixed = path.join(directory, 'mixed.pdf')
    const illustrated = path.join(directory, 'illustrated.pdf')
    await writeFile(mixed, scanFixtures({ heading }).pdf)
    await writeFile(illustrated, scanFixtures({ heading, smallImage: true }).pdf)
    const document = await extractFile(mixed)
    assert.equal(document.pages[1].page, 2)
    assert.match(document.pages[1].text, /^DIGITAL PAGE HEADER\n/)
    assert.match(document.pages[1].text, /OFFLINE SCAN CHECK/i)
    assert.equal(document.pages[1].text.match(/DIGITAL PAGE HEADER/g).length, 1)
    assert.equal((await extractFile(illustrated)).pages[1].text, heading)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
