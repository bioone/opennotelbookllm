import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'

export function registerApprovalChecks(setup) {
  // R2-T15. The pages a report actually read are the candidates the inbox may
  // review: they carry the report and round they came from, repeating the
  // submission changes nothing, the stored excerpt never pretends to be the page,
  // and only a page that was fetched and read can be approved into the notebook.
  test('R2-T15: report pages enter the inbox linked to their report and round, and only a read page can be approved', { timeout: 60_000 }, async t => {
    const page = body => `<!doctype html><html><head><title>全文页</title></head><body><p>${body}</p></body></html>`
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(page(req.url === '/voltage' ? 'FULL_TEXT_VOLTAGE_3.3_V' : 'FULL_TEXT_WET_0.12_S'))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = `http://127.0.0.1:${server.address().port}`
    const mapPath = path.join(os.tmpdir(), `on-web-fixture-${randomUUID()}.json`)
    await writeFile(mapPath, JSON.stringify({
      'https://example.org/wet': `${origin}/wet`,
      'https://example.org/voltage': `${origin}/voltage`,
    }))
    const previous = process.env.ON_WEB_FIXTURE_MAP
    process.env.ON_WEB_FIXTURE_MAP = mapPath
    t.after(async () => {
      if (previous === undefined) delete process.env.ON_WEB_FIXTURE_MAP
      else process.env.ON_WEB_FIXTURE_MAP = previous
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
      await rm(mapPath, { force: true })
    })

    const { request, start, book } = await setup(t, input => {
      const web = input.evidence.filter(item => item.kind === 'web')
      if (web.length === 0) {
        return { blocks: [{ text: '干燥条件下中位响应时间 80 ms。', citations: [1] }], gaps: [{ kind: 'unsupported', text: '湿润条件下的响应时间' }] }
      }
      if (web.length === 1) {
        return { blocks: [{ text: '湿润条件下中位响应时间 0.12 s。', citations: [2] }], gaps: [{ kind: 'unsupported', text: '工作电压范围' }] }
      }
      return { blocks: [{ text: '干燥 80 ms、湿润 0.12 s，工作电压 3.3–5 V。', citations: [1, 2, 3] }], gaps: [] }
    })
    const old = await request('POST', '/api/sources', {
      notebook_id: book.id, kind: 'web', title: '旧版', content: 'OLD_PAGE', url: 'https://example.org/wet',
    })
    const report = await start({ budget: 2 })

    // The two pages the report read are candidates of this notebook's inbox,
    // linked to the report and the round that found them, still unapproved.
    const detail = await request('GET', `/api/research-reports/${report.id}`)
    assert.equal(detail.candidates.length, 2)
    assert.deepEqual(detail.candidates.map(candidate => candidate.round), [1, 2])
    assert.deepEqual(detail.candidates.map(candidate => candidate.title), ['湿润条件', '工作电压'])
    assert.deepEqual(detail.candidates.map(candidate => candidate.state), ['discovered', 'discovered'])
    assert.deepEqual(detail.candidates.map(candidate => candidate.full_text), [false, false])
    assert.ok(detail.candidates.every(candidate => /湿润条件|工作电压/.test(candidate.excerpt)))
    assert.ok(!detail.candidates.some(candidate => /FULL_TEXT/.test(candidate.excerpt)), 'the excerpt is what the report stored, not the fetched page')

    // Submitting the same report again is idempotent.
    const again = await request('POST', `/api/research-reports/${report.id}/candidates`)
    assert.equal(again.candidates.length, 2)
    assert.deepEqual(again.candidates.map(candidate => candidate.id), detail.candidates.map(candidate => candidate.id))

    // An unread candidate cannot be approved: the excerpt must not become a source.
    const first = detail.candidates[0]
    await assert.rejects(
      request('POST', `/api/research-reports/${report.id}/candidates/${first.id}/approve`),
      error => error.status === 400 && /读|全文/.test(error.message),
    )
    const read = await request('POST', `/api/research-reports/${report.id}/candidates/${first.id}/read`)
    const readCandidate = read.candidates.find(candidate => candidate.id === first.id)
    assert.equal(readCandidate.state, 'read')
    assert.equal(readCandidate.full_text, true)
    assert.match(readCandidate.page_text, /FULL_TEXT_WET_0\.12_S/)
    assert.equal(readCandidate.body_hash, createHash('sha256').update(readCandidate.page_text).digest('hex'))
    const approvePath = `/api/research-reports/${report.id}/candidates/${first.id}/approve`
    await assert.rejects(request('POST', approvePath, { expected_body_hash: '0'.repeat(64) }), e => e.status === 409)

    // Approval imports the fetched page, never the stored excerpt.
    const approved = await request('POST', `/api/research-reports/${report.id}/candidates/${first.id}/approve`)
    const imported = approved.candidates.find(candidate => candidate.id === first.id)
    assert.equal(imported.state, 'imported')
    assert.ok(imported.source_id)
    assert.notEqual(imported.source_id, old.id)
    assert.equal((await request('GET', '/api/sources/' + old.id)).content, 'OLD_PAGE')
    const repeated = await request('POST', approvePath, { expected_body_hash: readCandidate.body_hash })
    assert.equal(repeated.candidates.find(item => item.id === first.id).source_id, imported.source_id)
    const source = await request('GET', `/api/sources/${imported.source_id}`)
    assert.match(source.content, /FULL_TEXT_WET_0\.12_S/)
    assert.doesNotMatch(source.content, /FULL_TEXT_VOLTAGE/)
    assert.equal(source.source.url, 'https://example.org/wet')

    // The rest can be rejected, and stays rejected when the report is submitted again.
    const second = detail.candidates[1]
    const rejected = await request('POST', `/api/research-reports/${report.id}/candidates/${second.id}/reject`)
    assert.equal(rejected.candidates.find(candidate => candidate.id === second.id).state, 'rejected')
    const resubmitted = await request('POST', `/api/research-reports/${report.id}/candidates`)
    assert.equal(resubmitted.candidates.filter(candidate => candidate.state === 'rejected').length, 1)
    assert.equal(resubmitted.candidates.filter(candidate => candidate.state === 'imported').length, 1)
    // Independent copies carry the reviewed bytes and remap the link.
    const copy = await request('POST', `/api/notebooks/${book.id}/portable-copy`)
    const { notebook } = await request('POST', '/api/portable-copy/import', copy)
    const list = await request('GET', `/api/notebooks/${notebook.id}/research-reports`)
    const restored = await request('GET', `/api/research-reports/${list.reports[0].id}`)
    const reviewed = restored.candidates.find(candidate => candidate.state === 'imported')
    assert.equal(restored.access, 'snapshot_only')
    assert.equal(reviewed.body_hash, readCandidate.body_hash)
    assert.equal(reviewed.page_text, readCandidate.page_text)
    assert.notEqual(reviewed.source_id, imported.source_id)
    assert.equal((await request('GET', '/api/sources/' + reviewed.source_id)).content, readCandidate.page_text)
  })
}
