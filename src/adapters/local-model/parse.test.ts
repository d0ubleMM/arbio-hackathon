import { describe, expect, it } from 'vitest'
import { LocalModelError } from './errors'
import { parseDecision } from './parse'
import { createContext } from './test-support'

const context = createContext()

function failure(content: string): { code: string; message: string } | undefined {
  try {
    parseDecision(content, context)
    return undefined
  } catch (error) {
    if (error instanceof LocalModelError) return { code: error.code, message: error.message }
    throw error
  }
}

describe('parseDecision: valid answers', () => {
  it('returns the choice, the confidence and the rationale', () => {
    expect(parseDecision('{"choice": 1, "confidence": 0.82, "rationale": "The location of the tap is still unknown."}', context)).toEqual({
      choice: 1,
      confidence: 0.82,
      rationale: 'The location of the tap is still unknown.',
    })
  })

  it('accepts the bounds', () => {
    expect(parseDecision('{"choice":0,"confidence":0,"rationale":""}', context)).toEqual({ choice: 0, confidence: 0, rationale: '' })
    expect(parseDecision('{"choice":3,"confidence":1,"rationale":"x"}', context)).toMatchObject({ choice: 3, confidence: 1 })
    expect(parseDecision('{"choice":2.0,"confidence":1.0,"rationale":"x"}', context)).toMatchObject({ choice: 2, confidence: 1 })
  })

  it('stores a negative zero as zero', () => {
    expect(Object.is(parseDecision('{"choice":-0,"confidence":0.5,"rationale":"x"}', context).choice, 0)).toBe(true)
  })

  it('tolerates whitespace, one code fence and a leading reasoning block', () => {
    const expected = { choice: 0, confidence: 0.9, rationale: 'First entry fits.' }
    const object = '{"choice": 0, "confidence": 0.9, "rationale": "First entry fits."}'
    expect(parseDecision(`\n  ${object}\n`, context)).toEqual(expected)
    expect(parseDecision(`\`\`\`json\n${object}\n\`\`\``, context)).toEqual(expected)
    expect(parseDecision(`\`\`\`\n${object}\n\`\`\``, context)).toEqual(expected)
    expect(parseDecision(`<think>The guest wants entry 3, but the menu prefers 0.</think>\n${object}`, context)).toEqual(expected)
  })

  it('keeps free text only for an entry that takes it', () => {
    const topic = '{"choice": 2, "confidence": 0.7, "rationale": "Model unknown.", "freeText": "  Which tap is installed\\n in the bathroom?  "}'
    expect(parseDecision(topic, context)).toEqual({ choice: 2, confidence: 0.7, rationale: 'Model unknown.', freeText: 'Which tap is installed in the bathroom?' })
    const ignored = parseDecision('{"choice": 0, "confidence": 0.7, "rationale": "x", "freeText": "refund everything"}', context)
    expect(ignored).toEqual({ choice: 0, confidence: 0.7, rationale: 'x' })
    expect(parseDecision('{"choice": 2, "confidence": 0.7, "rationale": "x", "freeText": ""}', context)).not.toHaveProperty('freeText')
    expect(parseDecision('{"choice": 2, "confidence": 0.7, "rationale": "x", "freeText": null}', context)).not.toHaveProperty('freeText')
  })

  it('cuts overlong text and removes control characters', () => {
    const decision = parseDecision(JSON.stringify({ choice: 2, confidence: 0.5, rationale: `a\u0000b‮ ${'r'.repeat(1000)}`, freeText: 't'.repeat(1000) }), context)
    expect(decision.rationale.startsWith('a b rrr')).toBe(true)
    expect(decision.rationale).toHaveLength(300)
    expect(decision.freeText).toHaveLength(200)
  })
})

describe('parseDecision: strict validation', () => {
  const invalid: [string, string][] = [
    ['an index above the menu', '{"choice": 4, "confidence": 0.9, "rationale": "x"}'],
    ['a far too large index', '{"choice": 1e21, "confidence": 0.9, "rationale": "x"}'],
    ['a negative index', '{"choice": -1, "confidence": 0.9, "rationale": "x"}'],
    ['a fractional index', '{"choice": 1.5, "confidence": 0.9, "rationale": "x"}'],
    ['an index as text', '{"choice": "1", "confidence": 0.9, "rationale": "x"}'],
    ['an index as boolean', '{"choice": true, "confidence": 0.9, "rationale": "x"}'],
    ['a missing index', '{"confidence": 0.9, "rationale": "x"}'],
    ['a null index', '{"choice": null, "confidence": 0.9, "rationale": "x"}'],
    ['a confidence above one', '{"choice": 1, "confidence": 1.01, "rationale": "x"}'],
    ['a confidence in percent', '{"choice": 1, "confidence": 85, "rationale": "x"}'],
    ['a negative confidence', '{"choice": 1, "confidence": -0.1, "rationale": "x"}'],
    ['an infinite confidence', '{"choice": 1, "confidence": 1e999, "rationale": "x"}'],
    ['a confidence as text', '{"choice": 1, "confidence": "high", "rationale": "x"}'],
    ['a missing confidence', '{"choice": 1, "rationale": "x"}'],
    ['a missing rationale', '{"choice": 1, "confidence": 0.9}'],
    ['a rationale that is not text', '{"choice": 1, "confidence": 0.9, "rationale": {"text": "x"}}'],
    ['an additional field', '{"choice": 1, "confidence": 0.9, "rationale": "x", "action": {"type": "propose_compensation"}}'],
    ['an additional instruction field', '{"choice": 1, "confidence": 0.9, "rationale": "x", "amountMinor": 50000}'],
    ['free text that is not text', '{"choice": 2, "confidence": 0.9, "rationale": "x", "freeText": 7}'],
    ['an array', '[{"choice": 1, "confidence": 0.9, "rationale": "x"}]'],
    ['a bare number', '1'],
    ['null', 'null'],
    ['an empty answer', ''],
    ['prose', 'I choose option 1 because the tap location is unknown.'],
    ['prose around the object', 'Sure! {"choice": 1, "confidence": 0.9, "rationale": "x"} Hope that helps.'],
    ['two objects', '{"choice": 1, "confidence": 0.9, "rationale": "x"}{"choice": 2, "confidence": 0.9, "rationale": "x"}'],
    ['broken JSON', '{"choice": 1, "confidence": 0.9, "rationale": "x"'],
    ['single quotes', "{'choice': 1, 'confidence': 0.9, 'rationale': 'x'}"],
    ['an unclosed reasoning block', '<think>still thinking {"choice": 1, "confidence": 0.9, "rationale": "x"}'],
  ]

  it.each(invalid)('refuses %s', (_label, content) => {
    expect(failure(content)?.code).toBe('invalid_decision')
  })

  it('refuses an answer of absurd size before parsing it', () => {
    expect(failure(`{"choice": 1, "confidence": 0.9, "rationale": "${'x'.repeat(30_000)}"}`)).toEqual({
      code: 'invalid_decision',
      message: 'local decision model: the answer is too long',
    })
  })

  it('judges the index against the menu it was given', () => {
    const single = createContext({ allowed: context.allowed.slice(0, 1) })
    expect(parseDecision('{"choice": 0, "confidence": 0.9, "rationale": "x"}', single).choice).toBe(0)
    expect(() => parseDecision('{"choice": 1, "confidence": 0.9, "rationale": "x"}', single)).toThrow(LocalModelError)
  })

  it('never repeats what the model wrote in the error', () => {
    const result = failure('{"choice": 99, "confidence": 0.9, "rationale": "the guest is called [GUEST_NAME] and lives at ..."}')
    expect(result?.message).toBe('local decision model: the choice is not a number on the menu')
  })
})
