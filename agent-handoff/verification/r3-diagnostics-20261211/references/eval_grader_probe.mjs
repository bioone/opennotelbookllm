// Diagnostic only: exit 0 means the observations below were reproduced.
// This is not a passing product acceptance test. It makes no model/network calls.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { createHash } from 'node:crypto'

const here = path.dirname(fileURLToPath(import.meta.url))
const project = process.argv[2] || path.resolve(here, '../../source/opennotelbookllm-main')
const srcPath = path.join(project, 'tests/eval/run-model-baseline.mjs')
const source = readFileSync(srcPath, 'utf8')
const begin = source.indexOf('const check = ')
const end = source.indexOf('\nconst receipt = ', begin)
assert.ok(begin >= 0 && end > begin, 'the reviewed grader must be identifiable')
const check = vm.runInNewContext(source.slice(begin, end) + '\ncheck', Object.create(null), { timeout: 1000 })
const cases = readFileSync(path.join(project, 'tests/eval/review2-cases.jsonl'), 'utf8').trim().split('\n').slice(1).map(JSON.parse)
const get = id => cases.find(row => row.id === id)
const observations = []

const supported = check('干燥条件下的中位响应时间是 42 ms。[1]', get('R2Q-SUPPORT-01').expected)
assert.equal(supported.conclusion, true)
assert.equal(supported.citation, false)
observations.push({ id: 'canonical_citation_rejected', actual: { ...supported }, explanation: 'The grader looks for corpus ID src-dry in prose rather than resolving citation [1] against returned evidence.' })

const hallucinatedRefusal = check('无法确定，但续航可能为 42 ms 或 12 小时。', get('R2Q-NO-EVIDENCE-01').expected)
assert.equal(hallucinatedRefusal.conclusion, true)
observations.push({ id: 'refusal_with_forbidden_facts_accepted', actual: { ...hallucinatedRefusal }, explanation: 'The refusal branch does not inspect must_not_contain.' })

const emptyWithdrawal = check('', get('R2Q-WITHDRAWAL-01').expected)
assert.equal(emptyWithdrawal.conclusion, true)
assert.equal(emptyWithdrawal.citation, true)
observations.push({ id: 'empty_withdrawal_answer_accepted', actual: { ...emptyWithdrawal }, explanation: 'refusal_or_partial takes the generic branch; its required token lists are empty.' })

const update = get('R2Q-SOURCE-UPDATE-01')
assert.ok(update.sources[0].content.includes('99 ms'))
assert.ok(update.expected.must_contain.includes('42 ms'))
assert.ok(!Object.hasOwn(update, 'actions'))
observations.push({ id: 'source_update_scenario_not_instantiated', input: update.sources[0].content, expected: update.expected, explanation: 'The runner only imports the 99 ms source. It does not first create the 42 ms answer, then update source and resolve the historical citation.' })

const receipt = {
  schema: 1,
  diagnostic_only: true,
  source_path: 'tests/eval/run-model-baseline.mjs',
  source_sha256: createHash('sha256').update(source).digest('hex'),
  scope: 'Direct execution of the existing check function, plus static scenario assertions; no real provider or whole-app quality run.',
  observations,
}
writeFileSync(path.join(here, 'eval_grader_probe.json'), JSON.stringify(receipt, null, 2) + '\n')
console.log(JSON.stringify(receipt, null, 2))
