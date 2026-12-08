// T06 acceptance. A mock model endpoint that audits the request it receives and
// refuses an over-budget body instead of answering it.
//
// Why this exists: the older fixtures asserted, after the fact, that the body
// they had captured was small enough. That makes "no over-budget request" a
// claim the test makes about itself. Here the endpoint that would answer the
// request is the one that measures it: it counts the bytes of the messages it
// actually received, compares them with the window it was configured to serve
// and answers 413 when they do not fit. A run that reports no rejection is a run
// where the endpoint that received the request never saw one.
//
// The counting rule is the planner's own rule
// (`crates/notebook-core/src/context_plan.rs`): one UTF-8 byte counts as one
// token, plus MESSAGE_FRAMING bytes per message, compared against
// `window - output_reserve(window)`. It is an estimate in both places, and the
// numbers it produces are reported as an estimate.

import { createServer } from 'node:http'

/** Message framing allowance, in the same unit as the byte count. */
export const MESSAGE_FRAMING = 8

/** Mirrors `context_plan::output_reserve`. */
export const outputReserve = window => Math.min(Math.floor(window / 4), 8192)

/** Mirrors what the planner charges for the outbound messages. */
export const outboundBytes = body => (body.messages ?? [])
  .reduce((total, message) => total + Buffer.byteLength(String(message.content ?? '')) + MESSAGE_FRAMING, 0)

/**
 * A loopback provider that serves chat completions only while the request fits.
 *
 * `budgetOverride` exists so the guard can be pointed at a budget it must fail:
 * a check that can never go red proves nothing about the requests that pass it.
 */
export async function budgetProvider({ window, budgetOverride, reply, embedding, stream = false, label = 'budget fixture' } = {}) {
  const budget = budgetOverride ?? window - outputReserve(window)
  const calls = []
  const rejections = []
  const failures = []
  const server = createServer(async (req, res) => {
    try {
      // A UTF-8 sequence may cross TCP chunk boundaries.
      req.setEncoding('utf8')
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      if (req.url.endsWith('/embeddings')) {
        const vectors = (body.input ?? []).map((text, index) => ({ index, embedding: embedding ? embedding(text) : [0.1, 0.2, 0.4] }))
        calls.push({ path: req.url, kind: 'embeddings', bytes: null, over_budget: false })
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ data: vectors }))
        return
      }
      const bytes = outboundBytes(body)
      const over = bytes > budget
      calls.push({ path: req.url, kind: 'chat', body, bytes, over_budget: over })
      if (over) {
        rejections.push({ path: req.url, bytes, budget, window: window ?? null })
        res.writeHead(413, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: `${label} refused an over-budget request: ${bytes} bytes > ${budget}` } }))
        return
      }
      const content = typeof reply === 'function' ? await reply(body) : reply ?? '本次证据中没有该记录。'
      if (stream) {
        // The desktop chat path only speaks SSE, so the guard has to answer in
        // the same shape the real adapter expects.
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\r\n\r\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\r\n\r\n`)
        res.write('data: [DONE]\r\n\r\n')
        res.end()
        return
      }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      }))
    } catch (error) {
      // A fixture that swallows its own bug turns a test failure into a vague
      // provider error, so the reason is kept for the caller to print.
      failures.push(String(error?.stack ?? error))
      res.writeHead(400)
      res.end('{}')
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    base_url: `http://127.0.0.1:${server.address().port}/v1`,
    calls, rejections, failures, budget, window: window ?? null,
    chatCalls: () => calls.filter(call => call.kind === 'chat'),
    close: () => new Promise(resolve => server.close(resolve)),
  }
}
