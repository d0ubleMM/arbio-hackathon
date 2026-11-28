import { describe, expect, it } from 'vitest'
import { asId, type PlanState, type TranscriptEntry } from './contracts'
import { compensationRequest, guestPlanSteps, guestRequestedCompensation } from './compensation-request'
import { caseFixture, T0 } from './policy/policy.fixtures'
import { CASE_1, S01, WorldBuilder, makeDeps } from './decision/test-support'
import { planBasis } from './decision/plan-basis'
import { viewOf } from './decision/case-view'
import { desiredForCase } from './reconciler/desired'

function turn(from: TranscriptEntry['from'], text: string): TranscriptEntry {
  return { id: asId('message'), from, text, at: T0, mediaIds: [] }
}

describe('a guest-initiated compensation request', () => {
  it.each([
    'Can we get the parking money back?',
    'Can I get something back for yesterday?',
    'We want to move to another apartment or get money back.',
    'I expect you to pay for it and refund my last night.',
    'I think 40% back is fair.',
    'I would like a partial refund.',
    'Refund me, please.',
    'Ich möchte eine Entschädigung.',
    'Könnten Sie mir bitte die Kosten erstatten?',
    'Erstatten Sie mir bitte den Betrag.',
    'Bekomme ich einen Teil des Geldes zurück?',
    'Je voudrais un remboursement partiel.',
    'Quiero que me devuelvan parte del dinero.',
    'Vorrei un rimborso parziale.',
  ])('recognises the guest’s request in %s', text => {
    expect(compensationRequest(text)).toBe(true)
  })

  it.each([
    'The heating is broken and it cost us 80 EUR for a heater.',
    'This is unacceptable. I am going to leave a review.',
    'Do you offer refunds?',
    'Can you explain the refund policy?',
    'I want to know if the fare is refundable.',
    'You promised me a refund two weeks ago.',
    'Another guest wants a refund.',
    'Where is my refund?',
    'Please repair the shower. I booked a non-refundable rate.',
    'We cannot take the alternative apartment.',
    'My coworker said “refund me.”',
    'My coworker said refund me.',
    'If you cannot fix it tomorrow, could you refund me?',
    'Could you refund me if the repair fails tomorrow?',
    'Ich möchte die Heizung reparieren lassen und mein Nachbar hat eine Erstattung erhalten.',
  ])('does not treat a mention or complaint as a claim in %s', text => {
    expect(compensationRequest(text)).toBeUndefined()
  })

  it('listens to the latest explicit guest position, including a change of mind in one turn', () => {
    const transcript = [
      turn('guest', 'It is cold.'),
      turn('staff', 'I will refund you.'),
      turn('automation', 'Please request a refund.'),
      turn('agent', 'I would like a refund.'),
    ]
    expect(guestRequestedCompensation({ transcript })).toBe(false)
    transcript.push({ ...turn('guest', 'Could I get a refund?'), via: 'voice', historical: true }, turn('guest', 'The cleaner has arrived.'))
    expect(guestRequestedCompensation({ transcript })).toBe(true)
    transcript.push(turn('guest', 'I wanted a repair. I do not need a refund.'))
    expect(guestRequestedCompensation({ transcript })).toBe(false)
    expect(compensationRequest('I do not need a refund. Actually, I would like a partial refund.')).toBe(true)
    expect(compensationRequest('Je ne veux pas de remboursement.')).toBe(false)
    expect(compensationRequest("Please don't refund me.")).toBe(false)
  })

  it('keeps legacy money steps out of an unrequested guest plan while keeping the repair', () => {
    const plan: PlanState = {
      planId: asId('plan'), version: 1, status: 'confirmed', proposedAt: T0, basedOnFacts: [], answers: {}, understanding: [], findingMediaIds: [], asks: [],
      steps: [{ id: 'repair', kind: 'dispatch', label: 'Repair the boiler' }, { id: 'money', kind: 'compensation', label: 'We will offer you a refund' }],
    }
    expect(guestPlanSteps(caseFixture({ transcript: [], plan }), undefined).map(step => step.id)).toEqual(['repair'])
  })

  it('keeps stay support owned after a declined move and derives refund work only after a real guest request', () => {
    const deps = makeDeps()
    const builder = new WorldBuilder().openCase({ ref: S01 }).classify('double_booking')
      .facts({ 'double_booking.replacement_held': true, 'guest.accepts_move': false, 'guest.requests_compensation': true }, 'guest_confirmed')
    const apply = () => {
      const world = builder.world()
      const view = viewOf(world, CASE_1, deps)!
      const work = planBasis(view, view.playbook!, view.case.facts).work
      expect(desiredForCase(world, view.case, deps).map(item => item.rule.id).sort()).toEqual(work.map(item => item.id).sort())
      return work.map(item => item.id)
    }
    expect(apply()).toContain('cancel_and_refund_stay_support')
    expect(apply()).not.toContain('cancel_and_refund')
    builder.guestSays('Please refund my unused nights.', S01.reservationId)
    expect(apply()).toContain('cancel_and_refund')
    builder.guestSays('I no longer want a refund.', S01.reservationId)
    expect(apply()).not.toContain('cancel_and_refund')
    expect(apply()).toContain('cancel_and_refund_stay_support')
  })
})
