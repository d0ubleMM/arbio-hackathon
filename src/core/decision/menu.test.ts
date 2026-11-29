import { describe, expect, it } from 'vitest'
import { RESERVED_FACTS, asId } from '@core/contracts'
import type { AgentAction, CaseHistoryImported, EventPayload, StaffId, TicketId } from '@core/contracts'
import { seedReference } from '@data/seed'
import { allowedActions } from './menu'
import { execute } from './execute'
import { globalFactSpecs } from './facts'
import { CASE_1, HOFGARTEN_7, KANALBLICK_12, S01, STUDIO_11, WorldBuilder, makeDeps } from './test-support'

const actions = (builder: WorldBuilder, deps = makeDeps()): AgentAction[] => allowedActions(builder.world(), CASE_1, deps).map(entry => entry.action)

/** The way out on every menu. A handover for low confidence is the engine's fallback, never a menu entry. */
const TAIL: AgentAction[] = [{ type: 'ask_backoffice', kind: 'other' }]

function importedHistory(): CaseHistoryImported {
  const history = seedReference.history[S01.reservationId] ?? []
  return {
    type: 'case.history_imported',
    caseId: CASE_1,
    source: 'channel_manager',
    messages: history.map(m => ({ at: m.at, from: m.from, ...(m.sentBy === undefined ? {} : { sentBy: m.sentBy }), text: m.text, attachments: m.attachments })),
  }
}

/** S01 as it stands at 10:00: imported from the channel manager, classified as heating. */
function s01Imported(): WorldBuilder {
  return new WorldBuilder().openCase({ ref: S01, source: 'import', channel: 'channel_manager' }).add(importedHistory()).classify('heating')
}

/** What a perception model reads out of Anna's messages up to 09:11. */
const S01_FACTS_AT_TEN = {
  'heating.status': 'all_cold',
  'heating.error_code': 'F.28',
  'heating.boiler_display': 'error_code',
  'household.small_child': true,
  'heating.reset_tried_today': true,
  'heating.restored': false,
  'heating.room_temperature_c': 15,
  'heating.interim_heat_enough': false,
}

describe('globalFactSpecs', () => {
  it('lists the reserved facts every guest message is read for, with English descriptions', () => {
    const specs = globalFactSpecs()
    expect(specs.map(spec => spec.key)).toEqual([RESERVED_FACTS.requestsCompensation, RESERVED_FACTS.nightsAffected])
    expect(specs.map(spec => spec.type)).toEqual(['boolean', 'number'])
    for (const spec of specs) expect(spec.description.length).toBeGreaterThan(40)
  })
})

describe('menu at each stage of S01 (Lindenhof Loft 31, Vaillant boiler shows F.28)', () => {
  it('S01: classified, nothing read yet: ask what the heating does, then a photo, then whether it works', () => {
    expect(actions(s01Imported())).toEqual([
      { type: 'ask_guest', factKey: 'heating.status' },
      { type: 'request_media', purpose: 'device_error' },
      { type: 'ask_guest', factKey: 'heating.restored' },
      ...TAIL,
    ])
  })

  it('S01: a guest who already sent a photo is not asked for one again', () => {
    const builder = new WorldBuilder()
      .openCase({ ref: S01 })
      .guestSays('No heating, see the photo of the boiler.', S01.reservationId)
      .classify('heating')
      .add({ type: 'guest.media_received', caseId: CASE_1, mediaId: asId('media_1'), kind: 'photo', origin: 'guest', mime: 'image/jpeg', bytes: 1000, sha256: 'x', capturedLive: false })
    expect(actions(builder).map(action => action.type)).not.toContain('request_media')
  })

  it('S01: F.28 on the display and no reset yet: the one reset is offered, no photo is asked for', () => {
    const builder = s01Imported().facts({ 'heating.status': 'all_cold', 'heating.error_code': 'F.28', 'heating.boiler_display': 'error_code' })
    expect(actions(builder)).toEqual([
      { type: 'instruct_guest', stepId: 'reset_boiler_once' },
      { type: 'ask_guest', factKey: 'heating.restored' },
      ...TAIL,
    ])
  })

  it('S01: the reset was done once and F.28 came back: never a second reset; the heater and the plan', () => {
    const builder = s01Imported().facts({
      'heating.status': 'all_cold',
      'heating.error_code': 'F.28',
      'heating.boiler_display': 'error_code',
      'heating.reset_tried_today': true,
      'heating.restored': false,
      'household.small_child': true,
    })
    const menu = actions(builder)
    expect(menu).not.toContainEqual({ type: 'instruct_guest', stepId: 'reset_boiler_once' })
    expect(menu).toEqual([{ type: 'instruct_guest', stepId: 'use_electric_heater' }, { type: 'propose_plan' }, ...TAIL])
  })

  it('S01: at 10:00 with everything from the history known: the plan (urgent technician and a second heater)', () => {
    const deps = makeDeps()
    const builder = s01Imported().facts(S01_FACTS_AT_TEN)
    const menu = allowedActions(builder.world(), CASE_1, deps)
    expect(menu.map(entry => entry.action)).toEqual([{ type: 'propose_plan' }, ...TAIL])
    expect(menu[0]?.description).toContain('We send a heating technician as a priority')
    expect(menu[0]?.description).toContain('additional electric heater')
    expect(menu.map(entry => entry.acceptsFreeText)).toEqual([false, true])
  })

  it('no menu at any S01 stage offers the model a handover for low confidence (it is the engine fallback)', () => {
    const stages = [
      s01Imported(),
      s01Imported().facts({ 'heating.status': 'all_cold', 'heating.error_code': 'F.28', 'heating.boiler_display': 'error_code' }),
      s01Imported().facts(S01_FACTS_AT_TEN),
      new WorldBuilder().openCase({ ref: S01 }).guestSays('Hello', S01.reservationId),
    ]
    for (const builder of stages) expect(actions(builder)).not.toContainEqual({ type: 'handover', reason: 'low_confidence' })
  })

  it('S01: facts known from the imported history are not asked again', () => {
    const menu = actions(s01Imported().facts(S01_FACTS_AT_TEN))
    const asked = menu.flatMap(action => (action.type === 'ask_guest' ? [action.factKey] : []))
    expect(asked).toEqual([])
  })

  it('S01: once the plan is proposed on the same facts it is not proposed again; a changed fact makes a new one', () => {
    const deps = makeDeps()
    const builder = s01Imported().facts(S01_FACTS_AT_TEN)
    builder.addAll(execute(builder.world(), CASE_1, { type: 'propose_plan' }, deps))
    builder.guestSays('ok', S01.reservationId)
    expect(actions(builder, deps)).not.toContainEqual({ type: 'propose_plan' })
    builder.facts({ 'repair.expected_fix': 'not_today', 'guest.wants_to_move': true })
    expect(actions(builder, deps)).toContainEqual({ type: 'propose_plan' })
  })

  it('S01: the technician is dispatched and the guest then requests compensation', () => {
    const deps = makeDeps()
    const builder = s01Imported().facts(S01_FACTS_AT_TEN)
    builder.addAll(execute(builder.world(), CASE_1, { type: 'propose_plan' }, deps))
    const plan = builder.world().cases[CASE_1]?.plan
    if (plan === undefined) throw new Error('no plan')
    builder.add({ type: 'plan.confirmed', caseId: CASE_1, planId: plan.planId, version: plan.version, answers: { access: 'guest_present' } })
    builder.facts({ 'heating.status': 'all_cold', 'heating.restored': false }, 'guest_confirmed')
    // Before anyone is on the way, money is not on the menu.
    expect(actions(builder, deps).map(action => action.type)).not.toContain('propose_compensation')
    dispatchTicket(builder)
    // A dispatched ticket puts the case in waiting_contractor; the guest's next message gives the turn back.
    expect(actions(builder, deps)).toEqual([])
    builder.guestSays('Thank you.', S01.reservationId)
    expect(actions(builder, deps).map(action => action.type)).not.toContain('propose_compensation')
    builder.guestSays('Can I get a refund for last night?', S01.reservationId)
    expect(actions(builder, deps)).toContainEqual({ type: 'propose_compensation', ruleId: 'comp_heating_per_night' })
  })

  it('S01: with only the dispatched technician left, the agent waits on the contractor', () => {
    const deps = makeDeps()
    const builder = s01Imported().facts(S01_FACTS_AT_TEN)
    builder.addAll(execute(builder.world(), CASE_1, { type: 'propose_plan' }, deps))
    const plan = builder.world().cases[CASE_1]?.plan
    if (plan === undefined) throw new Error('no plan')
    builder.add({ type: 'plan.confirmed', caseId: CASE_1, planId: plan.planId, version: plan.version, answers: {} })
    dispatchTicket(builder)
    builder.add({ type: 'compensation.proposed', caseId: CASE_1, ruleId: 'comp_heating_per_night', kind: 'refund', requested: { amountMinor: 2950, currency: 'EUR' }, policy: { outcome: 'deny', ruleIds: [], reasons: [] } })
    builder.guestSays('Any news?', S01.reservationId)
    expect(actions(builder, deps)).toEqual([{ type: 'wait', on: 'contractor' }, ...TAIL])
  })

  it('S01: work reported done: check with the guest; the guest says it works: resolve', () => {
    const deps = makeDeps()
    const builder = s01Imported().facts(S01_FACTS_AT_TEN)
    builder.addAll(execute(builder.world(), CASE_1, { type: 'propose_plan' }, deps))
    const plan = builder.world().cases[CASE_1]?.plan
    if (plan === undefined) throw new Error('no plan')
    builder.add({ type: 'plan.confirmed', caseId: CASE_1, planId: plan.planId, version: plan.version, answers: {} })
    dispatchTicket(builder)
    reportDone(builder)
    expect(actions(builder, deps)).toContainEqual({ type: 'check_resolution' })
    builder.addAll(execute(builder.world(), CASE_1, { type: 'check_resolution' }, deps))
    builder.add({ type: 'resolution.reported', caseId: CASE_1, worked: true })
    const menu = actions(builder, deps)
    expect(menu).toContainEqual({ type: 'resolve' })
    expect(menu).not.toContainEqual({ type: 'check_resolution' })
  })
})

const T1 = asId<TicketId>('ticket_t1')

function reportDone(builder: WorldBuilder): void {
  builder.add({
    type: 'ticket.work_reported', ticketId: T1, contractorId: asId('ctr-test'), outcome: 'done',
    details: { workDone: 'Ignition electrode replaced' }, sourceMessageId: asId('msg-x'), confidence: 0.9,
  })
}

describe('guest decisions when the last field job is finished', () => {
  const amount = { amountMinor: 2950, currency: 'EUR' } as const
  const refundRule = 'comp_heating_per_night'
  const guestDecisions: EventPayload[] = [
    { type: 'plan.proposed', caseId: CASE_1, planId: asId('separate-plan'), version: 1, understanding: [],
      steps: [{ id: 'towels', kind: 'dispatch', label: 'Bring fresh towels' }], asks: [], basedOnFacts: [], findingMediaIds: [] },
    { type: 'verification.requested', caseId: CASE_1, purpose: 'entry_consent', channel: 'sms', effectId: asId('entry-code') },
    { type: 'human.offered', caseId: CASE_1, reason: 'agent_choice' },
    { type: 'live.session_offered', caseId: CASE_1, reason: 'guest_requested', openPoints: ['Show the door'] },
  ]

  it.each(guestDecisions)('preserves the open $type decision even on an unclassified case', decision => {
    const builder = new WorldBuilder().openCase({ ref: S01 }).guestSays('The heating is broken', S01.reservationId)
    dispatchTicket(builder)
    builder.add(decision)
    reportDone(builder)
    expect(builder.world().cases[CASE_1]?.status).toBe('open')
    expect(actions(builder)).toEqual([])
    if (decision.type === 'plan.proposed') {
      builder.add({ type: 'plan.confirmed', caseId: CASE_1, planId: decision.planId, version: decision.version, answers: {} })
      expect(actions(builder)).toEqual([{ type: 'check_resolution' }])
    }
  })

  it.each(['accepted', 'declined', 'rejected'] as const)('resumes the repair check after a %s refund without a playbook', status => {
    const builder = new WorldBuilder().openCase({ ref: S01 }).guestSays('I want a refund.', S01.reservationId)
    dispatchTicket(builder)
    if (status === 'rejected') {
      builder.add({ type: 'compensation.decided', caseId: CASE_1, ruleId: refundRule, approved: false, amount, by: 'policy' })
      reportDone(builder)
    } else {
      builder.add({ type: 'compensation.offered', caseId: CASE_1, ruleId: refundRule, amount })
      reportDone(builder)
      expect(actions(builder)).toEqual([])
      builder.add({ type: 'compensation.answered', caseId: CASE_1, ruleId: refundRule, accepted: status === 'accepted' })
    }
    expect(actions(builder)).toEqual([{ type: 'check_resolution' }])
  })

  it.each([false, true])('keeps a new refund request actionable with an outstanding plan: %s', pendingPlan => {
    const builder = s01Imported().facts(S01_FACTS_AT_TEN, 'guest_confirmed')
    dispatchTicket(builder)
    if (pendingPlan) builder.add(guestDecisions[0]!)
    builder.guestSays('Can I get a refund for last night?', S01.reservationId)
    builder.add({ type: 'agent.message_sent', caseId: CASE_1, messageId: asId('crew-update'), kind: 'status',
      text: 'The technician is on the way.', relatesTo: { ticketId: T1 } })
    reportDone(builder)
    const menu = actions(builder)
    expect(menu).toContainEqual({ type: 'propose_compensation', ruleId: refundRule })
    expect(menu).not.toContainEqual({ type: 'check_resolution' })
    if (pendingPlan) expect(builder.world().cases[CASE_1]?.plan?.status).toBe('proposed')
  })

  it('uses the order of the guest message and the plan when their timestamps coincide', () => {
    const builder = new WorldBuilder().openCase({ ref: S01 })
    dispatchTicket(builder)
    const at = builder.now()
    builder.at(at).guestSays('The heating is broken', S01.reservationId)
    builder.at(at).add(guestDecisions[0]!)
    reportDone(builder)
    expect(actions(builder)).toEqual([])
    builder.at(at).guestSays('There is also water coming from the tap.', S01.reservationId)
    expect(actions(builder)).toContainEqual({ type: 'handover', reason: 'no_playbook' })
  })

  it.each(['heating', 'wifi'])('a successful %s self-help step cannot finish a dispatched visit', playbook => {
    const deps = makeDeps()
    const builder = new WorldBuilder().openCase({ ref: S01 }).classify(playbook)
    dispatchTicket(builder)
    builder.add({ type: 'self_help.attempted', caseId: CASE_1, stepId: 'reset', attempt: 1, via: 'chat' })
      .add({ type: 'self_help.result', caseId: CASE_1, stepId: 'reset', worked: true, via: 'guest_report' })
    expect(actions(builder, deps)).not.toContainEqual({ type: 'check_resolution' })
    expect(execute(builder.world(), CASE_1, { type: 'check_resolution' }, deps)).toEqual([])
    builder.add({ type: 'resolution.reported', caseId: CASE_1, worked: true })
    expect(actions(builder, deps)).not.toContainEqual({ type: 'resolve' })
    expect(execute(builder.world(), CASE_1, { type: 'resolve' }, deps)).toEqual([])
    expect(builder.world().tickets[T1]?.status).toBe('dispatched')
  })
})

function dispatchTicket(builder: WorldBuilder): void {
  builder.add({
    type: 'ticket.created',
    ticketId: T1,
    caseIds: [CASE_1],
    scope: { level: 'unit', unitId: S01.unitId, buildingId: S01.buildingId },
    team: 'maintenance',
    skill: 'heating',
    category: 'heating',
    title: 'URGENT: no heating',
    guestLabel: 'We send a heating technician as a priority',
    priority: 'emergency',
    needsAccess: true,
    brief: { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
    derivedFrom: { playbookId: 'heating', playbookVersion: 2, workRuleId: 'repair_boiler_urgent' },
    dedupeKey: 'unit:loft31|heating|repair_boiler_urgent',
  })
  builder.add({ type: 'ticket.dispatched', ticketId: T1, contractorId: asId('ctr-test'), channelMessageId: 'wamid-1' })
}

describe('a person takes over', () => {
  it('always-human playbook (gas or fire): exactly one handover, for safety', () => {
    const builder = new WorldBuilder().openCase({ ref: S01 }).guestSays('I smell gas in the kitchen', S01.reservationId).classify('gas_or_fire')
    expect(actions(builder)).toEqual([{ type: 'handover', reason: 'safety' }])
  })

  it('a category the policy lists as always human: exactly one handover', () => {
    const rules = { ...makeDeps().policyRules, alwaysHumanCategories: ['heating' as const] }
    const builder = s01Imported().facts(S01_FACTS_AT_TEN)
    expect(actions(builder, makeDeps({ policyRules: rules }))).toEqual([{ type: 'handover', reason: 'always_human' }])
  })

  it('S01: the playbook hands over when the guest booked a hotel herself', () => {
    const builder = s01Imported().facts({ ...S01_FACTS_AT_TEN, 'guest.booked_own_accommodation': true })
    expect(actions(builder)).toEqual([{ type: 'handover', reason: 'playbook_rule' }])
  })

  it('the guest asked for a person', () => {
    const builder = s01Imported().facts(S01_FACTS_AT_TEN).add({ type: 'human.requested', caseId: CASE_1 })
    const menu = actions(builder)
    // human.requested alone is handled by the reactions; an accepted offer or wantsHuman hands over here.
    expect(menu.length).toBeGreaterThan(0)
    builder.add({ type: 'facts.asserted', caseId: CASE_1, assertions: [], source: 'perception', wantsHuman: true })
    expect(actions(builder)).toEqual([{ type: 'handover', reason: 'guest_requested' }])
  })

  it('a level-1 signal offers a person once', () => {
    const builder = s01Imported().facts(S01_FACTS_AT_TEN).add({ type: 'signal.raised', caseId: CASE_1, signal: 'negative_tone', level: 1, evidence: 'tone' })
    expect(actions(builder)).toContainEqual({ type: 'offer_human' })
    builder.add({ type: 'human.offered', caseId: CASE_1, reason: 'negative_tone' }).add({ type: 'human.offer_answered', caseId: CASE_1, accepted: false })
    expect(actions(builder)).not.toContainEqual({ type: 'offer_human' })
  })
})

describe('no playbook', () => {
  it('one guest message: ask what the problem is', () => {
    const builder = new WorldBuilder().openCase({ ref: HOFGARTEN_7, language: 'de' }).guestSays('Hallo?', HOFGARTEN_7.reservationId).classify(null)
    expect(actions(builder)).toEqual([{ type: 'ask_guest', factKey: RESERVED_FACTS.problem }, ...TAIL])
  })

  it('two guest messages and still no playbook: one handover with reason no_playbook', () => {
    const builder = new WorldBuilder()
      .openCase({ ref: HOFGARTEN_7, language: 'de' })
      .guestSays('Hallo?', HOFGARTEN_7.reservationId)
      .guestSays('Es geht um etwas ganz anderes.', HOFGARTEN_7.reservationId)
      .classify(null)
    expect(actions(builder)).toEqual([{ type: 'handover', reason: 'no_playbook' }])
  })
})

describe('when it is not the agent’s turn', () => {
  it('waiting for the guest: empty menu', () => {
    const deps = makeDeps()
    const builder = s01Imported().facts(S01_FACTS_AT_TEN)
    builder.addAll(execute(builder.world(), CASE_1, { type: 'propose_plan' }, deps))
    expect(builder.world().cases[CASE_1]?.status).toBe('waiting_guest')
    expect(actions(builder, deps)).toEqual([])
  })

  it('taken over by staff: empty menu', () => {
    const builder = s01Imported().facts(S01_FACTS_AT_TEN).add({ type: 'case.taken_over', caseId: CASE_1, staffId: asId<StaffId>('staff-lena') })
    expect(actions(builder)).toEqual([])
  })

  it('an unknown case: empty menu', () => {
    expect(allowedActions(new WorldBuilder().world(), asId('nope'), makeDeps())).toEqual([])
  })
})

describe('self-help and the back office', () => {
  it('S01: a step whose unit attribute is unknown is not offered; the back office is asked for it once', () => {
    // Without an error code the thermostat step applies, and Loft 31 has no thermostat location on record.
    const builder = s01Imported().facts({ 'heating.status': 'all_cold', 'heating.boiler_display': 'normal' })
    const menu = actions(builder)
    expect(menu).not.toContainEqual({ type: 'instruct_guest', stepId: 'set_room_thermostat' })
    expect(menu).toContainEqual({ type: 'ask_backoffice', kind: 'knowledge', knowledgeKey: 'heating.thermostat.location' })

    const deps = makeDeps()
    builder.addAll(execute(builder.world(), CASE_1, { type: 'ask_backoffice', kind: 'knowledge', knowledgeKey: 'heating.thermostat.location' }, deps))
    builder.add({ type: 'question.withdrawn', questionId: asId('question_1'), reason: 'no_longer_needed' })
    expect(actions(builder, deps)).not.toContainEqual({ type: 'ask_backoffice', kind: 'knowledge', knowledgeKey: 'heating.thermostat.location' })
  })

  it('S01: once the back office stored the attribute, the step is offered', () => {
    const builder = s01Imported()
      .facts({ 'heating.status': 'all_cold', 'heating.boiler_display': 'normal' })
      .add({
        type: 'knowledge.stored',
        knowledgeId: asId('k1'),
        kind: 'fact',
        key: 'heating.thermostat.location',
        value: 'on the wall in the living room',
        scope: { level: 'unit', unitId: S01.unitId, buildingId: S01.buildingId },
        author: { kind: 'staff', staffId: asId<StaffId>('staff-lena') },
        trust: 'confirmed',
      })
    expect(actions(builder)).toContainEqual({ type: 'instruct_guest', stepId: 'set_room_thermostat' })
  })

  it('self-help stops at the policy’s maximum number of attempts per case', () => {
    const rules = { ...makeDeps().policyRules, selfHelp: { maxAttemptsPerCase: 1 } }
    const builder = s01Imported().facts({ 'heating.status': 'all_cold', 'heating.error_code': 'F.28', 'heating.boiler_display': 'error_code' })
    builder.add({ type: 'self_help.attempted', caseId: CASE_1, stepId: 'read_boiler_display', attempt: 1, via: 'chat' })
    builder.add({ type: 'self_help.result', caseId: CASE_1, stepId: 'read_boiler_display', worked: null, via: 'guest_report' })
    expect(actions(builder, makeDeps({ policyRules: rules })).map(action => action.type)).not.toContain('instruct_guest')
  })
})

describe('system actions', () => {
  it('Studio 11: a confirmed code problem at the apartment door offers the code resend', () => {
    const builder = new WorldBuilder()
      .openCase({ ref: STUDIO_11 })
      .guestSays('My code is not working on the keypad.', STUDIO_11.reservationId)
      .classify('access')
      .facts({ 'access.status': 'code_not_working', 'access.layer': 'apartment_door' }, 'guest_confirmed')
    expect(actions(builder)).toContainEqual({ type: 'run_system_action', ruleId: 'resend_personal_code' })
  })

  it('Studio 11: an inferred code problem is not enough for a system action', () => {
    const builder = new WorldBuilder()
      .openCase({ ref: STUDIO_11 })
      .guestSays('My code is not working on the keypad.', STUDIO_11.reservationId)
      .classify('access')
      .facts({ 'access.status': 'code_not_working', 'access.layer': 'apartment_door' })
    expect(actions(builder).map(action => action.type)).not.toContain('run_system_action')
  })
})

describe('proactive cases', () => {
  it('Kanalblick 1.2 double booking: nothing is said to the guest before a replacement is held', () => {
    const builder = new WorldBuilder()
      .openCase({ ref: KANALBLICK_12, source: 'proactive', channel: 'system', issueKey: 'double_booking:kanalblick-12' })
      .classify('double_booking')
      .facts({ 'double_booking.both_paid': true }, 'system')
    expect(actions(builder)).toEqual([{ type: 'wait', on: 'staff' }, ...TAIL])
    builder.facts({ 'double_booking.move_needed': true }, 'system')
    expect(actions(builder).map(action => action.type)).toEqual(['wait', 'ask_backoffice'])
  })

  it('S02: a guest arriving into the open heating outage is told the plan first, not asked about a heating they never saw', () => {
    const builder = new WorldBuilder()
      .openCase({ ref: STUDIO_11, source: 'proactive', channel: 'system', issueKey: 'heating_outage_at_arrival:studio-11' })
      .classify('heating')
      .facts({ 'heating.building_outage_at_arrival': true }, 'system')
    const menu = actions(builder)
    expect(menu[0]).toEqual({ type: 'propose_plan' })
    expect(menu.map(action => action.type)).not.toContain('ask_guest')
    expect(menu.map(action => action.type)).not.toContain('request_media')
  })

  it('a proactive issue no playbook covers goes to a person; the unaware guest is not asked what the problem is', () => {
    const builder = new WorldBuilder().openCase({ ref: KANALBLICK_12, source: 'proactive', channel: 'system', issueKey: 'unknown:x' })
    expect(actions(builder)).toEqual([{ type: 'handover', reason: 'no_playbook' }])
    const deps = makeDeps()
    const events = execute(builder.world(), CASE_1, { type: 'handover', reason: 'no_playbook' }, deps)
    expect(events.map(event => event.payload.type)).toEqual(['case.handed_over'])
  })

  it('Kanalblick 1.2 double booking: once a replacement is held, the plan with the one option is offered', () => {
    const builder = new WorldBuilder()
      .openCase({ ref: KANALBLICK_12, source: 'proactive', channel: 'system' })
      .classify('double_booking')
      .facts({ 'double_booking.both_paid': true, 'double_booking.move_needed': true, 'double_booking.replacement_held': true }, 'system')
    expect(actions(builder)).toContainEqual({ type: 'propose_plan' })
  })
})
