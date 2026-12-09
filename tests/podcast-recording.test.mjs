import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const script = await readFile(new URL('../apps/desktop/public/podcast-recorder-worklet.js', import.meta.url), 'utf8')

function createRecorder(rate = 16_000) {
  let Processor
  const messages = []
  class AudioWorkletProcessor {
    port = { postMessage: (value, transfer = []) => messages.push(structuredClone(value, { transfer })) }
  }
  vm.runInNewContext(script, {
    AudioWorkletProcessor, sampleRate: rate,
    registerProcessor(name, type) { assert.equal(name, 'podcast-recorder'); Processor = type },
  })
  return { processor: new Processor(), messages }
}

test('finish flushes the final PCM16 samples before reporting completion', () => {
  const { processor, messages } = createRecorder()
  processor.process([[new Float32Array(2048)]])
  processor.process([[Float32Array.of(-2, -0.5, 0, 0.5, 2)]])
  assert.equal(messages.length, 1)
  processor.port.onmessage({ data: 'finish' })
  assert.equal(messages[0].samples.length, 2048)
  assert.deepEqual([...messages[1].samples], [-32768, -16384, 0, 16384, 32767])
  assert.deepEqual(messages[2], { type: 'done', limit: false })
  assert.equal(processor.process([[Float32Array.of(1)]]), false)
  processor.port.onmessage({ data: 'finish' })
  assert.equal(messages.length, 3)
})

test('empty render blocks do not consume the 30-second budget and the last block is capped', () => {
  const { processor, messages } = createRecorder()
  for (let i = 0; i < 100; i++) assert.equal(processor.process([[]]), true)
  const block = new Float32Array(127).fill(0.25)
  while (processor.process([[block]])) {}
  const end = messages.at(-1)
  assert.deepEqual(end, { type: 'done', limit: true })
  assert.equal(messages.slice(0, -1).reduce((total, m) => total + m.samples.length, 0), 30 * 16_000)
  assert.equal(messages.at(-2).samples.at(-1), 8192)
})
