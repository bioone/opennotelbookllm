// T06 / E06, reader half: "the whole-document summary shows the sections that
// were read".
//
// The core has reported context_plan.coverage since T06-B, but nothing in the
// desktop consumed it: the streamed turn's terminal event carried it and the
// turn hook dropped it. This run drives the real Electron app — renderer,
// preload, IPC whitelist, Rust core, SQLite — against an endpoint that also
// refuses an over-budget body, and checks the strip under the answer against the
// numbers the run itself observed rather than against "an element exists".
//
// It also asserts the boundary this ticket does not remove: the plan is not
// stored with the answer, so reopening the app shows the answer without its
// coverage. That boundary is written down in docs/validation.md.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { _electron as electron } from 'playwright'
import { root, binary, startCore, electronEnv } from './fixtures.mjs'
import { budgetProvider } from './budget-fixture.mjs'
import { MARKER, QUESTION, longPages, shortPages, replyFor } from './context-fixture.mjs'

const require = createRequire(import.meta.url)
const exec = promisify(execFile)
const dataDir = await mkdtemp(path.join(tmpdir(), 'on-context-coverage-ui-'))
const WINDOW = 8192
const NOTEBOOK = '上下文覆盖'
const LONG = 'Zephyr 演练报告'
const SHORT = 'Zephyr 短附录'
const question = QUESTION.zh
let app

async function launch() {
  const args = [path.join(root, 'tests/electron-harness.cjs')]
  if (process.platform === 'linux' && !process.env.DISPLAY) args.unshift('--headless')
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const env = electronEnv({
    ON_DATA_DIR: dataDir,
    ON_TEST_PROFILE_DIR: path.join(dataDir, 'electron-test-profile'), ON_CORE_BIN: binary,
  })
  delete env.ON_DEV_URL
  app = await electron.launch({ executablePath: require('electron'), args, env, timeout: 30_000 })
  const page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(15_000)
  await page.waitForURL('notebook://app/index.html')
  await page.getByRole('region', { name: '对话' }).waitFor()
  return page
}

async function close() {
  const closing = app
  app = undefined
  if (!closing) return
  const launcher = closing.process()
  let watchdog
  try {
    await Promise.race([closing.close(), new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error('Electron did not close')), 5000)
    })])
    // R2-T26: close() resolves when the app has stopped accepting work; the
    // launcher's exit event may still be in flight. Wait for the real exit
    // state before asserting the code.
    for (let attempt = 0; attempt < 200 && launcher.exitCode === null && launcher.signalCode === null; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(launcher.exitCode, 0)
  } catch (error) {
    if (launcher.exitCode === null && launcher.signalCode === null) {
      if (process.platform === 'win32') {
        await exec('taskkill.exe', ['/PID', String(launcher.pid), '/T', '/F'], { timeout: 5000, windowsHide: true })
      } else launcher.kill('SIGKILL')
    }
    throw error
  } finally { clearTimeout(watchdog) }
}

const request = (page, method, url, body) => page.evaluate(([verb, route, value]) => window.notebook.request(verb, route, value), [method, url, body])

async function ask(page, text) {
  await page.getByRole('textbox', { name: '向资料提问' }).fill(text)
  await page.getByRole('textbox', { name: '向资料提问' }).press('Enter')
}

/** The strip as the renderer drew it: its own attributes and its own text. */
async function readStrip(strip) {
  return {
    mode: await strip.getAttribute('data-mode'),
    covered: Number(await strip.getAttribute('data-sections-covered')),
    total: Number(await strip.getAttribute('data-sections-total')),
    tailCovered: await strip.getAttribute('data-tail-covered'),
    swaps: Number(await strip.getAttribute('data-swaps')),
    text: (await strip.innerText()).replace(/\s+/g, ' ').trim(),
  }
}

try {
  // The endpoint this run talks to audits every request it receives. Nothing
  // below has to trust the renderer, or the test, about the budget.
  const guard = await budgetProvider({ window: WINDOW, stream: true, reply: replyFor('zh'), label: 'coverage fixture' })
  const seed = await startCore(dataDir)
  let book
  try {
    book = await seed.core.request('POST', '/api/notebooks', { name: NOTEBOOK })
    await seed.core.request('POST', '/api/providers', {
      name: 'Coverage fixture', kind: 'openai', base_url: guard.base_url, chat_model: 'fixture-chat',
      is_default: true, source_chat_context_tokens: WINDOW,
    })
    await seed.core.request('POST', '/api/sources', { notebook_id: book.id, title: LONG, kind: 'pdf', pages: longPages('zh') })
    await seed.core.request('POST', '/api/sources', { notebook_id: book.id, title: SHORT, kind: 'pdf', pages: shortPages('zh') })
    await seed.core.request('PATCH', '/api/source-import-settings', { default_embedding_option: 'never' })
  } finally { await seed.cleanup() }
  assert.ok(book?.id, 'the notebook was not created')

  let page = await launch()
  await page.getByRole('heading', { name: NOTEBOOK, exact: true }).waitFor()
  // The plan's claim is about the retrieval path; the composer starts in
  // full-context mode, which sends everything or refuses.
  await page.getByLabel('回答方式').selectOption('retrieval')
  await ask(page, question)

  const strips = page.getByTestId('context-coverage')
  await strips.first().waitFor({ timeout: 30_000 })
  const long = await readStrip(strips.first())
  // The answer cites the section the strip names, so both halves describe the
  // same sent evidence.
  const citation = await page.locator('.message.assistant').last().locator('.citation-chip').first().innerText()
  const answerText = await page.locator('.message.assistant').last().locator('.message-body').innerText()

  assert.ok(answerText.includes(MARKER.zh), `the model never saw the last page: ${answerText}`)
  assert.match(citation, new RegExp(`第 ${longPages('zh').length} 页`))
  assert.equal(long.mode, 'ranked_with_tail', JSON.stringify(long))
  assert.equal(long.tailCovered, 'true')
  assert.ok(long.covered > 0 && long.covered < long.total, JSON.stringify(long))
  assert.match(long.text, new RegExp(`第 ${longPages('zh').length} 页`), long.text)
  // The wording matters: the core measures bytes, not tokens, and the strip must
  // not promise a token count.
  assert.match(long.text, /按字节估算/, long.text)
  assert.ok(!/保证/.test(long.text), `the strip must not promise: ${long.text}`)
  // Only the answer carries the strip.
  assert.equal(await page.locator('.message.user').getByTestId('context-coverage').count(), 0)
  assert.equal(guard.rejections.length, 0, JSON.stringify(guard.rejections))

  // Second turn: the short appendix alone, which fits whole.
  await page.getByRole('button', { name: `资料上下文：${LONG}（全文）` }).click()
  await page.getByRole('button', { name: `资料上下文：${LONG}（排除）` }).waitFor()
  await ask(page, question)
  await strips.nth(1).waitFor({ timeout: 30_000 })
  const short = await readStrip(strips.nth(1))
  assert.equal(short.mode, 'complete', JSON.stringify(short))
  assert.equal(short.covered, short.total, JSON.stringify(short))
  // The two turns describe different documents, so the numbers cannot come from
  // one shared constant: the long report was read in part, the appendix whole.
  assert.notEqual(short.total, long.total)
  assert.ok(long.covered < long.total, JSON.stringify(long))
  assert.match(short.text, /第 2 页/, short.text)
  assert.equal(guard.rejections.length, 0, JSON.stringify(guard.rejections))

  // Reopening the app re-reads the saved answers from SQLite. The plan was never
  // stored with them, so the coverage is gone — the documented boundary, not an
  // accident of this test.
  await close()
  page = await launch()
  await page.getByRole('heading', { name: NOTEBOOK, exact: true }).waitFor()
  await page.locator('.message.assistant').last().locator('.message-body').waitFor({ timeout: 20_000 })
  const reopened = await page.locator('.message.assistant').last().locator('.message-body').innerText()
  assert.ok(reopened.includes(MARKER.zh), `the saved answer did not come back: ${reopened}`)
  assert.equal(await page.getByTestId('context-coverage').count(), 0, 'the plan is not stored, so a reopened app must not show coverage')

  await close()
  console.log(`PASS context coverage: long document shows mode=${long.mode} ${long.covered}/${long.total} tail=${long.tailCovered} with page ${longPages('zh').length} named; short document shows mode=${short.mode} ${short.covered}/${short.total}; after a restart the same answer shows none; endpoint rejections=${guard.rejections.length}, provider failures=${guard.failures.length}`)
  await guard.close()
} finally {
  try { if (app) await close() } finally {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
}
