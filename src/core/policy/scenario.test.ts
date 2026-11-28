import { describe, expect, it } from 'vitest'
import {
  asId,
  type Actor,
  type BuildingId,
  type CaseId,
  type ContractorId,
  type EffectId,
  type EventEnvelope,
  type EventId,
  type EventPayload,
  type IsoTime,
  type Money,
  type PolicySubject,
  type PolicyVerdict,
  type TicketId,
  type UnitId,
  type WorldState,
} from '@core/contracts'
import { stateApi } from '@core/state'
import { policyApi } from './index'
import { RESERVATION_ID, T0, eur, millisAfter, minutesAfter, reservationFixture, rulesFixture } from './policy.fixtures'

/*
 * The policy against worlds folded by the real state module: one reservation (1,000.00 EUR, hard cap
 * 300.00 EUR, 50.00 EUR per case, 150.00 EUR per reservation) with a heating and a hot water case, fix first on.
 */

const HEATING = asId<CaseId>('case_heating')
const HOT_WATER = asId<CaseId>('case_hot_water')
const TICKET = asId<TicketId>('ticket_boiler')
const UNIT = asId<UnitId>('unit_1')
const BUILDING = asId<BuildingId>('building_1')
const AGENT: Actor = { kind: 'agent', component: 'decision' }

const rules = (() => {
  const base = rulesFixture()
  base.money.fixFirst = true
  return base
})()
const reservation = reservationFixture()

class Log {
  private readonly events: EventEnvelope[] = []

  add(at: IsoTime, ...payloads: EventPayload[]): this {
    for (const payload of payloads) {
      const seq = this.events.length + 1
      this.events.push({ id: asId<EventId>(`event_${seq}`), seq, at, actor: AGENT, payload })
    }
    return this
  }

  world(): WorldState {
    return stateApi.replay(this.events)
  }
}

function openCase(log: Log, caseId: CaseId, category: string): void {
  log.add(
    T0,
    { type: 'case.opened', caseId, reservationId: RESERVATION_ID, unitId: UNIT, buildingId: BUILDING, channel: 'web', language: 'de', source: 'guest' },
    { type: 'case.classified', caseId, playbookId: category, category, confidence: 0.9, model: { provider: 'mock', model: 'mock' } },
    { type: 'guest.message_received', caseId, messageId: asId('message_' + caseId), via: 'chat', text: 'Ich möchte eine Erstattung.', mediaIds: [] },
  )
}

/** What the decision module does with an allow verdict: propose, decide by policy, offer, and the guest accepts. */
function grant(log: Log, caseId: CaseId, ruleId: string, amount: Money, at: IsoTime, verdict: PolicyVerdict): void {
  log.add(
    at,
    { type: 'compensation.proposed', caseId, ruleId, kind: 'refund', requested: amount, policy: verdict },
    { type: 'compensation.decided', caseId, ruleId, approved: true, amount, by: 'policy' },
    { type: 'compensation.offered', caseId, ruleId, amount },
    { type: 'compensation.answered', caseId, ruleId, accepted: true },
  )
}

function dispatchTicket(log: Log, caseId: CaseId, at: IsoTime): void {
  const contractorId = asId<ContractorId>('contractor_1')
  log.add(
    at,
    {
      type: 'ticket.created',
      ticketId: TICKET,
      caseIds: [caseId],
      scope: { level: 'unit', unitId: UNIT, buildingId: BUILDING },
      team: 'maintenance',
      category: 'hot_water',
      title: 'Boiler',
      guestLabel: 'Ein Techniker schaut sich den Boiler an',
      priority: 'high',
      needsAccess: true,
      brief: { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
      derivedFrom: { playbookId: 'hot_water', playbookVersion: 1, workRuleId: 'repair_boiler' },
      dedupeKey: 'unit:unit_1|hot_water|repair_boiler',
    },
    { type: 'ticket.dispatch_requested', ticketId: TICKET, contractorId, effectId: asId<EffectId>('effect_1') },
    { type: 'ticket.dispatched', ticketId: TICKET, contractorId, channelMessageId: 'wamid.1' },
  )
}

function judge(world: WorldState, caseId: CaseId, subject: PolicySubject, now: IsoTime): PolicyVerdict {
  const caseState = world.cases[caseId]
  if (caseState === undefined) throw new Error(`no case ${caseId}`)
  return policyApi.evaluate({ subject, case: caseState, reservation, world, rules, now })
}

const compensation = (amountMinor: number, category: string): PolicySubject => ({ kind: 'compensation', ruleId: 'comp', amount: eur(amountMinor), category })

describe('scenario: two cases of one reservation, folded by the state module', () => {
  it('opens compensation only once the heating case is resolved, then counts its grant against the reservation', () => {
    const log = new Log()
    openCase(log, HEATING, 'heating')
    openCase(log, HOT_WATER, 'hot_water')

    // Fix first: nothing is resolved, dispatched or over yet.
    expect(judge(log.world(), HEATING, compensation(5000, 'heating'), T0)).toMatchObject({ outcome: 'deny', ruleIds: ['money.fix_first'] })

    log.add(minutesAfter(T0, 60), { type: 'case.resolved', caseId: HEATING, confirmedBy: 'guest' })
    const resolved = log.world()
    const heatingVerdict = judge(resolved, HEATING, compensation(5000, 'heating'), minutesAfter(T0, 61))
    expect(heatingVerdict).toMatchObject({ outcome: 'allow' })
    grant(log, HEATING, 'heating_comp', eur(5000), minutesAfter(T0, 61), heatingVerdict)

    const afterGrant = log.world()
    expect(stateApi.compensationGranted(afterGrant, { reservationId: RESERVATION_ID })).toEqual(eur(5000))
    // The same case has used its 50.00 EUR.
    expect(judge(afterGrant, HEATING, compensation(1, 'heating'), minutesAfter(T0, 62))).toMatchObject({ outcome: 'needs_staff_approval', ruleIds: ['money.auto_limit_case'] })

    // The hot water case waits for its own fix, then has its own 50.00 EUR.
    expect(judge(afterGrant, HOT_WATER, compensation(5000, 'hot_water'), minutesAfter(T0, 62)).ruleIds).toEqual(['money.fix_first'])
    dispatchTicket(log, HOT_WATER, minutesAfter(T0, 70))
    const dispatched = log.world()
    expect(dispatched.tickets[TICKET]?.status).toBe('dispatched')
    expect(judge(dispatched, HOT_WATER, compensation(5000, 'hot_water'), minutesAfter(T0, 71))).toMatchObject({ outcome: 'allow' })
  })

  it('sums every case of the reservation for the reservation limit, as the state module does', () => {
    const log = new Log()
    openCase(log, HEATING, 'heating')
    openCase(log, HOT_WATER, 'hot_water')
    log.add(T0, { type: 'case.resolved', caseId: HEATING, confirmedBy: 'guest' })
    dispatchTicket(log, HOT_WATER, T0)

    // Staff approved 120.00 EUR in the heating case, above the agent's own limits.
    const staffApproved: PolicyVerdict = { outcome: 'needs_staff_approval', approverTeam: 'guest_experience', ruleIds: ['money.auto_limit_case'], reasons: ['test'] }
    grant(log, HEATING, 'heating_comp', eur(12_000), T0, staffApproved)
    const world = log.world()
    expect(stateApi.compensationGranted(world, { reservationId: RESERVATION_ID })).toEqual(eur(12_000))

    // 30.00 EUR of the 150.00 EUR are left on the reservation.
    expect(judge(world, HOT_WATER, compensation(3000, 'hot_water'), T0).outcome).toBe('allow')
    expect(judge(world, HOT_WATER, compensation(3001, 'hot_water'), T0)).toMatchObject({
      outcome: 'needs_staff_approval',
      approverTeam: 'guest_experience',
      ruleIds: ['money.auto_limit_reservation'],
    })
  })

  it('frees the limit again when the guest declines an offer', () => {
    const log = new Log()
    openCase(log, HEATING, 'heating')
    log.add(T0, { type: 'case.resolved', caseId: HEATING, confirmedBy: 'guest' })
    log.add(
      T0,
      { type: 'compensation.proposed', caseId: HEATING, ruleId: 'heating_comp', kind: 'refund', requested: eur(5000), policy: { outcome: 'allow', ruleIds: [], reasons: ['test'] } },
      { type: 'compensation.decided', caseId: HEATING, ruleId: 'heating_comp', approved: true, amount: eur(5000), by: 'policy' },
      { type: 'compensation.offered', caseId: HEATING, ruleId: 'heating_comp', amount: eur(5000) },
    )
    expect(judge(log.world(), HEATING, compensation(1, 'heating'), T0).outcome).toBe('needs_staff_approval')
    log.add(T0, { type: 'compensation.answered', caseId: HEATING, ruleId: 'heating_comp', accepted: false })
    expect(judge(log.world(), HEATING, compensation(5000, 'heating'), T0).outcome).toBe('allow')
  })

  it('accepts a one-time code up to the minute it expires, and asks again after a reopened request', () => {
    const log = new Log()
    openCase(log, HOT_WATER, 'hot_water')
    const consent: PolicySubject = { kind: 'guest_consent', purpose: 'entry_consent' }
    expect(judge(log.world(), HOT_WATER, consent, T0)).toMatchObject({ outcome: 'needs_guest_verification', verification: 'entry_consent' })

    log.add(T0, { type: 'verification.requested', caseId: HOT_WATER, purpose: 'entry_consent', channel: 'sms', effectId: asId<EffectId>('effect_v') })
    expect(judge(log.world(), HOT_WATER, consent, T0).outcome).toBe('needs_guest_verification')
    log.add(minutesAfter(T0, 2), { type: 'verification.completed', caseId: HOT_WATER, purpose: 'entry_consent', ok: true, attempts: 1 })
    const passed = log.world()
    expect(judge(passed, HOT_WATER, consent, minutesAfter(T0, 32)).outcome).toBe('allow')
    expect(judge(passed, HOT_WATER, consent, millisAfter(minutesAfter(T0, 32), 1)).outcome).toBe('needs_guest_verification')

    // A new request replaces the pass: the old code no longer counts.
    log.add(minutesAfter(T0, 10), { type: 'verification.requested', caseId: HOT_WATER, purpose: 'entry_consent', channel: 'sms', effectId: asId<EffectId>('effect_w') })
    expect(judge(log.world(), HOT_WATER, consent, minutesAfter(T0, 11)).outcome).toBe('needs_guest_verification')
  })
})
