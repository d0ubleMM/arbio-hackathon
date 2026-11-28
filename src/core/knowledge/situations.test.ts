import { describe, expect, it } from 'vitest'
import type { MessageId, RuleProposed } from '@core/contracts'
import { asId } from '@core/contracts'
import { knowledgeApi } from './index'
import { GARDEN_02, GLOBAL, KANALBLICK_LOFT, KOWALCZYK, LOFT_31, TestLog, directory, euro, payloads, unitScope } from './test-world'

/** End to end through the module on Arbio's data: every produced event is stored and the next step reads the world. */
describe('situations end to end', () => {
  it('S01 Lindenhof Loft 31: Kowalczyk’s report teaches the flat, the next case starts with it, and approvals above the limit become a rule', () => {
    const log = new TestLog()
    const anna = log.openCase('case-anna', LOFT_31, 'heating')
    const ticketId = log.ticket('tkt-boiler', [anna], { level: 'unit', unitId: LOFT_31.unitId, buildingId: LOFT_31.buildingId }, 'heating')

    const learned = log.appendAndReact(
      {
        type: 'ticket.work_reported',
        ticketId,
        contractorId: KOWALCZYK,
        outcome: 'done',
        details: {
          cause: 'Zündelektrode verschlissen',
          learned: [
            // Already in the unit data: skipped.
            { attributeKey: 'boiler.description', value: 'Vaillant ecoTEC, installed 2009' },
            { attributeKey: 'boiler.ignition_electrode', value: 'Neu seit 28.11.2026' },
          ],
        },
        sourceMessageId: asId<MessageId>('msg-kowalczyk'),
        confidence: 0.9,
      },
      { kind: 'contractor', contractorId: KOWALCZYK },
    )
    expect(payloads(learned)).toEqual([expect.objectContaining({ type: 'knowledge.stored', key: 'boiler.ignition_electrode', trust: 'reported', sourceTicketId: ticketId })])
    expect(knowledgeApi.lookupAttribute(log.world, LOFT_31.unitId, 'boiler.ignition_electrode', directory)).toEqual({ value: 'Neu seit 28.11.2026', source: 'knowledge' })
    expect(knowledgeApi.lookupAttribute(log.world, LOFT_31.unitId, 'boiler.description', directory)?.source).toBe('unit_data')
    // Garden Flat 02 has its own boiler: the flat's knowledge does not leak to the neighbour.
    expect(knowledgeApi.lookupAttribute(log.world, GARDEN_02.unitId, 'boiler.ignition_electrode', directory)).toBeUndefined()

    for (const [n, amountMinor] of [[1, 6000], [2, 7500], [3, 6000]] as const) {
      const questionId = log.ask(`q-comp-${n}`, [anna], { kind: 'compensation', ruleId: 'comp_heating_per_night' }, { amount: euro(amountMinor) })
      log.answer(questionId, { decision: 'approve', amount: euro(amountMinor), store: { as: 'precedent', scope: GLOBAL } })
    }
    const proposals = payloads(log.appendAll(knowledgeApi.proposeRules(log.world, log.deps)).map((event) => ({ actor: event.actor, payload: event.payload })))
    expect(proposals).toEqual([
      expect.objectContaining<Partial<RuleProposed>>({ type: 'rule.proposed', effect: { kind: 'auto_approve_compensation', category: 'heating', max: euro(6000) } }),
    ])
    expect(knowledgeApi.proposeRules(log.world, log.deps)).toEqual([])
    expect(knowledgeApi.list(log.world, directory).map((row) => row.scopeLabel)).toContain('Lindenhof Loft 31 · Lindenhof (Back building)')
  })

  it('S05/S09 Kanalblick Loft: the unknown router model is asked once, answered once, and reaches both waiting wifi cases', () => {
    const log = new TestLog()
    const first = log.openCase('case-wifi-1', KANALBLICK_LOFT, 'wifi')
    const second = log.openCase('case-wifi-2', KANALBLICK_LOFT, 'wifi')
    expect(knowledgeApi.lookupAttribute(log.world, KANALBLICK_LOFT.unitId, 'equipment.router.model', directory)).toBeUndefined()

    const scope = unitScope(KANALBLICK_LOFT)
    const bundleKey = knowledgeApi.bundleKey({ kind: 'knowledge', knowledgeKey: 'equipment.router.model', topic: 'Which router is in the Loft?', scope })
    const questionId = log.ask('q-router', [first], { kind: 'unit_attribute', attributeKey: 'equipment.router.model', unitId: KANALBLICK_LOFT.unitId }, { bundleKey, knowledgeKey: 'equipment.router.model' })
    // The second case finds the open question instead of asking again.
    const again = knowledgeApi.bundleKey({ kind: 'knowledge', knowledgeKey: 'equipment.router.model', topic: 'Router model Kanalblick Loft?', scope })
    expect(knowledgeApi.findOpenQuestion(log.world, again)?.id).toBe(questionId)
    log.append({ type: 'question.case_added', questionId, caseId: second })

    const events = payloads(log.answer(questionId, { value: 'FRITZ!Box 7590', store: { as: 'fact', scope } }))

    expect(events).toEqual([
      expect.objectContaining({ type: 'knowledge.stored', key: 'equipment.router.model', trust: 'confirmed', scope }),
      expect.objectContaining({ type: 'facts.asserted', caseId: first, assertions: [expect.objectContaining({ key: 'wifi.router_model', value: 'FRITZ!Box 7590', provenance: 'staff_stated' })] }),
      expect.objectContaining({ type: 'facts.asserted', caseId: second }),
    ])
    expect(log.world.cases[second]?.facts['wifi.router_model']?.value).toBe('FRITZ!Box 7590')
    expect(knowledgeApi.findOpenQuestion(log.world, bundleKey)).toBeUndefined()
    expect(knowledgeApi.lookupAttribute(log.world, KANALBLICK_LOFT.unitId, 'equipment.router.model', directory)).toEqual({ value: 'FRITZ!Box 7590', source: 'knowledge' })
  })
})
