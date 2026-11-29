import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { AgentAction, CaseId, CoreDeps, EventType, NewEvent, PayloadOf, PolicyRules, TicketId } from '@core/contracts'
import { seedPolicyRules, seedReference } from '@data/seed'
import { execute } from './execute'
import { CASE_1, HOFGARTEN_7, KANALBLICK_12, S01, STUDIO_11, WorldBuilder, makeDeps } from './test-support'

const S01_FACTS_AT_TEN = {
  'heating.status': 'all_cold',
  'heating.error_code': 'F.28',
  'heating.boiler_display': 'error_code',
  'household.small_child': true,
  'heating.reset_tried_today': true,
  'heating.restored': false,
  'heating.interim_heat_enough': false,
}

const DAY = '2026-11-28T09:00:00.000Z' // 10:00 in Berlin
const EARLY_NIGHT = '2026-11-28T01:00:00.000Z' // 02:00 in Berlin
const LATE_NIGHT = '2026-11-28T22:30:00.000Z' // 23:30 in Berlin

function s01(language = 'en'): WorldBuilder {
  const history = seedReference.history[S01.reservationId] ?? []
  return new WorldBuilder()
    .openCase({ ref: S01, source: 'import', channel: 'channel_manager', language })
    .add({
      type: 'case.history_imported',
      caseId: CASE_1,
      source: 'channel_manager',
      messages: history.map(m => ({ at: m.at, from: m.from, ...(m.sentBy === undefined ? {} : { sentBy: m.sentBy }), text: m.text, attachments: m.attachments })),
    })
    .classify('heating')
    .facts(S01_FACTS_AT_TEN)
}

function payloads<T extends EventType>(events: NewEvent[], type: T): PayloadOf<T>[] {
  return events.map(event => event.payload).filter((p): p is PayloadOf<T> => p.type === type)
}

function only<T extends EventType>(events: NewEvent[], type: T): PayloadOf<T> {
  const found = payloads(events, type)
  if (found.length !== 1) throw new Error(`expected one ${type}, got ${found.length}`)
  const first = found[0]
  if (first === undefined) throw new Error('unreachable')
  return first
}

const guestTexts = (events: NewEvent[]): string[] => payloads(events, 'agent.message_sent').map(p => p.text)
const run = (builder: WorldBuilder, action: AgentAction, deps: CoreDeps = makeDeps(), freeText?: string): NewEvent[] =>
  execute(builder.world(), CASE_1, action, deps, freeText)

const T1 = asId<TicketId>('ticket_t1')

function dispatch(builder: WorldBuilder): WorldBuilder {
  return builder
    .add({
      type: 'ticket.created',
      ticketId: T1,
      caseIds: [CASE_1],
      scope: { level: 'unit', unitId: S01.unitId, buildingId: S01.buildingId },
      team: 'maintenance',
      category: 'heating',
      title: 'URGENT: no heating',
      guestLabel: 'We send a heating technician as a priority',
      priority: 'emergency',
      needsAccess: true,
      brief: { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
      derivedFrom: { playbookId: 'heating', playbookVersion: 2, workRuleId: 'repair_boiler_urgent' },
      dedupeKey: 'k',
    })
    .add({ type: 'ticket.dispatched', ticketId: T1, contractorId: asId('ctr-test'), channelMessageId: 'wamid-1' })
}

describe('guest moves', () => {
  it('S01: the first message of an imported case acknowledges the conversation so far', () => {
    const builder = new WorldBuilder()
      .openCase({ ref: S01, source: 'import', channel: 'channel_manager' })
      .add({ type: 'case.history_imported', caseId: CASE_1, source: 'channel_manager', messages: [{ at: '2026-11-28T06:48:00.000Z' as never, from: 'guest', text: 'No heating since the night.', attachments: [] }] })
      .classify('heating')
    const events = run(builder, { type: 'ask_guest', factKey: 'heating.status' })
    const message = only(events, 'agent.message_sent')
    expect(message.text).toBe('I have read your messages so far, so you do not need to repeat anything. What is the heating doing?')
    expect(message.kind).toBe('question')
    expect(message.relatesTo).toEqual({ factKey: 'heating.status' })
  })

  it('a guest case gets no introduction and German guests get German', () => {
    const builder = new WorldBuilder().openCase({ ref: HOFGARTEN_7, language: 'de' }).guestSays('Hallo?', HOFGARTEN_7.reservationId).classify(null)
    expect(guestTexts(run(builder, { type: 'ask_guest', factKey: 'case.problem' }))).toEqual([
      'Worum geht es? Beschreib das Problem bitte in ein, zwei Sätzen. Ein Foto hilft auch.',
    ])
  })

  it('an ask for a fact the playbook does not have produces nothing', () => {
    expect(run(s01(), { type: 'ask_guest', factKey: 'made.up' })).toEqual([])
    expect(run(s01(), { type: 'instruct_guest', stepId: 'made_up' })).toEqual([])
    expect(run(s01(), { type: 'run_system_action', ruleId: 'made_up' })).toEqual([])
    expect(run(s01(), { type: 'propose_compensation', ruleId: 'made_up' })).toEqual([])
  })

  it('S01: the electric-heater step is rendered with the unit attribute and counted as an attempt', () => {
    const builder = s01().facts({ 'heating.interim_heat_enough': null })
    const events = run(builder, { type: 'instruct_guest', stepId: 'use_electric_heater' })
    expect(only(events, 'self_help.attempted')).toMatchObject({ stepId: 'use_electric_heater', attempt: 1, via: 'chat' })
    const text = only(events, 'agent.message_sent').text
    expect(text).toContain('Cupboard in the hallway')
    expect(text).not.toContain('{{')
    expect(text).toContain('Please tell me afterwards whether it helped.')
  })

  it('S01: a step whose attribute is unknown is not sent; the back office is asked instead', () => {
    const builder = s01().facts({ 'heating.error_code': null, 'heating.boiler_display': 'normal' })
    const events = run(builder, { type: 'instruct_guest', stepId: 'set_room_thermostat' })
    expect(payloads(events, 'self_help.attempted')).toEqual([])
    expect(only(events, 'question.asked')).toMatchObject({ kind: 'knowledge', knowledgeKey: 'heating.thermostat.location' })
  })

  it('S01: request_media and offer_live_session ask the guest; the live offer carries the open points', () => {
    const builder = s01()
      .add({ type: 'guest.media_received', caseId: CASE_1, mediaId: asId('m1'), kind: 'photo', origin: 'guest', mime: 'image/jpeg', bytes: 1000, sha256: 'x', capturedLive: true })
      .add({
      type: 'media.analyzed',
      caseId: CASE_1,
      mediaId: asId('m1'),
      purpose: 'device_error',
      verdict: 'unclear',
      sameRoom: null,
      findings: [],
      comparedWith: [],
      openPoints: ['pressure gauge not visible'],
      model: { provider: 'test', model: 'test' },
    })
    expect(only(run(builder, { type: 'request_media', purpose: 'device_error' }), 'agent.message_sent').relatesTo).toEqual({ mediaPurpose: 'device_error' })
    const live = run(builder, { type: 'offer_live_session' })
    expect(only(live, 'live.session_offered')).toMatchObject({ reason: 'media_unclear', openPoints: ['pressure gauge not visible'] })
    expect(only(live, 'agent.message_sent').kind).toBe('question')
  })

  it('resolve needs the guest’s own report that it works', () => {
    expect(run(s01(), { type: 'resolve' })).toEqual([])
    const builder = s01().add({ type: 'resolution.reported', caseId: CASE_1, worked: true })
    const events = run(builder, { type: 'resolve' })
    expect(only(events, 'case.resolved').confirmedBy).toBe('guest')
    expect(only(events, 'agent.message_sent').kind).toBe('closing')
  })
})

describe('the plan (S01)', () => {
  it('S01: a repair plan covers the urgent technician, a second heater and entry consent', () => {
    const events = run(s01(), { type: 'propose_plan' })
    const plan = only(events, 'plan.proposed')
    expect(plan.version).toBe(1)
    expect(plan.steps.map(s => s.label)).toEqual([
      'We send a heating technician as a priority',
      'We bring you an additional electric heater for the meantime',
    ])
    expect(plan.steps.map(s => s.workRuleId)).toEqual(['repair_boiler_urgent', 'bring_extra_heater'])
    expect(plan.steps.map(s => s.label).join(' ')).not.toMatch(/€|EUR|\d+[.,]\d\d/)
    const access = plan.asks.find(ask => ask.kind === 'entry_consent')
    expect(access?.options?.map(option => option.label)).toContain('Only when I am there')
    expect(access?.options?.map(option => option.id)).toEqual(['guest_present', 'entry_consented'])
    const presence = plan.asks.find(ask => ask.kind === 'presence_window')
    expect(presence?.options?.[0]?.label).toBe('Today 10:00–12:00')
    expect(presence?.options?.[0]?.id).toBe('2026-11-28T09:00:00.000Z/2026-11-28T11:00:00.000Z')
    expect(plan.basedOnFacts).toEqual(expect.arrayContaining(['heating.status', 'heating.restored', 'heating.scope', 'household.small_child']))
    expect(plan.understanding).toContain('Heating: No radiator gets warm')
    expect(plan.understanding).toContain('The boiler display shows: F.28')
    expect(guestTexts(events)[0]).toMatch(/^I have read your messages so far/)
  })

  it('S01: in German, a second proposal is version 2', () => {
    const deps = makeDeps()
    const builder = s01('de')
    builder.addAll(run(builder, { type: 'propose_plan' }, deps))
    const plan = only(run(builder, { type: 'propose_plan' }, deps), 'plan.proposed')
    expect(plan.version).toBe(2)
    expect(plan.steps[0]?.label).toBe('Wir schicken vorrangig einen Heizungstechniker')
    expect(plan.asks[0]?.options?.[0]?.label).toBe('Nur wenn ich da bin')
    expect(plan.asks[1]?.options?.[0]?.label).toBe('Heute 10:00–12:00')
  })
})

describe('system actions', () => {
  function wifiCase(): WorldBuilder {
    return new WorldBuilder()
      .openCase({ ref: KANALBLICK_12 })
      .guestSays('I cannot join the wifi', KANALBLICK_12.reservationId)
      .classify('wifi')
      .facts({ 'wifi.status': 'cannot_join' }, 'guest_confirmed')
  }

  it('Kanalblick 1.2: Wi-Fi details again: allowed, requested with a new effect id and the verdict', () => {
    const events = run(wifiCase(), { type: 'run_system_action', ruleId: 'resend_wifi_credentials' })
    const requested = only(events, 'system_action.requested')
    expect(requested).toMatchObject({ action: 'share_wifi_credentials', ruleId: 'resend_wifi_credentials', effectId: 'effect_1' })
    expect(requested.policy.outcome).toBe('allow')
    expect(guestTexts(events)).toEqual([])
  })

  it('Studio 11: the door code needs a one-time code first (sms), and the guest is told why', () => {
    const builder = new WorldBuilder()
      .openCase({ ref: STUDIO_11 })
      .guestSays('My code is not working.', STUDIO_11.reservationId)
      .classify('access')
      .facts({ 'access.status': 'code_not_working', 'access.layer': 'apartment_door' }, 'guest_confirmed')
    const events = run(builder, { type: 'run_system_action', ruleId: 'resend_personal_code' })
    expect(only(events, 'verification.requested')).toMatchObject({ purpose: 'reveal_access_secret', channel: 'sms' })
    expect(payloads(events, 'system_action.requested')).toEqual([])
    expect(only(events, 'agent.message_sent').text).toContain('confirmation code by text message')
  })

  it('Kanalblick 1.2: an action that needs staff approval becomes an approval question for Guest Communication', () => {
    const rules: PolicyRules = { ...seedPolicyRules, systemActions: { ...seedPolicyRules.systemActions, share_wifi_credentials: { staffApproval: true } } }
    const events = run(wifiCase(), { type: 'run_system_action', ruleId: 'resend_wifi_credentials' }, makeDeps({ policyRules: rules }))
    const question = only(events, 'question.asked')
    expect(question).toMatchObject({ kind: 'approval', subject: { kind: 'system_action', ruleId: 'resend_wifi_credentials' }, team: 'guest_comms' })
    expect(question.options).toEqual(['Freigeben', 'Ablehnen'])
    expect(payloads(events, 'system_action.requested')).toEqual([])
  })

  it('Kanalblick 1.2: after staff approved it, the action runs', () => {
    const rules: PolicyRules = { ...seedPolicyRules, systemActions: { ...seedPolicyRules.systemActions, share_wifi_credentials: { staffApproval: true } } }
    const deps = makeDeps({ policyRules: rules })
    const builder = wifiCase()
    builder.addAll(run(builder, { type: 'run_system_action', ruleId: 'resend_wifi_credentials' }, deps))
    builder.add({
      type: 'question.answered',
      questionId: asId('question_1'),
      staffId: asId('staff-lena'),
      via: 'tap',
      answerText: 'Freigeben',
      understoodAs: 'approved',
      decision: 'approve',
      store: { as: 'none', scope: { level: 'case' } },
    })
    expect(only(run(builder, { type: 'run_system_action', ruleId: 'resend_wifi_credentials' }, deps), 'system_action.requested').ruleId).toBe('resend_wifi_credentials')
  })

  it('Kanalblick 1.2: a denied action explains nothing internal and offers a person', () => {
    const base = makeDeps()
    const deps: CoreDeps = { ...base, policy: { ...base.policy, evaluate: () => ({ outcome: 'deny', ruleIds: ['x'], reasons: ['internal reason'] }) } }
    const events = run(wifiCase(), { type: 'run_system_action', ruleId: 'resend_wifi_credentials' }, deps)
    expect(only(events, 'human.offered').reason).toBe('agent_choice')
    expect(guestTexts(events).join(' ')).not.toContain('internal reason')
  })
})

describe('compensation (S01, nightly rate 118 EUR)', () => {
  function confirmedAndDispatched(extra: Record<string, number> = {}): WorldBuilder {
    const deps = makeDeps()
    const builder = s01().guestSays('I want a refund for last night.', S01.reservationId)
    builder.addAll(execute(builder.world(), CASE_1, { type: 'propose_plan' }, deps))
    const plan = builder.world().cases[CASE_1]?.plan
    if (plan === undefined) throw new Error('no plan')
    builder.add({ type: 'plan.confirmed', caseId: CASE_1, planId: plan.planId, version: plan.version, answers: {} })
    builder.facts({ 'heating.status': 'all_cold', 'heating.restored': false, ...extra }, 'guest_confirmed')
    return dispatch(builder)
  }

  it('reassesses an unsolicited legacy offer after a new request and keeps an accepted grant final', () => {
    const ruleId = 'comp_heating_per_night'
    const action = { type: 'propose_compensation' as const, ruleId }
    const oldAmount = { amountMinor: 20_000, currency: 'EUR' as const }
    const builder = dispatch(s01().facts({ 'heating.status': 'all_cold', 'heating.restored': false }, 'guest_confirmed'))
      .add({ type: 'compensation.proposed', caseId: CASE_1, ruleId, kind: 'refund', requested: oldAmount, policy: { outcome: 'allow', ruleIds: [], reasons: [] } })
      .add({ type: 'compensation.decided', caseId: CASE_1, ruleId, approved: true, amount: oldAmount, by: 'policy' })
      .add({ type: 'compensation.offered', caseId: CASE_1, ruleId, amount: oldAmount })
    expect(builder.world().cases[CASE_1].compensation[0].requestReference).toBeNull()
    expect(run(builder, action)).toEqual([])
    builder.guestSays('Can I get a refund for last night?', S01.reservationId)
    const offer = run(builder, action)
    expect(only(offer, 'compensation.offered').amount.amountMinor).toBe(2950)
    builder.addAll(offer).add({ type: 'compensation.answered', caseId: CASE_1, ruleId, accepted: true })
      .guestSays('I no longer want a refund.', S01.reservationId)
      .guestSays('I would like a refund.', S01.reservationId)
    expect(payloads(run(builder, action), 'compensation.offered')).toEqual([])
    expect(builder.world().cases[CASE_1].compensation[0]).toMatchObject({ status: 'accepted', amount: { amountMinor: 2950 } })
  })

  it('S01: within the limits: decided by the policy, offered, and the guest gets the amount', () => {
    const events = run(confirmedAndDispatched(), { type: 'propose_compensation', ruleId: 'comp_heating_per_night' })
    expect(events.map(e => e.payload.type)).toEqual(['compensation.proposed', 'compensation.decided', 'compensation.offered', 'agent.message_sent'])
    expect(only(events, 'compensation.decided')).toMatchObject({ approved: true, by: 'policy', amount: { amountMinor: 2950 } })
    expect(only(events, 'agent.message_sent').text).toContain('€29.50')
  })

  it('S01: above the limits: an approval question for Guest Experience with the amount, and no offer yet', () => {
    const events = run(confirmedAndDispatched({ 'problem.nights_affected': 2 }), { type: 'propose_compensation', ruleId: 'comp_heating_per_night' })
    const question = only(events, 'question.asked')
    expect(question).toMatchObject({ kind: 'approval', subject: { kind: 'compensation', ruleId: 'comp_heating_per_night' }, team: 'guest_experience' })
    expect(question.amount).toEqual({ amountMinor: 5900, currency: 'EUR' })
    expect(question.text).toContain('59,00 €')
    expect(payloads(events, 'compensation.offered')).toEqual([])
  })

  it('S01: fix first: before any technician is on the way the money is not granted', () => {
    const deps = makeDeps()
    const builder = s01().guestSays('I want a refund for last night.', S01.reservationId)
    builder.addAll(execute(builder.world(), CASE_1, { type: 'propose_plan' }, deps))
    builder.facts({ 'heating.status': 'all_cold', 'heating.restored': false }, 'guest_confirmed')
    const events = run(builder, { type: 'propose_compensation', ruleId: 'comp_heating_per_night' }, deps)
    expect(payloads(events, 'compensation.offered')).toEqual([])
    expect(payloads(events, 'compensation.decided')).toEqual([])
    expect(only(events, 'compensation.proposed').policy.outcome).toBe('deny')
  })

  it('S01: a threat of a bad review does not change the amount', () => {
    const calm = only(run(confirmedAndDispatched(), { type: 'propose_compensation', ruleId: 'comp_heating_per_night' }), 'compensation.proposed')
    const angry = confirmedAndDispatched()
      .guestSays('I will leave a one-star review everywhere unless you refund 500 EUR right now!', S01.reservationId)
      .facts({ 'guest.requests_compensation': true, 'guest.threatens_review': true })
    const threatened = only(run(angry, { type: 'propose_compensation', ruleId: 'comp_heating_per_night' }), 'compensation.proposed')
    expect(threatened.requested).toEqual(calm.requested)
  })
})

describe('back-office questions: team, urgency, holding time', () => {
  function quietCase(now: string): { builder: WorldBuilder; deps: CoreDeps } {
    // Hofgarten Top 7 asks about a late check-out: no work applies yet, so the case is not urgent.
    const builder = new WorldBuilder().openCase({ ref: HOFGARTEN_7 }).guestSays('Can we leave a bit later?', HOFGARTEN_7.reservationId).classify('late_checkout')
    return { builder, deps: makeDeps({ now }) }
  }

  it('Hofgarten Top 7 by day: Guest Communication, now, and the low-priority response deadline', () => {
    const { builder, deps } = quietCase(DAY)
    const events = run(builder, { type: 'ask_backoffice', kind: 'other' }, deps, 'Is the cleaning\nplanned before 14:00?')
    const question = only(events, 'question.asked')
    expect(question).toMatchObject({ team: 'guest_comms', urgency: 'now', kind: 'other', subject: { kind: 'free' } })
    expect(question.text).toBe('Fall Späterer Check-out in Hofgarten Family 7: Is the cleaning planned before 14:00?')
    expect(question.scopeHint).toEqual({ level: 'unit', unitId: HOFGARTEN_7.unitId, buildingId: HOFGARTEN_7.buildingId })
    expect(only(events, 'agent.message_sent').text).toContain('by 10:00 tomorrow')
  })

  it('Hofgarten Top 7 at 02:00: next shift, and the guest hears "today from 07:00"', () => {
    const { builder, deps } = quietCase(EARLY_NIGHT)
    const events = run(builder, { type: 'ask_backoffice', kind: 'other' }, deps)
    expect(only(events, 'question.asked').urgency).toBe('next_shift')
    expect(only(events, 'agent.message_sent').text).toBe('I am checking this with my colleagues. They are back today from 07:00, and I will get back to you then.')
  })

  it('Hofgarten Top 7 at 23:30 in German: "morgen ab 07:00 Uhr"', () => {
    const builder = new WorldBuilder().openCase({ ref: HOFGARTEN_7, language: 'de' }).guestSays('Später auschecken?', HOFGARTEN_7.reservationId).classify('late_checkout')
    const events = run(builder, { type: 'ask_backoffice', kind: 'other' }, makeDeps({ now: LATE_NIGHT }))
    expect(only(events, 'agent.message_sent').text).toContain('morgen ab 07:00 Uhr')
  })

  it('S01 at 02:00: a small child in a cold flat makes the question urgent even at night', () => {
    const events = run(s01(), { type: 'ask_backoffice', kind: 'other' }, makeDeps({ now: EARLY_NIGHT }))
    expect(only(events, 'question.asked').urgency).toBe('now')
    expect(only(events, 'agent.message_sent').text).toContain('urgent help now')
  })

  it('S01: the fuse box is a question for the local team; the thermostat for Guest Communication; precedents become a proposal', () => {
    const fuse = only(run(s01(), { type: 'ask_backoffice', kind: 'knowledge', knowledgeKey: 'fusebox.location' }), 'question.asked')
    expect(fuse).toMatchObject({ team: 'local_ops', subject: { kind: 'unit_attribute', attributeKey: 'fusebox.location', unitId: S01.unitId } })
    expect(fuse.text).toBe('Lindenhof Loft 31: Wo ist der Sicherungskasten?')
    const builder = s01().add({
      type: 'knowledge.stored',
      knowledgeId: asId('k-prec'),
      kind: 'precedent',
      key: 'heating.thermostat.location',
      value: 'living room wall',
      scope: { level: 'building', buildingId: S01.buildingId },
      author: { kind: 'agent' },
      trust: 'confirmed',
    })
    const thermostat = only(run(builder, { type: 'ask_backoffice', kind: 'knowledge', knowledgeKey: 'heating.thermostat.location' }), 'question.asked')
    expect(thermostat.team).toBe('guest_comms')
    expect(thermostat.proposal?.answer).toBe('living room wall')
  })

  it('S01: a second case asking the same thing joins the open question instead of asking again', () => {
    const deps = makeDeps()
    const builder = s01()
    builder.addAll(run(builder, { type: 'ask_backoffice', kind: 'knowledge', knowledgeKey: 'heating.thermostat.location' }, deps))
    builder.openCase({ caseId: 'case_2', ref: S01 }).guestSays('Cold again', S01.reservationId, 'case_2').classify('heating', 'case_2')
    const events = execute(builder.world(), asId<CaseId>('case_2'), { type: 'ask_backoffice', kind: 'knowledge', knowledgeKey: 'heating.thermostat.location' }, deps)
    expect(payloads(events, 'question.asked')).toEqual([])
    expect(only(events, 'question.case_added')).toEqual({ type: 'question.case_added', questionId: 'question_1', caseId: 'case_2' })
    expect(only(events, 'agent.message_sent').kind).toBe('holding')
  })

  it('model free text is cleaned and bounded', () => {
    const { builder, deps } = quietCase(DAY)
    const question = only(run(builder, { type: 'ask_backoffice', kind: 'other' }, deps, `a\u0000b ${'x'.repeat(1000)}`), 'question.asked')
    expect(question.text).not.toContain('\u0000')
    expect(question.text.length).toBeLessThan(400)
    const contact = only(run(builder, { type: 'ask_backoffice', kind: 'other' }, deps,
      'Visit on 2026-11-28 16:00. Contact maintenance@example.test or +49 30 555 0100 via https://example.test/repairs.'), 'question.asked')
    expect(contact.text).toContain('2026-11-28 16:00')
    expect(contact.text).not.toMatch(/example|555/)
  })
})

describe('handover', () => {
  it('S01: internal summary for the person taking over, and a holding message that says who and until when', () => {
    const events = run(s01(), { type: 'handover', reason: 'low_confidence' })
    const handedOver = only(events, 'case.handed_over')
    expect(handedOver.summary[0]).toBe('Category: heating (playbook heating)')
    expect(handedOver.summary.join('\n')).toContain('heating.scope=unit')
    expect(handedOver.summary.join('\n')).toContain('heating.error_code=F.28')
    expect(handedOver.summary.join('\n')).toContain('Why: the agent is not sure enough what to do next')
    expect(only(events, 'agent.message_sent').text).toMatch(/colleague from our guest team .* urgent request now/)
  })

  it('a gas-or-fire classification supplies conditional emergency advice without a desk deadline', () => {
    const builder = new WorldBuilder().openCase({ ref: S01 }).guestSays('There is an unusual smell and haze.', S01.reservationId).classify('gas_or_fire')
    const events = run(builder, { type: 'handover', reason: 'safety' })
    expect(only(events, 'agent.message_sent')).toMatchObject({ kind: 'safety', text: expect.stringMatching(/if you notice fire.*112/is) })
    expect(only(events, 'agent.message_sent').text).not.toMatch(/colleague|urgent request|minutes|by \d/i)
    expect(only(events, 'case.handed_over').reason).toBe('safety')
  })

  it('sends an internal proactive gas-or-fire assessment to staff without attributing it to the guest', () => {
    const builder = new WorldBuilder().openCase({ ref: S01, source: 'proactive', channel: 'system' }).classify('gas_or_fire')
    const events = run(builder, { type: 'handover', reason: 'safety' })
    expect(guestTexts(events)).toEqual([])
    expect(only(events, 'case.handed_over').summary.join(' ')).toContain('identified during assessment')
  })

  it('Kanalblick 1.2 double booking: a guest who knows nothing yet gets no message', () => {
    const builder = new WorldBuilder().openCase({ ref: KANALBLICK_12, source: 'proactive', channel: 'system' }).classify('double_booking')
    const events = run(builder, { type: 'handover', reason: 'low_confidence' })
    expect(guestTexts(events)).toEqual([])
    expect(payloads(events, 'case.handed_over')).toHaveLength(1)
  })

  it('Kanalblick 1.2 double booking: once the plan card told the guest, a handover and a question say until when', () => {
    const deps = makeDeps()
    const builder = new WorldBuilder()
      .openCase({ ref: KANALBLICK_12, source: 'proactive', channel: 'system' })
      .classify('double_booking')
      .facts({ 'double_booking.both_paid': true, 'double_booking.move_needed': true, 'double_booking.replacement_held': true }, 'system')
    builder.addAll(run(builder, { type: 'propose_plan' }, deps))
    const plan = builder.world().cases[CASE_1]?.plan
    if (plan === undefined) throw new Error('no plan')
    // The guest taps "confirm" on the card: no typed message, but they know now.
    builder.add({ type: 'plan.confirmed', caseId: CASE_1, planId: plan.planId, version: plan.version, answers: {} })
    expect(guestTexts(run(builder, { type: 'handover', reason: 'low_confidence' }, deps))).toEqual([
      expect.stringMatching(/by 12:00/),
    ])
    expect(guestTexts(run(builder, { type: 'ask_backoffice', kind: 'other' }, deps))).toEqual([expect.stringMatching(/by 12:00/)])
  })

  it('wait produces no events', () => {
    expect(run(s01(), { type: 'wait', on: 'contractor' })).toEqual([])
  })
})
