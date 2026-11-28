import { describe, expect, it } from 'vitest'
import { asId, type CaseId, type CaseState, type IsoTime, type PolicySubject, type PolicyVerdict, type ReservationId, type TicketId, type TicketState } from '@core/contracts'
import { policyApi } from './index'
import { caseFixture, eur, inputFixture, millisAfter, reservationFixture, rulesFixture, ticketFixture, workReport, type InputOptions } from './policy.fixtures'

/*
 * "Fix first, compensate second": with money.fixFirst, a compensation and the move propose_compensation are
 * denied until the case is resolved, the stay has ended or a ticket of the case shows a fix underway.
 */

const COMPENSATION: PolicySubject = { kind: 'compensation', ruleId: 'comp_rule', amount: eur(1000), category: 'hot_water' }
const PROPOSE: PolicySubject = { kind: 'agent_action', action: { type: 'propose_compensation', ruleId: 'comp_rule' } }

function withFixFirst(fixFirst: boolean) {
  const rules = rulesFixture()
  rules.money.fixFirst = fixFirst
  return rules
}

function judge(subject: PolicySubject, options: InputOptions = {}): PolicyVerdict {
  return policyApi.evaluate(inputFixture(subject, { rules: withFixFirst(true), ...options }))
}

/** Both subjects give the same answer on fix first. */
function bothOutcomes(options: InputOptions = {}): [PolicyVerdict['outcome'], PolicyVerdict['outcome']] {
  return [judge(COMPENSATION, options).outcome, judge(PROPOSE, options).outcome]
}

describe('fix first: nothing has happened yet', () => {
  it('denies the compensation and the move to propose it, with money.fix_first', () => {
    expect(judge(COMPENSATION)).toMatchObject({ outcome: 'deny', ruleIds: ['money.fix_first'] })
    expect(judge(PROPOSE)).toMatchObject({ outcome: 'deny', ruleIds: ['money.fix_first'] })
  })

  it('does nothing when the rules switch it off', () => {
    expect(judge(COMPENSATION, { rules: withFixFirst(false) }).outcome).toBe('allow')
    expect(judge(PROPOSE, { rules: withFixFirst(false) }).outcome).toBe('allow')
  })

  it('applies unless the rules switch it off explicitly', () => {
    const rules = withFixFirst(true)
    Reflect.deleteProperty(rules.money, 'fixFirst')
    expect(bothOutcomes({ rules })).toEqual(['deny', 'deny'])
  })

  it('leaves the other moves alone', () => {
    for (const action of [{ type: 'propose_plan' }, { type: 'resolve' }, { type: 'ask_guest', factKey: 'x' }] as const) {
      expect(judge({ kind: 'agent_action', action }).outcome).toBe('allow')
    }
  })

  it('is checked before the amount, so a threat of a bad review changes nothing either', () => {
    expect(judge({ ...COMPENSATION, amount: eur(0) }).ruleIds).toEqual(['money.fix_first'])
  })
})

describe('fix first: when compensation is open', () => {
  it('once the case is resolved', () => {
    expect(bothOutcomes({ case: caseFixture({ status: 'resolved' }) })).toEqual(['allow', 'allow'])
  })

  it('not when only a stale copy of the case says it is resolved', () => {
    const reopenedInWorld = caseFixture({ status: 'open' })
    const input = inputFixture(COMPENSATION, { rules: withFixFirst(true), case: reopenedInWorld })
    const staleResolved: CaseState = { ...reopenedInWorld, status: 'resolved' }
    expect(policyApi.evaluate({ ...input, case: staleResolved }).outcome).toBe('deny')
  })

  it('once the stay has ended: at check-out and after it', () => {
    const checkOut = reservationFixture().checkOut
    expect(bothOutcomes({ now: checkOut })).toEqual(['allow', 'allow'])
    expect(bothOutcomes({ now: millisAfter(checkOut, 1) })).toEqual(['allow', 'allow'])
    expect(bothOutcomes({ now: millisAfter(checkOut, -1) })).toEqual(['deny', 'deny'])
  })

  it('once the guest has checked out early', () => {
    expect(bothOutcomes({ reservation: reservationFixture({ status: 'checked_out' }) })).toEqual(['allow', 'allow'])
  })

  it('not on the strength of another reservation that has ended', () => {
    const other = reservationFixture({ id: asId<ReservationId>('res_2'), status: 'checked_out' })
    expect(judge(PROPOSE, { reservation: other }).outcome).toBe('deny')
  })

  it('not when the check-out time cannot be read', () => {
    expect(bothOutcomes({ reservation: reservationFixture({ checkOut: asId<IsoTime>('not a time') }) })).toEqual(['deny', 'deny'])
  })
})

describe('fix first: tickets of the case', () => {
  const UNDERWAY: TicketState['status'][] = ['dispatched', 'accepted', 'scheduled', 'awaiting_follow_up', 'done_unconfirmed']
  const NOT_YET: TicketState['status'][] = ['open', 'dispatching', 'declined']

  it.each(UNDERWAY)('opens compensation once a ticket is %s', (status) => {
    expect(bothOutcomes({ tickets: [ticketFixture(status)] })).toEqual(['allow', 'allow'])
  })

  it.each(NOT_YET)('keeps it closed while the only ticket is %s', (status) => {
    expect(bothOutcomes({ tickets: [ticketFixture(status)] })).toEqual(['deny', 'deny'])
  })

  it('counts a closed ticket only if work was reported on it', () => {
    expect(bothOutcomes({ tickets: [ticketFixture('closed', { closedReason: 'cancelled' })] })).toEqual(['deny', 'deny'])
    expect(bothOutcomes({ tickets: [ticketFixture('closed', { closedReason: 'guest_confirmed', reports: [workReport('done')] })] })).toEqual(['allow', 'allow'])
  })

  it('finds the ticket from either side of the link', () => {
    const listedOnCase = caseFixture({ ticketIds: [asId<TicketId>('ticket_1')] })
    expect(bothOutcomes({ case: listedOnCase, tickets: [ticketFixture('dispatched', { caseIds: [] })] })).toEqual(['allow', 'allow'])
    expect(bothOutcomes({ tickets: [ticketFixture('dispatched')] })).toEqual(['allow', 'allow'])
  })

  it('does not count a ticket of another case', () => {
    const foreign = ticketFixture('dispatched', { id: asId<TicketId>('ticket_9'), caseIds: [asId<CaseId>('case_9')] })
    expect(bothOutcomes({ tickets: [foreign] })).toEqual(['deny', 'deny'])
  })

  it('opens compensation when one of several tickets is underway', () => {
    const tickets = [ticketFixture('declined'), ticketFixture('scheduled', { id: asId<TicketId>('ticket_2') })]
    expect(bothOutcomes({ tickets })).toEqual(['allow', 'allow'])
  })
})

describe('fix first: together with the other rules', () => {
  it('lets the limits decide once a fix is underway', () => {
    const tickets = [ticketFixture('dispatched')]
    expect(judge({ ...COMPENSATION, amount: eur(5001) }, { tickets })).toMatchObject({ outcome: 'needs_staff_approval', ruleIds: ['money.auto_limit_case'] })
  })

  it('denies before a category a person always handles goes to a person', () => {
    const fire = caseFixture({ category: 'gas_or_fire' })
    expect(judge({ ...COMPENSATION, category: 'gas_or_fire' }, { case: fire })).toMatchObject({ outcome: 'deny', ruleIds: ['money.fix_first'] })
    // The move itself is closed by the always-human rule, which is named instead.
    expect(judge(PROPOSE, { case: fire })).toMatchObject({ outcome: 'deny', ruleIds: ['action.always_human'] })
  })
})
