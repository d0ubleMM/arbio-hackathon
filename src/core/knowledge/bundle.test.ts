import { describe, expect, it } from 'vitest'
import type { KnowledgeScope } from '@core/contracts'
import { knowledgeApi, normaliseTopic } from './index'
import { GLOBAL, KANALBLICK_12, LOFT_31, STUDIO_11, TestLog, unitScope } from './test-world'

const loft31: KnowledgeScope = unitScope(LOFT_31)

describe('bundleKey', () => {
  it('S01 Lindenhof Loft 31: differently worded questions about the boiler model share one key', () => {
    const a = knowledgeApi.bundleKey({ kind: 'knowledge', topic: 'Which boiler model is installed in the loft?', scope: loft31 })
    const b = knowledgeApi.bundleKey({ kind: 'knowledge', topic: 'Loft – installed boiler model, which one??', scope: loft31 })
    expect(a).toBe(b)
    expect(a).toBe('knowledge|topic:boiler installed loft model|unit:unt-a80ad179fd0b')
  })

  it('S02 Lindenhof Studio 11: German wordings of the key box question share one key', () => {
    const a = knowledgeApi.bundleKey({ kind: 'knowledge', topic: 'Wo ist der Schlüsselkasten für Studio 11?', scope: unitScope(STUDIO_11) })
    const b = knowledgeApi.bundleKey({ kind: 'knowledge', topic: 'Schlüsselkasten Studio 11: wo bitte?', scope: unitScope(STUDIO_11) })
    expect(a).toBe(b)
  })

  it('S09 Kanalblick 1.2: a knowledge key wins over the topic text', () => {
    const scope = unitScope(KANALBLICK_12)
    const a = knowledgeApi.bundleKey({ kind: 'knowledge', knowledgeKey: 'equipment.router.model', topic: 'Which router is it?', scope })
    const b = knowledgeApi.bundleKey({ kind: 'knowledge', knowledgeKey: 'equipment.router.model', topic: 'Is the FRITZ!Box the right router?', scope })
    expect(a).toBe(b)
    expect(a).toBe('knowledge|key:equipment.router.model|unit:unt-467bd4d4d64f')
  })

  it('S09 Kanalblick 1.2: "doesn\u2019t work" and "does not work" are one topic, and still not "works"', () => {
    const scope = unitScope(KANALBLICK_12)
    const a = knowledgeApi.bundleKey({ kind: 'knowledge', topic: "The router doesn't work after the reset", scope })
    const b = knowledgeApi.bundleKey({ kind: 'knowledge', topic: 'Router does not work after reset?', scope })
    const c = knowledgeApi.bundleKey({ kind: 'knowledge', topic: 'The router doesn\u2019t work after the reset', scope })
    expect(a).toBe(b)
    expect(c).toBe(b)
    expect(knowledgeApi.bundleKey({ kind: 'knowledge', topic: 'Router works after reset', scope })).not.toBe(a)
    expect(normaliseTopic("We can't connect, I'm sure")).toBe(normaliseTopic('We can not connect, sure'))
  })

  it('topics of filler words only do not all fall into one bundle', () => {
    const scope = unitScope(KANALBLICK_12)
    expect(knowledgeApi.bundleKey({ kind: 'approval', topic: 'Darf ich das?', scope })).not.toBe(knowledgeApi.bundleKey({ kind: 'approval', topic: 'Kann man das?', scope }))
  })

  it('keeps different scopes, kinds and negations apart', () => {
    const topic = 'Is the washing machine working?'
    const base = knowledgeApi.bundleKey({ kind: 'knowledge', topic, scope: loft31 })
    expect(knowledgeApi.bundleKey({ kind: 'knowledge', topic, scope: GLOBAL })).not.toBe(base)
    expect(knowledgeApi.bundleKey({ kind: 'exception', topic, scope: loft31 })).not.toBe(base)
    expect(knowledgeApi.bundleKey({ kind: 'knowledge', topic: 'The washing machine is not working', scope: loft31 })).not.toBe(base)
  })

  it('normalises the topic: lower case, no punctuation, no filler, each word once, sorted', () => {
    expect(normaliseTopic('  The F.28 error -- the F.28 error, again!  ')).toBe('28 again error f')
    expect(normaliseTopic('Darf der Gast den Hund mitbringen?')).toBe('gast hund mitbringen')
    expect(normaliseTopic('?!')).toBe('')
  })
})

describe('findOpenQuestion', () => {
  it('finds the oldest open question with the bundle key and nothing once it is answered', () => {
    const log = new TestLog()
    const caseId = log.openCase('case-anna', LOFT_31, 'heating')
    const key = knowledgeApi.bundleKey({ kind: 'knowledge', knowledgeKey: 'equipment.boiler.model', topic: '', scope: loft31 })
    const subject = { kind: 'unit_attribute', attributeKey: 'equipment.boiler.model', unitId: LOFT_31.unitId } as const
    const first = log.ask('q-1', [caseId], subject, { bundleKey: key })
    log.ask('q-2', [caseId], subject, { bundleKey: key })
    log.ask('q-other', [caseId], subject, { bundleKey: 'something else' })

    expect(knowledgeApi.findOpenQuestion(log.world, key)?.id).toBe(first)
    log.append({ type: 'question.withdrawn', questionId: first, reason: 'answered_elsewhere' })
    expect(knowledgeApi.findOpenQuestion(log.world, key)?.id).toBe('q-2')
    expect(knowledgeApi.findOpenQuestion(log.world, 'missing')).toBeUndefined()
  })
})
