import { describe, expect, it } from 'vitest'
import type { MessageId } from '@core/contracts'
import { asId } from '@core/contracts'
import { knowledgeApi } from './index'
import { GLOBAL, LOFT_31, STAFF, TestLog, WAGNER, deepFreeze, euro, payloads } from './test-world'

describe('purity', () => {
  it('Lindenhof Loft 31: reacting to a craftsman report works on a deep-frozen world and event', () => {
    const log = new TestLog()
    const caseId = log.openCase('case-tap', LOFT_31, 'tap')
    const ticketId = log.ticket('tkt-tap', [caseId], { level: 'unit', unitId: LOFT_31.unitId, buildingId: LOFT_31.buildingId }, 'tap')
    const envelope = log.append({
      type: 'ticket.work_reported',
      ticketId,
      contractorId: WAGNER,
      outcome: 'done',
      details: { learned: [{ attributeKey: 'equipment.bathroom_tap.model', value: 'Grohe Eurosmart' }] },
      sourceMessageId: asId<MessageId>('msg-1'),
      confidence: 0.9,
    })

    const events = knowledgeApi.react(deepFreeze(log.world), deepFreeze(envelope), log.deps)

    expect(payloads(events).map((event) => event.type)).toEqual(['knowledge.stored'])
  })

  it('S01: proposeRules works on a deep-frozen world', () => {
    const log = new TestLog()
    for (const n of [1, 2, 3]) {
      const caseId = log.openCase(`case-${n}`, LOFT_31, 'heating')
      const questionId = log.ask(`q-${n}`, [caseId], { kind: 'compensation', ruleId: 'comp_heating_per_night' }, { amount: euro(6000) })
      log.answer(questionId, { decision: 'approve', amount: euro(6000), store: { as: 'precedent', scope: GLOBAL } })
    }

    expect(knowledgeApi.proposeRules(deepFreeze(log.world), log.deps)).toHaveLength(1)
  })

  it('ignores events it does not handle', () => {
    const log = new TestLog()
    const envelope = log.append({ type: 'knowledge.retired', knowledgeId: asId('kn-x'), staffId: STAFF, reason: 'x' })
    expect(knowledgeApi.react(log.world, envelope, log.deps)).toEqual([])
  })
})
