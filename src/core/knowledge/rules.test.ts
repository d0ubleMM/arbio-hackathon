import { describe, expect, it } from 'vitest'
import type { EventId, RuleProposed } from '@core/contracts'
import { asId } from '@core/contracts'
import { knowledgeApi } from './index'
import { GARDEN_02, GLOBAL, LOFT_31, STAFF, TestLog, euro, payloads } from './test-world'
import type { Flat } from './test-world'

/** One approval question for a heating compensation, answered by the back office. */
function heatingDecision(log: TestLog, n: number, flat: Flat, decision: 'approve' | 'reject', amountMinor: number): void {
  const caseId = log.openCase(`case-${n}`, flat, 'heating')
  const questionId = log.ask(`q-${n}`, [caseId], { kind: 'compensation', ruleId: 'comp_heating_per_night' }, { amount: euro(amountMinor) })
  log.answer(questionId, { decision, amount: euro(amountMinor), store: { as: 'precedent', scope: GLOBAL } })
}

function proposed(log: TestLog): RuleProposed[] {
  return payloads(knowledgeApi.proposeRules(log.world, log.deps)).filter((event): event is RuleProposed => event.type === 'rule.proposed')
}

describe('proposeRules', () => {
  it('S01 Lindenhof back building: three approved heating compensations give one proposal capped at the smallest amount', () => {
    const log = new TestLog()
    heatingDecision(log, 1, LOFT_31, 'approve', 6000)
    heatingDecision(log, 2, GARDEN_02, 'approve', 8000)
    heatingDecision(log, 3, LOFT_31, 'approve', 7000)

    const proposals = proposed(log)

    expect(proposals).toHaveLength(1)
    const proposal = proposals[0]
    expect(proposal?.effect).toEqual({ kind: 'auto_approve_compensation', category: 'heating', max: euro(6000) })
    expect(proposal?.basedOn).toHaveLength(3)
    expect(proposal?.text).toBe(
      'Bei Heizungsausfall wurde 3-mal eine Entschädigung genehmigt (60,00 € bis 80,00 €) und nie abgelehnt: Darf ich solche Fälle ab jetzt bis 60,00 € selbst entscheiden?',
    )
  })

  it('S01: is idempotent, the same proposal is not made twice', () => {
    const log = new TestLog()
    for (const [n, amount] of [[1, 6000], [2, 6000], [3, 6000]] as const) heatingDecision(log, n, LOFT_31, 'approve', amount)

    const first = knowledgeApi.proposeRules(log.world, log.deps)
    expect(payloads(first)[0]).toEqual(expect.objectContaining({ text: expect.stringContaining('jedes Mal 60,00 €') }))
    log.appendAll(first)

    expect(knowledgeApi.proposeRules(log.world, log.deps)).toEqual([])
  })

  it('S01: a proposal the back office rejected is not made again', () => {
    const log = new TestLog()
    for (const n of [1, 2, 3]) heatingDecision(log, n, LOFT_31, 'approve', 7000)
    const [event] = log.appendAll(knowledgeApi.proposeRules(log.world, log.deps))
    if (event === undefined || event.payload.type !== 'rule.proposed') throw new Error('expected a proposal')
    log.append({ type: 'rule.decided', ruleProposalId: event.payload.ruleProposalId, staffId: STAFF, approved: false })

    expect(knowledgeApi.proposeRules(log.world, log.deps)).toEqual([])
  })

  it('S01: a lower approval later changes the effect and gives a new proposal', () => {
    const log = new TestLog()
    for (const n of [1, 2, 3]) heatingDecision(log, n, LOFT_31, 'approve', 7000)
    log.appendAll(knowledgeApi.proposeRules(log.world, log.deps))
    heatingDecision(log, 4, GARDEN_02, 'approve', 6000)

    expect(proposed(log).map((proposal) => proposal.effect)).toEqual([{ kind: 'auto_approve_compensation', category: 'heating', max: euro(6000) }])
  })

  it('S01: one rejection among the precedents blocks the proposal', () => {
    const log = new TestLog()
    heatingDecision(log, 1, LOFT_31, 'approve', 6000)
    heatingDecision(log, 2, GARDEN_02, 'reject', 9000)
    heatingDecision(log, 3, LOFT_31, 'approve', 6000)
    heatingDecision(log, 4, LOFT_31, 'approve', 6000)

    expect(proposed(log)).toEqual([])
  })

  it('S01: two approvals are not enough', () => {
    const log = new TestLog()
    heatingDecision(log, 1, LOFT_31, 'approve', 6000)
    heatingDecision(log, 2, GARDEN_02, 'approve', 6000)

    expect(proposed(log)).toEqual([])
  })

  it('counts precedents per category: approvals for heating and wifi do not add up', () => {
    const log = new TestLog()
    heatingDecision(log, 1, LOFT_31, 'approve', 6000)
    heatingDecision(log, 2, LOFT_31, 'approve', 6000)
    const caseId = log.openCase('case-wifi', LOFT_31, 'wifi')
    const questionId = log.ask('q-wifi', [caseId], { kind: 'compensation', ruleId: 'comp_wifi_outage' }, { amount: euro(6000) })
    log.answer(questionId, { decision: 'approve', amount: euro(6000), store: { as: 'precedent', scope: GLOBAL } })

    expect(knowledgeApi.precedents(log.world, 'compensation.wifi')).toHaveLength(1)
    expect(proposed(log)).toEqual([])
  })

  it('S01: approvals at or below what the agent may already grant (50,00 € per case) give no proposal', () => {
    const log = new TestLog()
    heatingDecision(log, 1, LOFT_31, 'approve', 4500)
    heatingDecision(log, 2, GARDEN_02, 'approve', 6000)
    heatingDecision(log, 3, LOFT_31, 'approve', 5000)

    expect(proposed(log)).toEqual([])
  })

  it('S01: once a rule up to 80,00 € is approved, a series that justifies only 60,00 € is not proposed', () => {
    const log = new TestLog()
    for (const n of [1, 2, 3]) heatingDecision(log, n, LOFT_31, 'approve', 8000)
    const [event] = log.appendAll(knowledgeApi.proposeRules(log.world, log.deps))
    if (event === undefined || event.payload.type !== 'rule.proposed') throw new Error('expected a proposal')
    log.append({ type: 'rule.decided', ruleProposalId: event.payload.ruleProposalId, staffId: STAFF, approved: true })
    heatingDecision(log, 4, GARDEN_02, 'approve', 6000)

    expect(proposed(log)).toEqual([])
  })

  it('S01: the same answer delivered twice is one precedent, so two decisions never look like three', () => {
    const log = new TestLog()
    heatingDecision(log, 1, LOFT_31, 'approve', 6000)
    heatingDecision(log, 2, GARDEN_02, 'approve', 6000)
    const caseId = log.openCase('case-3', LOFT_31, 'heating')
    const questionId = log.ask('q-3', [caseId], { kind: 'compensation', ruleId: 'comp_heating_per_night' }, { amount: euro(6000) })
    log.answer(questionId, { decision: 'approve', amount: euro(6000), store: { as: 'precedent', scope: GLOBAL } })
    const first = log.events.find((event) => event.payload.type === 'question.answered' && event.payload.questionId === questionId)
    if (first === undefined) throw new Error('expected the answer')
    // Same payload and same time, as a double tap under a fixed clock would give.
    const again = { ...first, id: asId<EventId>('evt-again'), seq: log.events.length + 1 }
    log.events.push(again)
    log.world = log.deps.state.apply(log.world, again)

    expect(log.react(again)).toEqual([])
    expect(knowledgeApi.precedents(log.world, 'compensation.heating')).toHaveLength(3)
  })

  it('S01: a second, different answer at the same moment is not taken for the recorded one', () => {
    const log = new TestLog()
    const caseId = log.openCase('case-1', LOFT_31, 'heating')
    const questionId = log.ask('q-1', [caseId], { kind: 'compensation', ruleId: 'comp_heating_per_night' }, { amount: euro(6000) })
    log.answer(questionId, { decision: 'approve', amount: euro(6000), store: { as: 'precedent', scope: GLOBAL } })
    const first = log.events.find((event) => event.payload.type === 'question.answered')
    if (first === undefined || first.payload.type !== 'question.answered') throw new Error('expected the answer')
    const other = { ...first, id: asId<EventId>('evt-other'), seq: log.events.length + 1, payload: { ...first.payload, decision: 'reject' as const } }
    log.events.push(other)
    log.world = log.deps.state.apply(log.world, other)

    expect(log.react(other)).toEqual([])
  })
})
