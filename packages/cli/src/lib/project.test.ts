import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseInferredDecisions } from './project.js'

const sample = [
  { decision: 'Express for the REST API', rationale: 'Lightweight', rejected: [], confidence: 0.7 },
  { decision: 'Postgres via Prisma', rationale: null, rejected: [], confidence: 0.7 },
]

describe('parseInferredDecisions (init-project warm start)', () => {
  it('accepts bare JSON', () => {
    assert.deepEqual(parseInferredDecisions(JSON.stringify(sample)), sample)
  })

  it('accepts JSON wrapped in a ```json fence, as Claude models return it', () => {
    const fenced = '```json\n' + JSON.stringify(sample, null, 2) + '\n```'
    assert.deepEqual(parseInferredDecisions(fenced), sample)
    assert.deepEqual(parseInferredDecisions('```\n' + JSON.stringify(sample) + '\n```\n'), sample)
  })

  it('returns [] for prose, non-arrays, and an empty answer', () => {
    assert.deepEqual(parseInferredDecisions('Not enough context to infer decisions.'), [])
    assert.deepEqual(parseInferredDecisions('{"decision":"x","confidence":0.7}'), [])
    assert.deepEqual(parseInferredDecisions('[]'), [])
    assert.deepEqual(parseInferredDecisions(''), [])
  })

  it('drops entries without a decision string or numeric confidence', () => {
    const mixed = '```json\n[{"decision":"ok","confidence":0.7},{"confidence":0.9},{"decision":"no-confidence"},"junk",null]\n```'
    assert.deepEqual(parseInferredDecisions(mixed), [{ decision: 'ok', confidence: 0.7 }])
  })
})
