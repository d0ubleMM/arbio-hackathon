import { describe, expect, it } from 'vitest'
import type { CaseId, EventId, EventPayload, FactsAsserted, IsoTime, KnowledgeStored } from '@core/contracts'
import { asId } from '@core/contracts'
import { knowledgeApi } from './index'
import {
  GLOBAL,
  HOFGARTEN,
  KANALBLICK_LOFT,
  LOFT_31,
  PENTHOUSE,
  STAFF,
  STUDIO_11,
  TOP_3,
  TOP_7_EARLY,
  TOP_7_LATE,
  TestLog,
  buildingScope,
  directory,
  euro,
  payloads,
  reportedFact,
  staffFact,
  unitScope,
} from './test-world'

const FEE_RULE = 'early_checkin.fee_rule'
const FREE_FROM_NOON = 'Kostenlos ab 12:00, sobald die Reinigung fertig ist'

function stored(events: EventPayload[]): KnowledgeStored[] {
  return events.filter((event): event is KnowledgeStored => event.type === 'knowledge.stored')
}
function asserted(events: EventPayload[]): FactsAsserted[] {
  return events.filter((event): event is FactsAsserted => event.type === 'facts.asserted')
}

/** S06: Familie Weber asks to check in early at Hofgarten Top 7; nobody knows whether that costs extra. */
function earlyCheckinQuestion(log: TestLog): { caseId: CaseId; questionId: ReturnType<TestLog['ask']> } {
  const caseId = log.openCase('case-weber', TOP_7_EARLY, 'early_checkin')
  const questionId = log.ask('q-fee', [caseId], { kind: 'unit_attribute', attributeKey: FEE_RULE, unitId: TOP_7_EARLY.unitId }, { knowledgeKey: FEE_RULE })
  return { caseId, questionId }
}

describe('react: staff answers stored as facts', () => {
  it('S06 Hofgarten Top 7: the fee rule is stored as confirmed unit knowledge and flows back into the waiting case', () => {
    const log = new TestLog()
    const { caseId, questionId } = earlyCheckinQuestion(log)

    const events = payloads(log.answer(questionId, { value: FREE_FROM_NOON, store: { as: 'fact', scope: unitScope(TOP_7_EARLY) } }))

    expect(stored(events)).toEqual([
      expect.objectContaining({
        kind: 'fact',
        key: FEE_RULE,
        value: FREE_FROM_NOON,
        scope: unitScope(TOP_7_EARLY),
        author: { kind: 'staff', staffId: STAFF },
        trust: 'confirmed',
        sourceQuestionId: questionId,
      }),
    ])
    expect(stored(events)[0]).not.toHaveProperty('supersedes')
    expect(asserted(events)).toEqual([
      {
        type: 'facts.asserted',
        caseId,
        source: 'staff_answer',
        assertions: [{ key: FEE_RULE, value: FREE_FROM_NOON, provenance: 'staff_stated', at: '2026-11-28T09:00:00.000Z' }],
      },
    ])
    expect(log.world.cases[caseId]?.facts[FEE_RULE]?.provenance).toBe('staff_stated')
    expect(knowledgeApi.lookupAttribute(log.world, TOP_7_EARLY.unitId, FEE_RULE, directory)).toEqual({ value: FREE_FROM_NOON, source: 'knowledge' })
  })

  it('S06: an answer for the whole Hofgarten house also reaches the early check-in at Top 3, but not Kanalblick or resolved cases', () => {
    const log = new TestLog()
    const { caseId, questionId } = earlyCheckinQuestion(log)
    const top3 = log.openCase('case-top3', TOP_3, 'early_checkin')
    const kanalblick = log.openCase('case-kanalblick', KANALBLICK_LOFT, 'early_checkin')
    const resolved = log.openCase('case-resolved', TOP_3, 'early_checkin')
    log.append({ type: 'case.resolved', caseId: resolved, confirmedBy: 'staff' })
    const lateCheckout = log.openCase('case-tom', TOP_7_LATE, 'late_checkout')

    const events = payloads(log.answer(questionId, { value: FREE_FROM_NOON, store: { as: 'fact', scope: buildingScope(HOFGARTEN) } }))

    expect(stored(events).map((event) => event.scope)).toEqual([buildingScope(HOFGARTEN)])
    expect(asserted(events).map((event) => event.caseId)).toEqual([caseId, top3])
    expect(asserted(events).map((event) => event.caseId)).not.toContain(kanalblick)
    expect(asserted(events).map((event) => event.caseId)).not.toContain(lateCheckout)
  })

  it('S06: a case in scope that already knows the fact is left alone', () => {
    const log = new TestLog()
    const { caseId, questionId } = earlyCheckinQuestion(log)
    const top3 = log.openCase('case-top3', TOP_3, 'early_checkin')
    log.append({
      type: 'facts.asserted',
      caseId: top3,
      source: 'lookup',
      assertions: [{ key: FEE_RULE, value: '30 € Gebühr', provenance: 'system', at: asId<IsoTime>('2026-11-28T08:30:00.000Z') }],
    })

    const events = payloads(log.answer(questionId, { value: FREE_FROM_NOON, store: { as: 'fact', scope: buildingScope(HOFGARTEN) } }))

    expect(asserted(events).map((event) => event.caseId)).toEqual([caseId])
  })

  it('S06: a confirmed entry with another value gives a conflict, stores nothing, and still answers the waiting case', () => {
    const log = new TestLog()
    const existing = log.store(staffFact(FEE_RULE, '30 € Gebühr vor 14:00', unitScope(TOP_7_EARLY), 'kn-fee'))
    const { caseId, questionId } = earlyCheckinQuestion(log)

    const events = payloads(log.answer(questionId, { value: FREE_FROM_NOON, store: { as: 'fact', scope: unitScope(TOP_7_EARLY) } }))

    expect(events[0]).toEqual({
      type: 'knowledge.conflict_detected',
      key: FEE_RULE,
      scope: unitScope(TOP_7_EARLY),
      existingId: existing,
      incomingValue: FREE_FROM_NOON,
      questionId,
    })
    expect(stored(events)).toEqual([])
    expect(asserted(events).map((event) => event.caseId)).toEqual([caseId])
    expect(knowledgeApi.resolve(log.world, FEE_RULE, { unitId: TOP_7_EARLY.unitId }, directory)?.id).toBe(existing)
  })

  it('S02 Lindenhof Studio 11: a staff answer that carries a code is neither stored nor copied into the case', () => {
    const log = new TestLog()
    const caseId = log.openCase('case-lock', STUDIO_11, 'access')
    const questionId = log.ask('q-keybox', [caseId], { kind: 'unit_attribute', attributeKey: 'lock.backup.key_storage', unitId: STUDIO_11.unitId })

    const events = log.answer(questionId, { value: 'Schlüsselkasten am Hoftor, Code 2580', store: { as: 'fact', scope: unitScope(STUDIO_11) } })

    expect(events).toEqual([])
    expect(knowledgeApi.resolve(log.world, 'lock.backup.key_storage', { unitId: STUDIO_11.unitId }, directory)).toBeUndefined()
  })

  it('S06: the same answer delivered twice stores one entry', () => {
    const log = new TestLog()
    const { questionId } = earlyCheckinQuestion(log)
    log.answer(questionId, { value: FREE_FROM_NOON, store: { as: 'fact', scope: unitScope(TOP_7_EARLY) } })
    const first = log.events.find((event) => event.payload.type === 'question.answered')
    if (first === undefined) throw new Error('expected the answer')
    const again = { ...first, id: asId<EventId>('evt-again'), seq: log.events.length + 1 }
    log.events.push(again)
    log.world = log.deps.state.apply(log.world, again)

    expect(log.react(again)).toEqual([])
  })

  it('S06: the same value as the confirmed entry is neither a conflict nor a second entry', () => {
    const log = new TestLog()
    log.store(staffFact(FEE_RULE, FREE_FROM_NOON, unitScope(TOP_7_EARLY), 'kn-fee'))
    const { questionId } = earlyCheckinQuestion(log)

    const events = payloads(log.answer(questionId, { value: `  ${FREE_FROM_NOON.toUpperCase()} `, store: { as: 'fact', scope: unitScope(TOP_7_EARLY) } }))

    expect(events.map((event) => event.type)).toEqual(['facts.asserted'])
  })

  it('S10 Hofgarten Penthouse: a staff answer on the heating system supersedes a craftsman’s report', () => {
    const log = new TestLog()
    const reported = log.store(reportedFact('heating.scope', 'building', unitScope(PENTHOUSE), 'kn-reported'))
    const caseId = log.openCase('case-penthouse', PENTHOUSE, 'heating')
    const questionId = log.ask('q-heating', [caseId], { kind: 'unit_attribute', attributeKey: 'heating.scope', unitId: PENTHOUSE.unitId })

    const events = payloads(log.answer(questionId, { value: 'unit', store: { as: 'fact', scope: unitScope(PENTHOUSE) } }))

    expect(stored(events)).toEqual([expect.objectContaining({ trust: 'confirmed', value: 'unit', supersedes: reported })])
    expect(log.world.knowledge[reported]?.retired).toBe(true)
    expect(log.world.cases[caseId]?.facts['heating.scope']?.value).toBe('unit')
  })

  it('S10 Hofgarten Penthouse: an answer outside the enum options is stored but not asserted into the case', () => {
    const log = new TestLog()
    const caseId = log.openCase('case-penthouse', PENTHOUSE, 'heating')
    const questionId = log.ask('q-heating', [caseId], { kind: 'unit_attribute', attributeKey: 'heating.scope', unitId: PENTHOUSE.unitId })

    const events = payloads(log.answer(questionId, { value: 'Fußbodenheizung und Klimaanlage', store: { as: 'fact', scope: unitScope(PENTHOUSE) } }))

    expect(events.map((event) => event.type)).toEqual(['knowledge.stored'])
  })

  it('S06: a case-only answer is not stored but still reaches the case that asked', () => {
    const log = new TestLog()
    const { caseId, questionId } = earlyCheckinQuestion(log)

    const events = payloads(log.answer(questionId, { value: 'Diesmal ausnahmsweise kostenlos', store: { as: 'fact', scope: { level: 'case' } } }))

    expect(stored(events)).toEqual([])
    expect(asserted(events).map((event) => event.caseId)).toEqual([caseId])
  })

  it('does nothing for an answer without a value, or for a second answer to a closed question', () => {
    const log = new TestLog()
    const { questionId } = earlyCheckinQuestion(log)
    expect(log.answer(questionId, { store: { as: 'fact', scope: unitScope(TOP_7_EARLY) } })).toEqual([])
    expect(log.answer(questionId, { value: FREE_FROM_NOON, store: { as: 'fact', scope: unitScope(TOP_7_EARLY) } })).toEqual([])
  })

  it('does not mutate the world or the event', () => {
    const log = new TestLog()
    const { questionId } = earlyCheckinQuestion(log)
    const envelope = log.append({
      type: 'question.answered',
      questionId,
      staffId: STAFF,
      via: 'text',
      answerText: FREE_FROM_NOON,
      understoodAs: FREE_FROM_NOON,
      value: FREE_FROM_NOON,
      store: { as: 'fact', scope: unitScope(TOP_7_EARLY) },
    })
    const before = JSON.stringify({ world: log.world, envelope })
    log.react(envelope)
    expect(JSON.stringify({ world: log.world, envelope })).toBe(before)
  })
})

describe('react: decisions stored as precedents', () => {
  it('S01 Lindenhof Loft 31: an approved heating compensation becomes a precedent with the amount in cents', () => {
    const log = new TestLog()
    const caseId = log.openCase('case-anna', LOFT_31, 'heating')
    const questionId = log.ask('q-comp', [caseId], { kind: 'compensation', ruleId: 'comp_heating_per_night' }, { amount: euro(4500) })

    const events = payloads(log.answer(questionId, { decision: 'approve', amount: euro(4500), store: { as: 'precedent', scope: GLOBAL } }))

    expect(events).toEqual([
      expect.objectContaining({
        type: 'knowledge.stored',
        kind: 'precedent',
        key: 'compensation.heating',
        value: 4500,
        scope: GLOBAL,
        trust: 'confirmed',
        author: { kind: 'staff', staffId: STAFF },
        sourceQuestionId: questionId,
        note: 'comp_heating_per_night: genehmigt 45,00 €',
      }),
    ])
  })

  it('S01: a rejection is stored as 0', () => {
    const log = new TestLog()
    const caseId = log.openCase('case-anna', LOFT_31, 'heating')
    const questionId = log.ask('q-comp', [caseId], { kind: 'compensation', ruleId: 'comp_heating_per_night' }, { amount: euro(4500) })

    const events = payloads(log.answer(questionId, { decision: 'reject', store: { as: 'precedent', scope: GLOBAL } }))

    expect(events).toEqual([expect.objectContaining({ key: 'compensation.heating', value: 0, note: 'comp_heating_per_night: abgelehnt' })])
  })

  it('S01: without an amount on question or answer, an approval is not a precedent', () => {
    const log = new TestLog()
    const caseId = log.openCase('case-anna', LOFT_31, 'heating')
    const questionId = log.ask('q-comp', [caseId], { kind: 'compensation', ruleId: 'comp_heating_per_night' })

    expect(log.answer(questionId, { decision: 'approve', store: { as: 'precedent', scope: GLOBAL } })).toEqual([])
  })

  it('S06 Hofgarten Top 7: an approved late check-out becomes an "approval.system_action" precedent', () => {
    const log = new TestLog()
    const caseId = log.openCase('case-tom', TOP_7_LATE, 'late_checkout')
    const questionId = log.ask('q-late', [caseId], { kind: 'system_action', ruleId: 'grant_late_checkout' })

    const events = payloads(log.answer(questionId, { decision: 'approve', store: { as: 'precedent', scope: buildingScope(HOFGARTEN) } }))

    expect(events).toEqual([
      expect.objectContaining({ kind: 'precedent', key: 'approval.system_action', value: true, scope: buildingScope(HOFGARTEN), note: 'genehmigt' }),
    ])
  })

  it('stores no precedent for store.as none or a case-only decision', () => {
    const log = new TestLog()
    const caseId = log.openCase('case-anna', LOFT_31, 'heating')
    const first = log.ask('q-1', [caseId], { kind: 'compensation', ruleId: 'comp_heating_per_night' }, { amount: euro(4500) })
    const second = log.ask('q-2', [caseId], { kind: 'compensation', ruleId: 'comp_heating_per_night' }, { amount: euro(4500) })

    expect(log.answer(first, { decision: 'approve', store: { as: 'none', scope: GLOBAL } })).toEqual([])
    expect(log.answer(second, { decision: 'approve', store: { as: 'precedent', scope: { level: 'case' } } })).toEqual([])
  })
})

describe('react: free knowledge questions', () => {
  it('S14 Hofgarten: a free question with a knowledge key is stored for everyone, without touching cases', () => {
    const log = new TestLog()
    const caseId = log.openCase('case-laura', TOP_3, 'item_request')
    const questionId = log.ask('q-free', [caseId], { kind: 'free' }, { knowledgeKey: 'checkin.late_self_checkin', scopeHint: GLOBAL })

    const events = payloads(log.answer(questionId, { value: true, store: { as: 'fact', scope: GLOBAL } }))

    expect(events).toEqual([expect.objectContaining({ type: 'knowledge.stored', key: 'checkin.late_self_checkin', value: true, scope: GLOBAL })])
  })
})
