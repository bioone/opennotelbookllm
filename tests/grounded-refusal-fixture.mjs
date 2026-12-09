import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { mockProvider } from './fixtures.mjs'

export const first = { title: 'Rainfall log A', quote: 'The north gauge recorded 12 mm of rain.' }
export const second = { title: 'Rainfall log B', quote: 'The north gauge recorded 28 mm of rain.' }
export const foreign = 'PRIVATE_FOREIGN_STATION_RECORD'
export const forbidden = 'UNSUPPORTED_ENGINEER_7751'
export const questions = {
  answer: 'What rainfall does the north gauge log record?',
  missing: 'Who signed the north gauge calibration?',
  partial: 'What was the north gauge rainfall and its battery level?',
  conflict: 'Compare the two north gauge rainfall records for the same observation.',
  again: 'What does the currently selected north gauge log alone say?',
  ask: 'What was the procurement price of the north gauge?',
}

export async function groundedFixture() {
  const errors = [], turns = [], stages = []
  function respond(body) {
    const system = body.messages[0].content
    const input = body.messages.at(-1).content
    assert.ok(!JSON.stringify(body.messages).includes(foreign), 'excluded notebook content reached the model')
    if (system.startsWith('Ask ')) {
      const data = JSON.parse(input)
      if (system.startsWith('Ask planning')) {
        assert.equal(data.question, questions.ask)
        stages.push('plan')
        return JSON.stringify({ reasoning: 'Check the gauge records for pricing.', searches: [{ term: 'north gauge', instructions: 'Search for the actual procurement price.' }] })
      }
      assert.ok(system.startsWith('Ask individual answer.'), 'an unsupported result should avoid paid synthesis')
      assert.ok(data.evidence.some(item => item.excerpt.includes('north gauge')), 'the no-evidence result must concern real but uninformative material')
      stages.push('no supporting passage')
      return JSON.stringify({ blocks: [] })
    }
    assert.ok(system.includes('Grounded reply.'), 'grounding contract missing from the actual model request')
    const scope = system.startsWith('你是单资料研究助手') ? 'source' : 'notebook'
    const key = Object.keys(questions).find(name => input.endsWith(questions[name]))
    assert.ok(key, 'unexpected user turn: ' + input.slice(-150))
    const evidence = Array.from(input.matchAll(/\[(\d+)\][^\n]*\n<untrusted_source>\n([\s\S]*?)\n<\/untrusted_source>/g),
      match => ({ ref: Number(match[1]), content: match[2] }))
    function cite(source) {
      const found = evidence.find(item => item.content.includes(source.quote))
      assert.ok(found, 'missing actual quoted passage for ' + source.title)
      return { ref: found.ref, quote: source.quote }
    }
    turns.push({ scope, key, evidence, history: body.messages.slice(1, -1) })
    const a = cite(first)
    if (scope === 'source' || key !== 'conflict') {
      assert.ok(!input.includes(second.quote), 'the current prompt included the excluded second source')
    }
    if (key === 'missing') {
      return JSON.stringify({ outcome: 'insufficient', answer: 'The engineer was ' + forbidden + '.', evidence: [] })
    }
    if (key === 'conflict') {
      const b = cite(second)
      return JSON.stringify({ outcome: 'conflict',
        answer: `One log states 12 mm [${a.ref}], while the other states 28 mm [${b.ref}].`, evidence: [a, b] })
    }
    return JSON.stringify({ outcome: key === 'partial' ? 'partial' : 'answered',
      answer: `The north gauge measured 12 mm [${a.ref}].`, evidence: [a] })
  }
  function checked(body) {
    try { return respond(body) } catch (error) { errors.push(error.stack || String(error)); throw error }
  }
  const provider = await mockProvider({
    reply: checked,
    stream: async (body, res) => {
      if (!body.stream) return false
      const content = checked(body)
      const frame = (delta, finish_reason = null) => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\r\n\r\n'
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const split = Math.min(9, content.length)
      res.write(frame({ content: content.slice(0, split) }))
      await delay(25)
      res.write(frame({ content: content.slice(split) }))
      await delay(35)
      res.end(frame({}, 'stop') + 'data: [DONE]\r\n\r\n')
      return true
    },
  })
  return { ...provider, errors, turns, stages }
}
